import { decodeJwt } from "jose";
export async function member(request, env) {
  const u = new URL(request.url);
  if (
    env.LOCAL === "true" &&
    u.protocol === "http:" &&
    ["127.0.0.1", "localhost"].includes(u.hostname)
  )
    return "local";
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) return null;
  // Access authenticates every request before it reaches this host.
  if (!env.ACCESS_TRUSTED_HOST) return null;
  if (
    u.origin !== "https://" + env.ACCESS_TRUSTED_HOST ||
    !/^[a-z0-9.-]+$/.test(env.ACCESS_TRUSTED_HOST)
  )
    return null;
  try {
    const { sub } = decodeJwt(token);
    return typeof sub === "string" && sub.trim() ? sub : null;
  } catch {
    return null;
  }
}
