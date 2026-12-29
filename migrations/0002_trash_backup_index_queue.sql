-- Trash, backups, a restartable indexing queue, and user-owned work-safe choices

ALTER TABLE users DROP COLUMN password_hash;

-- NULL means "let AI decide"; 0/1 is an explicit choice that AI must never overwrite.
ALTER TABLE reactions ADD COLUMN sfw_override INTEGER;
ALTER TABLE reactions ADD COLUMN deleted_at INTEGER;
ALTER TABLE reactions ADD COLUMN backed_up_at INTEGER;

-- index_job: 'full' (vision + embedding) or 'embed' (embedding only).
-- index_started_at: claim timestamp, 0 while queued.
ALTER TABLE reactions ADD COLUMN index_job TEXT NOT NULL DEFAULT 'full';
ALTER TABLE reactions ADD COLUMN index_started_at INTEGER NOT NULL DEFAULT 0;
ALTER TABLE reactions ADD COLUMN index_attempts INTEGER NOT NULL DEFAULT 0;

-- We cannot tell who marked existing items, so keep every NSFW mark as a user choice.
UPDATE reactions SET sfw_override = 0 WHERE sfw = 0;

-- Videos were never sent to vision before.
UPDATE reactions SET status = 'indexing' WHERE media_type = 'video' AND ai_caption IS NULL;

CREATE INDEX idx_reactions_queue ON reactions(index_started_at) WHERE status = 'indexing';
CREATE INDEX idx_reactions_deleted ON reactions(deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX idx_reactions_backup ON reactions(created_at) WHERE backed_up_at IS NULL;

DROP INDEX IF EXISTS idx_embeddings_user;
CREATE INDEX idx_embeddings_user_reaction ON reaction_embeddings(user_id, reaction_id);

-- Media whose reaction is gone: removed from R2 right away, from the backup after 30 days.
CREATE TABLE purged_media (
  key TEXT PRIMARY KEY,
  purged_at INTEGER NOT NULL,
  media_deleted INTEGER NOT NULL DEFAULT 0
);
