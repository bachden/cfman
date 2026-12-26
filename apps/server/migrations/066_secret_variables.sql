-- Names of the variables at this scope whose value staff may not read. The
-- global ones are the app_settings row "secret_execution_variables".
ALTER TABLE cloudflare_accounts ADD COLUMN secret_variables text[] NOT NULL DEFAULT '{}';
ALTER TABLE zones ADD COLUMN secret_variables text[] NOT NULL DEFAULT '{}';
ALTER TABLE tunnels ADD COLUMN secret_variables text[] NOT NULL DEFAULT '{}';
ALTER TABLE enrollments ADD COLUMN secret_variables text[] NOT NULL DEFAULT '{}';
