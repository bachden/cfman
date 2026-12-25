-- Every account that existed before roles had full access, so it keeps it:
-- root (or, without one, the oldest account) becomes the owner and any other
-- becomes an admin.
ALTER TABLE users ADD COLUMN role text NOT NULL DEFAULT 'staff'
  CHECK (role IN ('owner', 'admin', 'staff'));
UPDATE users SET role = 'admin';
UPDATE users SET role = 'owner'
 WHERE id = (SELECT id FROM users ORDER BY (username = 'root') DESC, created_at, id LIMIT 1);
CREATE UNIQUE INDEX users_single_owner_idx ON users(role) WHERE role = 'owner';

-- "Root" next to "root" would only ever be a way to be mistaken for it.
CREATE UNIQUE INDEX users_username_lower_idx ON users(lower(username));

-- The tunnels a staff member may reach. Owners and admins reach every tunnel
-- and never have rows here.
CREATE TABLE staff_tunnel_access (
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  tunnel_id uuid NOT NULL REFERENCES tunnels(id) ON DELETE CASCADE,
  granted_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, tunnel_id)
);
CREATE INDEX staff_tunnel_access_tunnel_idx ON staff_tunnel_access(tunnel_id);

-- Filled in when an account is deleted, so the audit log still names whoever
-- acted instead of showing their past actions as the system's.
ALTER TABLE audit_logs ADD COLUMN actor_username text;
