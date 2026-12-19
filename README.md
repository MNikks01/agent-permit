# Agent Permit

A permission layer between AI agents and the tools they use. An agent asks Agent Permit to make each tool call. A policy decides who may call what, with which arguments and when: the call runs, waits for a person, or is refused. The proxy holds the tool credentials, and every decision lands in a tamper-evident audit log.

![agent-permit demo](docs/demo.gif)

## Features

- **Policy language:** one readable rule per line, with agent, role, tool, argument and time conditions.

  ```
  allow read-hr: agent hr-* for role hr-manager calls hris.get_*
  approve salary-change: agent hr-* for role hr-manager calls hris.update_salary if args.amount <= 200000
  deny night-it: agent * calls it.* during mon-fri 00:00-08:00 Asia/Kolkata
  ```

  Deny beats approve, and approve beats allow. A call that no rule covers is denied. A missing or wrongly typed argument never helps the agent. Rules are parsed into data, and Open Policy Agent evaluates them with one fixed Rego policy.

- **Tool-call proxy:** agents call tools by name and never see a URL or a credential. Calls are never retried. If the tool times out after the request was sent, the call ends as `unknown`, not `failed`, because it may have taken effect.
- **Approvals:** a held call shows its exact arguments to a reviewer. Approval covers those arguments only, runs once and expires. The policy is checked again when the call runs, so a tightened policy or a revoked session still stops it.
- **Separate identities:** a backend starts a session that fixes the agent, the user and the roles. Agent tokens (`aps_`) and admin keys (`apm_`) open different routes, so an agent cannot approve its own call or change its role.
- **Policy preview:** shows which recent calls a draft would have decided differently, before it is published. Every version is kept, and publishing over a newer version is refused.
- **Audit log:** each entry's hash covers the entry before it. It can be verified and exported as JSONL. It stores a keyed hash of the arguments, not the arguments.
- **Policy review (optional):** with `ANTHROPIC_API_KEY`, Claude comments on a draft in plain English. It never takes part in a decision. Without a key, the fixed rule descriptions still show.

| Endpoint                                                           | Auth          | Purpose                                                                            |
| ------------------------------------------------------------------ | ------------- | ---------------------------------------------------------------------------------- |
| `POST /v1/agent/calls` (`Idempotency-Key` supported)               | Session token | Ask to call a tool: 200 ran, 202 held, 403 denied, 502 failed, 504 outcome unknown |
| `GET /v1/agent/calls/:id`                                          | Session token | A call's status (agents poll this while held)                                      |
| `POST /v1/agent/calls/:id/execute`                                 | Session token | Run an approved call, once                                                         |
| `GET /v1/calls`, `GET /v1/calls/:id`                               | Admin key     | Calls and the approval queue                                                       |
| `POST /v1/calls/:id/decision`                                      | Admin key     | Approve or reject a held call                                                      |
| `GET /v1/policy`, `POST /v1/policy`, `GET /v1/policy/versions`     | Admin key     | The live policy, publish a version, history                                        |
| `POST /v1/policy/preview`                                          | Admin key     | Check a draft and replay recent calls against it                                   |
| `POST /v1/tools`, `GET /v1/tools`, `DELETE /v1/tools/:name`        | Admin key     | Register tools and their credentials (credentials are never returned)              |
| `POST /v1/sessions`, `GET /v1/sessions`, `DELETE /v1/sessions/:id` | Admin key     | Start, list and revoke agent sessions (`Idempotency-Key` supported on create)      |
| `GET /v1/audit`, `/v1/audit/export`, `/v1/audit/verify`            | Admin key     | Read, export and verify the audit log                                              |
| `GET /healthz`, `/readyz`, `/metrics`                              | no            | Liveness, readiness (Postgres and OPA; fails while draining), Prometheus           |

Each admin key is a workspace and sees only its own data. Another workspace's records return 404.

**Frontend:** built, because reviewing a held call and editing the policy are the product. `/` is the approval queue and recent calls, `/calls/:id` approves or rejects, `/policy` edits, previews and publishes, `/audit` verifies and exports, and `/access` lists sessions and tools. The Next.js app calls the API server-side with one admin key, which never reaches the browser. It has no login of its own: deploy it behind SSO or a VPN.

## Run

```bash
cp .env.example .env                          # set POSTGRES_PASSWORD and SECRET_KEY (openssl rand -base64 32)
docker compose up -d --build --wait           # postgres, opa, api on :3000, web on :3001
docker compose exec api node dist/keys.js web # prints an admin key once: put it in .env as WEB_API_KEY
docker compose up -d --wait web
```

To try it with the bundled mock tools, set `ALLOW_INSECURE_TOOL_URLS=true` in `.env` and run `docker compose --profile dev up -d --wait`. Then:

```bash
A=(-H "authorization: Bearer apm_..." -H "content-type: application/json")
curl "${A[@]}" localhost:3000/v1/tools -d '{"name":"hris.update_salary","url":"http://mock-tools:4000/hris.update_salary"}'
curl "${A[@]}" localhost:3000/v1/policy -d '{"source":"approve salary: agent hr-* for role hr-manager calls hris.update_salary","by":"Dana","basedOn":0}'
curl "${A[@]}" localhost:3000/v1/sessions -d '{"agent":"hr-bot","user":"priya@example.com","roles":["hr-manager"]}'

S=(-H "authorization: Bearer aps_..." -H "content-type: application/json")
curl "${S[@]}" localhost:3000/v1/agent/calls -d '{"tool":"hris.update_salary","args":{"employee":"E-104","amount":180000}}'  # 202, held
# Approve it at http://localhost:3001, then:
curl "${S[@]}" -X POST localhost:3000/v1/agent/calls/1/execute
```

Development needs Node 24, pnpm 12 and Docker:

```bash
pnpm install && pnpm lint && pnpm typecheck && pnpm build
docker run -d -p 8181:8181 -v "$PWD/ops/opa:/policy:ro" openpolicyagent/opa:1.23.3-static run --server --addr=:8181 --authorization=basic /policy
DATABASE_URL=postgres://postgres:postgres@localhost:5432/postgres OPA_URL=http://localhost:8181 pnpm test  # integration tests skip without them
scripts/smoke.sh http://localhost:3000 apm_... http://mock-tools:4000   # use a fresh key: it publishes its own policy
cd apps/web && E2E_API_KEY=<the web key> pnpm e2e                       # Playwright against the running stack
```

## Tech

```
apps/api/   Express 5: TypeScript (ESM, strict), Postgres 17 via pg, zod, pino, prom-client, Sentry, Anthropic SDK
  src/modules/policy/    dsl.ts (parser and rule descriptions), opa.ts (client), versions, preview
  src/modules/calls/     the proxy: decide, hold, approve, execute, expire
  src/modules/tools/     registry, encrypted credentials, SSRF-guarded requests
  src/modules/sessions/, audit/, auth/, health/, llm/
apps/web/   Next.js 16 (App Router, React 19, Tailwind 4), server-rendered; writes via server actions
ops/opa/    permit.rego (the decision) and authz.rego (limits OPA's own API)
ops/prometheus/  scrape config, p95/p99 recording rules, alerts
scripts/    smoke.sh, backup.sh, restore.sh, backup-restore-test.sh
```

**Type safety:** TypeScript strict with `noUncheckedIndexedAccess`, and typescript-eslint's type-checked rules. Every SQL query has a typed row. zod validates env, requests, OPA's answers, and every API response the web app reads.

**Operations:**

- **Fails closed:** if OPA is down or slow (`OPA_TIMEOUT_MS`, 2 s), calls get 503 and nothing runs.
- **Timeouts:** tools 10 s, SQL statements 10 s, Claude 30 s.
- **Database pool:** `DB_POOL_MAX` is 10 per replica. Keep replicas × 10 below Postgres `max_connections` (100 by default, so up to 9 replicas).
- **Retention:** call arguments are cleared after `ARGS_RETENTION_DAYS` (30). Tool results are never stored, so a replayed idempotent response omits them.
- **Shutdown:** SIGTERM fails readiness, drains requests and the sweep loop, then closes the pool under `SHUTDOWN_TIMEOUT_MS`. `docker compose stop` exits 0 for both apps.
- **What to watch:** `ops/prometheus/alerts.yml` covers the API or OPA down, 5xx rate, p99 latency, readiness, slow decisions, a spike in denials, tool failures, an approval backlog, ignored approvals and a stalled sweep. `docker compose --profile monitoring up` starts Prometheus on :9090. Errors go to Sentry when `SENTRY_DSN` is set.
- **Rollback:** images are tagged with the git SHA, so a rollback redeploys the previous tag. Migrations only add (expand, then contract in a later release), so the previous image still runs.
- **Backups:** `backup.sh` and `restore.sh` use `pg_dump` and `pg_restore`. `backup-restore-test.sh` restores into a scratch database and compares row counts. Keep `SECRET_KEY` separately: without it, stored tool credentials cannot be read.

**Security:** admin keys and session tokens are random, stored as SHA-256 hashes and shown once. Tool credentials are encrypted with AES-256-GCM. Tool URLs must be HTTPS, and private, loopback, link-local and metadata addresses are blocked when a tool is registered and again when it connects. Redirects are not followed. Rate limits apply per IP, per agent session and per admin key. CORS allows only `CORS_ORIGINS` (none by default). Credential headers are redacted from logs, and clients never see 5xx details. Containers run as non-root, read-only, with all capabilities dropped. `.trivyignore` lists one busybox finding that had no published fix, with an expiry date.

**Measured** (API on the host, Postgres and OPA in Docker, MacBook, k6 for 45 s, over 50 policy rules): 100 agent calls per second alongside 25 reviewers. That is 11,540 requests at about 253 req/s with 0 failures. p95 was 33.9 ms for agent calls, including the mock tool, and 8.3 ms for reviewers. OPA decisions averaged 1.7 ms. The audit chain was intact afterwards.

## Tradeoffs

- **No SSO:** a reviewer's name is free text, so nothing stops the person an agent acts for from approving its call. Reviewer identity comes next.
- **Approvals are polled:** there is no webhook or Slack message when a call is held or decided.
- **No MCP adapter:** agents use the HTTP API. Tools are registered and sessions started by API only.
- **Time windows apply at run time:** a call approved inside a window is denied if it runs after the window closes.
- **Bearer credentials only:** no OAuth to tools, and no rotation of `SECRET_KEY`.
- **One audit chain per workspace:** each entry locks the chain's head, so one workspace's writes are serialized.
- **The chain shows edits, not a full rewrite:** someone with database write access could rebuild it. Export it, or store the head hash elsewhere, to catch that.
- **Not run live:** the Claude review was tested only against a stub (no `ANTHROPIC_API_KEY` here).
