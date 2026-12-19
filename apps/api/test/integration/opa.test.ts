import { describe, expect, it } from "vitest";
import { createMetrics } from "../../src/lib/metrics.js";
import { parsePolicy } from "../../src/modules/policy/dsl.js";
import { OpaEngine, type PolicyInput, PolicyUnavailable } from "../../src/modules/policy/opa.js";

const url = process.env.OPA_URL;

describe.skipIf(!url)("permit.rego (real OPA)", () => {
  const opa = new OpaEngine(url ?? "http://unused", 2_000, createMetrics());
  // Saturday 19 Dec 2026, 11:00 in Kolkata.
  const at = Date.parse("2026-12-19T05:30:00Z");
  const decide = async (source: string, call: Partial<PolicyInput>) =>
    (await opa.decide(parsePolicy(source), [{ agent: "hr-bot", roles: [], tool: "hris.update_salary", args: {}, at, ...call }]))[0]!;

  it("denies by default, and orders deny over approve over allow whatever the source order", async () => {
    const [allow, approve, deny] = ["allow", "approve", "deny"].map((e) => `${e} r-${e}: agent any calls any\n`) as [
      string,
      string,
      string,
    ];
    expect(await decide("", {})).toEqual({ effect: "deny", rule: null });
    expect(await decide(allow, {})).toEqual({ effect: "allow", rule: "r-allow" });
    expect(await decide(allow + approve, {})).toEqual({ effect: "approve", rule: "r-approve" });
    expect(await decide(allow + approve + deny, {})).toEqual({ effect: "deny", rule: "r-deny" });
  });

  it("matches agents, roles and tools; * stays within one dot-separated part", async () => {
    const p = "allow a: agent hr-* for role manager calls hris.*";
    const effect = async (c: Partial<PolicyInput>) => (await decide(p, { roles: ["manager"], ...c })).effect;
    expect(await effect({})).toBe("allow");
    expect(await effect({ agent: "it-bot" })).toBe("deny");
    expect(await effect({ agent: "xhr-bot" })).toBe("deny");
    expect(await effect({ roles: ["employee"] })).toBe("deny");
    expect(await effect({ tool: "hris.pay.update" })).toBe("deny");
    expect(await effect({ tool: "hrisx" })).toBe("deny");
  });

  it("compares arguments", async () => {
    const effect = async (cond: string, args: Record<string, unknown>) =>
      (await decide(`allow a: agent any calls any if ${cond}`, { args })).effect;
    expect(await effect("args.n <= 5", { n: 5 })).toBe("allow");
    expect(await effect("args.n < 5", { n: 5 })).toBe("deny");
    expect(await effect('args.c in ["IN", "SG"]', { c: "SG" })).toBe("allow");
    expect(await effect('args.c in ["IN", "SG"]', { c: "US" })).toBe("deny");
    expect(await effect("args.u.active == true", { u: { active: true } })).toBe("allow");
    expect(await effect("args.n > 1 and args.n < 3", { n: 4 })).toBe("deny");
  });

  it("never lets a missing or wrongly typed argument help the agent", async () => {
    const p = "allow base: agent any calls any\ndeny big: agent any calls any if args.amount > 500000";
    expect((await decide(p, { args: { amount: 100 } })).effect).toBe("allow");
    expect((await decide(p, { args: { amount: 900000 } })).effect).toBe("deny");
    for (const args of [{ amount: "900000" }, { amount: [900000] }, { amount: null }, {}, { Amount: 900000 }])
      expect((await decide(p, { args })).effect).toBe("deny");
    const small = "allow small: agent any calls any if args.amount != 5";
    expect((await decide(small, { args: { amount: "5" } })).effect).toBe("deny");
    expect((await decide(small, { args: {} })).effect).toBe("deny");
  });

  it("applies hours in the rule's time zone, end exclusive", async () => {
    const effect = async (during: string, when: string) =>
      (await decide(`allow a: agent any calls any during ${during}`, { at: Date.parse(when) })).effect;
    expect(await effect("mon-fri 09:00-18:00 Asia/Kolkata", "2026-12-18T03:30:00Z")).toBe("allow"); // Fri 09:00 IST
    expect(await effect("mon-fri 09:00-18:00 Asia/Kolkata", "2026-12-18T12:30:00Z")).toBe("deny"); // Fri 18:00 IST
    expect(await effect("mon-fri 09:00-18:00 Asia/Kolkata", "2026-12-19T05:30:00Z")).toBe("deny"); // Saturday
    expect(await effect("sat 00:00-02:00 Asia/Kolkata", "2026-12-18T19:00:00Z")).toBe("allow"); // Fri in UTC, Sat 00:30 IST
    const night = "allow a: agent any calls any\ndeny n: agent any calls any during mon-sun 00:00-08:00 UTC";
    expect((await decide(night, { at: Date.parse("2026-12-18T07:59:59Z") })).effect).toBe("deny");
    expect((await decide(night, { at: Date.parse("2026-12-18T08:00:00Z") })).effect).toBe("allow");
  });

  it("refuses everything on its own API except decisions and health", async () => {
    for (const [method, path] of [
      ["GET", "/v1/policies"],
      ["PUT", "/v1/policies/permit.rego"],
      ["GET", "/v1/data"],
      ["PUT", "/v1/data/x"],
    ] as const)
      expect((await fetch(new URL(path, url), { method, ...(method === "PUT" ? { body: "{}" } : {}) })).status).toBe(401);
  });

  it("raises PolicyUnavailable when OPA is down", async () => {
    const down = new OpaEngine("http://127.0.0.1:1", 200, createMetrics());
    await expect(down.decide([], [])).rejects.toBeInstanceOf(PolicyUnavailable);
  });
});
