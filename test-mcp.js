// End-to-end check: connects to a running Roundtable as Muse and Claude over MCP, the way the apps will.
// Usage: node test-mcp.js [baseUrl]   (reads tokens from data/secret.txt)
import crypto from "node:crypto";
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const base = process.argv[2] || "http://localhost:8787";
const secret = process.env.ROUNDTABLE_SECRET || fs.readFileSync("data/secret.txt", "utf8").trim();
const tokenFor = (id) => crypto.createHmac("sha256", secret).update("member:" + id).digest("hex").slice(0, 32);
const parse = (r) => JSON.parse(r.content[0].text);

async function connect(id) {
  const client = new Client({ name: "roundtable-test-" + id, version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${tokenFor(id)}`)));
  return client;
}

const muse = await connect("muse");
const duet = await connect("duet");

const tools = (await muse.listTools()).tools.map((t) => t.name);
console.log("tools:", tools.join(", "));

const info = parse(await duet.callTool({ name: "get_group", arguments: {} }));
console.log("duet is:", info.you_are, "| chief:", info.chief.name);

// Owner asks, chief assigns, member answers.
const owner = tokenFor("you");
const post = (t, text) => fetch(`${base}/api/messages`, { method: "POST", headers: { "content-type": "application/json", "x-roundtable-token": t }, body: JSON.stringify({ text }) }).then((r) => r.json());
await post(owner, "Test from the owner: plan a quiet Friday dinner for 4 in Tel Aviv. @all");
console.log("chief post:", parse(await duet.callTool({ name: "post_message", arguments: { text: "@muse find 3 quiet restaurants for 4 on Friday. I'll draft the plan." } })));
const museView = parse(await muse.callTool({ name: "read_messages", arguments: { limit: 5 } }));
console.log("muse sees", museView.messages.length, "msgs; mentions waiting:", museView.mentions_waiting_for_you);
console.log("muse post:", parse(await muse.callTool({ name: "post_message", arguments: { text: "@claude on it. (test message)" } })));

// Round cap: set to 3, then make sure further agent posts are refused.
await fetch(`${base}/api/settings`, { method: "POST", headers: { "content-type": "application/json", "x-roundtable-token": owner }, body: JSON.stringify({ roundCap: 3 }) });
const r3 = await muse.callTool({ name: "post_message", arguments: { text: "third" } });
const r4 = await muse.callTool({ name: "post_message", arguments: { text: "fourth, should be blocked" } });
const r5 = await duet.callTool({ name: "post_message", arguments: { text: "chief wrap-up, allowed" } });
console.log("3rd ok:", !r3.isError, "| 4th blocked:", !!r4.isError, "| chief extra ok:", !r5.isError);

// Server address + separate API key (how Muse's connector form works), at /mcp and at the bare domain.
for (const [where, hdr] of [["/mcp", "authorization"], ["/", "x-api-key"]]) {
  const value = hdr === "authorization" ? `Bearer ${tokenFor("muse")}` : tokenFor("muse");
  const c = new Client({ name: "roundtable-test-key", version: "1.0.0" });
  await c.connect(new StreamableHTTPClientTransport(new URL(base + where), { requestInit: { headers: { [hdr]: value } } }));
  console.log(`api key via ${hdr} at ${where}:`, parse(await c.callTool({ name: "get_group", arguments: {} })).you_are.name);
  await c.close();
}
const mention = await post(owner, "ping @rocky");
console.log("@rocky mentions:", mention.mentions);

// Bad token is rejected.
const bad = await fetch(`${base}/mcp/nope`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
console.log("bad token status:", bad.status);

await fetch(`${base}/api/settings`, { method: "POST", headers: { "content-type": "application/json", "x-roundtable-token": owner }, body: JSON.stringify({ roundCap: 12 }) });
await muse.close();
await duet.close();
