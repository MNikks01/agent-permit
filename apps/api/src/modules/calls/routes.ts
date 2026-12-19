import { Router, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { IdParams, PageQuery } from "../../lib/params.js";
import { PolicyUnavailable } from "../policy/opa.js";
import { ToolName } from "../tools/routes.js";
import { type Call, type CallRepository, CallStatus } from "./repository.js";
import type { CallService, Outcome } from "./service.js";

const MAX_ARGS_BYTES = 32_768;
const NewCall = z.object({
  tool: ToolName,
  args: z
    .record(z.string(), z.unknown())
    .refine((v) => JSON.stringify(v).length <= MAX_ARGS_BYTES, `must be at most ${MAX_ARGS_BYTES} bytes of JSON`)
    .default({}),
});
const DecisionBody = z.object({
  approve: z.boolean(),
  by: z.string().trim().min(1).max(100),
  reason: z.string().trim().max(2_000).default(""),
});
const CallListQuery = PageQuery.extend({ status: CallStatus.optional() });

export interface CallRouteDeps {
  repo: CallRepository;
  service: CallService;
  admin: RequestHandler;
  agent: RequestHandler;
  callLimit: RequestHandler;
  writeLimit: RequestHandler;
  idempotency: RequestHandler;
}

/** What the agent is told. Deliberately not who decided: that stays in the console and the audit log. */
const forAgent = (c: Call) => ({
  id: c.id,
  tool: c.tool,
  status: c.status,
  rule: c.rule,
  reason: c.decisionReason,
  expiresAt: c.expiresAt,
  error: c.error,
});

const HTTP: Partial<Record<CallStatus, number>> = { pending_approval: 202, denied: 403, failed: 502, unknown: 504 };
const sendOutcome = (res: Response, { call, result }: Outcome) =>
  void res.status(HTTP[call.status] ?? 200).json({ ...forAgent(call), ...(call.status === "succeeded" ? { result } : {}) });

/** No policy decision means no call. */
async function orRefuse(res: Response, run: () => Promise<void>) {
  try {
    await run();
  } catch (err) {
    if (!(err instanceof PolicyUnavailable)) throw err;
    res.req.log.error({ err }, "policy engine unavailable, call refused");
    res.status(503).json({ error: "The policy engine is unavailable, so the call was refused. Try again shortly." });
  }
}

export function callRoutes(deps: CallRouteDeps): Router {
  const { repo, service, admin, agent } = deps;
  const router = Router();
  const idOf = (params: unknown) => IdParams.safeParse(params).data?.id;
  const notFound = (res: Response) => void res.status(404).json({ error: "Not found" });

  // The agent's side: ask for a tool call, look at it, and run it once approved.
  router.post("/v1/agent/calls", agent, deps.callLimit, deps.idempotency, async (req, res) => {
    const { tool, args } = NewCall.parse(req.body);
    await orRefuse(res, async () => {
      const outcome = await service.request(res.locals.session!, tool, args);
      if (!outcome) return void res.status(404).json({ error: `No tool named ${tool} is registered` });
      sendOutcome(res, outcome);
    });
  });

  router.get("/v1/agent/calls/:id", agent, async (req, res) => {
    const id = idOf(req.params);
    const session = res.locals.session!;
    const call = id && (await repo.get(session.workspace, id));
    if (!call || call.session !== session.id) return notFound(res);
    res.json(forAgent(call));
  });

  router.post("/v1/agent/calls/:id/execute", agent, deps.callLimit, async (req, res) => {
    const id = idOf(req.params);
    const session = res.locals.session!;
    const call = id && (await repo.get(session.workspace, id));
    if (!call || call.session !== session.id) return notFound(res);
    await orRefuse(res, async () => {
      const outcome = await service.execute(session, call.id);
      if (outcome) return sendOutcome(res, outcome);
      const now = (await repo.get(session.workspace, call.id)) ?? call;
      res.status(409).json({ error: `Only an approved call can run; this one is ${now.status.replace("_", " ")}`, status: now.status });
    });
  });

  // The reviewer's side.
  router.get("/v1/calls", admin, async (req, res) => {
    const { status, ...page } = CallListQuery.parse(req.query);
    res.json({ ...page, calls: await repo.list(res.locals.apiKeyId!, page, status) });
  });

  router.get("/v1/calls/:id", admin, async (req, res) => {
    const id = idOf(req.params);
    const call = id && (await repo.get(res.locals.apiKeyId!, id));
    if (!call) return notFound(res);
    res.json(call);
  });

  router.post("/v1/calls/:id/decision", admin, deps.writeLimit, async (req, res) => {
    const body = DecisionBody.parse(req.body);
    const id = idOf(req.params);
    const decided = id && (await service.decide(res.locals.apiKeyId!, id, body));
    if (decided) return void res.json(decided);
    const call = id && (await repo.get(res.locals.apiKeyId!, id));
    if (!call) return notFound(res);
    const why = call.status === "pending_approval" ? "expired" : call.status.replace("_", " ");
    res.status(409).json({ error: `This call is no longer waiting for approval: it is ${why}` });
  });

  return router;
}
