import express from "express";
import type pg from "pg";
import type { Config } from "./config.js";
import { bearerAuth, createBaseApp, finish, perMinute } from "./lib/http.js";
import { idempotency } from "./lib/idempotency.js";
import { createMetrics, type Metrics } from "./lib/metrics.js";
import { SecretBox } from "./lib/secrets.js";
import { AuditRepository } from "./modules/audit/repository.js";
import { auditRoutes } from "./modules/audit/routes.js";
import { ApiKeyRepository } from "./modules/auth/repository.js";
import { CallRepository } from "./modules/calls/repository.js";
import { callRoutes } from "./modules/calls/routes.js";
import { CallService } from "./modules/calls/service.js";
import { healthRoutes } from "./modules/health/routes.js";
import { type Llm, noLlm } from "./modules/llm/claude.js";
import { OpaEngine, type PolicyEngine } from "./modules/policy/opa.js";
import { PolicyRepository } from "./modules/policy/repository.js";
import { policyRoutes } from "./modules/policy/routes.js";
import { SessionRepository } from "./modules/sessions/repository.js";
import { sessionRoutes } from "./modules/sessions/routes.js";
import { ToolRepository } from "./modules/tools/repository.js";
import { toolRoutes } from "./modules/tools/routes.js";

export interface AppDeps {
  config: Config;
  pool: pg.Pool;
  metrics?: Metrics;
  llm?: Llm;
  engine?: PolicyEngine;
  /** True once shutdown has begun, so readiness fails while in-flight requests drain. */
  isShuttingDown?: () => boolean;
}

/** Composition root: wires modules together. HTTP lives in routes, logic in services and the policy engine, SQL in repositories. */
export function buildApp({ config, pool, metrics = createMetrics(), llm = noLlm, engine, isShuttingDown = () => false }: AppDeps) {
  const app = createBaseApp({
    logLevel: config.LOG_LEVEL,
    trustProxy: config.TRUST_PROXY,
    corsOrigins: config.CORS_ORIGINS,
    httpDuration: metrics.httpDuration,
  });
  const opa = engine ?? new OpaEngine(config.OPA_URL, config.OPA_TIMEOUT_MS, metrics);
  const secrets = new SecretBox(config.SECRET_KEY);
  const audit = new AuditRepository(pool);
  const keys = new ApiKeyRepository(pool);
  const sessions = new SessionRepository(pool, audit);
  const tools = new ToolRepository(pool, audit, secrets);
  const policies = new PolicyRepository(pool, audit);
  const calls = new CallRepository(pool);
  const service = new CallService({
    pool,
    calls,
    tools,
    policies,
    audit,
    engine: opa,
    secrets,
    metrics,
    toolTimeoutMs: config.TOOL_TIMEOUT_MS,
    allowInsecureUrls: config.ALLOW_INSECURE_TOOL_URLS,
    approvalTtlMinutes: config.APPROVAL_TTL_MINUTES,
    argsRetentionDays: config.ARGS_RETENTION_DAYS,
  });
  metrics.setPendingSource(() => calls.pendingStats());

  // Two kinds of credential that never overlap: an agent's session token opens no admin route, so an agent cannot approve itself.
  const admin = bearerAuth(
    (key) => keys.findActiveId(key),
    (res, id) => (res.locals.apiKeyId = id),
  );
  const agent = bearerAuth(
    (token) => sessions.findActive(token),
    (res, session) => (res.locals.session = session),
  );
  const writeLimit = perMinute(config.ADMIN_WRITE_RATE_LIMIT_PER_MINUTE, (_req, res) => `key:${res.locals.apiKeyId}`);

  app.use(healthRoutes({ metrics, isShuttingDown, checks: { postgres: () => pool.query("SELECT 1"), opa: () => opa.ping() } }));
  app.use(perMinute(config.RATE_LIMIT_PER_MINUTE));
  app.use(
    express.json({
      limit: "100kb",
      // Postgres text and jsonb cannot hold NUL, so refuse it here instead of failing with a 500 on insert.
      verify: (_req, _res, body) => {
        if (body.includes("\\u0000"))
          throw Object.assign(new Error("The body must not contain NUL characters"), { status: 400, expose: true });
      },
    }),
  );
  app.use(
    callRoutes({
      repo: calls,
      service,
      admin,
      agent,
      callLimit: perMinute(config.CALL_RATE_LIMIT_PER_MINUTE, (_req, res) => `session:${res.locals.session?.id}`),
      writeLimit,
      // A tool's answer may hold personal data, so a replayed response comes back without it.
      idempotency: idempotency(pool, { omit: ["result"] }),
    }),
  );
  app.use(policyRoutes({ repo: policies, engine: opa, llm, recentCalls: (workspace) => calls.recent(workspace), admin, writeLimit }));
  app.use(toolRoutes({ repo: tools, admin, writeLimit, allowInsecureUrls: config.ALLOW_INSECURE_TOOL_URLS }));
  app.use(sessionRoutes({ repo: sessions, admin, writeLimit, idempotency: idempotency(pool, { omit: ["token"] }) }));
  app.use(auditRoutes({ repo: audit, admin }));
  return { app: finish(app), service };
}
