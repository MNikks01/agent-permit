import { Router, type RequestHandler, type Response } from "express";
import { z } from "zod";
import { PageQuery } from "../../lib/params.js";
import type { Llm } from "../llm/claude.js";
import { describeRule, parsePolicy, PolicySyntaxError, type Rule } from "./dsl.js";
import type { PolicyEngine, PolicyInput } from "./opa.js";
import type { Policy, PolicyRepository } from "./repository.js";

const Source = z.string().max(50_000);
const Publish = z.object({
  source: Source,
  by: z.string().trim().min(1).max(100),
  /** The version being replaced (0 for the first), so two editors cannot overwrite each other. */
  basedOn: z.number().int().min(0),
});
const Preview = z.object({ source: Source, review: z.boolean().default(false) });

export interface PastCall extends PolicyInput {
  id: number;
  user: string;
  effect: Rule["effect"];
}

export interface PolicyRouteDeps {
  repo: PolicyRepository;
  engine: PolicyEngine;
  llm: Llm;
  /** Recent calls to try a draft against. */
  recentCalls: (workspace: number) => Promise<PastCall[]>;
  admin: RequestHandler;
  writeLimit: RequestHandler;
}

const describe = (rules: Rule[]) => rules.map((r) => ({ id: r.id, effect: r.effect, text: describeRule(r) }));
const view = ({ rules, ...p }: Policy) => ({ ...p, rules: describe(rules) });

function parseOr400(res: Response, source: string): Rule[] | undefined {
  try {
    return parsePolicy(source);
  } catch (err) {
    if (!(err instanceof PolicySyntaxError)) throw err;
    res.status(400).json({ error: err.message });
    return undefined;
  }
}

export function policyRoutes(deps: PolicyRouteDeps): Router {
  const { repo, admin } = deps;
  const router = Router();

  router.get("/v1/policy", admin, async (_req, res) => {
    const policy = await repo.current(res.locals.apiKeyId!);
    res.json(policy ? view(policy) : { version: 0, source: "", rules: [], createdBy: null, createdAt: null });
  });

  router.get("/v1/policy/versions", admin, async (req, res) => {
    const page = PageQuery.parse(req.query);
    res.json({ ...page, versions: await repo.versions(res.locals.apiKeyId!, page) });
  });

  router.post("/v1/policy", admin, deps.writeLimit, async (req, res) => {
    const body = Publish.parse(req.body);
    const rules = parseOr400(res, body.source);
    if (!rules) return;
    const policy = await repo.publish(res.locals.apiKeyId!, { ...body, rules });
    if (!policy) return void res.status(409).json({ error: "The policy changed since you opened it. Reload and apply your edit again." });
    res.status(201).json(view(policy));
  });

  // Dry run: what each rule means, and which recent calls the draft would have decided differently.
  router.post("/v1/policy/preview", admin, deps.writeLimit, async (req, res) => {
    const { source, review } = Preview.parse(req.body);
    const rules = parseOr400(res, source);
    if (!rules) return;
    const past = await deps.recentCalls(res.locals.apiKeyId!);
    const decisions = past.length ? await deps.engine.decide(rules, past) : [];
    const changes = past.flatMap((c, i) => {
      const { effect, rule } = decisions[i]!;
      return effect === c.effect ? [] : [{ call: c.id, agent: c.agent, user: c.user, tool: c.tool, before: c.effect, after: effect, rule }];
    });
    const sentences = describe(rules);
    // The review is advice on top of the facts above, so a model failure leaves them standing.
    const advice =
      review && deps.llm.enabled
        ? await deps.llm.reviewPolicy(sentences).catch((err: unknown) => {
            req.log.warn({ err }, "policy review failed");
            return null;
          })
        : null;
    res.json({ rules: sentences, comparedCalls: past.length, changes, review: advice, reviewAvailable: deps.llm.enabled });
  });

  return router;
}
