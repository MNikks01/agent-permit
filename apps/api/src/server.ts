import { setTimeout as sleep } from "node:timers/promises";
import pino from "pino";
import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { captureError, initErrorTracking } from "./lib/errors.js";
import { applyServerTimeouts, closeServer, installShutdown } from "./lib/lifecycle.js";
import { createMetrics } from "./lib/metrics.js";
import { migrate } from "./lib/migrate.js";
import { createPool } from "./lib/pool.js";
import { ClaudeLlm, noLlm } from "./modules/llm/claude.js";

const config = loadConfig();
const log = pino({ level: config.LOG_LEVEL });
initErrorTracking({ dsn: config.SENTRY_DSN, environment: config.APP_ENV, release: config.GIT_SHA });
const pool = createPool(config, log, "agent-permit-api");
await migrate(pool);

const metrics = createMetrics();
const llm = config.ANTHROPIC_API_KEY ? new ClaudeLlm(config.ANTHROPIC_API_KEY, config.LLM_MODEL, config.LLM_TIMEOUT_MS) : noLlm;
let isShuttingDown = () => false;
const { app, service } = buildApp({ config, pool, metrics, llm, isShuttingDown: () => isShuttingDown() });
const server = app.listen(config.PORT, config.HOST, (err) => {
  // Express 5 hands a failed listen to this callback instead of throwing.
  if (err) throw err;
  log.info({ port: config.PORT, env: config.APP_ENV }, "listening");
});
applyServerTimeouts(server);

const stopSweeping = new AbortController();
const sweeping = (async () => {
  while (!stopSweeping.signal.aborted) {
    await service.sweep().catch((err: unknown) => {
      log.error({ err }, "sweep failed");
      captureError(err);
    });
    await sleep(config.SWEEP_INTERVAL_MS, undefined, { signal: stopSweeping.signal }).catch(() => {});
  }
})();

({ isShuttingDown } = installShutdown(log, config.SHUTDOWN_TIMEOUT_MS, [
  // Readiness now fails; give the load balancer a moment to stop routing here before closing.
  () => sleep(Math.min(2_000, config.SHUTDOWN_TIMEOUT_MS / 4)),
  () => {
    stopSweeping.abort();
    return sweeping;
  },
  // Waits for tool calls in flight, which TOOL_TIMEOUT_MS bounds.
  () => closeServer(server),
  () => pool.end(),
]));
