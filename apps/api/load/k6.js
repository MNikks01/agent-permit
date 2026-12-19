// k6 run -e BASE_URL=http://localhost:3000 -e API_KEY=apm_... -e TOOLS_URL=http://localhost:4000 apps/api/load/k6.js
// Agents making allowed, held and denied calls, and reviewers reading the queue and the audit log. Use a fresh key.
import http from "k6/http";
import { check, sleep } from "k6";

const BASE = __ENV.BASE_URL || "http://localhost:3000";
const TOOLS = __ENV.TOOLS_URL || "http://localhost:4000";
const params = (token) => ({
  headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  // Held and denied calls answer 202 and 403 by design.
  responseCallback: http.expectedStatuses(200, 201, 202, 403),
});
const ADMIN = params(__ENV.API_KEY);

export const options = {
  scenarios: {
    agents: { executor: "constant-arrival-rate", exec: "agent", rate: 100, timeUnit: "1s", duration: "40s", preAllocatedVUs: 100 },
    reviewers: {
      executor: "ramping-vus",
      exec: "review",
      stages: [
        { duration: "10s", target: 25 },
        { duration: "30s", target: 25 },
        { duration: "5s", target: 0 },
      ],
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    checks: ["rate>0.99"],
    "http_req_duration{scenario:agents}": ["p(95)<300"],
    "http_req_duration{scenario:reviewers}": ["p(95)<300"],
  },
};

const post = (path, body, p) => http.post(`${BASE}${path}`, JSON.stringify(body), p);

export function setup() {
  for (const name of ["hris.get_leave_balance", "hris.update_salary"]) post("/v1/tools", { name, url: `${TOOLS}/${name}` }, ADMIN);
  // 50 filler rules, so decisions are timed against a realistic policy.
  const filler = Array.from({ length: 50 }, (_, i) => `allow team-${i}: agent team${i}-* for role lead calls app${i}.* if args.n < ${i}`);
  const source = [
    ...filler,
    "allow read: agent hr-* calls hris.get_*",
    "approve salary: agent hr-* for role hr-manager calls hris.update_salary",
    "deny big: agent any calls hris.update_salary if args.amount > 500000",
  ].join("\n");
  check(post("/v1/policy", { source, by: "k6", basedOn: 0 }, ADMIN), { "policy 201": (r) => r.status === 201 });
  const session = { agent: "hr-bot", user: "k6@example.com", roles: ["hr-manager"] };
  return { tokens: Array.from({ length: 20 }, () => post("/v1/sessions", session, ADMIN).json("token")) };
}

// Eight in ten calls are allowed and reach the tool; one is held for approval and one denied.
export function agent({ tokens }) {
  const p = params(tokens[Math.floor(Math.random() * tokens.length)]);
  const dice = Math.random();
  const [tool, args, status] =
    dice < 0.8
      ? ["hris.get_leave_balance", { employee: "E-1" }, 200]
      : ["hris.update_salary", { employee: "E-1", amount: dice < 0.9 ? 90000 : 900000 }, dice < 0.9 ? 202 : 403];
  check(post("/v1/agent/calls", { tool, args }, p), { "decided as expected": (r) => r.status === status });
}

export function review() {
  const res = http.batch(
    ["/v1/calls?status=pending_approval&limit=50", "/v1/calls?limit=50", "/v1/audit?limit=50", "/v1/policy"].map((path) => [
      "GET",
      `${BASE}${path}`,
      null,
      ADMIN,
    ]),
  );
  for (const r of res) check(r, { "read 200": (x) => x.status === 200 });
  sleep(0.5); // think time
}
