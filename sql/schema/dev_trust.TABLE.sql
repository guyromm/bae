-- dev_trust (SQLite)
CREATE TABLE IF NOT EXISTS dev_trust (  /* APP DEVELOPER TRUST (#1164). The user's trust in a developer: dev is 'gh:<login>' (verified through GitHub signing keys), 'key:<fingerprint>' (signed by a key no known GitHub account publishes) or 'email:<address>' (unsigned commits); app is the app slug, or '*' for everything from this developer. A P2P update of an app applies by itself only when every developer in its history is trusted for it; otherwise it waits on the Apps page. Engine-only: no app's SQL can read or write it. */
  dev        TEXT NOT NULL,
  app        TEXT NOT NULL,
  how        TEXT NOT NULL DEFAULT 'user',
  decided_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (dev, app)
);
