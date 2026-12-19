import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { IdParams, PageQuery } from "../../lib/params.js";
import type { SessionRepository } from "./repository.js";

const Name = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, "use lower-case letters, digits, - and _");
const NewSession = z.object({
  agent: Name,
  /** The person the agent acts for, as your HR or identity system knows them. */
  user: z.string().trim().min(1).max(200),
  roles: z.array(Name).max(50).default([]),
  ttlMinutes: z.number().int().min(1).max(1440).default(60),
});

export function sessionRoutes(deps: {
  repo: SessionRepository;
  admin: RequestHandler;
  writeLimit: RequestHandler;
  idempotency: RequestHandler;
}): Router {
  const { repo, admin, writeLimit } = deps;
  const router = Router();

  router.post("/v1/sessions", admin, writeLimit, deps.idempotency, async (req, res) => {
    res.status(201).json(await repo.create(res.locals.apiKeyId!, NewSession.parse(req.body)));
  });

  router.get("/v1/sessions", admin, async (req, res) => {
    const page = PageQuery.parse(req.query);
    res.json({ ...page, sessions: await repo.list(res.locals.apiKeyId!, page) });
  });

  router.delete("/v1/sessions/:id", admin, writeLimit, async (req, res) => {
    const id = IdParams.safeParse(req.params);
    if (!id.success || !(await repo.revoke(res.locals.apiKeyId!, id.data.id))) return void res.status(404).json({ error: "Not found" });
    res.status(204).end();
  });

  return router;
}
