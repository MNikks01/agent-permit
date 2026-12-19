import { z } from "zod";

const ConfigSchema = z.object({
  DATABASE_URL: z.string().url(),
  HOST: z.string().default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(600),
  TRUST_PROXY: z.stringbool().default(false),
  /** Per agent session. A runaway agent is the likely abuser, so it is capped before its tools are. */
  CALL_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(120),
  /** Per admin key: publishing, registering, starting sessions and deciding approvals. */
  ADMIN_WRITE_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(120),
  OPA_URL: z.url(),
  /** A call that cannot get a decision in time is refused, never let through. */
  OPA_TIMEOUT_MS: z.coerce.number().int().min(50).default(2_000),
  /** 32 random bytes in base64 (openssl rand -base64 32). Encrypts tool credentials and keys the argument hashes. */
  SECRET_KEY: z.base64().refine((v) => Buffer.from(v, "base64").length === 32, "must be 32 bytes in base64 (openssl rand -base64 32)"),
  TOOL_TIMEOUT_MS: z.coerce.number().int().min(100).max(60_000).default(10_000),
  /** Dev and CI only: lets tools use http and private hosts, such as the bundled mock tools. */
  ALLOW_INSECURE_TOOL_URLS: z.stringbool().default(false),
  /** How long a person has to decide, and then how long the agent has to run what was approved. */
  APPROVAL_TTL_MINUTES: z.coerce.number().int().min(1).max(1440).default(60),
  /** Call arguments are cleared after this; the audit log keeps only their hash. */
  ARGS_RETENTION_DAYS: z.coerce.number().int().min(2).default(30),
  SWEEP_INTERVAL_MS: z.coerce.number().int().min(100).default(15_000),
  /** Optional: with a key, Claude reviews draft policies in plain English; without one only the fixed sentences show. */
  ANTHROPIC_API_KEY: z.string().optional(),
  LLM_MODEL: z.string().default("claude-opus-5-5"),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1000).default(30_000),
  DB_POOL_MAX: z.coerce.number().int().min(1).max(100).default(10),
  /** Server-side cap per SQL statement; a runaway query fails instead of holding a connection. */
  DB_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(100).default(10_000),
  /** Hard deadline for graceful shutdown before the process exits non-zero. */
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().min(1000).default(18_000),
  /** Comma-separated browser origins allowed by CORS; unset means no cross-origin access. */
  CORS_ORIGINS: z
    .string()
    .default("")
    .transform((s) =>
      s
        .split(",")
        .map((o) => o.trim())
        .filter(Boolean),
    )
    .pipe(z.array(z.url())),
  /** Error tracking is off unless a Sentry DSN is set. */
  SENTRY_DSN: z.url().optional(),
  APP_ENV: z.enum(["development", "staging", "production"]).default("development"),
  /** Release identifier for error tracking; CI sets it to the git SHA. */
  GIT_SHA: z.string().max(64).optional(),
});

export type Config = z.infer<typeof ConfigSchema>;

// Compose passes unset optional variables as "", which must mean "not configured".
const present = (env: NodeJS.ProcessEnv) => Object.fromEntries(Object.entries(env).filter(([, v]) => v !== ""));

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(present(env));
  if (!parsed.success) throw new Error(`Invalid configuration: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}
