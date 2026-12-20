-- Prior observations cannot be reconstructed. Leave their timestamps NULL.
ALTER TABLE posts ADD COLUMN firstSeenAt INTEGER;
ALTER TABLE posts ADD COLUMN provider TEXT;
ALTER TABLE posts ADD COLUMN initial INTEGER;
ALTER TABLE posts ADD COLUMN analyzedAt INTEGER;
CREATE TRIGGER analysis_recorded AFTER UPDATE OF analysis ON posts
BEGIN
  UPDATE posts SET analyzedAt = CASE WHEN NEW.analysis IS NULL THEN NULL
    ELSE CAST(strftime('%s','now') AS INTEGER)*1000 + CAST(substr(strftime('%f','now'),4,3) AS INTEGER) END
  WHERE id=NEW.id;
END;

CREATE TABLE poll_log (
  id INTEGER PRIMARY KEY, startedAt INTEGER NOT NULL, finishedAt INTEGER NOT NULL,
  account TEXT NOT NULL, provider TEXT NOT NULL, status INTEGER, error TEXT,
  newCount INTEGER NOT NULL, retryAt INTEGER NOT NULL, scheduledAt INTEGER
);
CREATE INDEX poll_time ON poll_log(startedAt);
