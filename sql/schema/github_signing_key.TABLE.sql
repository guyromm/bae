-- github_signing_key (SQLite)
CREATE TABLE IF NOT EXISTS github_signing_key (  /* APP DEVELOPER TRUST (#1164). The public SSH signing keys a GitHub account publishes (GET api.github.com/users/<login>/ssh_signing_keys, public, no token), refreshed at most once a day per account. A commit signed by one of these keys is attributed to that account: its developer is verified. Accounts looked up: the engine's release signer account (_meta release_signers_github_user), each app's manifest "developers" list and homepage owner, and GitHub noreply author emails. */
  login      TEXT NOT NULL,
  key_b64    TEXT NOT NULL,
  title      TEXT,
  fetched_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (login, key_b64)
);
