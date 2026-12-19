-- A workspace's admin key: manages tools, policy and sessions, and decides approvals. Agents never hold one.
CREATE TABLE api_keys (
  id          bigserial PRIMARY KEY,
  name        text NOT NULL,
  key_hash    char(64) NOT NULL UNIQUE,
  created_at  timestamptz NOT NULL DEFAULT now(),
  revoked_at  timestamptz
);

-- What an agent process holds: one agent acting for one person until it expires. Both are fixed at creation by the
-- trusted backend, so a model cannot claim another identity or role in a tool call.
CREATE TABLE sessions (
  id          bigserial PRIMARY KEY,
  api_key_id  bigint NOT NULL REFERENCES api_keys(id),
  token_hash  char(64) NOT NULL UNIQUE,
  agent       text NOT NULL,
  user_id     text NOT NULL,
  roles       text[] NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz
);
CREATE INDEX sessions_owner_idx ON sessions (api_key_id, id DESC);

-- credential is AES-256-GCM encrypted; only the proxy ever sees it in the clear.
CREATE TABLE tools (
  id           bigserial PRIMARY KEY,
  api_key_id   bigint NOT NULL REFERENCES api_keys(id),
  name         text NOT NULL,
  description  text NOT NULL,
  url          text NOT NULL,
  credential   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (api_key_id, name)
);

-- Append-only: publishing adds a version, so every past decision can be traced to the exact text that made it.
CREATE TABLE policies (
  api_key_id  bigint NOT NULL REFERENCES api_keys(id),
  version     int NOT NULL,
  source      text NOT NULL,
  rules       jsonb NOT NULL,
  created_by  text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (api_key_id, version)
);

CREATE TABLE calls (
  id               bigserial PRIMARY KEY,
  api_key_id       bigint NOT NULL REFERENCES api_keys(id),
  session_id       bigint NOT NULL REFERENCES sessions(id),
  agent            text NOT NULL,
  user_id          text NOT NULL,
  roles            text[] NOT NULL,
  tool             text NOT NULL,
  -- Cleared after the retention period; args_hash stays so the audit trail can still be matched.
  args             jsonb,
  args_hash        char(64) NOT NULL,
  effect           text NOT NULL CHECK (effect IN ('allow', 'approve', 'deny')),
  rule_id          text,
  policy_version   int NOT NULL,
  status           text NOT NULL CHECK (status IN
                     ('denied', 'pending_approval', 'approved', 'rejected', 'expired', 'executing', 'succeeded', 'failed', 'unknown')),
  decided_by       text,
  decision_reason  text,
  expires_at       timestamptz,
  started_at       timestamptz,
  finished_at      timestamptz,
  upstream_status  int,
  error            text,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX calls_owner_idx ON calls (api_key_id, id DESC);
CREATE INDEX calls_owner_status_idx ON calls (api_key_id, status, id DESC);
CREATE INDEX calls_expiry_idx ON calls (expires_at) WHERE status IN ('pending_approval', 'approved');
CREATE INDEX calls_executing_idx ON calls (started_at) WHERE status = 'executing';
CREATE INDEX calls_args_idx ON calls (created_at) WHERE args IS NOT NULL;

-- One hash chain per workspace. The head row is locked by each append, so sequence numbers have no gaps.
CREATE TABLE audit_heads (
  api_key_id  bigint PRIMARY KEY REFERENCES api_keys(id),
  last_seq    int NOT NULL,
  last_hash   char(64) NOT NULL
);
CREATE TABLE audit_events (
  api_key_id  bigint NOT NULL REFERENCES api_keys(id),
  seq         int NOT NULL,
  type        text NOT NULL,
  actor       text NOT NULL,
  data        jsonb NOT NULL,
  created_at  timestamptz NOT NULL,
  prev_hash   char(64) NOT NULL,
  hash        char(64) NOT NULL,
  PRIMARY KEY (api_key_id, seq)
);

-- Stored responses for Idempotency-Key retries; scope is the admin key or the session that sent it.
CREATE TABLE idempotency_keys (
  scope         text NOT NULL,
  key           text NOT NULL,
  request_hash  char(64) NOT NULL,
  status_code   int,
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);
CREATE INDEX idempotency_keys_created_idx ON idempotency_keys (created_at);
