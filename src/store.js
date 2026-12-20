export const accounts = ["menya6tousei", "oyobidashi6star"];
export function insert(db, p) {
  return db
    .prepare(
      "INSERT OR IGNORE INTO posts(id,account,createdAt,text) VALUES(?,?,?,?)",
    )
    .bind(p.id, p.account, p.createdAt, p.text);
}
export async function sync(db, env, fetchPosts, now = Date.now()) {
  return Promise.all(
    accounts.map(async (account) => {
      const fx = env.SOURCE_MODE === "fx";
      const prev = fx
        ? (
            await db
              .prepare("SELECT * FROM sync WHERE account=?")
              .bind(account)
              .all()
          ).results[0]
        : null;
      if (prev?.retryAt > now)
        return { account, skip: true, retryAt: prev.retryAt };
      const { results } = await db
        .prepare(
          "SELECT id FROM posts WHERE account=? ORDER BY createdAt DESC LIMIT ?",
        )
        .bind(account, fx ? 30 : 100)
        .all();
      const known = new Set(results.map((p) => p.id));
      let posts = [],
        error = null,
        provider = env.SOURCE_MODE ?? null,
        failures = 0,
        retryAt = 0,
        backupAt = prev?.backupAt ?? 0;
      try {
        posts = await fetchPosts(account, env, known);
        if (posts.failedCount) error = "一部取得失敗";
      } catch (cause) {
        if (env.LOCAL === "true") console.warn(cause.message);
        error =
          "取得失敗" +
          (Number.isInteger(cause.status) ? " HTTP " + cause.status : "");
        if (fx) {
          failures = (prev?.failures ?? 0) + 1;
          retryAt = Math.max(
            now + Math.min(15, 2 ** (failures - 1)) * 60000,
            cause.retryAt || 0,
          );
          // The backup also uses FxTwitter for individual posts. Respect rate limits.
          if (
            env.FX_FALLBACK === "teapawt" &&
            now >= backupAt &&
            cause.status !== 429 &&
            !cause.retryAt
          ) {
            backupAt = now + 300000;
            try {
              posts = await fetchPosts(
                account,
                { ...env, SOURCE_MODE: "teapawt" },
                known,
              );
              provider = "teapawt";
              error = posts.failedCount ? "予備取得が一部失敗" : null;
            } catch (backup) {
              retryAt = Math.max(retryAt, backup.retryAt || 0);
              error += "・予備取得失敗";
            }
          } else if (prev?.provider === "teapawt" && backupAt > now) {
            provider = "teapawt";
          }
        }
      }
      const stamp = new Date(Math.max(now, Date.now())).toISOString();
      const writes = posts
        .filter((p) => p.account === account)
        .map((p) => insert(db, p));
      writes.push(
        db
          .prepare(
            "INSERT INTO sync(account,checked,success,error,provider,failures,retryAt,backupAt) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(account) DO UPDATE SET checked=excluded.checked,success=COALESCE(excluded.success,sync.success),error=excluded.error,provider=excluded.provider,failures=excluded.failures,retryAt=excluded.retryAt,backupAt=excluded.backupAt",
          )
          .bind(
            account,
            stamp,
            error ? null : stamp,
            error,
            provider,
            failures,
            retryAt,
            backupAt,
          ),
      );
      await db.batch(writes);
      if (env.POLL_METRICS === "true") {
        const finished = Date.now();
        console.log(
          JSON.stringify({
            event: "poll",
            account,
            provider,
            failures,
            error,
            elapsedMs: finished - now,
            newCount: posts.length,
            lagMs: known.size
              ? posts.map((p) => finished - Date.parse(p.createdAt))
              : [],
          }),
        );
      }
      return { account, provider, error, newCount: posts.length };
    }),
  );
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
