-- github_account (SQLite)
CREATE TABLE IF NOT EXISTS github_account (  /* APP DEVELOPER TRUST (#1164). When each GitHub account's signing keys were last fetched (github_signing_key), and the error if the fetch failed (a missing account, rate limit). */
  login      TEXT PRIMARY KEY,
  fetched_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  keys       INTEGER NOT NULL DEFAULT 0,
  error      TEXT
);
