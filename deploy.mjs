// Creates or updates the Roundtable service on Render's free plan.
// Reads RENDER_API_KEY and GITHUB_STORE_TOKEN from .env, and the chat secret from data/secret.txt
// (so the links you already have keep working). Nothing secret is printed.
// Usage: node deploy.mjs [--workspace=<owner id>]
import fs from "node:fs";

const env = Object.fromEntries(
  fs.readFileSync(".env", "utf8").split(/\r?\n/).filter((l) => /^\w+=/.test(l)).map((l) => [l.split("=")[0], l.slice(l.indexOf("=") + 1).trim()])
);
const KEY = env.RENDER_API_KEY;
const SERVICE = "roundtable";
const REPO = "https://github.com/Omri0202/roundtable";
const DATA_REPO = "Omri0202/roundtable-data";
if (!KEY || !env.GITHUB_STORE_TOKEN) throw new Error("RENDER_API_KEY and GITHUB_STORE_TOKEN must be in .env");
const secret = fs.readFileSync("data/secret.txt", "utf8").trim();

async function render(method, path, body) {
  const r = await fetch("https://api.render.com/v1" + path, {
    method,
    headers: { Authorization: `Bearer ${KEY}`, Accept: "application/json", "content-type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`Render said ${r.status} to ${method} ${path}: ${text.slice(0, 400)}`);
  return text ? JSON.parse(text) : null;
}

// Check the storage token can actually reach the data repo before deploying.
const gh = await fetch(`https://api.github.com/repos/${DATA_REPO}`, {
  headers: { Authorization: `Bearer ${env.GITHUB_STORE_TOKEN}`, "User-Agent": "roundtable", Accept: "application/vnd.github+json" },
});
if (!gh.ok) throw new Error(`The GitHub token can't open ${DATA_REPO} (${gh.status}).`);
const perms = (await gh.json()).permissions || {};
console.log(`• GitHub token reaches ${DATA_REPO} (push: ${!!perms.push})`);

const owners = (await render("GET", "/owners?limit=50")).map((o) => o.owner);
const want = process.argv.find((a) => a.startsWith("--workspace="))?.split("=")[1];
const owner = want ? owners.find((o) => o.id === want) : owners.find((o) => /roundtable/i.test(o.name || ""));
if (!owner) {
  console.log("Workspaces:\n" + owners.map((o) => `  ${o.id}  ${o.name}`).join("\n"));
  throw new Error("No workspace named Roundtable; run again with --workspace=<id>.");
}
const services = (await render("GET", `/services?ownerId=${owner.id}&limit=50`)).map((s) => s.service);
const others = services.filter((s) => s.name !== SERVICE && s.serviceDetails?.plan === "free" && !s.suspended?.startsWith?.("suspended"));
console.log(`• workspace: ${owner.name} (${owner.id})` + (others.length ? `; other free services here: ${others.map((s) => s.name).join(", ")}` : ""));

const envVars = [
  { key: "ROUNDTABLE_SECRET", value: secret },
  { key: "GITHUB_STORE_REPO", value: DATA_REPO },
  { key: "GITHUB_STORE_TOKEN", value: env.GITHUB_STORE_TOKEN },
  { key: "NODE_VERSION", value: "22" },
  ...(env.VAPID_PUBLIC && env.VAPID_PRIVATE
    ? [{ key: "VAPID_PUBLIC", value: env.VAPID_PUBLIC }, { key: "VAPID_PRIVATE", value: env.VAPID_PRIVATE }]
    : []),
];

let service = services.find((s) => s.name === SERVICE);
if (!service) {
  service = (
    await render("POST", "/services", {
      type: "web_service", name: SERVICE, ownerId: owner.id, repo: REPO, branch: "main", autoDeployTrigger: "commit",
      envVars,
      serviceDetails: {
        runtime: "node", plan: "free", region: "frankfurt", numInstances: 1, healthCheckPath: "/healthz",
        previews: { generation: "off" },
        envSpecificDetails: { buildCommand: "npm ci", startCommand: "npm start" },
      },
    })
  ).service;
  console.log("• created the Render service");
} else {
  await render("PUT", `/services/${service.id}/env-vars`, envVars);
  await render("POST", `/services/${service.id}/deploys`, {});
  console.log("• updated the Render service and started a deploy");
}
const url = service.serviceDetails.url.replace(/\/$/, "");
fs.writeFileSync("data/render.json", JSON.stringify({ owner_id: owner.id, service_id: service.id, url }, null, 2));

console.log("• waiting for it to go live (a few minutes)…");
for (let i = 0; i < 80; i++) {
  await new Promise((r) => setTimeout(r, 10000));
  const [d] = (await render("GET", `/services/${service.id}/deploys?limit=1`)).map((x) => x.deploy);
  if (d?.status === "live") { console.log(`• live at ${url}`); process.exit(0); }
  if (/failed|canceled/.test(d?.status || "")) throw new Error(`Deploy ${d.status}. Check the logs in Render.`);
}
throw new Error("Still not live after ~13 minutes; check Render.");
