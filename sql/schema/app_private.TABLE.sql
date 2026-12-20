-- app_private (SQLite)
CREATE TABLE IF NOT EXISTS app_private (  /* APP DATA GUARD (#1158/1). One row per installed app whose manifest declares "private": true, mirrored at every install. Every object named with that prefix (its own raw table <prefix>r included) is readable and writable only by the app itself, by apps the user approved in app_access, and by the engine; the SQLite authorizer enforces it (src/db/app-guard.js). A private app's tables are never offered over P2P. */
  app        TEXT PRIMARY KEY,
  prefix     TEXT NOT NULL,
  since      TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
