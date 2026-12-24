import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { analyzeNext, decoded, policy } from "../apps/worker/src/analysis.js";
import { forecast, outcomes } from "../apps/worker/src/forecast.js";
import { inferPhotoPrep } from "../apps/worker/src/photo-prep.js";
import { todayOpenModel, tuning } from "../apps/worker/src/tuning.js";

const photoUrl = "https://pbs.twimg.com/media/Example?format=jpg&name=small";

test("空本文の写真も判定し、写真の日次上限には別枠を適用する", async (t) => {
  const sql = new DatabaseSync(":memory:");
  t.after(() => sql.close());
  for (const file of ["0001_init", "0002_analysis", "0007_post_photo"])
    sql.exec(readFileSync(`migrations/${file}.sql`, "utf8"));
  const db = {
    prepare(query) {
      const statement = sql.prepare(query);
      return {
        bind(...args) {
          return {
            all: () => ({ results: statement.all(...args) }),
            run: () => statement.run(...args),
          };
        },
      };
    },
  };
  const time = "2026-12-18T08:30:00.000Z";
  t.mock.method(Date, "now", () => Date.parse(time));
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(Uint8Array.of(255, 216, 255), {
        headers: { "content-type": "image/jpeg" },
      }),
  );
  const insert = sql.prepare(
    "INSERT INTO posts(id,account,createdAt,text,photoUrl) VALUES(?,'menya6tousei',?,'',?)",
  );
  const ai = {
    run: t.mock.fn(async () => ({ response: { preparing: true } })),
  };
  insert.run("first", time, photoUrl);
  assert.equal(await analyzeNext(db, ai, { scheduled: true }), "ok");
  const analysis = sql.prepare("SELECT analysis FROM posts WHERE id=?");
  assert.equal(JSON.parse(analysis.get("first").analysis).photoState, "prep");
  assert.equal(
    JSON.parse(analysis.get("first").analysis).hints.photoPrep,
    true,
  );
  sql
    .prepare("UPDATE ai_budget SET used=? WHERE day='2026-12-18:photo'")
    .run(policy.photoDailyLimit);
  insert.run("later", time, photoUrl);
  assert.equal(await analyzeNext(db, ai, { scheduled: true }), "skipped");
  assert.equal(JSON.parse(analysis.get("later").analysis).photoState, "limit");
  assert.equal(
    sql.prepare("SELECT used FROM ai_budget WHERE day='2026-12-18'").get().used,
    1,
  );
  assert.equal(ai.run.mock.callCount(), 1);
});

test("写真の入力は制限した画像データと本文で、判定以外は拒否する", async () => {
  const post = { photoUrl, text: "" };
  const request = async (url, options) => {
    assert.equal(url, photoUrl);
    assert.equal(options.redirect, "error");
    return new Response(Uint8Array.of(255, 216, 255), {
      headers: { "content-type": "image/jpeg" },
    });
  };
  const ai = {
    async run(model, body) {
      assert.equal(model, policy.model);
      assert.deepEqual(body.messages[1].content[1], {
        type: "image_url",
        image_url: { url: "data:image/jpeg;base64,/9j/" },
      });
      return { response: '{"preparing":true}' };
    },
  };
  assert.equal(await inferPhotoPrep(ai, policy.model, post, request), true);
  await assert.rejects(
    inferPhotoPrep(
      { run: async () => ({ response: { preparing: true, start: "19:00" } }) },
      policy.model,
      post,
      request,
    ),
    /invalid photo analysis/,
  );
  await assert.rejects(
    inferPhotoPrep(
      ai,
      policy.model,
      post,
      async () =>
        new Response(new Uint8Array(256 * 1024 + 1), {
          headers: { "content-type": "image/jpeg" },
        }),
    ),
    /photo too large/,
  );
});

test("写真は当日の営業予測だけを補正し、公式告知や取消を優先する", () => {
  const post = (id, hour, text, hints) => ({
    id,
    createdAt: `2026-12-18T${hour}:00+09:00`,
    account: "menya6tousei",
    text,
    hints,
  });
  const photo = decoded({
    ...post("photo", "17:30", ""),
    photoUrl,
    analysis: JSON.stringify({
      version: policy.version,
      hints: { photoPrep: true },
    }),
  });
  assert.equal("photoUrl" in photo, false);
  const now = new Date("2026-12-18T18:00:00+09:00");
  const options = {
    openModel: todayOpenModel,
    showBeforePrepDistribution: true,
  };
  const noHint = { ...photo, hints: { photoPrep: false } };
  const baseline = forecast([noHint], now, options);
  const withPhoto = forecast([photo], now, options);
  assert.equal(withPhoto[0].status, "unknown");
  assert.equal(
    withPhoto[0].openProbability,
    Math.min(99, baseline[0].openProbability + tuning.photoPrepBoost),
  );
  assert.equal(withPhoto[0].start, baseline[0].start);
  assert.equal(withPhoto[0].signup, baseline[0].signup);
  assert.deepEqual(withPhoto.slice(1), baseline.slice(1));
  assert.deepEqual(outcomes([photo], now), []);
  for (const [at, extra, useAI] of [
    [now, [post("cancel", "17:45", "準備は中止します")], true],
    [now, [post("official", "17:45", "20時から営業します")], true],
    [new Date("2026-12-18T22:00:00+09:00"), [], true],
    [now, [], false],
  ]) {
    assert.doesNotMatch(
      forecast([photo, ...extra], at, { ...options, useAI })[0].reason,
      /写真から/,
    );
  }
});
