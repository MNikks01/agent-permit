import { createServer, type Server } from "node:http";
import { pathToFileURL } from "node:url";

/** Stand-in HRIS and IT tools for the demo, smoke, e2e and load tests. POST /<tool name>; all data is made up. */
const TOOLS: Record<string, (args: Record<string, unknown>) => unknown> = {
  "hris.get_leave_balance": (a) => ({ employee: a.employee ?? "E-1042", casual: 4, earned: 11 }),
  "hris.update_salary": (a) => ({ employee: a.employee, newMonthlySalary: a.amount, effective: "next payroll" }),
  "it.grant_access": (a) => ({ user: a.user, system: a.system, granted: true }),
  "it.reset_password": (a) => ({ user: a.user, resetLinkSent: true }),
};

export function mockTools(delayMs = 20, credential?: string): Server {
  return createServer((req, res) => {
    const reply = (status: number, body: unknown) => {
      if (!res.writableEnded) res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
    };
    if (req.method === "GET" && req.url === "/healthz") return reply(200, { status: "ok" });
    const tool = TOOLS[(req.url ?? "").slice(1)];
    if (req.method !== "POST" || !tool) return reply(404, { error: "no such tool" });
    if (credential && req.headers.authorization !== `Bearer ${credential}`) return reply(401, { error: "bad credential" });
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => {
      body += c;
      if (body.length > 1_000_000) req.destroy();
    });
    req.on("end", () => {
      try {
        const { args } = JSON.parse(body) as { args: Record<string, unknown> };
        setTimeout(() => reply(200, tool(args)), delayMs);
      } catch {
        reply(400, { error: "bad request" });
      }
    });
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const server = mockTools();
  server.listen(4000, "0.0.0.0");
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => server.close(() => process.exit(0)));
}
