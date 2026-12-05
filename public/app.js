// Roundtable web app: chat, replies, mentions, files, schedules, notifications.
const params = new URLSearchParams(location.search);
if (params.get("t")) {
  localStorage.setItem("rt_token", params.get("t"));
  history.replaceState(null, "", location.pathname);
}
const TOKEN = localStorage.getItem("rt_token");
const $ = (id) => document.getElementById(id);
const COLORS = { you: "var(--you)", muse: "var(--muse)", duet: "var(--duet)", gil: "var(--gil)" };
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

let state = null; // last /api/state
let version = -1;
let reply = null; // message being replied to
let pending = []; // attachments: {key, file, status, meta, url, progress}
let unseen = 0;
let hiddenNew = 0;
let lastSeenId = Number(localStorage.getItem("rt_seen") || 0);
let sheet = null; // which sheet is open

// ---------- api ----------
async function api(path, opts = {}) {
  const r = await fetch("/api" + path, {
    ...opts,
    headers: { "x-roundtable-token": TOKEN, ...(opts.body && !(opts.body instanceof Blob) ? { "content-type": "application/json" } : {}), ...(opts.headers || {}) },
  });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(body.error || r.statusText);
  return body;
}
const fileUrl = (id, dl) => `/api/files/${id}?t=${TOKEN}${dl ? "&download" : ""}`;

function toast(text, ms = 2600) {
  const t = $("toast");
  t.textContent = text;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), ms);
}

// ---------- text formatting ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function memberKeys() {
  return state.members.flatMap((m) => [m.id, m.name.toLowerCase(), ...(m.aliases || [])]).concat(["all", "everyone"]);
}
function inline(s) {
  // s is already escaped
  const keys = memberKeys();
  const mine = [state.me, ...state.members.filter((m) => m.id === state.me).map((m) => m.name.toLowerCase())];
  const codes = [];
  s = s.replace(/`([^`\n]+)`/g, (_, c) => `\u0000${codes.push(c) - 1}\u0000`);
  s = s
    .replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+[^\s<).,!?;:'"])/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>')
    .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
    .replace(/(^|[^*\w])\*([^*\n]+)\*(?!\w)/g, "$1<i>$2</i>")
    .replace(/(^|[^_\w])_([^_\n]+)_(?!\w)/g, "$1<i>$2</i>")
    .replace(/~~([^~\n]+)~~/g, "<s>$1</s>")
    .replace(/(^|[^\w/])@(\w+)/g, (all, pre, n) =>
      keys.includes(n.toLowerCase()) ? `${pre}<span class="mention${mine.includes(n.toLowerCase()) ? " me" : ""}">@${n}</span>` : all
    );
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${codes[i]}</code>`);
}
function markdown(text) {
  const out = [];
  const blocks = String(text).split(/```/);
  blocks.forEach((block, bi) => {
    if (bi % 2 === 1) {
      out.push(`<pre><code>${esc(block.replace(/^[\w-]*\n/, ""))}</code></pre>`);
      return;
    }
    const lines = esc(block).split("\n");
    let list = null;
    let para = [];
    const flushPara = () => {
      if (para.length) out.push(`<p dir="auto">${para.map(inline).join("<br>")}</p>`);
      para = [];
    };
    const flushList = () => {
      if (list) out.push(`<${list.tag} dir="auto">${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${list.tag}>`);
      list = null;
    };
    for (const line of lines) {
      const ul = line.match(/^\s*[-*•]\s+(.*)$/);
      const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
      const h = line.match(/^\s*#{1,3}\s+(.*)$/);
      const q = line.match(/^\s*&gt;\s?(.*)$/);
      if (ul || ol) {
        flushPara();
        const tag = ul ? "ul" : "ol";
        if (!list || list.tag !== tag) {
          flushList();
          list = { tag, items: [] };
        }
        list.items.push((ul || ol)[1]);
      } else if (h) {
        flushPara();
        flushList();
        out.push(`<h3 dir="auto">${inline(h[1])}</h3>`);
      } else if (q) {
        flushPara();
        flushList();
        out.push(`<blockquote dir="auto">${inline(q[1])}</blockquote>`);
      } else if (!line.trim()) {
        flushPara();
        flushList();
      } else {
        flushList();
        para.push(line);
      }
    }
    flushPara();
    flushList();
  });
  return out.join("");
}
const plain = (t) => String(t || "").replace(/[*_`#>~]/g, "").replace(/\s+/g, " ").trim();

// ---------- time ----------
const timeOf = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
function dayOf(iso) {
  const d = new Date(iso);
  const today = new Date();
  const y = new Date(Date.now() - 86400000);
  if (d.toDateString() === today.toDateString()) return "Today";
  if (d.toDateString() === y.toDateString()) return "Yesterday";
  return d.toLocaleDateString([], { weekday: "long", day: "numeric", month: "short" });
}
function seen(iso) {
  if (!iso) return "not connected yet";
  const min = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (min < 2) return "online";
  if (min < 60) return `seen ${min}m ago`;
  if (min < 1440) return `seen ${Math.round(min / 60)}h ago`;
  return `seen ${Math.round(min / 1440)}d ago`;
}
const sizeOf = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(0)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const member = (id) => state.members.find((m) => m.id === id) || { id, name: id };
const initials = (name) => name.slice(0, name === "GIL" ? 1 : 1).toUpperCase();

// ---------- rendering ----------
function extOf(f) {
  const e = (f.name.split(".").pop() || "").slice(0, 4).toLowerCase();
  const cls = /pdf/.test(e) ? "pdf" : /docx?|rtf|odt/.test(e) ? "doc" : /xlsx?|csv|ods/.test(e) ? "xls" : "";
  return { e: e || "file", cls };
}
function renderFiles(files) {
  if (!files?.length) return "";
  const imgs = files.filter((f) => /^image\/(png|jpeg|gif|webp)$/.test(f.type));
  const others = files.filter((f) => !imgs.includes(f));
  let html = "";
  if (imgs.length) {
    html += `<div class="files imgs${imgs.length === 1 ? " one" : ""}">${imgs
      .map((f) => `<img loading="lazy" src="${fileUrl(f.id)}" alt="${esc(f.name)}" data-full="${fileUrl(f.id)}">`)
      .join("")}</div>`;
  }
  for (const f of others) {
    if (/^audio\//.test(f.type)) html += `<div class="files"><audio controls preload="none" src="${fileUrl(f.id)}"></audio></div>`;
    else if (/^video\/(mp4|webm)/.test(f.type)) html += `<div class="files"><video controls preload="metadata" src="${fileUrl(f.id)}"></video></div>`;
    else {
      const { e, cls } = extOf(f);
      const open = /^(application\/pdf|text\/plain)$/.test(f.type);
      html += `<div class="files"><a class="filechip" href="${fileUrl(f.id, !open)}" target="_blank" rel="noopener"><span class="ext ${cls}">${esc(e)}</span>
        <span>${esc(f.name)}<small>${sizeOf(f.size)}</small></span></a></div>`;
    }
  }
  return html;
}

function msgHtml(m, first, chief) {
  const mine = m.from === state.me;
  const who = member(m.from);
  const color = COLORS[m.from] || "#ccc";
  const avatar = `<span class="avatar sm" style="background:${color}">${esc(initials(who.name))}</span>`;
  const quote = m.reply_to
    ? `<span class="quote" data-jump="${m.reply_to.id}"><b style="color:${COLORS[m.reply_to.from] || "var(--link)"}">${esc(m.reply_to.from === state.me ? "You" : m.reply_to.name || "")}</b><span>${esc(plain(m.reply_to.text))}</span></span>`
    : "";
  return `<div class="row${mine ? " mine" : ""}${first ? " first" : ""}">${mine ? "" : avatar}
    <div class="msg" data-id="${m.id}">
      <button class="msgbtn" data-menu="${m.id}" aria-label="Message options"><svg viewBox="0 0 24 24"><path d="M6 9l6 6 6-6"/></svg></button>
      ${first && !mine ? `<div class="who" style="color:${color}">${esc(who.name)}${m.from === chief ? '<span class="crown">👑 chief</span>' : ""}</div>` : ""}
      ${quote}${renderFiles(m.files)}
      ${m.text ? `<div class="body">${markdown(m.text)}</div>` : ""}
      <span class="meta">${m.scheduled ? '<span class="schedmark" title="Sent by a schedule">⏰</span>' : ""}${timeOf(m.at)}</span>
    </div></div>`;
}

function renderFeed() {
  const feed = $("feed");
  const atBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 140;
  const msgs = state.messages;
  const chief = state.chief.id;
  if (!msgs.length) {
    feed.innerHTML = `<div class="empty"><b>Say hi to the group 👋</b>${esc(state.chief.name)} is the chief: ask for something and they'll hand out the work.
      Mention someone with @, drop files in, or set up a schedule with ⏰.</div>`;
  } else {
    let html = "";
    let prevFrom = null;
    let prevDay = null;
    let prevAt = 0;
    for (const m of msgs) {
      const d = dayOf(m.at);
      if (d !== prevDay) {
        html += `<div class="day">${d}</div>`;
        prevDay = d;
        prevFrom = null;
      }
      const t = Date.parse(m.at);
      const first = m.from !== prevFrom || t - prevAt > 10 * 60000;
      html += msgHtml(m, first, chief);
      prevFrom = m.from;
      prevAt = t;
    }
    if (state.agent_messages_this_round >= state.round_cap) html += `<div class="notice">Round limit reached: the agents are waiting for you.</div>`;
    feed.innerHTML = html;
  }
  const newest = msgs.at(-1)?.id || 0;
  if (atBottom || !renderFeed.done) {
    feed.scrollTop = feed.scrollHeight;
    // images load later: keep pinned to the bottom while they do
    feed.querySelectorAll("img").forEach((img) => img.addEventListener("load", () => atBottomNow() && (feed.scrollTop = feed.scrollHeight), { once: true }));
    markSeen(newest);
  } else {
    unseen = msgs.filter((m) => m.id > lastSeenId && m.from !== state.me).length;
  }
  renderFeed.done = true;
  updateJump();
}
const atBottomNow = () => {
  const f = $("feed");
  return f.scrollHeight - f.scrollTop - f.clientHeight < 200;
};
function markSeen(id) {
  if (id > lastSeenId) {
    lastSeenId = id;
    localStorage.setItem("rt_seen", String(id));
  }
  unseen = 0;
}
function updateJump() {
  const show = !atBottomNow();
  $("jump").hidden = !show;
  $("jumpCount").textContent = unseen ? String(unseen) : "";
}

function renderHeader() {
  const chief = state.chief.id;
  const st = state.status || {};
  const working = Object.entries(st).filter(([id]) => id !== state.me);
  const sub = $("sub");
  if (working.length) {
    sub.textContent = working.map(([id, t]) => `${member(id).name} is ${t}`).join(" · ");
    sub.className = "live";
  } else {
    sub.className = "";
    sub.textContent = state.members
      .map((m) => (m.id === state.me ? "You" : m.name + (m.id === chief ? " 👑" : "") + (m.kind === "agent" && seen(m.last_active) === "online" ? " ●" : "")))
      .join(", ");
  }
  $("typing").hidden = !working.length;
  $("typingText").textContent = working.map(([id, t]) => `${member(id).name} is ${t}`).join(" · ");
  const p = state.schedules_pending || 0;
  $("schedBadge").hidden = !p;
  $("schedBadge").textContent = p;
  const banner = $("pendingBanner");
  banner.hidden = !p;
  banner.innerHTML = p ? `⏰ <span>${p} schedule${p > 1 ? "s" : ""} waiting for your OK — tap to review</span>` : "";
  document.title = hiddenNew ? `(${hiddenNew}) Roundtable` : "Roundtable";
}

// ---------- polling ----------
let polling = false;
async function refresh() {
  if (polling) return;
  polling = true;
  try {
    const s = await api("/state");
    const prevLatest = state?.latest_id || 0;
    const changed = !state || s.version !== version || s.latest_id !== state.latest_id;
    state = s;
    if (changed) {
      version = s.version;
      if (document.hidden && renderFeed.done) {
        const fresh = s.messages.filter((m) => m.id > prevLatest && m.from !== s.me);
        hiddenNew += fresh.length;
        if (fresh.length) localNotify(fresh.at(-1));
      }
      renderFeed();
      if (sheet === "members") openMembers();
    }
    renderHeader();
  } catch (e) {
    $("sub").textContent = navigator.onLine ? "can't reach Roundtable — retrying…" : "offline";
    $("sub").className = "";
  } finally {
    polling = false;
  }
}
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) {
    hiddenNew = 0;
    refresh();
  }
});

// In-page notification when the tab is open but hidden and push isn't set up.
function localNotify(m) {
  if (Notification?.permission !== "granted" || localStorage.getItem("rt_push") === "on") return;
  try {
    new Notification(`${member(m.from).name} · Roundtable`, { body: plain(m.text) || "📎 file", tag: "roundtable", icon: "/icon-192.png" });
  } catch {}
}

// ---------- composer ----------
const input = $("input");
function autosize() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 160) + "px";
}
function canSend() {
  const uploading = pending.some((p) => p.status === "uploading");
  $("send").disabled = uploading || (!input.value.trim() && !pending.some((p) => p.status === "done"));
}
input.addEventListener("input", () => {
  autosize();
  canSend();
  mentionCheck();
  localStorage.setItem("rt_draft", input.value);
});
input.value = localStorage.getItem("rt_draft") || "";

async function send() {
  const text = input.value.trim();
  const files = pending.filter((p) => p.status === "done").map((p) => p.meta.id);
  if ((!text && !files.length) || pending.some((p) => p.status === "uploading")) return;
  $("send").disabled = true;
  try {
    await api("/messages", { method: "POST", body: JSON.stringify({ text, files, replyTo: reply?.id }) });
    input.value = "";
    localStorage.removeItem("rt_draft");
    pending.forEach((p) => p.url && URL.revokeObjectURL(p.url));
    pending = [];
    renderTray();
    setReply(null);
    autosize();
    await refresh();
    $("feed").scrollTop = $("feed").scrollHeight;
  } catch (e) {
    toast(e.message, 4000);
  }
  canSend();
  if (matchMedia("(hover: hover)").matches) input.focus();
}
$("send").onclick = send;
input.addEventListener("keydown", (e) => {
  if (mentionKeys(e)) return;
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing && matchMedia("(hover: hover)").matches) {
    e.preventDefault();
    send();
  }
  if (e.key === "Escape" && reply) setReply(null);
});

// replies
function setReply(m) {
  reply = m;
  $("replyBar").hidden = !m;
  if (m) {
    $("replyName").textContent = m.from === state.me ? "You" : member(m.from).name;
    $("replyName").style.color = COLORS[m.from] || "var(--link)";
    $("replyText").textContent = plain(m.text) || (m.files?.length ? `📎 ${m.files.map((f) => f.name).join(", ")}` : "");
    input.focus();
  }
}
$("cancelReply").onclick = () => setReply(null);

// @mention autocomplete
let mention = null; // {start, items, index}
function mentionCheck() {
  const pos = input.selectionStart;
  const before = input.value.slice(0, pos);
  const m = before.match(/(^|\s)@(\w*)$/);
  if (!m || !state) return closeMention();
  const q = m[2].toLowerCase();
  const items = state.members
    .filter((x) => x.id !== state.me && x.kind === "agent")
    .map((x) => ({ key: x.name.toLowerCase(), label: x.name, hint: x.is_chief ? "chief" : seen(x.last_active), color: COLORS[x.id] }))
    .concat([{ key: "all", label: "all", hint: "everyone", color: "var(--accent)" }])
    .filter((x) => x.key.startsWith(q) || x.label.toLowerCase().startsWith(q));
  if (!items.length) return closeMention();
  mention = { start: pos - m[2].length - 1, items, index: 0 };
  drawMention();
}
function drawMention() {
  const pop = $("mentionPop");
  pop.hidden = false;
  pop.innerHTML = mention.items
    .map((x, i) => `<button data-i="${i}" class="${i === mention.index ? "on" : ""}"><span class="avatar sm" style="background:${x.color}">${esc(x.label[0].toUpperCase())}</span>
      <span>@${esc(x.label)} <small>${esc(x.hint)}</small></span></button>`)
    .join("");
}
function closeMention() {
  mention = null;
  $("mentionPop").hidden = true;
}
function pickMention(i) {
  const x = mention.items[i];
  const pos = input.selectionStart;
  input.value = input.value.slice(0, mention.start) + "@" + x.key + " " + input.value.slice(pos);
  const caret = mention.start + x.key.length + 2;
  input.setSelectionRange(caret, caret);
  closeMention();
  input.focus();
  canSend();
}
function mentionKeys(e) {
  if (!mention) return false;
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    mention.index = (mention.index + (e.key === "ArrowDown" ? 1 : -1) + mention.items.length) % mention.items.length;
    drawMention();
    e.preventDefault();
    return true;
  }
  if (e.key === "Enter" || e.key === "Tab") {
    pickMention(mention.index);
    e.preventDefault();
    return true;
  }
  if (e.key === "Escape") {
    closeMention();
    return true;
  }
  return false;
}
$("mentionPop").addEventListener("mousedown", (e) => {
  const b = e.target.closest("button");
  if (b) {
    e.preventDefault();
    pickMention(Number(b.dataset.i));
  }
});
input.addEventListener("blur", () => setTimeout(closeMention, 150));

// ---------- attachments ----------
function addFiles(list) {
  for (const file of list) {
    if (pending.length >= 10) {
      toast("Up to 10 files per message.");
      break;
    }
    if (file.size > 10 * 1024 * 1024) {
      toast(`${file.name} is over 10 MB.`);
      continue;
    }
    const p = { key: Math.random().toString(36).slice(2), file, status: "uploading", progress: 0 };
    if (/^image\//.test(file.type)) p.url = URL.createObjectURL(file);
    pending.push(p);
    upload(p);
  }
  renderTray();
  canSend();
}
function upload(p) {
  const xhr = new XMLHttpRequest();
  xhr.open("POST", "/api/files");
  xhr.setRequestHeader("x-roundtable-token", TOKEN);
  xhr.setRequestHeader("x-file-name", encodeURIComponent(p.file.name || "pasted-image.png"));
  xhr.setRequestHeader("content-type", p.file.type || "application/octet-stream");
  xhr.upload.onprogress = (e) => {
    p.progress = e.lengthComputable ? e.loaded / e.total : 0.5;
    const bar = document.querySelector(`[data-key="${p.key}"] .bar`);
    if (bar) bar.style.width = `${Math.round(p.progress * 100)}%`;
  };
  xhr.onload = () => {
    try {
      const body = JSON.parse(xhr.responseText);
      if (xhr.status >= 300) throw new Error(body.error || "Upload failed");
      p.meta = body;
      p.status = "done";
    } catch (e) {
      p.status = "error";
      toast(`${p.file.name}: ${e.message}`);
    }
    renderTray();
    canSend();
  };
  xhr.onerror = () => {
    p.status = "error";
    toast(`${p.file.name}: upload failed`);
    renderTray();
    canSend();
  };
  xhr.send(p.file);
}
function renderTray() {
  const tray = $("tray");
  tray.hidden = !pending.length;
  tray.innerHTML = pending
    .map((p) => `<div class="att${p.status === "error" ? " err" : ""}" data-key="${p.key}" title="${esc(p.file.name)}">
      <button class="x" data-remove="${p.key}" aria-label="Remove">✕</button>
      ${p.url ? `<img src="${p.url}" alt="">` : `<span class="name">📄 ${esc(p.file.name)}</span>`}
      ${p.status === "uploading" ? `<span class="bar" style="width:${Math.round(p.progress * 100)}%"></span>` : ""}</div>`)
    .join("");
}
$("tray").onclick = (e) => {
  const k = e.target.closest("[data-remove]")?.dataset.remove;
  if (!k) return;
  const p = pending.find((x) => x.key === k);
  if (p?.url) URL.revokeObjectURL(p.url);
  pending = pending.filter((x) => x.key !== k);
  renderTray();
  canSend();
};
$("attach").onclick = () => $("fileInput").click();
$("fileInput").onchange = (e) => {
  addFiles([...e.target.files]);
  e.target.value = "";
};
input.addEventListener("paste", (e) => {
  const files = [...(e.clipboardData?.files || [])];
  if (files.length) {
    e.preventDefault();
    addFiles(files);
  }
});
let dragDepth = 0;
window.addEventListener("dragenter", (e) => {
  if (![...(e.dataTransfer?.types || [])].includes("Files")) return;
  dragDepth++;
  $("dropzone").hidden = false;
});
window.addEventListener("dragleave", () => {
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) $("dropzone").hidden = true;
});
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  dragDepth = 0;
  $("dropzone").hidden = true;
  if (e.dataTransfer?.files?.length) addFiles([...e.dataTransfer.files]);
});

// ---------- message menu, lightbox, quotes ----------
const findMsg = (id) => state.messages.find((m) => m.id === Number(id));
function openMenu(id, x, y) {
  const m = findMsg(id);
  if (!m) return;
  const menu = $("msgMenu");
  const canDelete = state.me === "you" || m.from === state.me;
  menu.innerHTML =
    `<button data-act="reply">↩︎ Reply</button>` +
    (m.text ? `<button data-act="copy">⧉ Copy text</button>` : "") +
    (m.from !== state.me && member(m.from).kind === "agent" ? `<button data-act="mention">@ Mention ${esc(member(m.from).name)}</button>` : "") +
    (canDelete ? `<button data-act="delete" class="danger">🗑 Delete</button>` : "");
  menu.dataset.id = id;
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  menu.style.left = `${Math.min(x, innerWidth - r.width - 8)}px`;
  menu.style.top = `${Math.min(y, innerHeight - r.height - 8)}px`;
}
$("msgMenu").onclick = async (e) => {
  const act = e.target.closest("button")?.dataset.act;
  const m = findMsg($("msgMenu").dataset.id);
  $("msgMenu").hidden = true;
  if (!act || !m) return;
  if (act === "reply") setReply(m);
  if (act === "copy") navigator.clipboard.writeText(m.text).then(() => toast("Copied"));
  if (act === "mention") {
    input.value = `@${member(m.from).name.toLowerCase()} ` + input.value;
    input.focus();
    canSend();
  }
  if (act === "delete" && confirm("Delete this message for everyone?")) {
    try {
      await api(`/messages/${m.id}`, { method: "DELETE" });
      refresh();
    } catch (err) {
      toast(err.message);
    }
  }
};
document.addEventListener("click", (e) => {
  if (!e.target.closest("#msgMenu") && !e.target.closest("[data-menu]")) $("msgMenu").hidden = true;
});
$("feed").addEventListener("click", (e) => {
  const btn = e.target.closest("[data-menu]");
  if (btn) {
    const r = btn.getBoundingClientRect();
    return openMenu(btn.dataset.menu, r.left - 120, r.bottom + 4);
  }
  const img = e.target.closest("img[data-full]");
  if (img) {
    $("lightImg").src = img.dataset.full;
    $("lightbox").hidden = false;
    return;
  }
  const q = e.target.closest("[data-jump]");
  if (q) {
    const el = document.querySelector(`.msg[data-id="${q.dataset.jump}"]`);
    if (el) {
      el.scrollIntoView({ block: "center", behavior: "smooth" });
      el.classList.remove("flash");
      void el.offsetWidth;
      el.classList.add("flash");
    } else toast("That message is too old to show.");
    return;
  }
  // tap a bubble (not a link) on touch screens: open the menu
  const msg = e.target.closest(".msg");
  if (msg && !e.target.closest("a, audio, video") && !matchMedia("(hover: hover)").matches && !getSelection().toString()) {
    openMenu(msg.dataset.id, e.clientX, e.clientY);
  }
});
$("feed").addEventListener("contextmenu", (e) => {
  const msg = e.target.closest(".msg");
  if (msg && !e.target.closest("a")) {
    e.preventDefault();
    openMenu(msg.dataset.id, e.clientX, e.clientY);
  }
});
// swipe right on a message to reply (touch)
let touch = null;
$("feed").addEventListener("touchstart", (e) => {
  const msg = e.target.closest(".msg");
  touch = msg ? { msg, x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
}, { passive: true });
$("feed").addEventListener("touchmove", (e) => {
  if (!touch) return;
  const dx = e.touches[0].clientX - touch.x;
  const dy = Math.abs(e.touches[0].clientY - touch.y);
  if (dy > 30) return (touch.msg.style.transform = "", (touch = null));
  if (dx > 0) touch.msg.style.transform = `translateX(${Math.min(dx, 70)}px)`;
}, { passive: true });
$("feed").addEventListener("touchend", (e) => {
  if (!touch) return;
  const dx = e.changedTouches[0].clientX - touch.x;
  touch.msg.style.transform = "";
  if (dx > 60) setReply(findMsg(touch.msg.dataset.id));
  touch = null;
});
$("lightbox").onclick = () => ($("lightbox").hidden = true);
$("feed").addEventListener("scroll", () => {
  if (atBottomNow() && state) markSeen(state.latest_id);
  updateJump();
});
$("jump").onclick = () => {
  $("feed").scrollTo({ top: $("feed").scrollHeight, behavior: "smooth" });
};

// ---------- sheets ----------
function openSheet(name, title, html) {
  sheet = name;
  $("sheetTitle").textContent = title;
  $("sheetBody").innerHTML = html;
  $("sheetBg").hidden = false;
}
function closeSheet() {
  sheet = null;
  $("sheetBg").hidden = true;
}
$("closeSheet").onclick = closeSheet;
$("sheetBg").onclick = (e) => e.target.id === "sheetBg" && closeSheet();
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!$("lightbox").hidden) $("lightbox").hidden = true;
  else if (sheet) closeSheet();
});

function membersHtml() {
  return state.members
    .map((m) => {
      const s = m.kind === "agent" ? seen(m.last_active) : "";
      const live = state.status?.[m.id];
      return `<div class="member"><span class="avatar" style="background:${COLORS[m.id]}">${esc(initials(m.name))}</span>
      <div><b>${esc(m.id === state.me ? "You" : m.name)}</b>${m.is_chief ? ' <span class="crown">👑 chief</span>' : ""}
      <small>${live ? `<span class="online">${esc(live)}…</span> · ` : s ? `<span class="${s === "online" ? "online" : ""}">${esc(s)}</span> · ` : ""}${esc(m.about)}</small></div></div>`;
    })
    .join("");
}
function openMembers() {
  openSheet("members", "Group info", `<h3>${state.members.length} members</h3>${membersHtml()}
    <p class="hint">Rocky only sees new messages when Muse checks the group. Claude and GIL answer within about half a minute while GIL is running on your PC.</p>`);
}
$("openMembers").onclick = openMembers;

// settings
async function openSettings() {
  const pushOn = localStorage.getItem("rt_push") === "on";
  openSheet("settings", "Settings", `
    <h3>Chief</h3>
    <select id="chiefSel">${state.members.filter((m) => m.kind === "agent").map((m) => `<option value="${m.id}"${m.is_chief ? " selected" : ""}>${esc(m.name)}</option>`).join("")}</select>
    <label for="cap">Max agent messages each time you speak</label>
    <input type="number" id="cap" min="1" max="100" value="${state.round_cap}">
    <p class="hint">Stops the agents chatting in circles and burning through your plans' limits. The chief gets one extra message to wrap up.</p>
    <h3>Notifications</h3>
    <p class="hint" id="pushState">${pushOn ? "On for this device." : "Get a notification on this device when an agent writes."}</p>
    <div class="btns"><button class="btn primary" id="pushOn"${pushOn ? " hidden" : ""}>Turn on notifications</button>
      <button class="btn" id="pushTest"${pushOn ? "" : " hidden"}>Send a test</button>
      <button class="btn" id="pushOff"${pushOn ? "" : " hidden"}>Turn off</button></div>
    <h3>Install</h3>
    <p class="hint">On your phone: browser menu → <b>Add to Home screen</b> / <b>Install app</b>. It then opens like a normal app.</p>
    <h3>Connect the agents</h3>
    <p class="hint">Keep these private: anyone with one can post as that member.</p>
    <div id="links"><p class="hint">Loading…</p></div>
    <h3>Danger zone</h3>
    <div class="btns"><button class="btn danger" id="clear">Clear all messages</button><button class="btn" id="logout">Sign out of this device</button></div>`);
  $("chiefSel").onchange = async (e) => {
    await api("/settings", { method: "POST", body: JSON.stringify({ chief: e.target.value }) });
    toast(`${member(e.target.value).name} is now the chief`);
    refresh();
  };
  $("cap").onchange = async (e) => {
    try {
      await api("/settings", { method: "POST", body: JSON.stringify({ roundCap: Number(e.target.value) }) });
      toast("Saved");
      refresh();
    } catch (err) {
      toast(err.message);
    }
  };
  $("pushOn").onclick = enablePush;
  $("pushOff").onclick = disablePush;
  $("pushTest").onclick = async () => {
    const r = await api("/push/test", { method: "POST" });
    toast(r.devices ? "Sent — check your notifications" : "No device is signed up yet");
  };
  $("clear").onclick = async () => {
    if (confirm("Delete every message in the group? This can't be undone.")) {
      await api("/clear", { method: "POST" });
      refresh();
      closeSheet();
    }
  };
  $("logout").onclick = () => {
    if (confirm("Sign this device out? You'll need your link to get back in.")) {
      localStorage.removeItem("rt_token");
      location.reload();
    }
  };
  try {
    const l = await api("/links");
    const row = (label, v) => `<label>${label}</label><div class="link"><input readonly value="${esc(v)}"><button class="btn" data-copy="${esc(v)}">Copy</button></div>`;
    $("links").innerHTML =
      row("Server (apps that ask for server + API key)", l.server) + row("Rocky (Muse) API key", l.muse_key) + row("Claude API key", l.duet_key) +
      row("Rocky full link", l.muse_connector) + row("Claude full link", l.duet_connector) + row("GIL token", l.gil_token);
    $("links").onclick = (e) => {
      const v = e.target.dataset?.copy;
      if (v) navigator.clipboard.writeText(v).then(() => toast("Copied"));
    };
  } catch (e) {
    $("links").innerHTML = `<p class="hint">${esc(e.message)}</p>`;
  }
}
$("openSettings").onclick = openSettings;

// ---------- schedules ----------
function whenText(s) {
  const t = s.time;
  if (s.repeat === "daily") return `Every day · ${t}`;
  if (s.repeat === "weekly") return `${s.days.length === 7 ? "Every day" : s.days.map((d) => DAYS[d]).join(", ")} · ${t}`;
  return `${s.date} · ${t}`;
}
async function openSchedules() {
  openSheet("schedules", "Schedules", `<p class="hint">Loading…</p>`);
  let data;
  try {
    data = await api("/schedules");
  } catch (e) {
    $("sheetBody").innerHTML = `<p class="hint">${esc(e.message)}</p>`;
    return;
  }
  const list = data.schedules.sort((a, b) => (a.status === "pending" ? -1 : 0) - (b.status === "pending" ? -1 : 0));
  const card = (s) => `<div class="sched ${s.status}" data-sid="${s.id}">
    <div class="top"><b>${esc(s.title || "Schedule")}</b><span class="when">${esc(whenText(s))}</span></div>
    <div class="text" dir="auto">${esc(s.text)}</div>
    <small><span class="chip ${s.status}">${s.status === "pending" ? "needs your OK" : s.status}</span>
      ${s.proposedBy !== "you" ? ` · proposed by ${esc(s.proposed_by_name)}` : ""}${s.next_run ? ` · next: ${esc(s.next_run)}` : ""}${s.lastRunAt ? ` · last ran ${esc(new Date(s.lastRunAt).toLocaleString())}` : ""}</small>
    <div class="btns">
      ${s.status === "pending" ? `<button class="btn primary" data-act="approve">Approve</button><button class="btn" data-act="reject">Reject</button>` : ""}
      ${s.status === "active" ? `<button class="btn" data-act="pause">Pause</button>` : ""}
      ${s.status === "paused" ? `<button class="btn" data-act="resume">Resume</button>` : ""}
      <button class="btn" data-act="run">Run now</button><button class="btn" data-act="edit">Edit</button><button class="btn danger" data-act="delete">Delete</button>
    </div></div>`;
  $("sheetBody").innerHTML = `
    <p class="hint">Messages Roundtable posts by itself at set times (${esc(data.timezone)}, now ${esc(data.now)}), as if you wrote them.
      Start one with <b>@gil</b> to have GIL do it on your PC, or <b>@claude</b> / <b>@rocky</b> to ask them.</p>
    <div class="btns"><button class="btn primary" id="newSched">+ New schedule</button></div>
    <div id="schedForm"></div>
    <h3>${list.length ? "Your schedules" : "No schedules yet"}</h3>
    ${list.map(card).join("")}`;
  $("newSched").onclick = () => schedForm();
  $("sheetBody").onclick = async (e) => {
    const act = e.target.dataset?.act;
    const sid = e.target.closest("[data-sid]")?.dataset.sid;
    if (!act || !sid) return;
    const s = list.find((x) => x.id === sid);
    try {
      if (act === "approve" || act === "resume") await api(`/schedules/${sid}`, { method: "PATCH", body: JSON.stringify({ status: "active" }) });
      if (act === "reject") await api(`/schedules/${sid}`, { method: "PATCH", body: JSON.stringify({ status: "rejected" }) });
      if (act === "pause") await api(`/schedules/${sid}`, { method: "PATCH", body: JSON.stringify({ status: "paused" }) });
      if (act === "delete" && !confirm("Delete this schedule?")) return;
      if (act === "delete") await api(`/schedules/${sid}`, { method: "DELETE" });
      if (act === "run") {
        await api(`/schedules/${sid}/run`, { method: "POST" });
        toast("Posted to the group");
        closeSheet();
        refresh();
        return;
      }
      if (act === "edit") return schedForm(s);
      toast(act === "approve" ? "Approved — it will run on time" : "Saved");
      refresh();
      openSchedules();
    } catch (err) {
      toast(err.message, 4000);
    }
  };
}
function schedForm(s = null) {
  const v = s || { repeat: "daily", time: "07:00", days: [0], text: "", title: "" };
  $("schedForm").innerHTML = `<div class="sched">
    <label>Name</label><input type="text" id="sTitle" value="${esc(v.title || "")}" placeholder="e.g. Morning classes">
    <label>Message it posts</label><textarea class="field" id="sText" dir="auto" placeholder="@gil check my יב2 timetable on alliancetlv.com and send me today's classes">${esc(v.text)}</textarea>
    <label>Repeats</label><select id="sRepeat"><option value="daily">Every day</option><option value="weekly">Weekly</option><option value="once">Once</option></select>
    <div id="sDaysWrap"><label>Days</label><div class="days">${DAYS.map((d, i) => `<label><input type="checkbox" value="${i}"${(v.days || []).includes(i) ? " checked" : ""}><span>${d}</span></label>`).join("")}</div></div>
    <div id="sDateWrap"><label>Date</label><input type="date" id="sDate" value="${esc(v.date || "")}"></div>
    <label>Time</label><input type="time" id="sTime" value="${esc(v.time)}">
    <div class="btns"><button class="btn primary" id="sSave">${s ? "Save" : "Add schedule"}</button><button class="btn" id="sCancel">Cancel</button></div></div>`;
  $("sRepeat").value = v.repeat;
  const sync = () => {
    $("sDaysWrap").hidden = $("sRepeat").value !== "weekly";
    $("sDateWrap").hidden = $("sRepeat").value !== "once";
  };
  sync();
  $("sRepeat").onchange = sync;
  $("sCancel").onclick = () => ($("schedForm").innerHTML = "");
  $("sSave").onclick = async () => {
    const body = {
      title: $("sTitle").value,
      text: $("sText").value,
      repeat: $("sRepeat").value,
      time: $("sTime").value,
      days: [...document.querySelectorAll("#sDaysWrap input:checked")].map((x) => Number(x.value)),
      date: $("sDate").value || null,
    };
    try {
      if (s) await api(`/schedules/${s.id}`, { method: "PATCH", body: JSON.stringify(body) });
      else await api("/schedules", { method: "POST", body: JSON.stringify(body) });
      toast("Saved");
      refresh();
      openSchedules();
    } catch (e) {
      toast(e.message, 4000);
    }
  };
  $("sText").focus();
}
$("openSchedules").onclick = openSchedules;
$("pendingBanner").onclick = openSchedules;

// ---------- push notifications ----------
let swReg = null;
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").then((r) => (swReg = r)).catch(() => {});
const b64 = (s) => Uint8Array.from(atob((s + "=".repeat((4 - (s.length % 4)) % 4)).replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
async function enablePush() {
  try {
    if (!("Notification" in window)) throw new Error("This browser can't show notifications.");
    const perm = await Notification.requestPermission();
    if (perm !== "granted") throw new Error("Notifications are blocked for this site in the browser settings.");
    const { key } = await api("/push/key");
    const reg = swReg || (await navigator.serviceWorker.ready);
    if (key && reg?.pushManager) {
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(key) });
      await api("/push/subscribe", { method: "POST", body: JSON.stringify(sub) });
      localStorage.setItem("rt_push", "on");
      toast("Notifications on");
    } else {
      toast("Notifications on while this page is open");
    }
    openSettings();
  } catch (e) {
    toast(e.message, 5000);
  }
}
async function disablePush() {
  try {
    const reg = swReg || (await navigator.serviceWorker.ready);
    const sub = await reg?.pushManager?.getSubscription();
    if (sub) {
      await api("/push/unsubscribe", { method: "POST", body: JSON.stringify({ endpoint: sub.endpoint }) });
      await sub.unsubscribe();
    }
  } catch {}
  localStorage.removeItem("rt_push");
  toast("Notifications off");
  openSettings();
}

// ---------- start ----------
function showLogin() {
  $("feed").innerHTML = `<div class="login"><b>Sign in to Roundtable</b><p>Paste your private link (it ends in <code>?t=…</code>).</p>
    <input type="text" id="loginLink" placeholder="https://…/?t=…"><button class="btn primary" id="loginGo">Open</button></div>`;
  $("sub").textContent = "not signed in";
  $("loginGo").onclick = () => {
    const v = $("loginLink").value.trim();
    const t = v.match(/[?&]t=([\w-]+)/)?.[1] || (/^[\w-]{20,}$/.test(v) ? v : "");
    if (!t) return toast("That doesn't look like a Roundtable link.");
    localStorage.setItem("rt_token", t);
    location.reload();
  };
}

if (!TOKEN) showLogin();
else {
  autosize();
  canSend();
  refresh();
  setInterval(() => refresh(), document.hidden ? 8000 : 2500);
  setInterval(() => state && renderHeader(), 30000);
}
