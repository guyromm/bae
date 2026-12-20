-- app_trust (SQLite)
CREATE TABLE IF NOT EXISTS app_trust (  /* APP DEVELOPER TRUST (#1164). Apps whose developers the user has been asked about: a row means the first-enable prompt was answered (how = 'prompt'), or the app was already in use when this check arrived and its developers at that time were trusted for it (how = 'existing', at head). An app without a row asks before it is first enabled. */
  app        TEXT PRIMARY KEY,
  how        TEXT NOT NULL,
  head       TEXT,
  decided_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
