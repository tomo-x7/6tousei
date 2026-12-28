import { contextFor, policy, requestPostEvents } from "./analysis.js";
import { validatedEvents } from "./post-events.js";

// Opt-in jobs are written by authorized D1 operators. This path never mutates posts.
export async function runPostEventEvaluation(db, ai, now) {
  if (!ai) return;
  const day = new Date(now).toISOString().slice(0, 10);
  const limit = policy.dailyLimit - policy.liveReserve;
  const { results: jobs } = await db
    .prepare(
      `UPDATE post_event_eval SET state='processing' WHERE (batch,id) IN
     (SELECT batch,id FROM post_event_eval WHERE state='pending' AND expiresAt>? ORDER BY expiresAt
      LIMIT min(4,max(0,?-COALESCE((SELECT used FROM ai_budget WHERE day=?),0))))
     RETURNING batch,id`,
    )
    .bind(now, limit, day)
    .all();
  if (new Date(now).getUTCMinutes() === 0)
    await db
      .prepare("DELETE FROM post_event_eval WHERE expiresAt<=?")
      .bind(now)
      .run();
  await Promise.all(
    jobs.map(async ({ batch, id }) => {
      const save = (state, value) =>
        db
          .prepare(
            "UPDATE post_event_eval SET state=?, result=? WHERE batch=? AND id=? AND state='processing'",
          )
          .bind(state, value, batch, id)
          .run();
      try {
        const { results: posts } = await db
          .prepare(
            "SELECT id,account,createdAt,text FROM posts WHERE id=? AND account IN ('menya6tousei','oyobidashi6star')",
          )
          .bind(id)
          .all();
        const post = posts[0];
        if (!post) throw Error("missing evaluation post");
        const { results: quota } = await db
          .prepare(
            "INSERT INTO ai_budget(day,used) VALUES(?,1) ON CONFLICT(day) DO UPDATE SET used=ai_budget.used+1 WHERE ai_budget.used<? RETURNING used",
          )
          .bind(day, limit)
          .all();
        if (!quota.length) {
          await save("pending", null);
          return;
        }
        const { results: previous } = await db
          .prepare(
            "SELECT id,account,createdAt,text FROM posts WHERE account=? AND createdAt<? ORDER BY createdAt DESC LIMIT ?",
          )
          .bind(post.account, post.createdAt, policy.contextCount)
          .all();
        const context = contextFor(post, previous);
        const raw = await requestPostEvents(ai, post, context);
        const { events } = validatedEvents(post, raw, context);
        const candidates = (typeof raw === "string" ? JSON.parse(raw) : raw)
          .events;
        await save("done", JSON.stringify({ id, events, candidates }));
      } catch {
        await save("failed", JSON.stringify({ id, failed: true }));
      }
    }),
  );
}
