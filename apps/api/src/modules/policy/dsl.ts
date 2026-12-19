import { z } from "zod";

/**
 * The policy language. Each rule says who (agent, the person's role), what (tools, argument conditions) and when:
 *
 *   allow   read-leave:    agent hr-* calls hris.get_*, hris.list_*
 *   approve salary-change: agent hr-* for role hr-manager calls hris.update_salary if args.amount <= 200000
 *   deny    night-resets:  agent any calls it.reset_password during mon-fri 00:00-08:00 Asia/Kolkata
 *
 * Deny beats approve, approve beats allow, and a call no rule covers is denied. Parsing gives plain data (Rule[]),
 * which ops/opa/permit.rego evaluates.
 */
export const DAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
const Scalar = z.union([z.string(), z.number(), z.boolean()]);
export const Rule = z.object({
  id: z.string(),
  effect: z.enum(["allow", "approve", "deny"]),
  agents: z.array(z.string()),
  /** Empty means any role. */
  roles: z.array(z.string()),
  tools: z.array(z.string()),
  conditions: z.array(
    z.object({
      path: z.array(z.string()),
      op: z.enum(["==", "!=", "<", "<=", ">", ">=", "in"]),
      value: z.union([Scalar, z.array(Scalar)]),
    }),
  ),
  /** Minutes since local midnight; end is exclusive. */
  during: z.object({ days: z.array(z.enum(DAYS)), start: z.number(), end: z.number(), tz: z.string() }).nullable(),
});
export type Rule = z.infer<typeof Rule>;
export type Effect = Rule["effect"];
type Condition = Rule["conditions"][number];
type Scalar = z.infer<typeof Scalar>;

export class PolicySyntaxError extends Error {}

interface Token {
  kind: "string" | "range" | "op" | "number" | "punct" | "word" | "end";
  text: string;
  line: number;
}

const PATTERNS: [Token["kind"] | "skip", RegExp][] = [
  ["skip", /[ \t\r\n]+|#[^\n]*/y],
  ["string", /"(?:[^"\\\n]|\\["\\])*"/y],
  ["range", /\d{2}:[0-5]\d-\d{2}:[0-5]\d(?![\w:-])/y],
  ["op", /==|!=|<=|>=|<|>/y],
  ["number", /-?\d+(?:\.\d+)?(?![\w.*-])/y],
  ["punct", /[,:[\]]/y],
  ["word", /[A-Za-z_*][\w.*/+-]*/y],
];

function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  let pos = 0;
  let line = 1;
  while (pos < source.length) {
    let matched = false;
    for (const [kind, re] of PATTERNS) {
      re.lastIndex = pos;
      const text = re.exec(source)?.[0];
      if (text === undefined) continue;
      if (kind !== "skip") tokens.push({ kind, text, line });
      line += text.split("\n").length - 1;
      pos += text.length;
      matched = true;
      break;
    }
    if (!matched) throw new PolicySyntaxError(`line ${line}: unexpected character ${JSON.stringify(source[pos])}`);
  }
  tokens.push({ kind: "end", text: "end of policy", line });
  return tokens;
}

const NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const AGENT_GLOB = /^[a-z0-9_*-]{1,64}$/;
const TOOL_GLOB = /^[a-z0-9_*-]+(\.[a-z0-9_*-]+)*$/;
const ARG_PATH = /^args(\.[A-Za-z0-9_-]+)+$/;
export const MAX_RULES = 200;

class Parser {
  private i = 0;
  constructor(private readonly tokens: Token[]) {}

  private get token(): Token {
    return this.tokens[this.i]!;
  }
  private fail(expected: string): never {
    throw new PolicySyntaxError(`line ${this.token.line}: expected ${expected}, found ${this.token.text}`);
  }
  private take(kind: Token["kind"], expected: string, valid: (text: string) => boolean = () => true): string {
    const { text } = this.token;
    if (this.token.kind !== kind || !valid(text)) this.fail(expected);
    this.i++;
    return text;
  }
  private accept(kind: Token["kind"], text: string): boolean {
    if (this.token.kind !== kind || this.token.text !== text) return false;
    this.i++;
    return true;
  }
  private word(text: string) {
    this.take("word", `"${text}"`, (t) => t === text);
  }
  private list(one: () => string): string[] {
    const items = [one()];
    while (this.accept("punct", ",")) items.push(one());
    return items;
  }

  policy(): Rule[] {
    const rules: Rule[] = [];
    while (this.token.kind !== "end") {
      const { line } = this.token;
      const rule = this.rule();
      if (rules.some((r) => r.id === rule.id)) throw new PolicySyntaxError(`line ${line}: rule ${rule.id} is defined twice`);
      rules.push(rule);
      if (rules.length > MAX_RULES) throw new PolicySyntaxError(`a policy can have at most ${MAX_RULES} rules`);
    }
    return rules;
  }

  private rule(): Rule {
    const effect = Rule.shape.effect.safeParse(this.token.text);
    if (!effect.success) this.fail("a rule starting with allow, approve or deny");
    this.i++;
    const id = this.take("word", "a rule name in lower case", (t) => NAME.test(t));
    this.take("punct", `":" after the rule name`, (t) => t === ":");
    this.word("agent");
    const agents = this.accept("word", "any")
      ? ["*"]
      : this.list(() => this.take("word", "an agent name or pattern", (t) => AGENT_GLOB.test(t)));
    let roles: string[] = [];
    if (this.accept("word", "for")) {
      this.word("role");
      roles = this.list(() => this.take("word", "a role name", (t) => NAME.test(t)));
    }
    this.word("calls");
    const tools = this.accept("word", "any")
      ? ["**"]
      : this.list(() => this.take("word", "a tool name or pattern", (t) => TOOL_GLOB.test(t)));
    const conditions: Condition[] = [];
    if (this.accept("word", "if")) {
      do conditions.push(this.condition());
      while (this.accept("word", "and"));
    }
    const during = this.accept("word", "during") ? this.window() : null;
    return { id, effect: effect.data, agents, roles, tools, conditions, during };
  }

  private condition(): Condition {
    const path = this.take("word", "an argument such as args.amount", (t) => ARG_PATH.test(t))
      .split(".")
      .slice(1);
    if (this.accept("word", "in")) {
      this.take("punct", `"["`, (t) => t === "[");
      const value = [this.scalar()];
      while (this.accept("punct", ",")) value.push(this.scalar());
      this.take("punct", `"]"`, (t) => t === "]");
      return { path, op: "in", value };
    }
    const op = Rule.shape.conditions.element.shape.op.parse(this.take("op", "a comparison (== != < <= > >= or in)"));
    const { line } = this.token;
    const value = this.scalar();
    if (op !== "==" && op !== "!=" && typeof value !== "number")
      throw new PolicySyntaxError(`line ${line}: ${op} compares numbers, found ${JSON.stringify(value)}`);
    return { path, op, value };
  }

  private scalar(): Scalar {
    const { kind, text } = this.token;
    if (kind === "string") return (this.i++, z.string().parse(JSON.parse(text)));
    if (kind === "number") return (this.i++, Number(text));
    if (this.accept("word", "true")) return true;
    if (this.accept("word", "false")) return false;
    return this.fail(`a number, a "quoted" string, true or false`);
  }

  private window(): NonNullable<Rule["during"]> {
    const day = /^(mon|tue|wed|thu|fri|sat|sun)(-(mon|tue|wed|thu|fri|sat|sun))?$/;
    const days = new Set<(typeof DAYS)[number]>();
    for (const item of this.list(() => this.take("word", "days such as mon-fri", (t) => day.test(t)))) {
      const [from, to = from] = item.split("-");
      const first = DAYS.findIndex((d) => d === from);
      const span = (DAYS.findIndex((d) => d === to) - first + 7) % 7;
      for (let k = 0; k <= span; k++) days.add(DAYS[(first + k) % 7]!);
    }
    const { line } = this.token;
    const [start, end] = this.take("range", "hours such as 09:00-18:00")
      .split("-")
      .map((t) => {
        const [h, m] = t.split(":").map(Number);
        return h! * 60 + m!;
      }) as [number, number];
    if (end > 1440 || start >= end)
      throw new PolicySyntaxError(`line ${line}: hours must run from an earlier to a later time of one day (split a night in two rules)`);
    const tz = this.take("word", "a time zone such as Asia/Kolkata", isTimeZone);
    return { days: DAYS.filter((d) => days.has(d)), start, end, tz };
  }
}

function isTimeZone(tz: string): boolean {
  if (tz !== "UTC" && !/^[A-Z][A-Za-z_]+\/[A-Z][\w+/-]*$/.test(tz)) return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export const parsePolicy = (source: string): Rule[] => new Parser(tokenize(source)).policy();

const clock = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
const or = (items: string[]) => items.join(" or ");
const VERB = { allow: "can call", approve: "needs a person's approval to call", deny: "can never call" };

/** One plain sentence per rule, built from the parsed rule (not the source), so it states what will be enforced. */
export function describeRule(r: Rule): string {
  const who = r.agents.includes("*") ? "Any agent" : `Agent ${or(r.agents)}`;
  const role = r.roles.length ? ` acting for someone with role ${or(r.roles)}` : "";
  const what = r.tools.includes("**") ? "any tool" : or(r.tools);
  const conds = r.conditions.map(
    (c) =>
      `${c.path.join(".")} ${c.op === "in" ? "is one of" : c.op} ${Array.isArray(c.value) ? c.value.map(String).join(", ") : String(c.value)}`,
  );
  const when = r.during ? `, ${r.during.days.join(", ")} ${clock(r.during.start)} to ${clock(r.during.end)} (${r.during.tz})` : "";
  return `${who}${role} ${VERB[r.effect]} ${what}${conds.length ? ` when ${conds.join(" and ")}` : ""}${when}.`;
}
