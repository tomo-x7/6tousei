// Used only by the temporary, loopback Wrangler evaluation preview.
import { policy } from "../apps/worker/src/analysis.js";

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/health" && request.method === "GET")
      return new Response(null, { status: 204 });
    if (
      pathname !== "/evaluate" ||
      request.method !== "POST" ||
      !/^[\da-f]{64}$/.test(env.EVAL_BEARER ?? "") ||
      request.headers.get("Authorization") !== "Bearer " + env.EVAL_BEARER
    )
      return new Response(null, { status: 403 });
    try {
      const body = await request.text();
      if (!body.length || body.length > 80_000)
        return new Response(null, { status: 400 });
      const { model, input } = JSON.parse(body);
      if (model !== policy.model || !input || typeof input !== "object")
        return new Response(null, { status: 400 });
      const result = await env.AI.run(model, input);
      return Response.json(
        { success: true, result },
        {
          headers: { "Cache-Control": "no-store" },
        },
      );
    } catch {
      return new Response(null, { status: 502 });
    }
  },
};
