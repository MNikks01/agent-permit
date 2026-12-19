# OPA's own API: the permit API may ask for decisions, and nobody may read or change policies over HTTP.
package system.authz

default allow := false

allow if {
	input.method == "POST"
	input.path == ["v1", "data", "permit", "decisions"]
}

allow if {
	input.method == "GET"
	input.path == ["health"]
}
