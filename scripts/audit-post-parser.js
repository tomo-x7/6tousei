import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  callBlocksAt,
  forecast,
  outcomes,
} from "../apps/worker/src/forecast.js";
import { collectSessions } from "./backtest-blocks.js";

const summarize = (rows) => ({
  days: rows.length,
  closures: rows.filter((d) => !d.open).length,
  openings: rows.filter((d) => d.start !== null).length,
  signups: rows.filter((d) => d.signup !== null).length,
  menus: rows.filter((d) => d.menu).length,
  calls: rows.reduce((total, day) => total + day.calls.length, 0),
  approximateOpening: rows.filter((d) => d.startApproximate).length,
  approximateSignup: rows.filter((d) => d.signupApproximate).length,
});

function compareSnapshots(posts, dates, previousForecast, now) {
  const feeds = ["menya6tousei", "oyobidashi6star"].map((account) =>
    posts
      .filter((post) => post.account === account)
      .map((post) => ({ ...post, ms: Date.parse(post.createdAt) }))
      .sort((a, b) => a.ms - b.ms),
  );
  const byHour = {};
  for (const hour of [12, 18, 21, 24, 27]) {
    const counts = {
      snapshots: 0,
      bothKnown: 0,
      changed: 0,
      gained: 0,
      lost: 0,
    };
    for (const date of dates) {
      const at = Date.parse(date + "T00:00:00+09:00") + hour * 3_600_000;
      if (at > now) continue;
      const visible = feeds.flatMap((feed, index) =>
        feed
          .filter(
            (post) => Math.max(post.ms, post.firstSeenAt ?? post.ms) <= at,
          )
          .slice(index ? -90 : -260)
          .map((post) =>
            post.hints && post.analyzedAt > at
              ? { ...post, hints: undefined }
              : post,
          ),
      );
      const [previous] = previousForecast(visible, new Date(at));
      const [current] = forecast(visible, new Date(at));
      const prior = previous.estimatedStart ? null : previous.start;
      const next = current.estimatedStart ? null : current.start;
      counts.snapshots++;
      if (prior != null && next != null) {
        counts.bothKnown++;
        if (prior !== next) counts.changed++;
      }
      if (prior == null && next != null) counts.gained++;
      if (prior != null && next == null) counts.lost++;
    }
    byHour[hour] = counts;
  }
  return byHour;
}

try {
  const [input, previousParser, extra] = process.argv.slice(2);
  if (!input || extra)
    throw Error(
      "node scripts/audit-post-parser.js private/history.json [private/previous-parser.mjs]",
    );
  const posts = JSON.parse(readFileSync(input, "utf8"));
  if (!Array.isArray(posts)) throw Error("履歴は JSON 配列です");
  const now = new Date();
  const current = outcomes(posts, now, { metadata: true });
  const calls = posts
    .filter(
      (post) =>
        post.account === "oyobidashi6star" &&
        Date.parse(post.createdAt) <= +now,
    )
    .map((post) => callBlocksAt(post.text, Date.parse(post.createdAt)).length);
  const result = {
    current: summarize(current),
    callPosts: {
      previous: collectSessions(posts, { legacyParser: true }).counts
        .postsWithCall,
      current: calls.filter(Boolean).length,
      calledBlocks: calls.reduce((sum, count) => sum + count, 0),
      paired: calls.filter((count) => count > 1).length,
    },
  };
  if (previousParser) {
    const { outcomes: previousOutcomes, forecast: previousForecast } =
      await import(pathToFileURL(resolve(previousParser)).href);
    const baseline = previousOutcomes(posts, now, { metadata: true });
    const before = new Map(baseline.map((d) => [d.date, d]));
    const shared = current.filter((day) => before.has(day.date));
    result.previous = summarize(baseline);
    result.overlap = {
      days: shared.length,
      added: current.length - shared.length,
      removed: before.size - shared.length,
      changed: Object.fromEntries(
        ["open", "start", "signup", "menu", "calls"].map((field) => [
          field,
          shared.filter(
            (day) =>
              JSON.stringify(day[field]) !==
              JSON.stringify(before.get(day.date)[field]),
          ).length,
        ]),
      ),
    };
    result.openingSnapshots = compareSnapshots(
      posts,
      new Set([...before.keys(), ...current.map((day) => day.date)]),
      previousForecast,
      now,
    );
  }
  console.log(JSON.stringify(result, null, 2));
} catch (error) {
  console.error(
    error instanceof SyntaxError
      ? "入力の形式を確認してください"
      : error.message,
  );
  process.exitCode = 1;
}
