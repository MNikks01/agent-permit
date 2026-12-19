import { z } from "zod";

const Env = z.object({
  API_URL: z.string().url().default("http://localhost:3000"),
  /** The workspace's admin key. Read only on the server: pages and server actions call the API, the browser never does. */
  WEB_API_KEY: z.string().min(1).optional(),
});
const env = () => Env.parse({ API_URL: process.env.API_URL || undefined, WEB_API_KEY: process.env.WEB_API_KEY || undefined });

export const Id = z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER);

const Effect = z.enum(["allow", "approve", "deny"]);
export const CallStatus = z.enum([
  "denied",
  "pending_approval",
  "approved",
  "rejected",
  "expired",
  "executing",
  "succeeded",
  "failed",
  "unknown",
]);
export type CallStatus = z.infer<typeof CallStatus>;

export const CallSchema = z.object({
  id: z.number(),
  session: z.number(),
  agent: z.string(),
  user: z.string(),
  roles: z.array(z.string()),
  tool: z.string(),
  args: z.record(z.string(), z.unknown()).nullable(),
  argsHash: z.string(),
  effect: Effect,
  rule: z.string().nullable(),
  policyVersion: z.number(),
  status: CallStatus,
  decidedBy: z.string().nullable(),
  decisionReason: z.string().nullable(),
  expiresAt: z.string().nullable(),
  finishedAt: z.string().nullable(),
  upstreamStatus: z.number().nullable(),
  error: z.string().nullable(),
  createdAt: z.string(),
});
export type Call = z.infer<typeof CallSchema>;
export const CallListSchema = z.object({ calls: z.array(CallSchema) });

const RuleText = z.object({ id: z.string(), effect: Effect, text: z.string() });
export const PolicySchema = z.object({
  version: z.number(),
  source: z.string(),
  rules: z.array(RuleText),
  createdBy: z.string().nullable(),
  createdAt: z.string().nullable(),
});
export const PolicyVersionsSchema = z.object({
  versions: z.array(z.object({ version: z.number(), source: z.string(), createdBy: z.string(), createdAt: z.string() })),
});
export const PreviewSchema = z.object({
  rules: z.array(RuleText),
  comparedCalls: z.number(),
  changes: z.array(
    z.object({
      call: z.number(),
      agent: z.string(),
      user: z.string(),
      tool: z.string(),
      before: Effect,
      after: Effect,
      rule: z.string().nullable(),
    }),
  ),
  review: z.object({ summary: z.string(), concerns: z.array(z.string()) }).nullable(),
  reviewAvailable: z.boolean(),
});
export type Preview = z.infer<typeof PreviewSchema>;

export const AuditSchema = z.object({
  events: z.array(
    z.object({
      seq: z.number(),
      type: z.string(),
      actor: z.string(),
      data: z.record(z.string(), z.unknown()),
      createdAt: z.string(),
      hash: z.string(),
    }),
  ),
});
export const VerifySchema = z.discriminatedUnion("valid", [
  z.object({ valid: z.literal(true), events: z.number(), headHash: z.string() }),
  z.object({ valid: z.literal(false), events: z.number(), brokenAtSeq: z.number(), reason: z.string() }),
]);
export const ToolListSchema = z.object({
  tools: z.array(z.object({ id: z.number(), name: z.string(), description: z.string(), url: z.string(), hasCredential: z.boolean() })),
});
export const SessionListSchema = z.object({
  sessions: z.array(
    z.object({
      id: z.number(),
      agent: z.string(),
      user: z.string(),
      roles: z.array(z.string()),
      createdAt: z.string(),
      expiresAt: z.string(),
      revokedAt: z.string().nullable(),
    }),
  ),
});

const ErrorBody = z.object({
  error: z.string(),
  issues: z.object({ formErrors: z.array(z.string()), fieldErrors: z.record(z.string(), z.array(z.string())) }).optional(),
});

export class NotConfigured extends Error {}
export const configured = () => Boolean(env().WEB_API_KEY);

async function call(path: string, init: RequestInit, fetchImpl: typeof fetch): Promise<Response> {
  const { API_URL, WEB_API_KEY } = env();
  if (!WEB_API_KEY) throw new NotConfigured("WEB_API_KEY is not set");
  return fetchImpl(new URL(path, API_URL), {
    ...init,
    cache: "no-store",
    signal: AbortSignal.timeout(5_000),
    headers: { authorization: `Bearer ${WEB_API_KEY}`, "content-type": "application/json", ...init.headers },
  });
}

/** Server-side GET validated against the contract above, so API drift fails here, not as a broken page. Null on 404. */
export async function apiGet<T>(path: string, schema: z.ZodType<T>, fetchImpl: typeof fetch = fetch): Promise<T | null> {
  const res = await call(path, {}, fetchImpl);
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`API ${res.status} for ${path}`);
  return schema.parse(await res.json());
}

/** The raw response, for passing the audit export through. */
export async function apiRaw(path: string, fetchImpl: typeof fetch = fetch): Promise<Response> {
  return call(path, {}, fetchImpl);
}

/** Server-side POST for server actions. A 4xx comes back as its message so the form can show it; 5xx throws. */
export async function apiPost(
  path: string,
  body: unknown,
  fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  return send("POST", path, body, fetchImpl);
}

export function apiDelete(path: string, fetchImpl: typeof fetch = fetch) {
  return send("DELETE", path, undefined, fetchImpl);
}

async function send(
  method: "POST" | "DELETE",
  path: string,
  body: unknown,
  fetchImpl: typeof fetch,
): Promise<{ ok: true; data: unknown } | { ok: false; error: string }> {
  const res = await call(path, { method, body: body === undefined ? undefined : JSON.stringify(body) }, fetchImpl);
  if (res.ok) return { ok: true, data: res.status === 204 ? null : await res.json() };
  if (res.status >= 500) throw new Error(`API ${res.status} for ${path}`);
  const parsed = ErrorBody.safeParse(await res.json().catch(() => null));
  if (!parsed.success) return { ok: false, error: `Request failed (${res.status})` };
  // A validation 400 names the fields at fault, e.g. "mobile: Invalid".
  const { error, issues } = parsed.data;
  const details = [...(issues?.formErrors ?? []), ...Object.entries(issues?.fieldErrors ?? {}).map(([f, ms]) => `${f}: ${ms.join(", ")}`)];
  return { ok: false, error: details.length ? details.join("; ") : error };
}
