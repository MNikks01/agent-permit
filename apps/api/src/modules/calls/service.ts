import type pg from "pg";
import type { Metrics } from "../../lib/metrics.js";
import type { SecretBox } from "../../lib/secrets.js";
import { transaction } from "../../lib/tx.js";
import type { AuditRepository } from "../audit/repository.js";
import type { Decision, PolicyEngine } from "../policy/opa.js";
import type { PolicyRepository } from "../policy/repository.js";
import type { Session } from "../sessions/repository.js";
import { postTool, ToolError } from "../tools/endpoint.js";
import type { ToolRepository } from "../tools/repository.js";
import type { Call, CallRepository } from "./repository.js";

export interface CallServiceDeps {
  pool: pg.Pool;
  calls: CallRepository;
  tools: ToolRepository;
  policies: PolicyRepository;
  audit: AuditRepository;
  engine: PolicyEngine;
  secrets: SecretBox;
  metrics: Metrics;
  toolTimeoutMs: number;
  allowInsecureUrls: boolean;
  approvalTtlMinutes: number;
  argsRetentionDays: number;
}

/** A finished call with what the tool returned. The result goes to the agent only; it is never stored. */
export type Outcome = { call: Call; result?: unknown };

const agentName = (s: { agent: string; user: string }) => `agent:${s.agent} for ${s.user}`;

/** The proxy: decide by policy, hold for a person if needed, run the tool, and record every step. */
export class CallService {
  constructor(private readonly d: CallServiceDeps) {}

  /** Undefined when no such tool is registered. */
  async request(s: Session, tool: string, args: Record<string, unknown>): Promise<Outcome | undefined> {
    if (!(await this.d.tools.exists(s.workspace, tool))) return undefined;
    const { effect, rule, policyVersion } = await this.evaluate(s, tool, args);
    const status = effect === "allow" ? "executing" : effect === "approve" ? "pending_approval" : "denied";
    const call = await transaction(this.d.pool, async (tx) => {
      const call = await this.d.calls.insert(tx, s, {
        tool,
        args,
        argsHash: this.d.secrets.hashArgs(args),
        effect,
        rule,
        policyVersion,
        status,
        approvalTtlMinutes: this.d.approvalTtlMinutes,
      });
      await this.record(tx, s.workspace, "call.decided", agentName(s), call, {
        tool,
        roles: s.roles,
        effect,
        rule,
        policyVersion,
        argsHash: call.argsHash,
      });
      return call;
    });
    this.d.metrics.decisions.inc({ effect });
    return status === "executing" ? this.run(s, call, args) : { call };
  }

  /**
   * Runs a call a person approved, with the arguments they saw: the agent sends none. The policy is checked again
   * first, so a deny published after the approval wins. Undefined when there is nothing to run.
   */
  async execute(s: Session, id: number): Promise<Outcome | undefined> {
    const call = await this.d.calls.get(s.workspace, id);
    if (!call || call.session !== s.id || call.status !== "approved" || !call.args) return undefined;
    const now = await this.evaluate(s, call.tool, call.args);
    if (now.effect === "deny") {
      const denied = await transaction(this.d.pool, async (tx) => {
        const denied = await this.d.calls.denyApproved(tx, s, id, now.rule, now.policyVersion);
        if (denied)
          await this.record(tx, s.workspace, "call.denied_after_approval", agentName(s), denied, {
            rule: now.rule,
            policyVersion: now.policyVersion,
          });
        return denied;
      });
      if (denied) this.d.metrics.decisions.inc({ effect: "deny" });
      return denied && { call: denied };
    }
    const claimed = await transaction(this.d.pool, async (tx) => {
      const claimed = await this.d.calls.claim(tx, s, id);
      if (claimed) await this.record(tx, s.workspace, "call.started", agentName(s), claimed, { approvedBy: claimed.decidedBy });
      return claimed;
    });
    return claimed && this.run(s, claimed, call.args);
  }

  /** Undefined when the call is not waiting any more (decided, expired) or does not exist. */
  async decide(workspace: number, id: number, d: { approve: boolean; by: string; reason: string }): Promise<Call | undefined> {
    const status = d.approve ? "approved" : "rejected";
    const decided = await transaction(this.d.pool, async (tx) => {
      const decided = await this.d.calls.decide(tx, workspace, id, {
        status,
        by: d.by,
        reason: d.reason,
        ttlMinutes: this.d.approvalTtlMinutes,
      });
      if (decided)
        await this.record(tx, workspace, `approval.${status}`, d.by, decided.call, { reason: d.reason, argsHash: decided.call.argsHash });
      return decided;
    });
    if (decided) this.d.metrics.approvals.inc({ decision: status });
    return decided?.call;
  }

  /** Housekeeping, safe to run on every replica: expire approvals, close calls a crash left open, clear old arguments. */
  async sweep(): Promise<void> {
    const batch = 100;
    const expired = await this.close("approval.expired", (tx) => this.d.calls.expire(tx, batch));
    this.d.metrics.approvals.inc({ decision: "expired" }, expired);
    const abandoned = await this.close("call.finished", (tx) => this.d.calls.abandon(tx, this.d.toolTimeoutMs + 60_000, batch));
    this.d.metrics.executions.inc({ outcome: "unknown" }, abandoned);
    await this.d.calls.clearOldArgs(this.d.argsRetentionDays, 1_000);
    await this.d.pool.query("DELETE FROM idempotency_keys WHERE created_at < now() - interval '24 hours'");
    this.d.metrics.lastSweep.setToCurrentTime();
  }

  private async close(type: string, take: (tx: pg.PoolClient) => Promise<{ workspace: number; call: Call }[]>): Promise<number> {
    return transaction(this.d.pool, async (tx) => {
      const taken = await take(tx);
      // Workspace order, so two replicas lock audit heads in the same order and cannot deadlock.
      for (const { workspace, call } of taken.sort((a, b) => a.workspace - b.workspace))
        await this.record(tx, workspace, type, "system", call, { status: call.status });
      return taken.length;
    });
  }

  private async evaluate(s: Session, tool: string, args: Record<string, unknown>): Promise<Decision & { policyVersion: number }> {
    const policy = await this.d.policies.current(s.workspace);
    if (!policy) return { effect: "deny", rule: null, policyVersion: 0 };
    const [decision] = await this.d.engine.decide(policy.rules, [{ agent: s.agent, roles: s.roles, tool, args, at: Date.now() }]);
    return { ...decision!, policyVersion: policy.version };
  }

  private async run(s: Session, call: Call, args: Record<string, unknown>): Promise<Outcome> {
    const stop = this.d.metrics.toolDuration.startTimer();
    let status: "succeeded" | "failed" | "unknown" = "succeeded";
    let upstreamStatus: number | null = null;
    let error: string | null = null;
    let result: unknown;
    try {
      // Read now, not at request time: the tool may have been removed while the call waited for approval.
      const tool = await this.d.tools.endpoint(s.workspace, call.tool);
      if (!tool) throw new ToolError("tool is no longer registered", "no");
      const reply = await postTool(
        tool.url,
        { tool: call.tool, args, agent: s.agent, user: s.user },
        {
          allowInsecure: this.d.allowInsecureUrls,
          timeoutMs: this.d.toolTimeoutMs,
          headers: {
            "idempotency-key": `permit-call-${call.id}`,
            ...(tool.credential ? { authorization: `Bearer ${tool.credential}` } : {}),
          },
        },
      );
      upstreamStatus = reply.status;
      result = reply.body;
    } catch (err) {
      if (!(err instanceof ToolError)) {
        await this.finish(s, call, { status: "failed", upstreamStatus, error: "internal error before the tool was called" });
        throw err;
      }
      status = err.ran === "no" ? "failed" : "unknown";
      upstreamStatus = err.status ?? null;
      error = err.message;
    } finally {
      stop();
    }
    return { call: await this.finish(s, call, { status, upstreamStatus, error }), result };
  }

  private async finish(
    s: Session,
    call: Call,
    r: { status: "succeeded" | "failed" | "unknown"; upstreamStatus: number | null; error: string | null },
  ): Promise<Call> {
    const finished = await transaction(this.d.pool, async (tx) => {
      const finished = await this.d.calls.finish(tx, call.id, r);
      if (finished) await this.record(tx, s.workspace, "call.finished", agentName(s), finished, { ...r });
      return finished;
    });
    this.d.metrics.executions.inc({ outcome: r.status });
    return finished ?? call;
  }

  private record(tx: pg.PoolClient, workspace: number, type: string, actor: string, call: Call, data: Record<string, unknown>) {
    return this.d.audit.append(tx, workspace, { type, actor, data: { call: call.id, ...data } });
  }
}
