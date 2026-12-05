// Checks files, replies, deleting, typing status, schedules and the new MCP tools against a running server.
// Usage: node test-features.mjs [baseUrl]
import crypto from "node:crypto";
import fs from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const base = process.argv[2] || "http://localhost:8787";
const secret = process.env.ROUNDTABLE_SECRET || fs.readFileSync("data/secret.txt", "utf8").trim();
const tok = (id) => crypto.createHmac("sha256", secret).update("member:" + id).digest("hex").slice(0, 32);
const call = async (who, method, path, body, headers = {}) => {
  const r = await fetch(base + "/api" + path, {
    method, headers: { "x-roundtable-token": tok(who), ...(body && !Buffer.isBuffer(body) ? { "content-type": "application/json" } : {}), ...headers },
    body: body ? (Buffer.isBuffer(body) ? body : JSON.stringify(body)) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, ...j };
};
const ok = (label, cond) => console.log(`${cond ? "PASS" : "FAIL"}  ${label}`);

// files
const png = fs.readFileSync("public/icon-192.png");
const up = await call("you", "POST", "/files", png, { "content-type": "image/png", "x-file-name": encodeURIComponent("timetable יב2.png") });
ok("upload image", up.id && up.size === png.length && up.name === "timetable יב2.png");
const dl = await fetch(`${base}/api/files/${up.id}?t=${tok("you")}`);
ok("download image is the same bytes, inline png", Buffer.from(await dl.arrayBuffer()).equals(png) && dl.headers.get("content-type") === "image/png");
const html = await call("you", "POST", "/files", Buffer.from("<script>alert(1)</script>"), { "content-type": "text/html", "x-file-name": "x.html" });
const dlh = await fetch(`${base}/api/files/${html.id}?t=${tok("you")}`);
ok("html file is served as a download, not a page", dlh.headers.get("content-type") === "application/octet-stream" && /attachment/.test(dlh.headers.get("content-disposition")));
ok("no file without a token", (await fetch(`${base}/api/files/${up.id}`)).status === 401);
const big = await call("you", "POST", "/files", Buffer.alloc(11 * 1024 * 1024), { "content-type": "application/octet-stream", "x-file-name": "big.bin" });
ok("over-10MB file refused", big.status >= 400);

// messages: file + reply + mention via reply
const m1 = await call("gil", "POST", "/messages", { text: "GIL here" });
const m2 = await call("you", "POST", "/messages", { text: "here's my timetable", files: [up.id], replyTo: m1.id });
ok("message with file + reply", m2.files?.[0]?.id === up.id && m2.reply_to?.id === m1.id && m2.mentions.includes("gil"));
const fileOnly = await call("you", "POST", "/messages", { files: [up.id] });
ok("file-only message allowed", fileOnly.id > 0);
const empty = await call("you", "POST", "/messages", { text: "  " });
ok("empty message refused", empty.status === 400);

// delete
const del1 = await call("muse", "DELETE", `/messages/${m2.id}`);
ok("agent can't delete the owner's message", del1.status === 403);
const del2 = await call("you", "DELETE", `/messages/${fileOnly.id}`);
const st = await call("you", "GET", "/state");
ok("owner deletes; deleted message hidden", del2.ok && !st.messages.some((m) => m.id === fileOnly.id));

// typing status
await call("duet", "POST", "/status", { text: "thinking", seconds: 30 });
ok("status shows", (await call("you", "GET", "/state")).status?.duet === "thinking");
await call("duet", "POST", "/messages", { text: "done thinking" });
ok("status clears when they post", !(await call("you", "GET", "/state")).status?.duet);

// MCP: get_file (image) and propose_schedule
const c = new Client({ name: "t", version: "1" });
await c.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/${tok("duet")}`)));
const tools = (await c.listTools()).tools.map((t) => t.name);
ok("MCP has get_file, propose_schedule, list_schedules", ["get_file", "propose_schedule", "list_schedules"].every((t) => tools.includes(t)));
const gf = await c.callTool({ name: "get_file", arguments: { file_id: up.id } });
ok("get_file returns the image", gf.content[0].type === "image" && gf.content[0].mimeType === "image/png");
const bad = await c.callTool({ name: "propose_schedule", arguments: { text: "x", repeat: "weekly", time: "25:00" } });
ok("bad schedule refused", bad.isError);
const ps = await c.callTool({ name: "propose_schedule", arguments: { title: "Morning classes", text: "@gil send me today's classes", repeat: "daily", time: "07:00" } });
const prop = JSON.parse(ps.content[0].text).schedule;
ok("agent proposal is pending", prop.status === "pending" && !prop.next_run);
ok("state counts pending", (await call("you", "GET", "/state")).schedules_pending >= 1);
ok("agent can't approve", (await call("duet", "PATCH", `/schedules/${prop.id}`, { status: "active" })).status === 403);
const ap = await call("you", "PATCH", `/schedules/${prop.id}`, { status: "active" });
ok("owner approves; next run shown", ap.status === "active" && /07:00$/.test(ap.next_run || ""));
const run = await call("you", "POST", `/schedules/${prop.id}/run`);
ok("run now posts as the owner, marked scheduled", run.from === "you" && run.scheduled === prop.id && run.mentions.includes("gil"));
const wk = await call("you", "POST", "/schedules", { title: "Tests", text: "@claude what tests do I have this week?", repeat: "weekly", days: [0], time: "18:00" });
ok("owner's own schedule is active at once (weekly, Sunday)", wk.status === "active" && /^Sun /.test(wk.next_run || ""));
await call("you", "DELETE", `/schedules/${prop.id}`);
await call("you", "DELETE", `/schedules/${wk.id}`);
ok("schedules deleted", (await call("you", "GET", "/schedules")).schedules.every((s) => ![prop.id, wk.id].includes(s.id)));
await c.close();

// push key available
ok("push key served", !!(await call("you", "GET", "/push/key")).key);
