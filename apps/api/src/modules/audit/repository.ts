import type pg from "pg";
import { type AuditEvent, eventHash, GENESIS } from "./chain.js";

interface Row {
  seq: number;
  type: string;
  actor: string;
  data: Record<string, unknown>;
  created_at: Date;
  prev_hash: string;
  hash: string;
}

const toEvent = (r: Row): AuditEvent => ({
  seq: r.seq,
  type: r.type,
  actor: r.actor,
  data: r.data,
  createdAt: r.created_at.toISOString(),
  prevHash: r.prev_hash,
  hash: r.hash,
});

const COLUMNS = "seq, type, actor, data, created_at, prev_hash, hash";

export class AuditRepository {
  constructor(private readonly pool: pg.Pool) {}

  /**
   * Appends one event. Must run in the transaction that makes the change it records, so neither exists without the
   * other, and last in it: the head row stays locked until commit, and every append in the workspace waits for it.
   */
  async append(tx: pg.PoolClient, workspace: number, e: { type: string; actor: string; data: Record<string, unknown> }): Promise<void> {
    await tx.query("INSERT INTO audit_heads (api_key_id, last_seq, last_hash) VALUES ($1, 0, $2) ON CONFLICT DO NOTHING", [
      workspace,
      GENESIS,
    ]);
    const { rows } = await tx.query<{ last_seq: number; last_hash: string }>(
      "SELECT last_seq, last_hash FROM audit_heads WHERE api_key_id = $1 FOR UPDATE",
      [workspace],
    );
    const { last_seq, last_hash } = rows[0]!;
    const event = { ...e, seq: last_seq + 1, createdAt: new Date().toISOString() };
    const hash = eventHash(workspace, last_hash, event);
    await tx.query(
      "INSERT INTO audit_events (api_key_id, seq, type, actor, data, created_at, prev_hash, hash) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
      [workspace, event.seq, event.type, event.actor, event.data, event.createdAt, last_hash, hash],
    );
    await tx.query("UPDATE audit_heads SET last_seq = $2, last_hash = $3 WHERE api_key_id = $1", [workspace, event.seq, hash]);
  }

  async head(workspace: number): Promise<{ lastSeq: number; lastHash: string }> {
    const { rows } = await this.pool.query<{ last_seq: number; last_hash: string }>(
      "SELECT last_seq, last_hash FROM audit_heads WHERE api_key_id = $1",
      [workspace],
    );
    return { lastSeq: rows[0]?.last_seq ?? 0, lastHash: rows[0]?.last_hash ?? GENESIS };
  }

  /** Newest first; `before` is the cursor. */
  async list(workspace: number, before: number | undefined, limit: number): Promise<AuditEvent[]> {
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM audit_events WHERE api_key_id = $1 AND seq < $2 ORDER BY seq DESC LIMIT $3`,
      [workspace, before ?? 2_147_483_647, limit],
    );
    return rows.map(toEvent);
  }

  /** Pages through the whole log, oldest first, without loading it at once (export and verify). */
  async *all(workspace: number, pageSize = 1000): AsyncGenerator<AuditEvent> {
    for (let after = 0; ;) {
      const { rows } = await this.pool.query<Row>(
        `SELECT ${COLUMNS} FROM audit_events WHERE api_key_id = $1 AND seq > $2 ORDER BY seq LIMIT $3`,
        [workspace, after, pageSize],
      );
      yield* rows.map(toEvent);
      if (rows.length < pageSize) return;
      after = rows.at(-1)!.seq;
    }
  }
}
