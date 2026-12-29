-- Reaction Vault D1 SQLite Schema (WEUR)

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  name TEXT,
  password_hash TEXT,
  google_sub TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  verifier TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_settings (
  user_id TEXT PRIMARY KEY,
  ingest_token TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL,
  rotated_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS reactions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  r2_key TEXT,
  r2_thumbnail_key TEXT,
  content_hash TEXT,
  media_type TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  file_name TEXT,
  width INTEGER,
  height INTEGER,
  source_url TEXT,
  source_author TEXT,
  source_text TEXT,
  ai_caption TEXT,
  ai_vibes TEXT,
  ai_ocr_text TEXT,
  user_notes TEXT,
  search_text TEXT NOT NULL,
  sfw INTEGER NOT NULL DEFAULT 1,
  favorite INTEGER NOT NULL DEFAULT 0,
  use_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  status TEXT NOT NULL DEFAULT 'ready',
  error_message TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_reactions_user_created ON reactions(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_reactions_user_hash ON reactions(user_id, content_hash);

CREATE TABLE IF NOT EXISTS reaction_embeddings (
  reaction_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  embedding BLOB NOT NULL,
  FOREIGN KEY (reaction_id) REFERENCES reactions(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_embeddings_user ON reaction_embeddings(user_id);
