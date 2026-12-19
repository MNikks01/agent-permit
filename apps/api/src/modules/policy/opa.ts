import { z } from "zod";
import type { Metrics } from "../../lib/metrics.js";
import { Rule } from "./dsl.js";

export interface PolicyInput {
  agent: string;
  roles: string[];
  tool: string;
  args: Record<string, unknown>;
  /** Epoch milliseconds. */
  at: number;
}

const Decision = z.object({ effect: Rule.shape.effect, rule: z.string().nullable() });
export type Decision = z.infer<typeof Decision>;
const Reply = z.object({ result: z.array(Decision) });

/** No decision could be made. Callers must refuse the call. */
export class PolicyUnavailable extends Error {}

export interface PolicyEngine {
  decide(rules: Rule[], calls: PolicyInput[]): Promise<Decision[]>;
  ping(): Promise<void>;
}

/** Asks OPA to evaluate ops/opa/permit.rego. */
export class OpaEngine implements PolicyEngine {
  constructor(
    private readonly url: string,
    private readonly timeoutMs: number,
    private readonly metrics: Pick<Metrics, "track">,
  ) {}

  async decide(rules: Rule[], calls: PolicyInput[]): Promise<Decision[]> {
    const body = JSON.stringify({ input: { rules, calls } });
    const ask = () =>
      this.metrics.track("opa", async () => {
        const res = await fetch(new URL("/v1/data/permit/decisions", this.url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) throw new Error(`OPA returned ${res.status}`);
        const { result } = Reply.parse(await res.json());
        if (result.length !== calls.length) throw new Error(`OPA returned ${result.length} decisions for ${calls.length} calls`);
        return result;
      });
    try {
      // Evaluation has no side effects, so one retry covers an OPA restart.
      return await ask().catch(ask);
    } catch (err) {
      throw new PolicyUnavailable("Policy engine unavailable", { cause: err });
    }
  }

  async ping(): Promise<void> {
    const res = await fetch(new URL("/health", this.url), { signal: AbortSignal.timeout(this.timeoutMs) });
    if (!res.ok) throw new Error(`OPA health returned ${res.status}`);
  }
}
