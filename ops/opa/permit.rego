# Evaluates compiled policy rules (see apps/api/src/modules/policy/dsl.ts) against tool calls.
# Deny beats approve, approve beats allow, and a call that no rule covers is denied.
#
# Doubt never helps an agent: when an argument is missing or has the wrong type, or a time cannot be worked out, an
# allow rule does not apply, but a deny or approve rule does. Otherwise sending "900000" instead of 900000 would slip
# past `deny ... if args.amount > 500000`.
package permit

decisions := [decide(call) | some call in input.calls]

decide(call) := {"effect": "deny", "rule": rule} if {
	rule := first_rule("deny", call)
} else := {"effect": "approve", "rule": rule} if {
	rule := first_rule("approve", call)
} else := {"effect": "allow", "rule": rule} if {
	rule := first_rule("allow", call)
} else := {"effect": "deny", "rule": null}

first_rule(effect, call) := [r.id | some r in input.rules; r.effect == effect; applies(r, call)][0]

applies(r, call) if {
	some agent in r.agents
	glob.match(agent, null, call.agent)
	role_matches(r, call)
	some tool in r.tools
	glob.match(tool, ["."], call.tool)
	every c in r.conditions {
		condition_applies(r.effect, c, call.args)
	}
	time_applies(r, call.at)
}

role_matches(r, _) if count(r.roles) == 0

role_matches(r, call) if {
	some role in r.roles
	role in call.roles
}

condition_applies("allow", c, args) if holds(c, args)

condition_applies(effect, c, args) if {
	effect != "allow"
	not fails(c, args)
}

holds(c, args) if {
	value := object.get(args, c.path, null)
	comparable(c, value)
	compare(c.op, value, c.value)
}

fails(c, args) if {
	value := object.get(args, c.path, null)
	comparable(c, value)
	not compare(c.op, value, c.value)
}

comparable(c, value) if {
	c.op != "in"
	type_name(value) == type_name(c.value)
}

comparable(c, value) if {
	c.op == "in"
	some option in c.value
	type_name(value) == type_name(option)
}

compare("==", a, b) if a == b

compare("!=", a, b) if a != b

compare("<", a, b) if a < b

compare("<=", a, b) if a <= b

compare(">", a, b) if a > b

compare(">=", a, b) if a >= b

compare("in", a, b) if a in b

time_applies(r, _) if r.during == null

time_applies(r, at) if {
	r.effect == "allow"
	inside(r.during, at)
}

time_applies(r, at) if {
	r.during != null
	r.effect != "allow"
	not outside(r.during, at)
}

# `at` is epoch milliseconds; the call's time, set by the API.
minute(d, at) := (h * 60) + m if [h, m, _] := time.clock([at * 1000000, d.tz])

day(d, at) := lower(substring(time.weekday([at * 1000000, d.tz]), 0, 3))

inside(d, at) if {
	day(d, at) in d.days
	minute(d, at) >= d.start
	minute(d, at) < d.end
}

outside(d, at) if {
	today := day(d, at)
	not today in d.days
}

outside(d, at) if minute(d, at) < d.start

outside(d, at) if minute(d, at) >= d.end
