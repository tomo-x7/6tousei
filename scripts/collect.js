import { database, close } from "./db.js";
import { sync, clean } from "../apps/worker/src/store.js";
import { fetchPosts } from "../apps/worker/src/sources.js";
const remote = process.argv.includes("--remote");
if (!["fx", "json", "mirror"].includes(process.env.SOURCE_MODE))
  throw Error("SOURCE_MODE=fx、json または mirror を指定してください");
try {
  const results = await sync(database(remote), process.env, fetchPosts);
  for (const result of results) {
    console.log(result);
    if (result.error) process.exitCode = 1;
  }
  await clean(database(remote));
} finally {
  close();
}
