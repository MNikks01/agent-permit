import type pg from "pg";
import { z } from "zod";
import type { PageQuery } from "../../lib/params.js";
import type { Effect } from "../policy/dsl.js";
import type { PastCall } from "../policy/routes.js";
import type { Session } from "../sessions/repository.js";

export const CallStatus = z.enum([
  "denied",
  "pending_approval",
  "approved",
  "rejected",
  "expired",
  "executing",
  "succeeded",
  "failed",
  "unknown",
]);
export type CallStatus = z.infer<typeof CallStatus>;

export interface Call {
  id: number;
  session: number;
  agent: string;
  user: string;
  roles: string[];
  tool: string;
  args: Record<string, unknown> | null;
  argsHash: string;
  effect: Effect;
  rule: string | null;
  policyVersion: number;
  status: CallStatus;
  decidedBy: string | null;
  decisionReason: string | null;
  expiresAt: string | null;
  finishedAt: string | null;
  upstreamStatus: number | null;
  error: string | null;
  createdAt: string;
}

interface Row {
  id: string;
  session_id: string;
  agent: string;
  user_id: string;
  roles: string[];
  tool: string;
  args: Record<string, unknown> | null;
  args_hash: string;
  effect: Effect;
  rule_id: string | null;
  policy_version: number;
  status: CallStatus;
  decided_by: string | null;
  decision_reason: string | null;
  expires_at: Date | null;
  finished_at: Date | null;
  upstream_status: number | null;
  error: string | null;
  created_at: Date;
}

const COLUMNS = `id, session_id, agent, user_id, roles, tool, args, args_hash, effect, rule_id, policy_version, status, decided_by,
  decision_reason, expires_at, finished_at, upstream_status, error, created_at`;

const toCall = (r: Row): Call => ({
  id: Number(r.id),
  session: Number(r.session_id),
  agent: r.agent,
  user: r.user_id,
  roles: r.roles,
  tool: r.tool,
  args: r.args,
  argsHash: r.args_hash,
  effect: r.effect,
  rule: r.rule_id,
  policyVersion: r.policy_version,
  status: r.status,
  decidedBy: r.decided_by,
  decisionReason: r.decision_reason,
  expiresAt: r.expires_at?.toISOString() ?? null,
  finishedAt: r.finished_at?.toISOString() ?? null,
  upstreamStatus: r.upstream_status,
  error: r.error,
  createdAt: r.created_at.toISOString(),
});

export interface NewCall {
  tool: string;
  args: Record<string, unknown>;
  argsHash: string;
  effect: Effect;
  rule: string | null;
  policyVersion: number;
  status: "denied" | "pending_approval" | "executing";
  approvalTtlMinutes: number;
}

/** SQL for tool calls. Every status change names the status it moves from, so of two racing requests only one wins. */
export class CallRepository {
  constructor(private readonly pool: pg.Pool) {}

  async insert(tx: pg.PoolClient, s: Session, c: NewCall): Promise<Call> {
    const { rows } = await tx.query<Row>(
      `INSERT INTO calls (api_key_id, session_id, agent, user_id, roles, tool, args, args_hash, effect, rule_id, policy_version, status,
         expires_at, started_at, finished_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::text,
         CASE WHEN $12::text = 'pending_approval' THEN now() + make_interval(mins => $13) END,
         CASE WHEN $12::text = 'executing' THEN now() END,
         CASE WHEN $12::text = 'denied' THEN now() END)
       RETURNING ${COLUMNS}`,
      [
        s.workspace,
        s.id,
        s.agent,
        s.user,
        s.roles,
        c.tool,
        c.args,
        c.argsHash,
        c.effect,
        c.rule,
        c.policyVersion,
        c.status,
        c.approvalTtlMinutes,
      ],
    );
    return toCall(rows[0]!);
  }

  async decide(
    tx: pg.PoolClient,
    workspace: number,
    id: number,
    d: { status: "approved" | "rejected"; by: string; reason: string; ttlMinutes: number },
  ): Promise<{ call: Call; waitedSeconds: number } | undefined> {
    const { rows } = await tx.query<Row & { waited: number }>(
      `UPDATE calls SET status = $3::text, decided_by = $4, decision_reason = $5,
         expires_at = CASE WHEN $3::text = 'approved' THEN now() + make_interval(mins => $6) END,
         finished_at = CASE WHEN $3::text = 'rejected' THEN now() END
       WHERE api_key_id = $1 AND id = $2 AND status = 'pending_approval' AND expires_at > now()
       RETURNING ${COLUMNS}, extract(epoch FROM now() - created_at)::float8 AS waited`,
      [workspace, id, d.status, d.by, d.reason, d.ttlMinutes],
    );
    return rows[0] && { call: toCall(rows[0]), waitedSeconds: rows[0].waited };
  }

  /** Claims an approved call for running. The claim happens once, so an approval can never run twice. */
  async claim(tx: pg.PoolClient, s: Session, id: number): Promise<Call | undefined> {
    const { rows } = await tx.query<Row>(
      `UPDATE calls SET status = 'executing', started_at = now(), expires_at = NULL
       WHERE id = $1 AND session_id = $2 AND status = 'approved' AND expires_at > now() RETURNING ${COLUMNS}`,
      [id, s.id],
    );
    return rows[0] && toCall(rows[0]);
  }

  /** An approved call the policy has since come to forbid. */
  async denyApproved(tx: pg.PoolClient, s: Session, id: number, rule: string | null, policyVersion: number): Promise<Call | undefined> {
    const { rows } = await tx.query<Row>(
      `UPDATE calls SET status = 'denied', effect = 'deny', rule_id = $3, policy_version = $4, expires_at = NULL, finished_at = now()
       WHERE id = $1 AND session_id = $2 AND status = 'approved' RETURNING ${COLUMNS}`,
      [id, s.id, rule, policyVersion],
    );
    return rows[0] && toCall(rows[0]);
  }

  async finish(
    tx: pg.PoolClient,
    id: number,
    r: { status: "succeeded" | "failed" | "unknown"; upstreamStatus: number | null; error: string | null },
  ): Promise<Call | undefined> {
    const { rows } = await tx.query<Row>(
      `UPDATE calls SET status = $2, upstream_status = $3, error = $4, finished_at = now()
       WHERE id = $1 AND status = 'executing' RETURNING ${COLUMNS}`,
      [id, r.status, r.upstreamStatus, r.error],
    );
    return rows[0] && toCall(rows[0]);
  }

  async get(workspace: number, id: number): Promise<Call | undefined> {
    const { rows } = await this.pool.query<Row>(`SELECT ${COLUMNS} FROM calls WHERE api_key_id = $1 AND id = $2`, [workspace, id]);
    return rows[0] && toCall(rows[0]);
  }

  async list(workspace: number, page: PageQuery, status?: CallStatus): Promise<Call[]> {
    const { rows } = await this.pool.query<Row>(
      `SELECT ${COLUMNS} FROM calls WHERE api_key_id = $1 ${status ? "AND status = $4" : ""} ORDER BY id DESC LIMIT $2 OFFSET $3`,
      [workspace, page.limit, page.offset, ...(status ? [status] : [])],
    );
    return rows.map(toCall);
  }

  /** The calls a draft policy is tried against. */
  async recent(workspace: number, limit = 200): Promise<PastCall[]> {
    const { rows } = await this.pool.query<Row & { args: Record<string, unknown> }>(
      `SELECT ${COLUMNS} FROM calls WHERE api_key_id = $1 AND args IS NOT NULL ORDER BY id DESC LIMIT $2`,
      [workspace, limit],
    );
    return rows.map((r) => ({
      id: Number(r.id),
      agent: r.agent,
      user: r.user_id,
      roles: r.roles,
      tool: r.tool,
      args: r.args,
      at: r.created_at.getTime(),
      effect: r.effect,
    }));
  }

  /** Approvals past their deadline (waiting or approved but never run). Locks them, so two replicas take different rows. */
  async expire(tx: pg.PoolClient, limit: number): Promise<{ workspace: number; call: Call }[]> {
    const { rows } = await tx.query<Row & { api_key_id: string }>(
      `UPDATE calls SET status = 'expired', finished_at = now() WHERE id IN (
         SELECT id FROM calls WHERE status IN ('pending_approval', 'approved') AND expires_at <= now()
         ORDER BY expires_at LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING ${COLUMNS}, api_key_id`,
      [limit],
    );
    return rows.map((r) => ({ workspace: Number(r.api_key_id), call: toCall(r) }));
  }

  /** Calls whose process died mid-flight: the tool may or may not have run, so they are closed as unknown. */
  async abandon(tx: pg.PoolClient, olderThanMs: number, limit: number): Promise<{ workspace: number; call: Call }[]> {
    const { rows } = await tx.query<Row & { api_key_id: string }>(
      `UPDATE calls SET status = 'unknown', error = 'the proxy stopped before the tool answered', finished_at = now() WHERE id IN (
         SELECT id FROM calls WHERE status = 'executing' AND started_at < now() - make_interval(secs => $1)
         ORDER BY started_at LIMIT $2 FOR UPDATE SKIP LOCKED)
       RETURNING ${COLUMNS}, api_key_id`,
      [olderThanMs / 1000, limit],
    );
    return rows.map((r) => ({ workspace: Number(r.api_key_id), call: toCall(r) }));
  }

  async clearOldArgs(days: number, limit: number): Promise<void> {
    await this.pool.query(
      `UPDATE calls SET args = NULL WHERE id IN (
         SELECT id FROM calls WHERE args IS NOT NULL AND created_at < now() - make_interval(days => $1) ORDER BY created_at LIMIT $2)`,
      [days, limit],
    );
  }

  /** The approval backlog, for the gauges and the alert. */
  async pendingStats(): Promise<{ count: number; oldestSeconds: number }> {
    const { rows } = await this.pool.query<{ count: string; oldest: number | null }>(
      `SELECT count(*) AS count, extract(epoch FROM now() - min(created_at))::float8 AS oldest
       FROM calls WHERE status = 'pending_approval' AND expires_at IS NOT NULL`,
    );
    return { count: Number(rows[0]?.count ?? 0), oldestSeconds: rows[0]?.oldest ?? 0 };
  }
}
