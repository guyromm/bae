CREATE TABLE IF NOT EXISTS p2p_app_card (  /* APP CARDS FROM PEERS (#37/10). What an app offered by a peer is, before it is installed: its name, texts, sites and logo as the offering peer sent them, one row per app (the newest; a card from a trusted peer is never replaced by a stranger's). Shown on Home and the Apps page only while the app is not installed; an installed app's card comes from its own code. A claim by the peer, not verified. */
  slug        TEXT PRIMARY KEY,
  head        TEXT,                          -- the app version the card describes
  name        TEXT,
  tagline     TEXT,
  description TEXT,
  category    TEXT,
  domains     TEXT,                          -- JSON array: the sites the app captures from
  icon        TEXT,                          -- data:image/(png|jpeg|webp);base64, at most 64 KB; NULL = none
  from_name   TEXT,                          -- display name of the peer that sent it
  trusted     INTEGER NOT NULL DEFAULT 0,    -- 1 = that peer was in a trust group
  fetched_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
