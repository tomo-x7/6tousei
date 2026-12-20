CREATE TABLE posts(id TEXT PRIMARY KEY,account TEXT NOT NULL,createdAt TEXT NOT NULL,text TEXT NOT NULL);
CREATE INDEX by_account ON posts(account,createdAt DESC);
CREATE INDEX by_time ON posts(createdAt DESC);
CREATE TABLE sync(account TEXT PRIMARY KEY,checked TEXT,success TEXT,error TEXT);
CREATE TABLE reports(date TEXT, member TEXT, block TEXT, minute INTEGER, PRIMARY KEY(date,member));
