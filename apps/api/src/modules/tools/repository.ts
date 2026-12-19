import type pg from "pg";
import { isUniqueViolation, type PageQuery } from "../../lib/params.js";
import type { SecretBox } from "../../lib/secrets.js";
import { transaction } from "../../lib/tx.js";
import type { AuditRepository } from "../audit/repository.js";

export interface Tool {
  id: number;
  name: string;
  description: string;
  url: string;
  hasCredential: boolean;
  createdAt: string;
}

interface Row {
  id: string;
  name: string;
  description: string;
  url: string;
  has_credential: boolean;
  created_at: Date;
}

const COLUMNS = "id, name, description, url, credential IS NOT NULL AS has_credential, created_at";
const toTool = (r: Row): Tool => ({
  id: Number(r.id),
  name: r.name,
  description: r.description,
  url: r.url,
  hasCredential: r.has_credential,
  createdAt: r.created_at.toISOString(),
});
const context = (workspace: number, name: string) => `${workspace}:${name}`;

export class ToolRepository {
  constructor(
    private readonly pool: pg.Pool,
    private readonly audit: AuditRepository,
    private readonly secrets: SecretBox,
  ) {}

  /** Undefined when the name is taken. */
  async create(
    workspace: number,
    t: { name: string; description: string; url: string; credential?: string | undefined },
  ): Promise<Tool | undefined> {
    const sealed = t.credential === undefined ? null : this.secrets.encrypt(t.credential, context(workspace, t.name));
    try {
      return await transaction(this.pool, async (tx) => {
        const { rows } = await tx.query<Row>(
          `INSERT INTO tools (api_key_id, name, description, url, credential) VALUES ($1, $2, $3, $4, $5) RETURNING ${COLUMNS}`,
          [workspace, t.name, t.description, t.url, sealed],
        );
        await this.audit.append(tx, workspace, { type: "tool.registered", actor: "admin", data: { tool: t.name, url: t.url } });
        return toTool(rows[0]!);
      });
    } catch (err) {
      if (isUniqueViolation(err)) return undefined;
      throw err;
    }
  }

  async list(workspace: number, page: PageQuery): Promise<Tool[]> {
    const { rows } = await this.pool.query<Row>(`SELECT ${COLUMNS} FROM tools WHERE api_key_id = $1 ORDER BY name LIMIT $2 OFFSET $3`, [
      workspace,
      page.limit,
      page.offset,
    ]);
    return rows.map(toTool);
  }

  async exists(workspace: number, name: string): Promise<boolean> {
    const { rowCount } = await this.pool.query("SELECT 1 FROM tools WHERE api_key_id = $1 AND name = $2", [workspace, name]);
    return rowCount === 1;
  }

  /** The address and decrypted credential, for the proxy only. */
  async endpoint(workspace: number, name: string): Promise<{ url: string; credential: string | null } | undefined> {
    const { rows } = await this.pool.query<{ url: string; credential: string | null }>(
      "SELECT url, credential FROM tools WHERE api_key_id = $1 AND name = $2",
      [workspace, name],
    );
    const r = rows[0];
    return r && { url: r.url, credential: r.credential && this.secrets.decrypt(r.credential, context(workspace, name)) };
  }

  async remove(workspace: number, name: string): Promise<boolean> {
    return transaction(this.pool, async (tx) => {
      const { rowCount } = await tx.query("DELETE FROM tools WHERE api_key_id = $1 AND name = $2", [workspace, name]);
      if (!rowCount) return false;
      await this.audit.append(tx, workspace, { type: "tool.removed", actor: "admin", data: { tool: name } });
      return true;
    });
  }
}
