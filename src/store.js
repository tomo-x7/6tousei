export const accounts = ["menya6tousei", "oyobidashi6star"];
export function insert(db, p) {
  return db
    .prepare(
      "INSERT OR IGNORE INTO posts(id,account,createdAt,text) VALUES(?,?,?,?)",
    )
    .bind(p.id, p.account, p.createdAt, p.text);
}
export async function sync(db, env, fetchPosts) {
  const stamp = new Date().toISOString();
  await Promise.all(
    accounts.map(async (account) => {
      const { results } = await db
        .prepare(
          "SELECT id FROM posts WHERE account=? ORDER BY createdAt DESC LIMIT 100",
        )
        .bind(account)
        .all();
      let posts = [],
        error = null;
      try {
        posts = await fetchPosts(
          account,
          env,
          new Set(results.map((p) => p.id)),
        );
        if (posts.failedCount) error = "一部取得失敗";
      } catch (cause) {
        if (env.LOCAL === "true") console.warn(cause.message);
        error = "取得失敗";
      }
      const writes = posts
        .filter((p) => p.account === account)
        .map((p) => insert(db, p));
      writes.push(
        db
          .prepare(
            "INSERT INTO sync VALUES(?,?,?,?) ON CONFLICT(account) DO UPDATE SET checked=excluded.checked,success=COALESCE(excluded.success,sync.success),error=excluded.error",
          )
          .bind(account, stamp, error ? null : stamp, error),
      );
      await db.batch(writes);
    }),
  );
  await clean(db);
}
export async function clean(db) {
  await db.batch([
    db
      .prepare("DELETE FROM posts WHERE createdAt < ?")
      .bind(new Date(Date.now() - 90 * 86400000).toISOString()),
    db.prepare("DELETE FROM reports WHERE date < date('now','-30 days')"),
  ]);
}
export function validReport(p, now = Date.now()) {
  if (
    !p ||
    !/^\d{4}-\d\d-\d\d$/.test(p.date) ||
    !/^[A-Z]$/.test(p.block) ||
    !Number.isInteger(p.minute) ||
    p.minute < 360 ||
    p.minute >= 1800
  )
    return false;
  const t = Date.parse(p.date + "T00:00:00+09:00") + p.minute * 60000;
  return (
    t <= now &&
    t >= now - 48 * 3600000 &&
    typeof p.block === "string" &&
    typeof p.date === "string"
  );
}
export function statusURL(s) {
  const m =
    /^https:\/\/(?:www\.)?(?:x|twitter)\.com\/(menya6tousei|oyobidashi6star)\/status\/(\d{1,20})\/?(?:[?#].*)?$/i.exec(
      s,
    );
  return m ? [m[1].toLowerCase(), m[2]] : null;
}
