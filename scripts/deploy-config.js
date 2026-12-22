import { readFileSync, writeFileSync } from "node:fs";
import { parse } from "jsonc-parser";

const account = process.env.CLOUDFLARE_ACCOUNT_ID;
const errors = [];
const config = parse(readFileSync("wrangler.jsonc", "utf8"), errors, {
  allowTrailingComma: true,
});
if (
  errors.length ||
  config.routes?.length !== 1 ||
  !config.routes[0].custom_domain
)
  throw Error("Expected one custom domain in wrangler.jsonc");
const [route] = config.routes;

async function list(path, label) {
  const response = await fetch("https://api.cloudflare.com/client/v4/" + path, {
    headers: { Authorization: "Bearer " + process.env.CLOUDFLARE_API_TOKEN },
    redirect: "error",
  });
  const data = await response.json();
  if (!response.ok || !data.success || !Array.isArray(data.result)) {
    console.warn(
      label +
        " lookup failed (HTTP " +
        response.status +
        ", code " +
        data.errors?.[0]?.code +
        ")",
    );
    return [];
  }
  return data.result;
}

// Avoid replacing domain records when the expected binding already exists.
const domains = await list(
  `accounts/${account}/workers/domains?service=${config.name}&environment=production`,
  "Worker domains",
);
if (
  domains.some(
    (d) =>
      d.hostname === route.pattern &&
      d.service === config.name &&
      d.environment === "production" &&
      d.enabled !== false,
  )
) {
  console.log(
    "Confirmed existing production domain binding for " + route.pattern,
  );
  delete config.routes;
} else {
  console.log(
    "No confirmed production binding. Checking parent zone visibility.",
  );
  const zones = await list("zones?name=" + route.zone_name, "Zones");
  const zone = zones.find(
    (z) => z.name === route.zone_name && z.account?.id === account,
  );
  if (!zone?.id)
    throw Error(
      `Cannot see ${route.zone_name} in the Worker account. Check Zone Read, Workers Routes Edit, token zone scope and zone ownership, or bind the domain to this Worker in Cloudflare.`,
    );
  console.log("Resolved parent zone in the Worker account.");
  route.zone_id = zone.id;
  delete route.zone_name;
}
// Bind remote inference only on production deploys. Local dev stays offline.
if (config.vars.AI_ENABLED === "true") config.ai = { binding: "AI" };
writeFileSync("wrangler.local.ci.json", JSON.stringify(config));
