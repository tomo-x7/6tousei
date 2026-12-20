ALTER TABLE posts ADD COLUMN analysis TEXT;
CREATE TABLE ai_budget(day TEXT PRIMARY KEY, used INTEGER NOT NULL);
CREATE INDEX pending_analysis ON posts(account,createdAt DESC) WHERE analysis IS NULL;
