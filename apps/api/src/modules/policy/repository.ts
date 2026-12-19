import type pg from "pg";
import { z } from "zod";
import type { PageQuery } from "../../lib/params.js";
import { transaction } from "../../lib/tx.js";
import type { AuditRepository } from "../audit/repository.js";
import { Rule } from "./dsl.js";

export interface Policy {
  version: number;
  source: string;
  rules: Rule[];
  createdBy: string;
  createdAt: string;
}

interface Row {
  version: number;
  source: string;
  rules: unknown;
  created_by: string;
  created_at: Date;
}

const toPolicy = (r: Row): Policy => ({
  version: r.version,
  source: r.source,
  rules: z.array(Rule).parse(r.rules),
  createdBy: r.created_by,
  createdAt: r.created_at.toISOString(),
});

export class PolicyRepository {
  constructor(
    private readonly pool: pg.Pool,
    private readonly audit: AuditRepository,
  ) {}

  /** Undefined when `basedOn` is no longer the live version: someone else published first. */
  async publish(workspace: number, p: { source: string; rules: Rule[]; by: string; basedOn: number }): Promise<Policy | undefined> {
    return transaction(this.pool, async (tx) => {
      // Two publishers race for the same primary key; the loser inserts nothing.
      const { rows } = await tx.query<Row>(
        `INSERT INTO policies (api_key_id, version, source, rules, created_by)
         SELECT $1, $2::int + 1, $3, $4, $5
         WHERE $2::int = (SELECT coalesce(max(version), 0) FROM policies WHERE api_key_id = $1)
         ON CONFLICT DO NOTHING RETURNING version, source, rules, created_by, created_at`,
        [workspace, p.basedOn, p.source, JSON.stringify(p.rules), p.by],
      );
      if (!rows[0]) return undefined;
      const policy = toPolicy(rows[0]);
      await this.audit.append(tx, workspace, {
        type: "policy.published",
        actor: p.by,
        data: { version: policy.version, rules: p.rules.map((r) => r.id) },
      });
      return policy;
    });
  }

  async current(workspace: number): Promise<Policy | undefined> {
    const { rows } = await this.pool.query<Row>(
      "SELECT version, source, rules, created_by, created_at FROM policies WHERE api_key_id = $1 ORDER BY version DESC LIMIT 1",
      [workspace],
    );
    return rows[0] && toPolicy(rows[0]);
  }

  async versions(workspace: number, page: PageQuery): Promise<Omit<Policy, "rules">[]> {
    const { rows } = await this.pool.query<Omit<Row, "rules">>(
      "SELECT version, source, created_by, created_at FROM policies WHERE api_key_id = $1 ORDER BY version DESC LIMIT $2 OFFSET $3",
      [workspace, page.limit, page.offset],
    );
    return rows.map((r) => ({ version: r.version, source: r.source, createdBy: r.created_by, createdAt: r.created_at.toISOString() }));
  }
}
