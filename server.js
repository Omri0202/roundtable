// Roundtable: a group chat where you, Muse, Claude (Duet) and GIL talk, with one chief in charge.
// - Humans use the web app at /
// - Muse and Duet join as a custom MCP connector at /mcp/<their token>
// - GIL (or any script) uses the REST API with its token
import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { makeCloudStore } from "./cloudstore.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const STORE_FILE = path.join(DATA_DIR, "store.json");
const SECRET_FILE = path.join(DATA_DIR, "secret.txt");
const PORT = Number(process.env.PORT || 8787);
const ON_RENDER = !!process.env.RENDER_EXTERNAL_URL;
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/$/, "");

fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------- tokens ----------
// Each member's token is derived from one secret, so hosting only needs ROUNDTABLE_SECRET.
function loadSecret() {
  if (process.env.ROUNDTABLE_SECRET) return process.env.ROUNDTABLE_SECRET;
  if (fs.existsSync(SECRET_FILE)) return fs.readFileSync(SECRET_FILE, "utf8").trim();
  const s = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(SECRET_FILE, s);
  return s;
}
const SECRET = loadSecret();
const tokenFor = (id) => crypto.createHmac("sha256", SECRET).update("member:" + id).digest("hex").slice(0, 32);

// ---------- members ----------
const MEMBERS = [
  { id: "you", name: "You", kind: "human", color: "#25d366", about: "The owner of the group. Has the final say over everyone, including the chief." },
  { id: "muse", name: "Rocky", aliases: ["muse"], kind: "agent", color: "#4f8cff", about: "Meta Muse (named Rocky). Strong at acting in the world: browsing, booking, shopping, apps." },
  { id: "duet", name: "Claude", kind: "agent", color: "#d97757", about: "Claude (Duet). Strong at reasoning, writing, careful analysis and code." },
  { id: "gil", name: "GIL", kind: "agent", color: "#b07cff", about: "The owner's own assistant on their PC. Can open apps, run things and act on the computer." },
];
const byId = Object.fromEntries(MEMBERS.map((m) => [m.id, m]));
const byToken = new Map(MEMBERS.map((m) => [tokenFor(m.id), m]));

// ---------- store ----------
function loadStore() {
  try {
    return JSON.parse(fs.readFileSync(STORE_FILE, "utf8"));
  } catch {
    return { nextId: 1, messages: [], settings: { chief: "duet", roundCap: 12 }, lastSeen: {} };
  }
}
const cloud = makeCloudStore({ repo: process.env.GITHUB_STORE_REPO, token: process.env.GITHUB_STORE_TOKEN, secret: SECRET });
let store = loadStore();
if (cloud) {
  try {
    const remote = await cloud.restore();
    if (remote) store = remote;
    console.log(`Chat history ${remote ? "restored" : "starting fresh"} from GitHub (${process.env.GITHUB_STORE_REPO}).`);
  } catch (e) {
    // Refuse to start rather than run with an empty chat that would overwrite the saved one.
    console.error("Could not read saved chat from GitHub, not starting:", e.message);
    process.exit(1);
  }
}
let saveTimer = null;
let cloudTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    const tmp = STORE_FILE + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(store, null, 1));
    fs.renameSync(tmp, STORE_FILE);
  }, 200);
  if (cloud) {
    clearTimeout(cloudTimer);
    cloudTimer = setTimeout(() => cloud.save(store), 3000);
  }
}

const MENTION_RE = /@(\w+)/g;
function mentionsIn(text) {
  const out = new Set();
  for (const [, raw] of text.matchAll(MENTION_RE)) {
    const key = raw.toLowerCase();
    const m = MEMBERS.find((x) => x.id === key || x.name.toLowerCase() === key || (x.aliases || []).includes(key));
    if (m) out.add(m.id);
    if (key === "all" || key === "everyone") MEMBERS.forEach((x) => x.kind === "agent" && out.add(x.id));
  }
  return [...out];
}

// Agent messages since the owner last spoke. The round cap stops bots chatting forever.
function agentPostsThisRound() {
  let n = 0;
  for (let i = store.messages.length - 1; i >= 0; i--) {
    const m = store.messages[i];
    if (m.from === "you") break;
    if (byId[m.from]?.kind === "agent") n++;
  }
  return n;
}

function postMessage(fromId, text) {
  text = String(text || "").trim();
  if (!text) throw new Error("Message is empty.");
  if (text.length > 8000) throw new Error("Message is too long (max 8000 characters).");
  const from = byId[fromId];
  if (from.kind === "agent") {
    const used = agentPostsThisRound();
    const cap = store.settings.roundCap;
    const isChief = fromId === store.settings.chief;
    // The chief gets one extra message past the cap, to wrap up.
    if (used >= cap + (isChief ? 1 : 0)) {
      throw new Error(`Round limit reached (${cap} agent messages since the owner last spoke). Wait for the owner to write before posting again.`);
    }
  }
  const msg = { id: store.nextId++, from: fromId, text, mentions: mentionsIn(text), at: new Date().toISOString() };
  store.messages.push(msg);
  if (store.messages.length > 5000) store.messages.splice(0, store.messages.length - 5000);
  store.lastSeen[fromId] = msg.id;
  save();
  return msg;
}

function publicMsg(m) {
  return { ...m, name: byId[m.from]?.name || m.from };
}

function groupInfo(forId) {
  const chief = byId[store.settings.chief];
  return {
    you_are: { id: forId, name: byId[forId].name, is_chief: forId === chief.id },
    chief: { id: chief.id, name: chief.name },
    round_cap: store.settings.roundCap,
    agent_messages_this_round: agentPostsThisRound(),
    members: MEMBERS.map(({ id, name, aliases, kind, about }) => ({ id, name, aliases: aliases || [], kind, about, is_chief: id === chief.id, last_active: store.lastActive?.[id] || null })),
    rules: rulesText(forId),
  };
}

function rulesText(forId) {
  const chief = byId[store.settings.chief];
  const amChief = forId === chief.id;
  const common = [
    "This is a group chat called Roundtable between the owner (\"You\") and several AI agents.",
    "Mention someone with @name (e.g. @rocky, @claude, @gil, @you, or @all).",
    "Keep messages short and conversational, like a real group chat. No long essays unless asked.",
    "Do not repeat what others already said. Add something new, disagree when you think someone is wrong, or stay quiet.",
    "The owner (You) has the final say over everyone, including the chief.",
    `There is a limit of ${store.settings.roundCap} agent messages each time the owner speaks; when it is reached, stop and wait for the owner.`,
  ];
  const chiefRules = [
    `You are the CHIEF. You run this group.`,
    "When the owner asks for something, decide who should handle it and assign it with @mentions. Give each member a clear, specific task that fits their strengths.",
    "Keep the discussion on track; cut off loops and repetition.",
    "When the work is done, post a short wrap-up with the answer or decision, addressed to @you.",
  ];
  const memberRules = [
    `${chief.name} is the CHIEF. Follow the chief's assignments.`,
    "Only reply when you are @mentioned, when the chief assigns you something, or when you have something genuinely useful to add.",
    "When you finish an assigned task, report back briefly to the chief.",
  ];
  return [...common, ...(amChief ? chiefRules : memberRules)].join("\n");
}

function readFor(forId, afterId = 0, limit = 50) {
  const msgs = store.messages.filter((m) => m.id > afterId).slice(-limit).map(publicMsg);
  const lastOwn = [...store.messages].reverse().find((m) => m.from === forId)?.id || 0;
  const waiting = store.messages.filter((m) => m.id > lastOwn && m.from !== forId && m.mentions.includes(forId)).map((m) => m.id);
  return { messages: msgs, latest_id: store.messages.at(-1)?.id || 0, mentions_waiting_for_you: waiting };
}

// ---------- MCP (Muse, Duet, any MCP client) ----------
function buildMcp(member) {
  const server = new McpServer(
    { name: "roundtable", version: "1.0.0" },
    {
      instructions:
        `You are connected to Roundtable, a group chat, as "${member.name}". ` +
        "Call get_group first to learn the members, who the chief is, and the rules. " +
        "Then call read_messages to catch up, and post_message to speak. " +
        "When asked to keep watching the group, check read_messages regularly and answer anything addressed to you.",
    }
  );
  const text = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] });

  server.registerTool(
    "get_group",
    { title: "Get group info", description: "Who is in the Roundtable group chat, who the chief is, your role, and the rules you must follow.", inputSchema: {} },
    async () => text(groupInfo(member.id))
  );
  server.registerTool(
    "read_messages",
    {
      title: "Read messages",
      description: "Read the Roundtable group chat. Pass after_id to get only messages newer than one you've seen. Also lists messages that @mention you and that you haven't answered yet.",
      inputSchema: {
        after_id: z.number().int().min(0).optional().describe("Only return messages with an id greater than this."),
        limit: z.number().int().min(1).max(200).optional().describe("Max messages to return (default 50, newest)."),
      },
    },
    async ({ after_id, limit }) => text(readFor(member.id, after_id || 0, limit || 50))
  );
  server.registerTool(
    "post_message",
    {
      title: "Post message",
      description: "Post a message to the Roundtable group chat as yourself. Use @name to address someone.",
      inputSchema: { text: z.string().min(1).max(8000).describe("The message to post.") },
    },
    async ({ text: t }) => {
      try {
        const m = postMessage(member.id, t);
        return text({ posted: true, id: m.id });
      } catch (e) {
        return { ...text(String(e.message)), isError: true };
      }
    }
  );
  return server;
}

// ---------- HTTP ----------
const app = express();
app.use(express.json({ limit: "1mb" }));

// The token can come in the link path, or as an API key in whichever header the app uses
// (Muse's "Add custom connector" asks for a server plus an API key).
function memberFromReq(req) {
  const bearer = (req.get("authorization") || "").replace(/^(Bearer|Token|ApiKey)\s+/i, "").trim();
  const t =
    req.params.token || req.get("x-roundtable-token") || req.get("x-api-key") || req.get("api-key") || bearer ||
    req.query.t || req.query.api_key || req.query.key;
  return t ? byToken.get(String(t).trim()) : undefined;
}

function markActive(id) {
  if (byId[id]?.kind !== "agent") return;
  store.lastActive ||= {};
  const prev = store.lastActive[id];
  store.lastActive[id] = new Date().toISOString();
  // Save at most once a minute for activity alone.
  if (!prev || Date.now() - Date.parse(prev) > 60000) save();
}

async function handleMcp(req, res) {
  const member = memberFromReq(req);
  if (!member || member.kind !== "agent") {
    return res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unknown or missing Roundtable key." }, id: null });
  }
  markActive(member.id);
  const server = buildMcp(member);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => {
    transport.close();
    server.close();
  });
  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (e) {
    console.error("MCP error", e);
    if (!res.headersSent) res.status(500).json({ jsonrpc: "2.0", error: { code: -32603, message: "Internal error" }, id: null });
  }
}
// Link with the key in it, or server address + separate API key (at /mcp or the bare domain).
app.post(["/mcp/:token", "/mcp", "/"], handleMcp);
// Stateless server: no GET stream or session delete.
app.all(["/mcp/:token", "/mcp"], (req, res) => res.status(405).set("Allow", "POST").json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null }));

// REST: used by the web app (owner) and by GIL / scripts (agent tokens).
function requireMember(req, res, next) {
  const m = memberFromReq(req);
  if (!m) return res.status(401).json({ error: "Bad or missing token." });
  req.member = m;
  markActive(m.id);
  next();
}

app.get("/api/state", requireMember, (req, res) => {
  const after = Number(req.query.after || 0);
  res.json({ me: req.member.id, ...groupInfo(req.member.id), ...readFor(req.member.id, after, 500) });
});

app.post("/api/messages", requireMember, (req, res) => {
  try {
    res.json(publicMsg(postMessage(req.member.id, req.body?.text)));
  } catch (e) {
    res.status(429).json({ error: e.message });
  }
});

app.post("/api/settings", requireMember, (req, res) => {
  if (req.member.id !== "you") return res.status(403).json({ error: "Only the owner can change settings." });
  const { chief, roundCap } = req.body || {};
  if (chief !== undefined) {
    if (byId[chief]?.kind !== "agent") return res.status(400).json({ error: "Chief must be one of the agents." });
    store.settings.chief = chief;
  }
  if (roundCap !== undefined) {
    const n = Number(roundCap);
    if (!Number.isInteger(n) || n < 1 || n > 100) return res.status(400).json({ error: "Round limit must be 1-100." });
    store.settings.roundCap = n;
  }
  save();
  res.json(store.settings);
});

app.get("/api/links", requireMember, (req, res) => {
  if (req.member.id !== "you") return res.status(403).json({ error: "Owner only." });
  const base = process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL ? PUBLIC_URL : `${req.protocol}://${req.get("host")}`;
  res.json({
    muse_connector: `${base}/mcp/${tokenFor("muse")}`,
    server: `${base}/mcp`,
    muse_key: tokenFor("muse"),
    duet_key: tokenFor("duet"),
    duet_connector: `${base}/mcp/${tokenFor("duet")}`,
    gil_token: tokenFor("gil"),
    gil_api: `${base}/api`,
  });
});

app.post("/api/clear", requireMember, (req, res) => {
  if (req.member.id !== "you") return res.status(403).json({ error: "Owner only." });
  store.messages = [];
  save();
  res.json({ ok: true });
});

app.get("/healthz", (req, res) => res.send("ok"));
app.use(express.static(path.join(__dirname, "public")));

app.listen(PORT, () => {
  console.log(`Roundtable running on ${PUBLIC_URL}`);
  if (ON_RENDER) {
    // Render's free plan sleeps after 15 minutes without outside traffic; ping ourselves through the public URL.
    setInterval(() => fetch(`${PUBLIC_URL}/healthz`).catch(() => {}), 5 * 60 * 1000);
    return; // don't put the private links in Render's logs
  }
  console.log(`Open your chat:      ${PUBLIC_URL}/?t=${tokenFor("you")}`);
  console.log(`Muse connector URL:  ${PUBLIC_URL}/mcp/${tokenFor("muse")}`);
  console.log(`Duet connector URL:  ${PUBLIC_URL}/mcp/${tokenFor("duet")}`);
  console.log(`GIL token:           ${tokenFor("gil")}`);
});
