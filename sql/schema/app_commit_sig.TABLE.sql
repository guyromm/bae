-- app_commit_sig (SQLite)
CREATE TABLE IF NOT EXISTS app_commit_sig (  /* APP DEVELOPER TRUST (#1164). One row per commit of an app's git store: who wrote it and whether its SSH signature verifies, cached so the Apps page does not re-verify every commit. status: unsigned | bad | signed (a valid ed25519 signature; key_b64 is the signing public key, matched against GitHub accounts' published signing keys in github_signing_key). parents is a space-separated list, so the history can be walked from this table alone. */
  scraper_id      TEXT NOT NULL,
  sha             TEXT NOT NULL,
  parents         TEXT NOT NULL DEFAULT '',
  author_name     TEXT,
  author_email    TEXT,
  committer_name  TEXT,
  committer_email TEXT,
  time            INTEGER,
  status          TEXT NOT NULL,
  key_b64         TEXT,
  fingerprint     TEXT,
  PRIMARY KEY (scraper_id, sha)
);
