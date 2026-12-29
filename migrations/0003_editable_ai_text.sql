-- 1 when the user rewrote the AI caption, tags or image text. Bulk re-indexing leaves those alone.
ALTER TABLE reactions ADD COLUMN ai_edited INTEGER NOT NULL DEFAULT 0;
