import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { verifyChain } from "./chain.js";
import type { AuditRepository } from "./repository.js";

const AuditQuery = z.object({
  before: z.coerce.number().int().positive().max(2_147_483_647).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export function auditRoutes({ repo, admin }: { repo: AuditRepository; admin: RequestHandler }): Router {
  const router = Router();

  router.get("/v1/audit", admin, async (req, res) => {
    const { before, limit } = AuditQuery.parse(req.query);
    res.json({ events: await repo.list(res.locals.apiKeyId!, before, limit) });
  });

  // One JSON object per line, streamed page by page.
  router.get("/v1/audit/export", admin, async (_req, res) => {
    res.attachment("audit.jsonl");
    // attachment() sets a type from the extension, so the NDJSON type goes after it.
    res.type("application/x-ndjson");
    for await (const e of repo.all(res.locals.apiKeyId!)) {
      if (res.destroyed) return;
      if (!res.write(`${JSON.stringify(e)}\n`))
        await new Promise<void>((resolve) => {
          res.once("drain", resolve);
          res.once("close", resolve);
        });
    }
    res.end();
  });

  router.get("/v1/audit/verify", admin, async (_req, res) => {
    const workspace = res.locals.apiKeyId!;
    const head = await repo.head(workspace);
    res.json(await verifyChain(workspace, repo.all(workspace), head));
  });

  return router;
}
