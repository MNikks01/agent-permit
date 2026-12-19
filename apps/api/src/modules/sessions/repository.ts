import type pg from "pg";
import type { PageQuery } from "../../lib/params.js";
import { transaction } from "../../lib/tx.js";
import type { AuditRepository } from "../audit/repository.js";
import { generateKey, hashKey } from "../auth/repository.js";

/** One agent acting for one person. This is the "who" in every policy decision. */
export interface Session {
  id: number;
  workspace: number;
  agent: string;
  user: string;
  roles: string[];
}

export type SessionSummary = Omit<Session, "workspace"> & { createdAt: string; expiresAt: string; revokedAt: string | null };

interface Row {
  id: string;
  api_key_id: string;
  agent: string;
  user_id: string;
  roles: string[];
  created_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
}

const COLUMNS = "id, api_key_id, agent, user_id, roles, created_at, expires_at, revoked_at";
const toSummary = (r: Row): SessionSummary => ({
  id: Number(r.id),
  agent: r.agent,
  user: r.user_id,
  roles: r.roles,
  createdAt: r.created_at.toISOString(),
  expiresAt: r.expires_at.toISOString(),
  revokedAt: r.revoked_at?.toISOString() ?? null,
});

export class SessionRepository {
  constructor(
    private readonly pool: pg.Pool,
    private readonly audit: AuditRepository,
  ) {}

  /** The token is returned here once; only its hash is stored. */
  async create(workspace: number, s: { agent: string; user: string; roles: string[]; ttlMinutes: number }) {
    const token = generateKey("aps");
    return transaction(this.pool, async (tx) => {
      const { rows } = await tx.query<Row>(
        `INSERT INTO sessions (api_key_id, token_hash, agent, user_id, roles, expires_at)
         VALUES ($1, $2, $3, $4, $5, now() + make_interval(mins => $6)) RETURNING ${COLUMNS}`,
        [workspace, hashKey(token), s.agent, s.user, s.roles, s.ttlMinutes],
      );
      const session = toSummary(rows[0]!);
      await this.audit.append(tx, workspace, {
        type: "session.started",
        actor: "admin",
        data: { session: session.id, agent: s.agent, user: s.user, roles: s.roles, expiresAt: session.expiresAt },
      });
      return { ...session, token };
    });
  }

  async findActive(token: string): Promise<Session | undefined> {
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM sessions WHERE token_hash = $1 AND revoked_at IS NULL AND expires_at > now()`,
      [hashKey(token)],
    );
    const r = rows[0];
    return r && { id: Number(r.id), workspace: Number(r.api_key_id), agent: r.agent, user: r.user_id, roles: r.roles };
  }

  async list(workspace: number, page: PageQuery): Promise<SessionSummary[]> {
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM sessions WHERE api_key_id = $1 ORDER BY id DESC LIMIT $2 OFFSET $3`,
      [workspace, page.limit, page.offset],
    );
    return rows.map(toSummary);
  }

  /** False when the session does not exist here. Revoking twice is a no-op. */
  async revoke(workspace: number, id: number): Promise<boolean> {
    return transaction(this.pool, async (tx) => {
      const { rows } = await tx.query<{ revoked_at: Date | null }>(
        "SELECT revoked_at FROM sessions WHERE api_key_id = $1 AND id = $2 FOR UPDATE",
        [workspace, id],
      );
      if (!rows[0]) return false;
      if (rows[0].revoked_at) return true;
      await tx.query("UPDATE sessions SET revoked_at = now() WHERE id = $1", [id]);
      await this.audit.append(tx, workspace, { type: "session.revoked", actor: "admin", data: { session: id } });
      return true;
    });
  }
}
