-- reports is a SQLite rowid table. Its composite primary key permits multiple
-- NULL members on the same date, preserving each observation after unlinking.
CREATE INDEX reports_with_member ON reports(date) WHERE member IS NOT NULL;
