// Keeps the chat in a private GitHub repo so it survives Render's free-plan restarts.
// The file is encrypted (AES-256-GCM) with a key derived from ROUNDTABLE_SECRET.
// Enabled when GITHUB_STORE_REPO ("owner/name") and GITHUB_STORE_TOKEN are set.
import crypto from "node:crypto";

const FILE = "roundtable-store.enc";

export function makeCloudStore({ repo, token, secret }) {
  if (!repo || !token) return null;
  const key = crypto.createHash("sha256").update("roundtable-store:" + secret).digest();
  const api = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
  const url = `${api}/repos/${repo}/contents/${FILE}`;
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "roundtable",
  };
  let sha = null;
  let restored = false;
  let chain = Promise.resolve();

  const encrypt = (obj) => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", key, iv);
    const body = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
  };
  const decrypt = (b64) => {
    const buf = Buffer.from(b64, "base64");
    const d = crypto.createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return JSON.parse(Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8"));
  };

  async function fetchRemote() {
    const r = await fetch(url, { headers });
    if (r.status === 404) return { sha: null, data: null };
    if (!r.ok) throw new Error(`GitHub read failed: ${r.status} ${await r.text()}`);
    const j = await r.json();
    // Large files come back without inline content; fetch the raw blob then.
    let content = j.content;
    if (!content) {
      const raw = await fetch(url, { headers: { ...headers, Accept: "application/vnd.github.raw" } });
      if (!raw.ok) throw new Error(`GitHub raw read failed: ${raw.status}`);
      content = Buffer.from(await raw.arrayBuffer()).toString("utf8");
    } else {
      content = Buffer.from(content, "base64").toString("utf8");
    }
    return { sha: j.sha, data: decrypt(content.trim()) };
  }

  return {
    // Must succeed before anything is saved, so a failed read never overwrites real history.
    async restore() {
      const { sha: s, data } = await fetchRemote();
      sha = s;
      restored = true;
      return data;
    },
    save(obj) {
      if (!restored) return chain;
      const snapshot = encrypt(obj);
      chain = chain.then(async () => {
        for (let attempt = 0; attempt < 2; attempt++) {
          const body = { message: "roundtable: save", content: Buffer.from(snapshot).toString("base64"), ...(sha ? { sha } : {}) };
          const r = await fetch(url, { method: "PUT", headers, body: JSON.stringify(body) });
          if (r.ok) {
            sha = (await r.json()).content.sha;
            return;
          }
          if (r.status === 409 || r.status === 422) {
            // Someone else's sha: pick up the current one and retry once.
            const cur = await fetch(url, { headers });
            sha = cur.ok ? (await cur.json()).sha : null;
            continue;
          }
          throw new Error(`GitHub save failed: ${r.status} ${await r.text()}`);
        }
      }).catch((e) => console.error("[cloudstore]", e.message));
      return chain;
    },
  };
}
