-- Browser RDP and SSH are guarded by Cloudflare Access, which knows people by
-- email. A staff member with an email is let in to the tunnels they have at
-- Full access, and only to those; the operator emails of an account keep
-- opening every tunnel in it.
ALTER TABLE users ADD COLUMN email text;
CREATE UNIQUE INDEX users_email_unique ON users(lower(email));

ALTER TABLE tunnels
  ADD COLUMN rdp_staff_policy_id text,
  ADD COLUMN rdp_staff_app_id text,
  ADD COLUMN rdp_staff_dns_record_id text,
  -- Set once the hostname answers, so nobody is sent to it earlier.
  ADD COLUMN rdp_staff_hostname text,
  ADD COLUMN ssh_staff_policy_id text,
  -- Whom Cloudflare lets in now. Null while that is not known for certain,
  -- which makes the next synchronization write it again.
  ADD COLUMN rdp_staff_emails text[] DEFAULT '{}',
  ADD COLUMN ssh_staff_emails text[] DEFAULT '{}',
  ADD COLUMN remote_access_error text,
  ADD COLUMN remote_access_retry_at timestamptz;
