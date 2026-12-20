import { database, close } from "./db.js";
import { sync } from "../src/store.js";
import { fetchPosts } from "../src/sources.js";
const remote = process.argv.includes("--remote");
if (!["json", "mirror"].includes(process.env.SOURCE_MODE))
  throw Error("SOURCE_MODE=json または mirror を指定してください");
try {
  await sync(database(remote), process.env, async (...args) => {
    try {
      const posts = await fetchPosts(...args);
      console.log(args[0], posts.length, "件追加候補、失敗", posts.failedCount);
      if (posts.failedCount) process.exitCode = 1;
      return posts;
    } catch (err) {
      console.error(args[0], err.message);
      process.exitCode = 1;
      throw err;
    }
  });
} finally {
  close();
}
