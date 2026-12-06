-- "Try demo" accounts are throwaway: flagged here and deleted after a TTL.
ALTER TABLE users ADD COLUMN is_demo BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX idx_users_demo_created_at ON users (created_at) WHERE is_demo;
