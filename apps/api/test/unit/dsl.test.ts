import { describe, expect, it } from "vitest";
import { describeRule, MAX_RULES, parsePolicy, PolicySyntaxError } from "../../src/modules/policy/dsl.js";

const one = (source: string) => parsePolicy(source)[0]!;

describe("policy language", () => {
  it("parses who, what and when", () => {
    expect(
      parsePolicy(`
        # comments and blank lines are fine
        allow read-leave: agent hr-*, payroll calls hris.get_*, hris.list_*
        approve salary: agent hr-* for role hr-manager, hr-head
          calls hris.update_salary
          if args.amount <= 200000 and args.band in ["B1", "B2"]
        deny nights: agent any calls any during fri-mon 00:00-08:00 Asia/Kolkata
      `),
    ).toEqual([
      {
        id: "read-leave",
        effect: "allow",
        agents: ["hr-*", "payroll"],
        roles: [],
        tools: ["hris.get_*", "hris.list_*"],
        conditions: [],
        during: null,
      },
      {
        id: "salary",
        effect: "approve",
        agents: ["hr-*"],
        roles: ["hr-manager", "hr-head"],
        tools: ["hris.update_salary"],
        conditions: [
          { path: ["amount"], op: "<=", value: 200000 },
          { path: ["band"], op: "in", value: ["B1", "B2"] },
        ],
        during: null,
      },
      {
        id: "nights",
        effect: "deny",
        agents: ["*"],
        roles: [],
        tools: ["**"],
        conditions: [],
        during: { days: ["mon", "fri", "sat", "sun"], start: 0, end: 480, tz: "Asia/Kolkata" },
      },
    ]);
  });

  it("accepts strings, booleans, negative numbers, nested arguments and UTC", () => {
    expect(one(`allow a: agent x calls t if args.user.active == true and args.note != "a \\"b\\"" and args.n > -1.5`).conditions).toEqual([
      { path: ["user", "active"], op: "==", value: true },
      { path: ["note"], op: "!=", value: 'a "b"' },
      { path: ["n"], op: ">", value: -1.5 },
    ]);
    expect(one("allow a: agent x calls t during mon 09:00-24:00 UTC").during).toEqual({ days: ["mon"], start: 540, end: 1440, tz: "UTC" });
    expect(parsePolicy("")).toEqual([]);
  });

  it.each([
    ["permit a: agent x calls t", /line 1: expected a rule starting with allow/],
    ["allow a: agent x calls t\nallow a: agent y calls t", /line 2: rule a is defined twice/],
    ["allow a agent x calls t", /":" after the rule name/],
    ["allow a: agent x", /expected "calls", found end of policy/],
    ["allow a: agent X calls t", /an agent name or pattern, found X/],
    ['allow a: agent x calls t if args.n > "5"', /> compares numbers, found "5"/],
    ["allow a: agent x calls t if amount > 5", /an argument such as args.amount/],
    ["allow a: agent x calls t if args.n > 5 or args.n < 2", /expected a rule starting with/],
    ["allow a: agent x calls t during mon 18:00-09:00 UTC", /split a night in two rules/],
    ["allow a: agent x calls t during mon 09:00-25:00 UTC", /hours must run/],
    ["allow a: agent x calls t during mon 09:75-18:00 UTC", /unexpected character|hours such as/],
    ["allow a: agent x calls t during mon 09:00-18:00 Mars/Base", /a time zone/],
    ["allow a: agent x calls t; drop", /line 1: unexpected character ";"/],
    ['allow a: agent x calls t if args.n == "open', /unexpected character/],
  ])("rejects %j with the line and what was expected", (source, message) => {
    expect(() => parsePolicy(source)).toThrow(PolicySyntaxError);
    expect(() => parsePolicy(source)).toThrow(message);
  });

  it("caps the number of rules", () => {
    const rules = (n: number) => Array.from({ length: n }, (_, i) => `allow r${i}: agent x calls t`).join("\n");
    expect(parsePolicy(rules(MAX_RULES))).toHaveLength(MAX_RULES);
    expect(() => parsePolicy(rules(MAX_RULES + 1))).toThrow(/at most 200 rules/);
  });

  it("says each rule in one sentence", () => {
    expect(describeRule(one("approve s: agent hr-* for role hr-manager calls hris.update_salary if args.amount <= 200000"))).toBe(
      "Agent hr-* acting for someone with role hr-manager needs a person's approval to call hris.update_salary when amount <= 200000.",
    );
    expect(describeRule(one("deny n: agent any calls any during sat-sun 00:00-24:00 Asia/Kolkata"))).toBe(
      "Any agent can never call any tool, sat, sun 00:00 to 24:00 (Asia/Kolkata).",
    );
  });
});
