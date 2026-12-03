-- The operator's record of who uses the service. Never Garmin tokens or health data.
--
-- Written in the subset SQLite (D1) and PostgreSQL 15+ both accept, so the same
-- file creates the schema on either. Timestamps are ISO-8601 UTC strings passed
-- as parameters: SQLite stores them as text, PostgreSQL parses them.

CREATE TABLE IF NOT EXISTS users (
  user_id TEXT NOT NULL PRIMARY KEY,
  garmin_profile_id BIGINT,
  garmin_domain TEXT,
  display_name TEXT,
  full_name TEXT,
  status TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  linked_at TIMESTAMPTZ NOT NULL,
  last_seen_at TIMESTAMPTZ,
  link_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS user_events (
  id TEXT NOT NULL PRIMARY KEY,
  user_id TEXT,
  type TEXT NOT NULL,
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS user_events_user ON user_events (user_id, created_at);
CREATE INDEX IF NOT EXISTS user_events_created ON user_events (created_at);

CREATE TABLE IF NOT EXISTS usage_daily (
  user_id TEXT NOT NULL,
  day TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  writes INTEGER NOT NULL DEFAULT 0,
  errors INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

CREATE INDEX IF NOT EXISTS usage_daily_day ON usage_daily (day);
