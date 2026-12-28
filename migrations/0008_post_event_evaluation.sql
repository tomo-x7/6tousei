CREATE TABLE post_event_eval (
  batch TEXT NOT NULL,
  id TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending',
  result TEXT,
  expiresAt INTEGER NOT NULL,
  PRIMARY KEY(batch,id)
);
CREATE INDEX pending_post_event_eval ON post_event_eval(expiresAt) WHERE state='pending';
