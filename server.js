// Roundtable: a group chat where you, Rocky (Muse), Claude and GIL talk, with one chief in charge.
// - Humans use the web app at /
// - Muse and Claude join as a custom MCP connector at /mcp (token in the path or as an API key)
// - GIL (or any script) uses the REST API with its token
import express from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { createRequire } from "node:module";
const webpush = createRequire(import.meta.url)("web-push");
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { makeCloudStore } from "./cloudstore.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const STORE_FILE = path.join(DATA_DIR, "store.json");
const SECRET_FILE = path.join(DATA_DIR, "secret.txt");
const FILES_DIR = path.join(DATA_DIR, "files");
const PORT = Number(process.env.PORT || 8787);
const ON_RENDER = !!process.env.RENDER_EXTERNAL_URL;
const PUBLIC_URL = (process.env.PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`).replace(/\/$/, "");
const TZ = process.env.ROUNDTABLE_TZ || "Asia/Jerusalem";
const MAX_FILE = 10 * 1024 * 1024;

fs.mkdirSync(FILES_DIR, { recursive: true });

// Local .env (on Render the same names come from the service's env vars).
try {
  for (const line of fs.readFileSync(path.join(__dirname, ".env"), "utf8").split(/\r?\n/)) {
    const m = line.match(/^(\w+)=(.*)$/);
    if (m && !process.env[m[1]] && /^VAPID_/.test(m[1])) process.env[m[1]] = m[2].trim();
  }
} catch {}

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
  { id: "duet", name: "Claude", kind: "agent", color: "#d97757", about: "Claude. Strong at reasoning, writing, careful analysis, planning and code." },
  { id: "gil", name: "GIL", kind: "agent", color: "#b07cff", about: "The owner's own assistant on their PC. Can open apps, run things and act on the computer, but only when the owner asks him directly (or through a schedule the owner approved)." },
];
const byId = Object.fromEntries(MEMBERS.map((m) => [m.id, m]));
const byToken = new Map(MEMBERS.map((m) => [tokenFor(m.id), m]));

// ---------- store ----------
function freshStore() {
  return { nextId: 1, messages: [], settings: { chief: "duet", roundCap: 12 }, lastSeen: {}, lastActive: {}, files: {}, schedules: [], push: [], version: 1 };
}
function loadStore() {
  try {
    return JSON.parse(fs.readFileSync(STORE_FILE, "utf8"));
  } catch {
    return freshStore();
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
store = { ...freshStore(), ...store };
store.settings = { chief: "duet", roundCap: 12, ...store.settings };

let saveTimer = null;
let cloudTimer = null;
function save({ quiet = false } = {}) {
  if (!quiet) store.version = (store.version || 0) + 1;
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

// ---------- messages ----------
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
    if (byId[m.from]?.kind === "agent" && !m.deleted) n++;
  }
  return n;
}

function postMessage(fromId, text, { replyTo = null, files = [], scheduled = null } = {}) {
  text = String(text || "").trim();
  files = (Array.isArray(files) ? files : []).filter((f) => store.files[f]).slice(0, 10);
  if (!text && !files.length) throw new Error("Message is empty.");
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
  const reply = replyTo ? store.messages.find((m) => m.id === Number(replyTo)) : null;
  const msg = {
    id: store.nextId++, from: fromId, text, mentions: mentionsIn(text), at: new Date().toISOString(),
    ...(reply ? { replyTo: reply.id } : {}),
    ...(files.length ? { files } : {}),
    ...(scheduled ? { scheduled } : {}),
  };
  // Replying to someone counts as addressing them.
  if (reply && reply.from !== fromId && !msg.mentions.includes(reply.from)) msg.mentions.push(reply.from);
  store.messages.push(msg);
  if (store.messages.length > 5000) store.messages.splice(0, store.messages.length - 5000);
  store.lastSeen[fromId] = msg.id;
  clearStatus(fromId);
  save();
  if (from.kind === "agent") notifyOwner(msg);
  return msg;
}

function publicFile(id) {
  const f = store.files[id];
  return f ? { id: f.id, name: f.name, type: f.type, size: f.size } : null;
}

function publicMsg(m) {
  const out = { ...m, name: byId[m.from]?.name || m.from };
  if (m.files) out.files = m.files.map(publicFile).filter(Boolean);
  if (m.replyTo) {
    const r = store.messages.find((x) => x.id === m.replyTo);
    out.reply_to = r
      ? { id: r.id, from: r.from, name: byId[r.from]?.name || r.from, text: r.deleted ? "(deleted)" : (r.text || (r.files?.length ? "📎 file" : "")).slice(0, 160) }
      : { id: m.replyTo, text: "(older message)" };
  }
  return out;
}

// ---------- typing / working status (not saved) ----------
const status = {};
function setStatus(id, text, seconds = 120) {
  if (!text) delete status[id];
  else status[id] = { text: String(text).slice(0, 60), until: Date.now() + Math.min(600, Math.max(5, seconds)) * 1000 };
}
function clearStatus(id) {
  delete status[id];
}
function liveStatus() {
  const out = {};
  for (const [id, s] of Object.entries(status)) if (s.until > Date.now()) out[id] = s.text;
  return out;
}

function groupInfo(forId) {
  const chief = byId[store.settings.chief];
  return {
    you_are: { id: forId, name: byId[forId].name, is_chief: forId === chief.id },
    chief: { id: chief.id, name: chief.name },
    round_cap: store.settings.roundCap,
    agent_messages_this_round: agentPostsThisRound(),
    members: MEMBERS.map(({ id, name, aliases, kind, about }) => ({
      id, name, aliases: aliases || [], kind, about, is_chief: id === chief.id, last_active: store.lastActive?.[id] || null,
    })),
    status: liveStatus(),
    rules: rulesText(forId),
    timezone: TZ,
    now_local: localNow().label,
  };
}

function rulesText(forId) {
  const chief = byId[store.settings.chief];
  const amChief = forId === chief.id;
  const common = [
    "This is a group chat called Roundtable between the owner (\"You\") and several AI agents.",
    "Mention someone with @name (e.g. @rocky, @claude, @gil, @you, or @all).",
    "Keep messages short and conversational, like a real group chat. No long essays unless asked. Markdown (bold, lists, links) is shown nicely.",
    "Do not repeat what others already said. Add something new, disagree when you think someone is wrong, or stay quiet.",
    "The owner (You) has the final say over everyone, including the chief.",
    `There is a limit of ${store.settings.roundCap} agent messages each time the owner speaks; when it is reached, stop and wait for the owner.`,
    `Roundtable has SCHEDULES: messages it posts by itself at set times (${TZ} time), as if the owner wrote them. Anyone can propose one; the owner approves it before it runs. A schedule whose text starts with @gil makes GIL do that job on the PC at that time; @claude or @rocky wakes them with that request.`,
    "Messages can carry files (images, PDFs, text). Use get_file to look at one.",
  ];
  const chiefRules = [
    `You are the CHIEF. You run this group.`,
    "When the owner asks for something, decide who should handle it and assign it with @mentions. Give each member a clear, specific task that fits their strengths.",
    "For anything that must happen at a set time or repeat (every morning, every Sunday...), propose a schedule instead of promising to remember.",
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
  const msgs = store.messages.filter((m) => m.id > afterId && !m.deleted).slice(-limit).map(publicMsg);
  const lastOwn = [...store.messages].reverse().find((m) => m.from === forId)?.id || 0;
  const waiting = store.messages.filter((m) => m.id > lastOwn && !m.deleted && m.from !== forId && m.mentions.includes(forId)).map((m) => m.id);
  return { messages: msgs, latest_id: store.messages.at(-1)?.id || 0, mentions_waiting_for_you: waiting };
}

// ---------- files ----------
const SAFE_INLINE = /^(image\/(png|jpeg|gif|webp)|application\/pdf|text\/plain|audio\/(mpeg|mp4|ogg|webm|wav)|video\/(mp4|webm))$/;
const TEXTY = /^(text\/|application\/(json|xml|csv))/;

async function saveFile(fromId, name, type, buf) {
  if (!buf.length) throw new Error("The file is empty.");
  if (buf.length > MAX_FILE) throw new Error("Files can be up to 10 MB.");
  const id = crypto.randomBytes(9).toString("base64url");
  fs.writeFileSync(path.join(FILES_DIR, id), buf);
  if (cloud) await cloud.putBlob(id, buf);
  store.files[id] = { id, name: String(name || "file").slice(0, 120), type: String(type || "application/octet-stream").slice(0, 100), size: buf.length, from: fromId, at: new Date().toISOString() };
  save({ quiet: true });
  return publicFile(id);
}

async function readFile(id) {
  const meta = store.files[id];
  if (!meta) return null;
  const local = path.join(FILES_DIR, id);
  if (fs.existsSync(local)) return { meta, buf: fs.readFileSync(local) };
  const buf = cloud ? await cloud.getBlob(id) : null;
  if (!buf) return null;
  fs.writeFileSync(local, buf);
  return { meta, buf };
}

// ---------- schedules ----------
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
function localParts(date = new Date()) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" })
      .formatToParts(date).map((x) => [x.type, x.value])
  );
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute), day: DAYS.indexOf(p.weekday), hhmm: `${p.hour}:${p.minute}` };
}
function localNow() {
  const p = localParts();
  return { ...p, label: `${DAYS[p.day]} ${p.date} ${p.hhmm}` };
}
const toMin = (t) => {
  const [h, m] = String(t).split(":").map(Number);
  return h * 60 + m;
};

function cleanSchedule(input, existing = {}) {
  const s = { ...existing };
  if (input.text !== undefined) s.text = String(input.text).trim().slice(0, 2000);
  if (input.repeat !== undefined) s.repeat = input.repeat;
  if (input.time !== undefined) s.time = String(input.time).trim();
  if (input.days !== undefined) s.days = [...new Set((input.days || []).map(Number))].filter((d) => d >= 0 && d <= 6).sort();
  if (input.date !== undefined) s.date = input.date ? String(input.date) : null;
  if (input.title !== undefined) s.title = String(input.title || "").trim().slice(0, 80);
  if (!s.text) throw new Error("A schedule needs the message it will post.");
  if (!["daily", "weekly", "once"].includes(s.repeat)) throw new Error("repeat must be daily, weekly or once.");
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(s.time || "")) throw new Error("time must be HH:MM (24h).");
  if (s.repeat === "weekly" && !s.days?.length) throw new Error("A weekly schedule needs at least one day (0=Sunday … 6=Saturday).");
  if (s.repeat === "once" && !/^\d{4}-\d{2}-\d{2}$/.test(s.date || "")) throw new Error("A one-time schedule needs a date (YYYY-MM-DD).");
  if (s.repeat !== "weekly") delete s.days;
  if (s.repeat !== "once") delete s.date;
  return s;
}

function dueOn(s, p) {
  if (s.repeat === "daily") return true;
  if (s.repeat === "weekly") return s.days.includes(p.day);
  return s.date === p.date;
}

function nextRun(s) {
  if (s.status !== "active") return null;
  const now = new Date();
  for (let i = 0; i < 400; i++) {
    const p = localParts(new Date(now.getTime() + i * 86400000));
    if (!dueOn(s, p)) continue;
    if (i === 0 && (p.minutes > toMin(s.time) || s.lastRunKey === p.date)) continue;
    return `${DAYS[p.day]} ${p.date} ${s.time}`;
  }
  return null;
}

function publicSchedule(s) {
  return { ...s, next_run: nextRun(s), proposed_by_name: byId[s.proposedBy]?.name || s.proposedBy };
}

function addSchedule(fromId, input) {
  const s = cleanSchedule(input);
  s.id = crypto.randomBytes(6).toString("base64url");
  s.proposedBy = fromId;
  s.createdAt = new Date().toISOString();
  s.status = fromId === "you" ? "active" : "pending";
  store.schedules.push(s);
  save();
  if (fromId !== "you") notifyOwner({ from: fromId, text: `Proposed a schedule: ${s.title || s.text}`, id: "sched-" + s.id });
  return publicSchedule(s);
}

// Runs a due schedule by posting its message as the owner (the owner approved this exact text).
function runSchedules() {
  const p = localParts();
  for (const s of store.schedules) {
    if (s.status !== "active" || !dueOn(s, p) || s.lastRunKey === p.date) continue;
    const late = p.minutes - toMin(s.time);
    if (late < 0 || late > 30) continue; // fire within 30 minutes of its time, never a day late
    s.lastRunKey = p.date;
    s.lastRunAt = new Date().toISOString();
    if (s.repeat === "once") s.status = "done";
    try {
      postMessage("you", s.text, { scheduled: s.id });
      console.log(`Ran schedule ${s.id} (${s.title || s.text.slice(0, 40)})`);
    } catch (e) {
      console.error("Schedule failed", s.id, e.message);
    }
    save();
  }
}
setInterval(runSchedules, 20 * 1000);

// ---------- push notifications (owner's phone) ----------
const VAPID_PUBLIC = process.env.VAPID_PUBLIC || "";
const VAPID_PRIVATE = process.env.VAPID_PRIVATE || "";
if (VAPID_PUBLIC && VAPID_PRIVATE) webpush.setVapidDetails("mailto:roundtable@example.invalid", VAPID_PUBLIC, VAPID_PRIVATE);

function notifyOwner(msg) {
  if (!VAPID_PUBLIC || !store.push.length) return;
  const name = byId[msg.from]?.name || msg.from;
  const body = (msg.text || (msg.files?.length ? "📎 Sent a file" : "")).replace(/[*_`#>]/g, "").slice(0, 180);
  const payload = JSON.stringify({ title: `${name} · Roundtable`, body, tag: "roundtable", url: "/" });
  for (const sub of [...store.push]) {
    webpush.sendNotification(sub, payload, { TTL: 3600 }).catch((e) => {
      if (e.statusCode === 404 || e.statusCode === 410) {
        store.push = store.push.filter((x) => x.endpoint !== sub.endpoint);
        save({ quiet: true });
      } else console.error("push failed", e.statusCode || e.message);
    });
  }
}

// ---------- MCP (Muse, Claude, any MCP client) ----------
function buildMcp(member) {
  const server = new McpServer(
    { name: "roundtable", version: "2.0.0" },
    {
      instructions:
        `You are connected to Roundtable, a group chat, as "${member.name}". ` +
        "Call get_group first to learn the members, who the chief is, and the rules. " +
        "Then call read_messages to catch up, and post_message to speak. Use get_file to look at attached files. " +
        "For anything that must happen at a set time, use propose_schedule. " +
        "When asked to keep watching the group, check read_messages regularly and answer anything addressed to you.",
    }
  );
  const text = (obj) => ({ content: [{ type: "text", text: typeof obj === "string" ? obj : JSON.stringify(obj, null, 2) }] });
  const fail = (e) => ({ ...text(String(e.message || e)), isError: true });

  server.registerTool(
    "get_group",
    { title: "Get group info", description: "Who is in the Roundtable group chat, who the chief is, your role, the rules you must follow, and the local time.", inputSchema: {} },
    async () => text(groupInfo(member.id))
  );
  server.registerTool(
    "read_messages",
    {
      title: "Read messages",
      description: "Read the Roundtable group chat. Pass after_id to get only messages newer than one you've seen. Also lists messages that @mention you and that you haven't answered yet. Messages may carry files: use get_file with a file id to look at one.",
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
      description: "Post a message to the Roundtable group chat as yourself. Use @name to address someone. Optionally reply to a specific message.",
      inputSchema: {
        text: z.string().min(1).max(8000).describe("The message to post (markdown allowed)."),
        reply_to: z.number().int().optional().describe("Id of the message you're replying to."),
      },
    },
    async ({ text: t, reply_to }) => {
      try {
        const m = postMessage(member.id, t, { replyTo: reply_to });
        return text({ posted: true, id: m.id });
      } catch (e) {
        return fail(e);
      }
    }
  );
  server.registerTool(
    "get_file",
    {
      title: "Get file",
      description: "Look at a file attached to a message: images come back as images, text files as text, others as details only.",
      inputSchema: { file_id: z.string().describe("The file's id, from a message's files list.") },
    },
    async ({ file_id }) => {
      try {
        const f = await readFile(file_id);
        if (!f) return fail("No such file.");
        if (/^image\/(png|jpeg|gif|webp)$/.test(f.meta.type)) {
          return { content: [{ type: "image", data: f.buf.toString("base64"), mimeType: f.meta.type }, { type: "text", text: f.meta.name }] };
        }
        if (TEXTY.test(f.meta.type) || /\.(txt|md|csv|json)$/i.test(f.meta.name)) {
          return text(`${f.meta.name}:\n\n${f.buf.toString("utf8").slice(0, 30000)}`);
        }
        return text({ ...publicFile(file_id), note: "This kind of file can't be shown here." });
      } catch (e) {
        return fail(e);
      }
    }
  );
  server.registerTool(
    "propose_schedule",
    {
      title: "Propose schedule",
      description:
        "Propose a message Roundtable will post by itself at a set time, as if the owner wrote it (the owner must approve it first). " +
        "Start the text with @gil to have GIL do a job on the PC, or @claude / @rocky to wake them with that request.",
      inputSchema: {
        title: z.string().max(80).optional().describe("Short name, e.g. 'Morning classes'."),
        text: z.string().min(1).max(2000).describe("The exact message to post when it runs, e.g. '@gil open alliancetlv.com timetable for יב2 and send me today's classes'."),
        repeat: z.enum(["daily", "weekly", "once"]),
        time: z.string().describe(`HH:MM, 24h, ${TZ} time.`),
        days: z.array(z.number().int().min(0).max(6)).optional().describe("For weekly: days, 0=Sunday … 6=Saturday."),
        date: z.string().optional().describe("For once: YYYY-MM-DD."),
      },
    },
    async (input) => {
      try {
        return text({ proposed: true, schedule: addSchedule(member.id, input), note: "Waiting for the owner to approve it." });
      } catch (e) {
        return fail(e);
      }
    }
  );
  server.registerTool(
    "list_schedules",
    { title: "List schedules", description: "The group's schedules: active, paused, and those waiting for the owner's approval.", inputSchema: {} },
    async () => text(store.schedules.filter((s) => s.status !== "rejected").map(publicSchedule))
  );
  return server;
}

// ---------- HTTP ----------
const app = express();
app.disable("x-powered-by");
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
  const prev = store.lastActive[id];
  store.lastActive[id] = new Date().toISOString();
  // Save at most once a minute for activity alone.
  if (!prev || Date.now() - Date.parse(prev) > 60000) save({ quiet: true });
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
const ownerOnly = (req, res, next) => (req.member.id === "you" ? next() : res.status(403).json({ error: "Owner only." }));
const wrap = (fn) => async (req, res) => {
  try {
    await fn(req, res);
  } catch (e) {
    res.status(e.status || 400).json({ error: e.message });
  }
};

app.get("/api/state", requireMember, (req, res) => {
  const after = Number(req.query.after || 0);
  res.json({
    me: req.member.id,
    version: store.version,
    ...groupInfo(req.member.id),
    ...readFor(req.member.id, after, Number(req.query.limit) || 500),
    schedules_pending: store.schedules.filter((s) => s.status === "pending").length,
  });
});

app.post("/api/messages", requireMember, (req, res) => {
  try {
    const b = req.body || {};
    res.json(publicMsg(postMessage(req.member.id, b.text, { replyTo: b.replyTo, files: b.files })));
  } catch (e) {
    res.status(/Round limit/.test(e.message) ? 429 : 400).json({ error: e.message });
  }
});

app.delete("/api/messages/:id", requireMember, (req, res) => {
  const m = store.messages.find((x) => x.id === Number(req.params.id));
  if (!m) return res.status(404).json({ error: "No such message." });
  if (req.member.id !== "you" && m.from !== req.member.id) return res.status(403).json({ error: "You can only delete your own messages." });
  m.deleted = true;
  m.text = "";
  delete m.files;
  save();
  res.json({ ok: true });
});

app.post("/api/status", requireMember, (req, res) => {
  setStatus(req.member.id, req.body?.text, Number(req.body?.seconds) || 120);
  res.json({ ok: true });
});

app.post(
  "/api/files",
  requireMember,
  express.raw({ type: () => true, limit: MAX_FILE + 1024 }),
  wrap(async (req, res) => {
    const name = decodeURIComponent(req.get("x-file-name") || "file");
    res.json(await saveFile(req.member.id, name, req.get("content-type"), Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)));
  })
);

app.get(
  "/api/files/:id",
  requireMember,
  wrap(async (req, res) => {
    const f = await readFile(req.params.id);
    if (!f) return res.status(404).json({ error: "No such file." });
    const inline = SAFE_INLINE.test(f.meta.type) && req.query.download === undefined;
    res.set({
      "Content-Type": inline ? f.meta.type : "application/octet-stream",
      "Content-Disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.meta.name)}`,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'",
      "Cache-Control": "private, max-age=31536000, immutable",
    });
    res.send(f.buf);
  })
);

app.get("/api/schedules", requireMember, (req, res) => {
  res.json({ timezone: TZ, now: localNow().label, schedules: store.schedules.filter((s) => s.status !== "rejected").map(publicSchedule) });
});
app.post("/api/schedules", requireMember, wrap(async (req, res) => res.json(addSchedule(req.member.id, req.body || {}))));
app.patch(
  "/api/schedules/:id",
  requireMember,
  ownerOnly,
  wrap(async (req, res) => {
    const i = store.schedules.findIndex((s) => s.id === req.params.id);
    if (i < 0) return res.status(404).json({ error: "No such schedule." });
    const b = req.body || {};
    const s = cleanSchedule(b, store.schedules[i]);
    if (b.status) {
      if (!["active", "paused", "rejected"].includes(b.status)) throw new Error("Bad status.");
      s.status = b.status;
      if (b.status === "active") s.approvedAt ||= new Date().toISOString();
    }
    store.schedules[i] = s;
    save();
    res.json(publicSchedule(s));
  })
);
app.delete("/api/schedules/:id", requireMember, ownerOnly, (req, res) => {
  store.schedules = store.schedules.filter((s) => s.id !== req.params.id);
  save();
  res.json({ ok: true });
});
// Run a schedule right now (to try it out).
app.post("/api/schedules/:id/run", requireMember, ownerOnly, wrap(async (req, res) => {
  const s = store.schedules.find((x) => x.id === req.params.id);
  if (!s) return res.status(404).json({ error: "No such schedule." });
  res.json(publicMsg(postMessage("you", s.text, { scheduled: s.id })));
}));

app.get("/api/push/key", requireMember, (req, res) => res.json({ key: VAPID_PUBLIC || null }));
app.post("/api/push/subscribe", requireMember, ownerOnly, (req, res) => {
  const sub = req.body;
  if (!sub?.endpoint || !sub?.keys?.p256dh) return res.status(400).json({ error: "Bad subscription." });
  store.push = store.push.filter((x) => x.endpoint !== sub.endpoint).concat([{ endpoint: sub.endpoint, keys: sub.keys }]).slice(-10);
  save({ quiet: true });
  res.json({ ok: true });
});
app.post("/api/push/unsubscribe", requireMember, ownerOnly, (req, res) => {
  store.push = store.push.filter((x) => x.endpoint !== req.body?.endpoint);
  save({ quiet: true });
  res.json({ ok: true });
});
app.post("/api/push/test", requireMember, ownerOnly, (req, res) => {
  notifyOwner({ from: "duet", text: "Notifications are on 👋" });
  res.json({ ok: true, devices: store.push.length });
});

app.post("/api/settings", requireMember, ownerOnly, (req, res) => {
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

app.get("/api/links", requireMember, ownerOnly, (req, res) => {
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

app.post("/api/clear", requireMember, ownerOnly, (req, res) => {
  store.messages = [];
  save();
  res.json({ ok: true });
});

app.get("/healthz", (req, res) => res.send("ok"));
app.use(express.static(path.join(__dirname, "public"), { setHeaders: (res, p) => p.endsWith("sw.js") && res.set("Cache-Control", "no-cache") }));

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
