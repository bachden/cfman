-- Sign-in through Keycloak. One row, which only the owner changes.
CREATE TABLE sso_settings (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  issuer_url text NOT NULL DEFAULT '',
  client_id text NOT NULL DEFAULT '',
  client_secret_encrypted text,
  -- Whether roles are those of the client or of the whole realm.
  role_source text NOT NULL DEFAULT 'client' CHECK (role_source IN ('client', 'realm')),
  admin_role text NOT NULL DEFAULT 'admin',
  staff_role text NOT NULL DEFAULT 'staff',
  updated_by uuid REFERENCES users(id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO sso_settings DEFAULT VALUES;

-- Set for a user who comes from Keycloak: their id there, which outlives a
-- change of username. They have no password here, and are never the owner, so
-- cfman always has an owner who can sign in without Keycloak.
ALTER TABLE users ADD COLUMN sso_subject text UNIQUE;
ALTER TABLE users ALTER COLUMN password_hash DROP NOT NULL;
ALTER TABLE users ADD CONSTRAINT users_sso_or_password CHECK ((sso_subject IS NULL) = (password_hash IS NOT NULL));
ALTER TABLE users ADD CONSTRAINT users_sso_not_owner CHECK (sso_subject IS NULL OR role <> 'owner');
