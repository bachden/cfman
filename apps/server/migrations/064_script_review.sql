-- The library is shared: automation and bulk runs take what is in it to every
-- tunnel. What staff put there now waits for an administrator. Everything that
-- exists already was in use, so it counts as approved.
ALTER TABLE managed_script_versions
  ADD COLUMN review_status text NOT NULL DEFAULT 'approved'
    CHECK (review_status IN ('pending', 'approved', 'rejected')),
  ADD COLUMN reviewed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN reviewed_at timestamptz,
  ADD COLUMN review_note text NOT NULL DEFAULT '';
ALTER TABLE managed_script_versions ALTER COLUMN review_status SET DEFAULT 'pending';
CREATE INDEX managed_script_versions_pending_idx ON managed_script_versions(created_at) WHERE review_status = 'pending';

-- Deleting a script took its run history on every tunnel with it. It is
-- archived instead, and its name becomes free for another script.
ALTER TABLE managed_scripts
  ADD COLUMN archived_at timestamptz,
  ADD COLUMN archived_by uuid REFERENCES users(id) ON DELETE SET NULL,
  DROP CONSTRAINT managed_scripts_name_platform_key;
CREATE UNIQUE INDEX managed_scripts_active_name_idx ON managed_scripts(name, platform) WHERE archived_at IS NULL;

-- What staff ask for on a script that is already in use: new details, or
-- archiving it. A version is its own request, through review_status above.
CREATE TABLE managed_script_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  script_id uuid NOT NULL REFERENCES managed_scripts(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('update', 'archive')),
  changes jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'replaced')),
  requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  reviewed_by uuid REFERENCES users(id) ON DELETE SET NULL,
  reviewed_at timestamptz,
  review_note text NOT NULL DEFAULT ''
);
CREATE UNIQUE INDEX managed_script_requests_pending_idx ON managed_script_requests(script_id, kind) WHERE status = 'pending';
