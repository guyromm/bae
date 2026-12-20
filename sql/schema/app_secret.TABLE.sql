-- app_secret (SQLite)
CREATE TABLE IF NOT EXISTS app_secret (  /* APP DATA GUARD (#1158/1). An app's settings declared secret in manifest config.keys (site logins). Written from the Settings page; read only by the engine, which hands a value to the owning app's collector on request (scraper:secret-get). No app's SQL can read this table, and it is not part of config export, backups of _meta or P2P. */
  app        TEXT NOT NULL,
  key        TEXT NOT NULL,
  value      TEXT,
  updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (app, key)
);
