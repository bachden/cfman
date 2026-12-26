-- What staff may do beyond their tunnels. file_folders are the folders of the
-- file store they may change besides their own; '' is the whole store, which
-- is what every staff member could change until now, so those who exist keep it.
ALTER TABLE users
  ADD COLUMN may_maintain boolean NOT NULL DEFAULT false,
  ADD COLUMN may_view_automation boolean NOT NULL DEFAULT false,
  ADD COLUMN file_folders text[] NOT NULL DEFAULT '{}';
UPDATE users SET file_folders = '{""}' WHERE role = 'staff';
