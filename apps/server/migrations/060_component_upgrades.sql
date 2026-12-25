-- Fingerprint of the command agent a machine last installed. Null means the
-- agent predates version reporting.
ALTER TABLE tunnel_command_agents ADD COLUMN agent_version text;

CREATE TABLE tunnel_component_upgrades (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tunnel_id uuid NOT NULL REFERENCES tunnels(id) ON DELETE CASCADE,
  enrollment_id uuid REFERENCES enrollments(id) ON DELETE SET NULL,
  component text NOT NULL CHECK (component IN ('command_agent', 'cloudflared')),
  platform text NOT NULL CHECK (platform IN ('windows', 'unix')),
  from_version text,
  target_version text NOT NULL,
  -- What the machine's script is built from beyond the row itself: the
  -- cloudflared release files with their checksums.
  release jsonb,
  status text NOT NULL DEFAULT 'scheduled'
    CHECK (status IN ('scheduled', 'running', 'succeeded', 'rolled_back', 'failed', 'timed_out')),
  error text,
  events jsonb NOT NULL DEFAULT '[]'::jsonb,
  token_hash char(64) NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  requested_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  started_at timestamptz,
  finished_at timestamptz
);

CREATE INDEX tunnel_component_upgrades_tunnel_idx
  ON tunnel_component_upgrades(tunnel_id, created_at DESC);

-- The agent and cloudflared are each the way back into the machine if the
-- other one breaks, so a tunnel never has both in flight.
CREATE UNIQUE INDEX tunnel_component_upgrades_active_idx
  ON tunnel_component_upgrades(tunnel_id)
  WHERE status IN ('scheduled', 'running');
