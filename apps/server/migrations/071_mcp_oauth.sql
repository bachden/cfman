-- MCP clients that connect through OAuth instead of a pasted token. They
-- register themselves, so nothing here is proof of who a client is.
CREATE TABLE mcp_oauth_clients (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  redirect_uris text[] NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now()
);

-- What a client is given once the user approves it, to trade for tokens. Tied
-- to the session that approved, so whatever ends that also ends the code.
CREATE TABLE mcp_oauth_codes (
  code_hash text PRIMARY KEY,
  client_id uuid NOT NULL REFERENCES mcp_oauth_clients(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  expires_at timestamptz NOT NULL
);

-- A connection made through OAuth is a row in mcp_tokens like any other, so
-- everything that withdraws tokens withdraws it too. Its secrets change all
-- the time and are kept in mcp_oauth_tokens.
ALTER TABLE mcp_tokens ADD COLUMN oauth_client_id uuid REFERENCES mcp_oauth_clients(id) ON DELETE CASCADE;
ALTER TABLE mcp_tokens ALTER COLUMN token_hash DROP NOT NULL;
ALTER TABLE mcp_tokens ALTER COLUMN token_hint DROP NOT NULL;
ALTER TABLE mcp_tokens ADD CONSTRAINT mcp_tokens_hash_or_oauth CHECK ((token_hash IS NULL) = (oauth_client_id IS NOT NULL));
CREATE UNIQUE INDEX mcp_tokens_user_client_idx ON mcp_tokens(user_id, oauth_client_id);
CREATE INDEX mcp_tokens_client_idx ON mcp_tokens(oauth_client_id);

-- Clients name themselves, so two of them may well share a name.
DROP INDEX mcp_tokens_user_name_idx;
CREATE UNIQUE INDEX mcp_tokens_user_name_idx ON mcp_tokens(user_id, lower(name)) WHERE oauth_client_id IS NULL;

CREATE TABLE mcp_oauth_tokens (
  token_hash text PRIMARY KEY,
  mcp_token_id uuid NOT NULL REFERENCES mcp_tokens(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('access', 'refresh')),
  expires_at timestamptz NOT NULL,
  -- When a refresh token was traded for the next one.
  used_at timestamptz
);
CREATE INDEX mcp_oauth_tokens_connection_idx ON mcp_oauth_tokens(mcp_token_id);
