-- One authenticator app per user. enabled_at stays NULL from the moment the
-- secret is shown until the user proves with a code that their app has it;
-- until then it is not asked for at sign-in.
CREATE TABLE user_two_factor (
  user_id uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  secret_encrypted text NOT NULL,
  enabled_at timestamptz,
  -- The time step of the last accepted code, so a code works only once.
  last_used_step bigint NOT NULL DEFAULT 0,
  failed_attempts integer NOT NULL DEFAULT 0,
  locked_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- A backup code is deleted when it is used.
CREATE TABLE user_backup_codes (
  user_id uuid NOT NULL REFERENCES user_two_factor(user_id) ON DELETE CASCADE,
  code_hash text NOT NULL,
  PRIMARY KEY (user_id, code_hash)
);
