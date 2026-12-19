import { Router, type RequestHandler } from "express";
import { z } from "zod";
import { PageQuery } from "../../lib/params.js";
import { assertSafeUrl, UnsafeUrlError } from "./endpoint.js";
import type { ToolRepository } from "./repository.js";

export const ToolName = z
  .string()
  .max(100)
  .regex(/^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/, "use dot-separated lower-case names such as hris.get_leave");
const NewTool = z.object({
  name: ToolName,
  description: z.string().trim().max(500).default(""),
  url: z.string().max(2_000),
  /** Sent to the tool as a bearer token. Stored encrypted and never returned. */
  credential: z
    .string()
    .regex(/^[\x21-\x7e]{1,4000}$/, "must be printable ASCII without spaces")
    .optional(),
});

export function toolRoutes(deps: {
  repo: ToolRepository;
  admin: RequestHandler;
  writeLimit: RequestHandler;
  allowInsecureUrls: boolean;
}): Router {
  const { repo, admin, writeLimit } = deps;
  const router = Router();

  router.post("/v1/tools", admin, writeLimit, async (req, res) => {
    const tool = NewTool.parse(req.body);
    try {
      await assertSafeUrl(tool.url, deps.allowInsecureUrls);
    } catch (err) {
      return void res.status(400).json({ error: err instanceof UnsafeUrlError ? err.message : "url host could not be resolved" });
    }
    const created = await repo.create(res.locals.apiKeyId!, tool);
    if (!created) return void res.status(409).json({ error: `A tool named ${tool.name} already exists` });
    res.status(201).json(created);
  });

  router.get("/v1/tools", admin, async (req, res) => {
    const page = PageQuery.parse(req.query);
    res.json({ ...page, tools: await repo.list(res.locals.apiKeyId!, page) });
  });

  router.delete("/v1/tools/:name", admin, writeLimit, async (req, res) => {
    const name = ToolName.safeParse(req.params.name);
    if (!name.success || !(await repo.remove(res.locals.apiKeyId!, name.data))) return void res.status(404).json({ error: "Not found" });
    res.status(204).end();
  });

  return router;
}
