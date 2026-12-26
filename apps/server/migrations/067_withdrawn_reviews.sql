-- Whoever asked for a change can take it back before anyone answers.
ALTER TABLE managed_script_versions
  DROP CONSTRAINT managed_script_versions_review_status_check,
  ADD CONSTRAINT managed_script_versions_review_status_check
    CHECK (review_status IN ('pending', 'approved', 'rejected', 'withdrawn'));
ALTER TABLE managed_script_requests
  DROP CONSTRAINT managed_script_requests_status_check,
  ADD CONSTRAINT managed_script_requests_status_check
    CHECK (status IN ('pending', 'approved', 'rejected', 'replaced', 'withdrawn'));
