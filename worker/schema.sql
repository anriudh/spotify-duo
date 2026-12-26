CREATE TABLE IF NOT EXISTS users (
  id               TEXT PRIMARY KEY,
  display_name     TEXT NOT NULL,
  device_token     TEXT,
  pending_state    TEXT,
  refresh_token    TEXT,
  access_token     TEXT,
  token_expires_at INTEGER,
  last_forced_at   INTEGER NOT NULL DEFAULT 0,
  -- account_id from GET /v1/me: the one Spotify account this row belongs to.
  spotify_account_id TEXT
);

CREATE TABLE IF NOT EXISTS playback (
  user_id        TEXT PRIMARY KEY REFERENCES users(id),
  is_playing     INTEGER NOT NULL DEFAULT 0,
  track_name     TEXT,
  artist_name    TEXT,
  album_name     TEXT,
  album_art_url  TEXT,
  track_uri      TEXT,
  album_uri      TEXT,
  device_name    TEXT,
  device_type    TEXT,
  progress_ms    INTEGER,
  duration_ms    INTEGER,
  polled_at      INTEGER NOT NULL DEFAULT 0,
  last_active_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_device_token ON users(device_token);
CREATE UNIQUE INDEX IF NOT EXISTS idx_users_spotify_account ON users(spotify_account_id);

-- IDs are opaque. Real names live only in display_name, set from the app via POST /me.
INSERT OR IGNORE INTO users (id, display_name) VALUES ('person_a', 'Person A'), ('person_b', 'Person B');
INSERT OR IGNORE INTO playback (user_id) VALUES ('person_a'), ('person_b');
