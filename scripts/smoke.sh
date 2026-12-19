#!/usr/bin/env bash
# Checks a running deployment: health, readiness and, with an admin key and tool URL, the main flow.
# Usage: scripts/smoke.sh <base-url> [admin-key] [tools-url as the API reaches it, e.g. http://mock-tools:4000]
# The key should be a fresh one (node dist/keys.js smoke): the check publishes its own policy.
set -euo pipefail
BASE="${1:?usage: smoke.sh <base-url> [admin-key] [tools-url]}"
KEY="${2:-}"
TOOLS="${3:-}"
fail() { echo "smoke failed: $1" >&2; exit 1; }
call() { # method path token [json]
  curl -sS --max-time 20 -X "$1" "$BASE$2" -H "authorization: Bearer $3" -H 'content-type: application/json' ${4:+-d "$4"}
}
has() { # response expected-text what
  [ $# = 3 ] && [ -n "$2" ] || fail "has needs 3 arguments, got $#"
  case "$1" in *"$2"*) ;; *) fail "$3: $1" ;; esac
}
field() { sed -E "s/.*\"$2\":\"?([^\",}]+).*/\1/" <<<"$1"; }

curl -sf --max-time 5 "$BASE/healthz" >/dev/null || fail "healthz"
curl -sf --max-time 5 "$BASE/readyz" >/dev/null || fail "readyz"
[ "$(curl -s -o /dev/null -w '%{http_code}' "$BASE/v1/calls")" = 401 ] || fail "API is open without a key"

if [ -n "$KEY" ] && [ -n "$TOOLS" ]; then
  for t in hris.get_leave_balance hris.update_salary; do
    # Built outside "$(...)": bash 3.2 (macOS) mangles escaped quotes inside it.
    BODY='{"name":"'$t'","url":"'$TOOLS/$t'"}'
    has "$(call POST /v1/tools "$KEY" "$BODY")" '"id":' "register $t (is ALLOW_INSECURE_TOOL_URLS on for the mock tools?)"
  done
  POLICY='allow read: agent hr-* calls hris.get_*\napprove salary: agent hr-* for role hr-manager calls hris.update_salary\ndeny big: agent any calls hris.update_salary if args.amount > 500000'
  BODY='{"source":"'$POLICY'","by":"smoke","basedOn":0}'
  has "$(call POST /v1/policy "$KEY" "$BODY")" '"version":1' "publish policy"
  S=$(call POST /v1/sessions "$KEY" '{"agent":"hr-bot","user":"smoke@example.com","roles":["hr-manager"]}')
  TOKEN=$(field "$S" token)
  SID=$(sed -E 's/^\{"id":([0-9]+).*/\1/' <<<"$S")
  has "$(call POST /v1/agent/calls "$TOKEN" '{"tool":"hris.get_leave_balance","args":{"employee":"E-1"}}')" '"status":"succeeded"' "allowed call"
  has "$(call POST /v1/agent/calls "$TOKEN" '{"tool":"hris.update_salary","args":{"amount":900000}}')" '"status":"denied"' "denied call"
  HELD=$(call POST /v1/agent/calls "$TOKEN" '{"tool":"hris.update_salary","args":{"employee":"E-1","amount":90000}}')
  has "$HELD" '"status":"pending_approval"' "held call"
  ID=$(sed -E 's/^\{"id":([0-9]+).*/\1/' <<<"$HELD")
  has "$(call POST "/v1/agent/calls/$ID/execute" "$TOKEN" '{}')" 'Only an approved call can run' "a held call must not run"
  has "$(call POST "/v1/calls/$ID/decision" "$TOKEN" '{"approve":true,"by":"agent"}')" 'invalid credentials' "an agent must not approve"
  has "$(call POST "/v1/calls/$ID/decision" "$KEY" '{"approve":true,"by":"smoke"}')" '"status":"approved"' "approve"
  has "$(call POST "/v1/agent/calls/$ID/execute" "$TOKEN" '{}')" '"status":"succeeded"' "run approved call"
  has "$(call POST "/v1/agent/calls/$ID/execute" "$TOKEN" '{}')" 'Only an approved call can run' "an approval must run once"
  call DELETE "/v1/sessions/$SID" "$KEY"
  has "$(call POST /v1/agent/calls "$TOKEN" '{"tool":"hris.get_leave_balance"}')" 'invalid credentials' "a revoked session must stop"
  has "$(call GET /v1/audit/verify "$KEY")" '"valid":true' "audit chain"
fi
echo "smoke ok: $BASE"
