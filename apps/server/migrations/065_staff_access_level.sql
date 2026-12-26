-- Being given a tunnel used to mean full control of its machine. Whoever has
-- one keeps that; an administrator can lower it. There is no default, so a
-- grant always says how far it goes.
ALTER TABLE staff_tunnel_access
  ADD COLUMN level text NOT NULL DEFAULT 'full' CHECK (level IN ('view', 'operate', 'full'));
ALTER TABLE staff_tunnel_access ALTER COLUMN level DROP DEFAULT;
