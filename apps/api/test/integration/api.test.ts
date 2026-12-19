import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import { createMetrics } from "../../src/lib/metrics.js";
import { migrate } from "../../src/lib/migrate.js";
import { createPool } from "../../src/lib/pool.js";
import { ApiKeyRepository } from "../../src/modules/auth/repository.js";
import type { Llm } from "../../src/modules/llm/claude.js";
import { PolicyUnavailable } from "../../src/modules/policy/opa.js";
import { inject } from "../inject.js";

const adminUrl = process.env.DATABASE_URL;
const opaUrl = process.env.OPA_URL;
const dbName = `permit_test_${process.pid}_${Date.now()}`;

const POLICY = `
allow read: agent hr-* calls hris.get_*
approve salary: agent hr-* for role hr-manager calls hris.update_salary
deny big-salary: agent any calls hris.update_salary if args.amount > 500000
allow it: agent it-* calls it.*
`;

describe.skipIf(!adminUrl || !opaUrl)("agent-permit API (Postgres and OPA)", () => {
  let admin: pg.Pool;
  let pool: pg.Pool;
  let built: ReturnType<typeof buildApp>;
  let key: string;
  let otherKey: string;
  let tools: Server;
  let toolBase: string;
  let config: ReturnType<typeof loadConfig>;
  const seen: { url: string; auth: string | undefined; idem: string | undefined; body: Record<string, unknown> }[] = [];

  const headers = (token: string) => ({ authorization: `Bearer ${token}`, "content-type": "application/json" });
  const post = (url: string, payload: object, token = key, extra: Record<string, string> = {}, app = built.app) =>
    inject(app, { method: "POST", url, payload, headers: { ...headers(token), ...extra } });
  const get = (url: string, token = key, app = built.app) => inject(app, { url, headers: headers(token) });
  const del = (url: string, token = key) => inject(built.app, { method: "DELETE", url, headers: headers(token) });
  const publish = async (source: string, token = key) => {
    const { version } = (await get("/v1/policy", token)).json();
    const res = await post("/v1/policy", { source, by: "Asha", basedOn: version }, token);
    expect(res.statusCode).toBe(201);
  };
  const session = async (body: object = {}, token = key) => {
    const res = await post("/v1/sessions", { agent: "hr-bot", user: "priya@example.com", roles: ["hr-manager"], ...body }, token);
    expect(res.statusCode).toBe(201);
    return res.json() as { id: number; token: string };
  };
  const held = async () => {
    const s = await session();
    const res = await post("/v1/agent/calls", { tool: "hris.update_salary", args: { employee: "E-1", amount: 90000 } }, s.token);
    expect(res.statusCode).toBe(202);
    return { token: s.token, id: Number(res.json().id), session: s.id };
  };
  const approve = (id: number, body: object = {}) => post(`/v1/calls/${id}/decision`, { approve: true, by: "Asha", ...body });
  const audit = async () =>
    (await get("/v1/audit?limit=200")).json().events as { type: string; actor: string; data: Record<string, unknown> }[];

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: adminUrl });
    await admin.query(`CREATE DATABASE ${dbName}`);
    const dbUrl = new URL(adminUrl!);
    dbUrl.pathname = `/${dbName}`;
    config = loadConfig({
      DATABASE_URL: dbUrl.href,
      OPA_URL: opaUrl,
      SECRET_KEY: Buffer.alloc(32, 3).toString("base64"),
      LOG_LEVEL: "silent",
      ALLOW_INSECURE_TOOL_URLS: "true",
      TOOL_TIMEOUT_MS: "300",
      RATE_LIMIT_PER_MINUTE: "100000",
      ADMIN_WRITE_RATE_LIMIT_PER_MINUTE: "100000",
      CALL_RATE_LIMIT_PER_MINUTE: "100000",
    });
    pool = createPool(config, pino({ level: "silent" }), "test");
    await migrate(pool);
    expect(await migrate(pool)).toEqual([]);
    built = buildApp({ config, pool });
    const keys = new ApiKeyRepository(pool);
    [key, otherKey] = [await keys.create("main"), await keys.create("other")];

    tools = createServer((req, res) => {
      let body = "";
      req.on("data", (c: Buffer) => (body += c.toString()));
      req.on("end", () => {
        seen.push({
          url: req.url!,
          auth: req.headers.authorization,
          idem: req.headers["idempotency-key"] as string | undefined,
          body: JSON.parse(body) as Record<string, unknown>,
        });
        if (req.url === "/slow") return void setTimeout(() => res.end("{}"), 900);
        if (req.url === "/reject") return void res.writeHead(422).end("{}");
        res.end(JSON.stringify({ ok: true, secretSalary: 4242 }));
      });
    });
    await new Promise<void>((r) => tools.listen(0, "127.0.0.1", r));
    toolBase = `http://127.0.0.1:${(tools.address() as AddressInfo).port}`;
    for (const [name, path, credential] of [
      ["hris.get_leave", "/ok", "hris-token"],
      ["hris.update_salary", "/ok", "hris-token"],
      ["it.slow", "/slow", undefined],
      ["it.reject", "/reject", undefined],
    ] as const)
      expect((await post("/v1/tools", { name, url: toolBase + path, credential })).statusCode).toBe(201);
  });
  beforeEach(async () => {
    seen.length = 0;
    if ((await get("/v1/policy")).json().source !== POLICY) await publish(POLICY);
  });
  afterAll(async () => {
    await pool?.end();
    await new Promise((r) => tools?.close(r));
    await admin?.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
    await admin?.end();
  });

  it("main flow: allows, holds for approval, runs exactly what was approved, denies, and audits it all", async () => {
    const s = await session();
    const read = await post("/v1/agent/calls", { tool: "hris.get_leave", args: { employee: "E-1" } }, s.token);
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({ status: "succeeded", rule: "read", result: { ok: true } });
    expect(seen[0]).toMatchObject({
      auth: "Bearer hris-token",
      idem: `permit-call-${read.json().id}`,
      body: { tool: "hris.get_leave", args: { employee: "E-1" }, agent: "hr-bot", user: "priya@example.com" },
    });

    const { token, id } = await held();
    expect(seen).toHaveLength(1);
    expect((await post(`/v1/agent/calls/${id}/execute`, {}, token)).json()).toMatchObject({ status: "pending_approval" });
    const queue = (await get("/v1/calls?status=pending_approval")).json().calls;
    expect(queue[0]).toMatchObject({ id, args: { employee: "E-1", amount: 90000 }, user: "priya@example.com", rule: "salary" });
    expect((await approve(id, { reason: "Annual review" })).json()).toMatchObject({ status: "approved", decidedBy: "Asha" });
    expect((await get(`/v1/agent/calls/${id}`, token)).json()).toMatchObject({ status: "approved", reason: "Annual review" });
    const ran = await post(`/v1/agent/calls/${id}/execute`, { args: { amount: 1 } }, token);
    expect(ran.json()).toMatchObject({ status: "succeeded", result: { ok: true } });
    expect(seen[1]!.body.args).toEqual({ employee: "E-1", amount: 90000 });

    const denied = await post("/v1/agent/calls", { tool: "hris.update_salary", args: { amount: 900000 } }, s.token);
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ status: "denied", rule: "big-salary" });
    expect(seen).toHaveLength(2);

    const mine = (await audit()).filter((e) => e.data.call === id).reverse();
    expect(mine.map((e) => e.type)).toEqual(["call.decided", "approval.approved", "call.started", "call.finished"]);
    const agent = "agent:hr-bot for priya@example.com";
    expect(mine.map((e) => e.actor)).toEqual([agent, "Asha", agent, agent]);
    const log = JSON.stringify((await audit()).map((e) => e.data));
    expect(log).not.toContain('"amount"');
    expect(log).not.toContain("hris-token");
    expect((await get("/v1/audit/verify")).json()).toMatchObject({ valid: true });
  });

  it("denies what no rule covers, and everything when a workspace has no policy", async () => {
    const wrongRole = await session({ roles: ["employee"] });
    expect((await post("/v1/agent/calls", { tool: "hris.update_salary", args: { amount: 1 } }, wrongRole.token)).json()).toMatchObject({
      status: "denied",
      rule: null,
    });
    const fresh = await new ApiKeyRepository(pool).create("fresh");
    await post("/v1/tools", { name: "hris.get_leave", url: `${toolBase}/ok` }, fresh);
    const s = await session({}, fresh);
    expect((await post("/v1/agent/calls", { tool: "hris.get_leave" }, s.token)).statusCode).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it("keeps admin keys and agent tokens apart, so an agent cannot approve itself", async () => {
    const { token, id } = await held();
    for (const r of [
      await post(`/v1/calls/${id}/decision`, { approve: true, by: "hr-bot" }, token),
      await get("/v1/calls", token),
      await post("/v1/policy", { source: "", by: "x", basedOn: 0 }, token),
      await post("/v1/policy/preview", { source: "" }, token),
      await post("/v1/sessions", { agent: "a", user: "b" }, token),
      await post("/v1/tools", { name: "a", url: "http://x" }, token),
      await get("/v1/audit", token),
      await get("/v1/audit/export", token),
      await get("/v1/audit/verify", token),
      await post("/v1/agent/calls", { tool: "hris.get_leave" }, key),
      await get("/v1/calls", "apm_wrong"),
      await inject(built.app, { url: "/v1/calls" }),
    ])
      expect(r.statusCode).toBe(401);
  });

  it("hides every resource from other workspaces and other sessions", async () => {
    const { id, session: sid } = await held();
    expect((await get(`/v1/calls/${id}`, otherKey)).statusCode).toBe(404);
    expect((await post(`/v1/calls/${id}/decision`, { approve: true, by: "x" }, otherKey)).statusCode).toBe(404);
    expect((await del(`/v1/sessions/${sid}`, otherKey)).statusCode).toBe(404);
    expect((await del("/v1/tools/hris.get_leave", otherKey)).statusCode).toBe(404);
    for (const path of ["calls", "tools", "sessions"]) expect((await get(`/v1/${path}`, otherKey)).json()[path]).toEqual([]);
    expect((await get("/v1/audit", otherKey)).json().events).toEqual([]);
    expect((await get("/v1/policy", otherKey)).json().version).toBe(0);
    const sibling = await session();
    expect((await get(`/v1/agent/calls/${id}`, sibling.token)).statusCode).toBe(404);
    await approve(id);
    expect((await post(`/v1/agent/calls/${id}/execute`, {}, sibling.token)).statusCode).toBe(404);
  });

  it("runs an approved call once however many times the agent asks at once", async () => {
    const { token, id } = await held();
    await approve(id);
    const all = await Promise.all(Array.from({ length: 8 }, () => post(`/v1/agent/calls/${id}/execute`, {}, token)));
    const codes = all.map((r) => r.statusCode);
    expect(codes.filter((c) => c === 200)).toHaveLength(1);
    expect(codes.filter((c) => c === 409)).toHaveLength(7);
    expect(seen).toHaveLength(1);
  });

  it("lets one of two racing reviewers decide", async () => {
    const { token, id } = await held();
    const [a, b] = await Promise.all([approve(id), approve(id, { approve: false, by: "Ravi" })]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([200, 409]);
    const { status } = (await get(`/v1/calls/${id}`)).json();
    const run = await post(`/v1/agent/calls/${id}/execute`, {}, token);
    expect(run.statusCode).toBe(status === "approved" ? 200 : 409);
  });

  it("checks the policy again at run time: a deny published after approval wins", async () => {
    const { token, id } = await held();
    await approve(id);
    await publish("deny freeze: agent any calls any");
    const res = await post(`/v1/agent/calls/${id}/execute`, {}, token);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({ status: "denied", rule: "freeze" });
    expect(seen).toHaveLength(0);
    expect((await audit())[0]).toMatchObject({ type: "call.denied_after_approval" });
  });

  it("stops a revoked or expired session at once", async () => {
    const { token, id, session: sid } = await held();
    await approve(id);
    expect((await del(`/v1/sessions/${sid}`)).statusCode).toBe(204);
    expect((await del(`/v1/sessions/${sid}`)).statusCode).toBe(204);
    expect((await post(`/v1/agent/calls/${id}/execute`, {}, token)).statusCode).toBe(401);
    const s = await session();
    await pool.query("UPDATE sessions SET expires_at = now() WHERE id = $1", [s.id]);
    expect((await post("/v1/agent/calls", { tool: "hris.get_leave" }, s.token)).statusCode).toBe(401);
  });

  it("expires approvals nobody decided or ran, and closes calls a crash left open", async () => {
    const waiting = await held();
    const unused = await held();
    const crashed = await held();
    await approve(unused.id);
    await pool.query("UPDATE calls SET expires_at = now() - interval '1 second' WHERE id = ANY($1)", [[waiting.id, unused.id]]);
    await pool.query("UPDATE calls SET status = 'executing', started_at = now() - interval '1 hour' WHERE id = $1", [crashed.id]);
    expect((await approve(waiting.id)).json().error).toMatch(/it is expired/);
    expect((await post(`/v1/agent/calls/${unused.id}/execute`, {}, unused.token)).statusCode).toBe(409);
    await Promise.all([built.service.sweep(), built.service.sweep()]);
    const status = async (id: number) => (await get(`/v1/calls/${id}`)).json().status;
    expect([await status(waiting.id), await status(unused.id), await status(crashed.id)]).toEqual(["expired", "expired", "unknown"]);
    const closing = (await audit()).filter((e) => e.actor === "system").map((e) => e.data.call);
    expect(closing.sort()).toEqual([waiting.id, unused.id, crashed.id].sort());
    expect((await get("/v1/audit/verify")).json()).toMatchObject({ valid: true });
  });

  it("clears arguments after the retention period but keeps the record", async () => {
    const { id } = await held();
    await pool.query("UPDATE calls SET created_at = now() - interval '31 days' WHERE id = $1", [id]);
    await built.service.sweep();
    expect((await get(`/v1/calls/${id}`)).json()).toMatchObject({ args: null, argsHash: expect.stringMatching(/^[0-9a-f]{64}$/) });
  });

  it("reports a tool that refused as failed and one that went silent as unknown, and never retries either", async () => {
    const s = await session({ agent: "it-bot" });
    const refused = await post("/v1/agent/calls", { tool: "it.reject" }, s.token);
    expect(refused.statusCode).toBe(502);
    expect(refused.json()).toMatchObject({ status: "failed", error: "tool returned 422" });
    const silent = await post("/v1/agent/calls", { tool: "it.slow" }, s.token);
    expect(silent.statusCode).toBe(504);
    expect(silent.json()).toMatchObject({ status: "unknown", error: "tool timed out after 300 ms" });
    expect(seen).toHaveLength(2);
  });

  it("fails an approved call whose tool was removed, and does not know unregistered tools", async () => {
    await publish("approve a: agent any calls tmp.x");
    await post("/v1/tools", { name: "tmp.x", url: `${toolBase}/ok` });
    const s = await session();
    const { id } = (await post("/v1/agent/calls", { tool: "tmp.x" }, s.token)).json();
    await approve(id);
    expect((await del("/v1/tools/tmp.x")).statusCode).toBe(204);
    expect((await post(`/v1/agent/calls/${id}/execute`, {}, s.token)).json()).toMatchObject({
      status: "failed",
      error: "tool is no longer registered",
    });
    expect((await post("/v1/agent/calls", { tool: "tmp.x" }, s.token)).statusCode).toBe(404);
  });

  it("refuses calls when the policy engine is down, and says it is not ready", async () => {
    const s = await session();
    const down = buildApp({
      config,
      pool,
      engine: { decide: () => Promise.reject(new PolicyUnavailable("down")), ping: () => Promise.reject(new Error("down")) },
    }).app;
    expect((await post("/v1/agent/calls", { tool: "hris.get_leave" }, s.token, {}, down)).statusCode).toBe(503);
    expect((await inject(down, { url: "/readyz" })).statusCode).toBe(503);
    expect((await inject(down, { url: "/healthz" })).statusCode).toBe(200);
    expect(seen).toHaveLength(0);
  });

  it("replays a retried call without running it again or repeating the tool's answer", async () => {
    const s = await session();
    const body = { tool: "hris.get_leave", args: { employee: "E-9" } };
    const idem = { "idempotency-key": "retry-key-1" };
    const first = await post("/v1/agent/calls", body, s.token, idem);
    await expect.poll(async () => (await post("/v1/agent/calls", body, s.token, idem)).statusCode).toBe(200);
    const again = await post("/v1/agent/calls", body, s.token, idem);
    expect(again.headers["idempotent-replayed"]).toBe("true");
    expect(again.json()).toMatchObject({ id: first.json().id, status: "succeeded" });
    expect(again.json()).not.toHaveProperty("result");
    expect(seen).toHaveLength(1);
    expect((await post("/v1/agent/calls", { ...body, args: {} }, s.token, idem)).statusCode).toBe(422);
    const other = await session();
    expect((await post("/v1/agent/calls", body, other.token, idem)).headers["idempotent-replayed"]).toBeUndefined();
    const { rows } = await pool.query("SELECT response::text FROM idempotency_keys");
    expect(JSON.stringify(rows)).not.toContain("secretSalary");
  });

  it("publishes versions without letting two editors overwrite each other", async () => {
    const { version } = (await get("/v1/policy")).json();
    const edit = (source: string) => post("/v1/policy", { source, by: "Asha", basedOn: version });
    const codes = (await Promise.all([edit("allow a: agent x calls t"), edit("allow b: agent x calls t")])).map((r) => r.statusCode);
    expect(codes.sort()).toEqual([201, 409]);
    const { versions } = (await get("/v1/policy/versions?limit=2")).json();
    expect(versions.map((v: { version: number }) => v.version)).toEqual([version + 1, version]);
    const bad = await post("/v1/policy", { source: "allow a agent x", by: "Asha", basedOn: version + 1 });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/^line 1: expected ":"/);
  });

  it("previews a draft against past calls, with a model review when there is one", async () => {
    const s = await session();
    const { id } = (await post("/v1/agent/calls", { tool: "hris.get_leave", args: { employee: "E-1" } }, s.token)).json();
    const draft = { source: "approve all: agent hr-* calls any", review: true };
    const plain = (await post("/v1/policy/preview", draft)).json();
    expect(plain).toMatchObject({ review: null, reviewAvailable: false });
    expect(plain.rules[0].text).toBe("Agent hr-* needs a person's approval to call any tool.");
    expect(plain.changes).toContainEqual(expect.objectContaining({ call: id, before: "allow", after: "approve", rule: "all" }));
    const same = (await post("/v1/policy/preview", { source: POLICY })).json();
    expect(same.changes.find((c: { call: number }) => c.call === id)).toBeUndefined();

    const withLlm = (reviewPolicy: Llm["reviewPolicy"]) => buildApp({ config, pool, llm: { enabled: true, reviewPolicy } }).app;
    const review = { summary: "Everything needs a person.", concerns: [] };
    const good = withLlm(() => Promise.resolve(review));
    expect((await post("/v1/policy/preview", draft, key, {}, good)).json().review).toEqual(review);
    const broken = withLlm(() => Promise.reject(new Error("overloaded")));
    const res = await post("/v1/policy/preview", draft, key, {}, broken);
    expect([res.statusCode, res.json().review]).toEqual([200, null]);
  });

  it("stores credentials encrypted and never returns them", async () => {
    const { tools: list } = (await get("/v1/tools")).json();
    expect(list.find((t: { name: string }) => t.name === "hris.get_leave")).toMatchObject({ hasCredential: true });
    expect(JSON.stringify(list)).not.toContain("hris-token");
    const { rows } = await pool.query("SELECT credential FROM tools WHERE credential IS NOT NULL");
    expect(JSON.stringify(rows)).not.toContain("hris-token");
  });

  it("detects events edited or deleted straight in the database", async () => {
    const keys = new ApiKeyRepository(pool);
    for (const [name, sql] of [
      ["edited", "UPDATE audit_events SET actor = 'nobody'"],
      ["deleted", "DELETE FROM audit_events"],
    ] as const) {
      const victim = await keys.create(name);
      await session({}, victim);
      await session({}, victim);
      expect((await get("/v1/audit/verify", victim)).json()).toMatchObject({ valid: true, events: 2 });
      await pool.query(`${sql} WHERE seq = 2 AND api_key_id = (SELECT id FROM api_keys WHERE name = $1)`, [name]);
      expect((await get("/v1/audit/verify", victim)).json()).toMatchObject({ valid: false, brokenAtSeq: 2 });
    }
  });

  it("exports the whole log as NDJSON", async () => {
    const res = await get("/v1/audit/export");
    expect(res.headers["content-type"]).toContain("application/x-ndjson");
    const seqs = res.body
      .trim()
      .split("\n")
      .map((l: string) => (JSON.parse(l) as { seq: number }).seq);
    expect(seqs).toEqual(seqs.map((_: number, i: number) => i + 1));
  });

  it("validates input and pages lists", async () => {
    const s = await session();
    const bad: [string, object, string][] = [
      ["/v1/agent/calls", { tool: "Bad Name" }, s.token],
      ["/v1/agent/calls", { tool: "hris.get_leave", args: [] }, s.token],
      ["/v1/agent/calls", { tool: "hris.get_leave", args: { x: "a".repeat(33_000) } }, s.token],
      ["/v1/agent/calls", { tool: "hris.get_leave", args: { x: "a\u0000b" } }, s.token],
      ["/v1/sessions", { agent: "Bad Agent", user: "x" }, key],
      ["/v1/sessions", { agent: "a", user: "x", ttlMinutes: 100_000 }, key],
      ["/v1/tools", { name: "a", url: "ftp://x" }, key],
      ["/v1/tools", { name: "a", url: "http://u:p@x" }, key],
      ["/v1/calls/1/decision", { approve: "yes", by: "x" }, key],
    ];
    for (const [url, body, token] of bad) expect([url, body, (await post(url, body, token)).statusCode]).toEqual([url, body, 400]);
    expect((await post("/v1/tools", { name: "hris.get_leave", url: toolBase })).statusCode).toBe(409);
    expect((await post("/v1/agent/calls", { tool: "hris.get_leave", args: { x: "a".repeat(200_000) } }, s.token)).statusCode).toBe(413);
    expect((await get("/v1/calls?limit=101")).statusCode).toBe(400);
    expect((await get("/v1/calls?limit=2")).json().calls).toHaveLength(2);
    const newest = (await get("/v1/audit?limit=1")).json().events[0].seq;
    expect((await get(`/v1/audit?limit=1&before=${newest}`)).json().events[0].seq).toBe(newest - 1);
    for (const id of ["0", "abc", "99999999"]) expect((await get(`/v1/calls/${id}`)).statusCode).toBe(404);
    expect((await get("/nope")).statusCode).toBe(404);
  });

  it("refuses private and plain-http tool addresses unless told otherwise", async () => {
    const strict = buildApp({ config: { ...config, ALLOW_INSECURE_TOOL_URLS: false }, pool }).app;
    for (const url of [toolBase, "https://127.0.0.1/x", "https://169.254.169.254/latest", "https://localhost/x"])
      expect((await post("/v1/tools", { name: "ssrf.x", url }, key, {}, strict)).statusCode).toBe(400);
    const s = await session();
    expect((await post("/v1/agent/calls", { tool: "hris.get_leave" }, s.token, {}, strict)).json()).toMatchObject({ status: "failed" });
    expect(seen).toHaveLength(0);
  });

  it("limits calls per session, and drains on shutdown", async () => {
    const limited = buildApp({ config: { ...config, CALL_RATE_LIMIT_PER_MINUTE: 2 }, pool, isShuttingDown: () => true }).app;
    const [a, b] = [await session(), await session()];
    const call = async (token: string) => (await post("/v1/agent/calls", { tool: "hris.get_leave" }, token, {}, limited)).statusCode;
    expect([await call(a.token), await call(a.token), await call(a.token), await call(b.token)]).toEqual([200, 200, 429, 200]);
    expect((await inject(limited, { url: "/readyz" })).statusCode).toBe(503);
  });

  it("hides 5xx details, echoes request ids and serves metrics", async () => {
    const broken = new pg.Pool({ connectionString: "postgres://nobody:secret@127.0.0.1:1/none" });
    const app = buildApp({ config, pool: broken, metrics: createMetrics() }).app;
    const res = await inject(app, { url: "/v1/calls", headers: { ...headers(key), "x-request-id": "req-1" } });
    expect([res.statusCode, res.json(), res.headers["x-request-id"]]).toEqual([500, { error: "Internal Server Error" }, "req-1"]);
    expect((await inject(app, { url: "/readyz" })).statusCode).toBe(503);
    await broken.end();
    await held();
    const text = (await inject(built.app, { url: "/metrics" })).body;
    for (const m of [
      "policy_decisions_total",
      "tool_executions_total",
      "approvals_pending",
      'dependency_up{dependency="opa"} 1',
      "http_request_duration_seconds_bucket",
    ])
      expect(text).toContain(m);
  });
});
