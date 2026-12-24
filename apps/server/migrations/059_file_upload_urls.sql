-- A short-lived URL that lets whoever holds it upload into one folder of the
-- file store. Only the token's hash is kept, as with every other credential
-- that never has to be shown again.
CREATE TABLE file_upload_urls (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE,
  folder text NOT NULL,
  overwrite boolean NOT NULL DEFAULT false,
  created_by uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
