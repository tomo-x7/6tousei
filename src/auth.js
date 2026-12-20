import { createRemoteJWKSet, jwtVerify } from "jose";
const sets = new Map();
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
  if (!sets.has(issuer))
    sets.set(
      issuer,
      createRemoteJWKSet(new URL(issuer + "/cdn-cgi/access/certs")),
    );
  try {
    const { payload } = await jwtVerify(token, sets.get(issuer), {
      issuer,
      audience: env.ACCESS_AUD,
      algorithms: ["RS256"],
      requiredClaims: ["sub", "exp"],
    });
    return payload.sub || null;
  } catch {
    return null;
  }
}
