-- Existing rows have no verified head origin until the next GitHub sync.
ALTER TABLE github_pull_requests
  ADD COLUMN head_repository text,
  ADD COLUMN head_repository_id bigint;
