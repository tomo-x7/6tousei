CREATE TABLE forecast_log (
  id INTEGER PRIMARY KEY, capturedAt INTEGER NOT NULL,
  version TEXT NOT NULL UNIQUE, model TEXT NOT NULL,
  days TEXT NOT NULL, blocks TEXT NOT NULL
);
CREATE INDEX forecast_time ON forecast_log(capturedAt);
