-- app_access (SQLite)
CREATE TABLE IF NOT EXISTS app_access (  /* APP DATA GUARD (#1158/1). An app's request to read another (private) app's tables, from its manifest "access": {"reads": [...]}. status: pending (recorded at install), approved or denied (the user, on the Apps page). Only approved rows of an app that is itself private take effect. */
  app          TEXT NOT NULL,
  target       TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending',
  requested_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  decided_at   TEXT,
  PRIMARY KEY (app, target)
);
