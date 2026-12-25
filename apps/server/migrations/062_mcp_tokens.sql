-- MCP tokens belong to a user and carry exactly that user's rights, in place
-- of the single administrator token everyone shared.
CREATE TABLE mcp_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  token_hint text NOT NULL,
  expires_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX mcp_tokens_user_name_idx ON mcp_tokens(user_id, lower(name));

-- The shared token keeps working for whoever issued it.
INSERT INTO mcp_tokens(user_id, name, token_hash, token_hint, last_used_at, created_at)
SELECT m.owner_user_id, 'Default', m.token_hash, COALESCE(m.token_hint, ''), m.last_used_at, COALESCE(m.rotated_at, m.updated_at)
  FROM mcp_access m
  JOIN users u ON u.id = m.owner_user_id AND u.role <> 'staff'
 WHERE m.token_hash IS NOT NULL;

ALTER TABLE mcp_access
  DROP COLUMN token_hash,
  DROP COLUMN token_hint,
  DROP COLUMN owner_user_id,
  DROP COLUMN rotated_at,
  DROP COLUMN last_used_at;

-- An upload URL works without the MCP token it was requested with, so it is
-- withdrawn along with that token. NULL when it was requested from the web app.
ALTER TABLE file_upload_urls ADD COLUMN mcp_token_id uuid REFERENCES mcp_tokens(id) ON DELETE CASCADE;
