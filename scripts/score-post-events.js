import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { forecast, isPrepCandidate } from "../apps/worker/src/forecast.js";
import { serviceDate } from "./forecast-data.js";

const normalized = (value) =>
  value?.normalize("NFKC").replace(/[\s「」『』《》]+/g, "");

function ruleEvents(post) {
  const at = Date.parse(post.createdAt);
  const days = forecast([post], new Date(at), { useAI: false, usePrep: true });
  const events = [];
  for (const row of days) {
    const withDate = (event) =>
      events.push({ ...event, serviceDate: row.date });
    if (row.status === "closed") withDate({ kind: "closed" });
    if (row.status === "ended") withDate({ kind: "ended" });
    if (row.start != null && !row.estimatedStart)
      withDate({ kind: "opening", minute: row.start });
    else if (
      row.status === "open" &&
      !row.calls.length &&
      row.signupStatus === "unknown"
    )
      withDate({ kind: "opening" });
    if (row.signupStatus === "started")
      withDate({ kind: "signup_start", minute: row.signup });
    if (row.signupStatus === "closed") withDate({ kind: "signup_end" });
    if (row.signupStatus === "free") withDate({ kind: "signup_free" });
    if (row.calls.length)
      withDate({ kind: "call", blocks: row.calls.map(({ block }) => block) });
    if (row.menu && !row.menu.startsWith("候補："))
      for (const menu of row.menu.split("・")) withDate({ kind: "menu", menu });
  }
  if (post.account === "menya6tousei" && isPrepCandidate(post.text))
    events.push({ kind: "preparation", serviceDate: serviceDate(at) });
  return events;
}

function relation(actual, expected, level) {
  if (actual.kind !== expected.kind) return false;
  if (level === "kind") return true;
  if (actual.serviceDate !== expected.serviceDate) return false;
  if (level === "date") return true;
  return (
    (expected.minute == null || actual.minute === expected.minute) &&
    (expected.correctsId == null ||
      actual.correctsId === expected.correctsId) &&
    (!expected.blocks ||
      (Array.isArray(actual.blocks) &&
        [...new Set(actual.blocks)].sort().join("") ===
          [...new Set(expected.blocks)].sort().join("")))
  );
}

function matches(expected, actual, level) {
  // This is a maximum one-to-one matching, so duplicates cannot raise recall.
  const assigned = new Map();
  function assign(index, seen) {
    for (const [i, event] of actual.entries()) {
      if (seen.has(i) || !relation(event, expected[index], level)) continue;
      seen.add(i);
      if (!assigned.has(i) || assign(assigned.get(i), seen)) {
        assigned.set(i, index);
        return true;
      }
    }
    return false;
  }
  expected.forEach((_, index) => assign(index, new Set()));
  return assigned.size;
}

function metrics(rows) {
  const outcomes = {};
  for (const level of ["kind", "date", "exact"]) {
    let hits = 0,
      expectedCount = 0,
      actualCount = 0,
      perfect = 0;
    for (const row of rows) {
      const expected = row.events.filter((event) => event.kind !== "menu");
      const actual = row.actual.filter((event) => event.kind !== "menu");
      const hit = matches(expected, actual, level);
      hits += hit;
      expectedCount += expected.length;
      actualCount += actual.length;
      if (hit === expected.length && hit === actual.length) perfect++;
    }
    const ratio = (n, d) => (d ? Number((n / d).toFixed(4)) : null);
    outcomes[level] = {
      expected: expectedCount,
      emitted: actualCount,
      matched: hits,
      allCorrectPosts: perfect,
      precision: ratio(hits, actualCount),
      recall: ratio(hits, expectedCount),
      f1: ratio(2 * hits, expectedCount + actualCount),
    };
  }
  const timed = rows.flatMap((row) =>
    row.events
      .filter((event) => event.minute != null)
      .map((expected) => ({ expected, actual: row.actual })),
  );
  const corrections = rows.flatMap((row) =>
    row.events
      .filter((event) => event.correctsId)
      .map((expected) => ({ expected, actual: row.actual })),
  );
  const menus = rows.flatMap((row) =>
    row.events
      .filter((e) => e.kind === "menu")
      .map((expected) => ({ expected, actual: row.actual })),
  );
  const confirmedDays = (events) =>
    new Set(
      events
        .filter(({ kind }) =>
          [
            "opening",
            "opening_correction",
            "signup_start",
            "signup_end",
            "signup_free",
            "call",
          ].includes(kind),
        )
        .map(({ serviceDate: date }) => date),
    );
  const falseOpenDays = rows.reduce((count, row) => {
    const expected = confirmedDays(row.events);
    return (
      count +
      [...confirmedDays(row.actual)].filter((date) => !expected.has(date))
        .length
    );
  }, 0);
  return {
    posts: rows.length,
    outcomes,
    falseOpenDays,
    explicitTime: {
      expected: timed.length,
      matched: timed.filter(({ expected, actual }) =>
        actual.some(
          (event) =>
            relation(event, expected, "date") &&
            event.minute === expected.minute,
        ),
      ).length,
    },
    correctionTarget: {
      expected: corrections.length,
      matched: corrections.filter(({ expected, actual }) =>
        actual.some((event) => relation(event, expected, "exact")),
      ).length,
    },
    referenceMenu: {
      expected: menus.length,
      matched: menus.filter(({ expected, actual }) =>
        actual.some(
          (event) =>
            event.kind === "menu" &&
            event.serviceDate === expected.serviceDate &&
            normalized(event.menu) === normalized(expected.menu),
        ),
      ).length,
    },
  };
}

export function scorePostEvents(history, references, results) {
  const posts = new Map(history.map((post) => [post.id, post]));
  const models = new Map((results?.rows ?? []).map((row) => [row.id, row]));
  const reviewed = references.rows.filter((row) => row.grade === "reviewed");
  if (new Set(reviewed.map(({ id }) => id)).size !== reviewed.length)
    throw Error("評価ラベルに投稿の重複があります");
  const rules = reviewed.map((row) => {
    const post = posts.get(row.id);
    if (!post) throw Error("評価対象の投稿が収録データにありません");
    return { ...row, actual: ruleEvents(post) };
  });
  const available = rules.filter(
    (row) =>
      !models.get(row.id)?.failed && Array.isArray(models.get(row.id)?.events),
  );
  const score = (rows) => ({
    total: metrics(rows),
    strata: Object.fromEntries(
      [...new Set(rows.map((row) => row.stratum))]
        .sort()
        .map((key) => [
          key,
          metrics(rows.filter((row) => row.stratum === key)),
        ]),
    ),
  });
  return {
    inputs: {
      reviewed: reviewed.length,
      ambiguous: references.rows.length - reviewed.length,
      modelAvailable: results ? available.length : null,
    },
    rules: score(rules),
    ...(results
      ? {
          rulesCommon: score(available),
          modelCommon: score(
            available.map((row) => ({
              ...row,
              actual: models.get(row.id).events,
            })),
          ),
        }
      : {}),
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    const [history, labels, results, extra] = process.argv.slice(2);
    if (!history || !labels || extra)
      throw Error(
        "node scripts/score-post-events.js private/history.json private/event-labels.json [private/event-results.json]",
      );
    const read = (path) => JSON.parse(readFileSync(path, "utf8"));
    console.log(
      JSON.stringify(
        scorePostEvents(
          read(history),
          read(labels),
          results ? read(results) : null,
        ),
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(
      error instanceof SyntaxError
        ? "入力のJSONを確認してください"
        : error.message,
    );
    process.exitCode = 1;
  }
}
