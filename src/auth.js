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
  if (!token || !/^[a-z0-9-]+$/.test(env.ACCESS_TEAM || "") || !env.ACCESS_AUD)
    return null;
  const issuer = "https://" + env.ACCESS_TEAM + ".cloudflareaccess.com";
  // Access authenticates every request before it reaches this host.
  if (!env.ACCESS_TRUSTED_HOST) return null;
  if (
    u.origin !== "https://" + env.ACCESS_TRUSTED_HOST ||
    !/^[a-z0-9.-]+$/.test(env.ACCESS_TRUSTED_HOST)
  )
    return null;
  try {
    const { iss, aud, exp, nbf, sub } = decodeJwt(token);
    const now = Math.floor(Date.now() / 1000);
    if (
      iss !== issuer ||
      !(Array.isArray(aud)
        ? aud.includes(env.ACCESS_AUD)
        : aud === env.ACCESS_AUD) ||
      !Number.isFinite(exp) ||
      exp <= now ||
      (nbf !== undefined && (!Number.isFinite(nbf) || nbf > now)) ||
      typeof sub !== "string" ||
      !sub.trim()
    )
      return null;
    return sub;
  } catch {
    return null;
  }
}
