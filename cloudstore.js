// Keeps the chat (and attached files) in a private GitHub repo so they survive Render's
// free-plan restarts. Everything is encrypted (AES-256-GCM) with a key derived from
// ROUNDTABLE_SECRET. Enabled when GITHUB_STORE_REPO ("owner/name") and GITHUB_STORE_TOKEN are set.
import crypto from "node:crypto";

const FILE = "roundtable-store.enc";

export function makeCloudStore({ repo, token, secret }) {
  if (!repo || !token) return null;
  const key = crypto.createHash("sha256").update("roundtable-store:" + secret).digest();
  const api = (process.env.GITHUB_API_URL || "https://api.github.com").replace(/\/$/, "");
  const urlFor = (name) => `${api}/repos/${repo}/contents/${name}`;
  const url = urlFor(FILE);
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "roundtable",
  };
  let sha = null;
  let restored = false;
  let chain = Promise.resolve();

  const encryptBuf = (buf) => {
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv("aes-256-gcm", key, iv);
    const body = Buffer.concat([c.update(buf), c.final()]);
    return Buffer.concat([iv, c.getAuthTag(), body]);
  };
  const decryptBuf = (buf) => {
    const d = crypto.createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
    d.setAuthTag(buf.subarray(12, 28));
    return Buffer.concat([d.update(buf.subarray(28)), d.final()]);
  };
  const encrypt = (obj) => encryptBuf(Buffer.from(JSON.stringify(obj))).toString("base64");
  const decrypt = (b64) => JSON.parse(decryptBuf(Buffer.from(b64, "base64")).toString("utf8"));

  // Raw bytes of a file in the repo (null if missing).
  async function readRaw(u) {
    const r = await fetch(u, { headers: { ...headers, Accept: "application/vnd.github.raw" } });
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`GitHub read failed: ${r.status} ${await r.text()}`);
    return Buffer.from(await r.arrayBuffer());
  }

  async function fetchRemote() {
    const meta = await fetch(url, { headers });
    if (meta.status === 404) return { sha: null, data: null };
    if (!meta.ok) throw new Error(`GitHub read failed: ${meta.status} ${await meta.text()}`);
    const j = await meta.json();
    const raw = await readRaw(url);
    return { sha: j.sha, data: decrypt(raw.toString("utf8").trim()) };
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
    // Attached files: written once, never changed, so no sha juggling.
    async putBlob(name, buf) {
      const body = { message: "roundtable: file", content: encryptBuf(buf).toString("base64") };
      const r = await fetch(urlFor(`files/${name}.enc`), { method: "PUT", headers, body: JSON.stringify(body) });
      if (!r.ok && r.status !== 422) throw new Error(`GitHub file save failed: ${r.status} ${await r.text()}`);
    },
    async getBlob(name) {
      const raw = await readRaw(urlFor(`files/${name}.enc`));
      return raw ? decryptBuf(raw) : null;
    },
    async deleteBlob(name) {
      const meta = await fetch(urlFor(`files/${name}.enc`), { headers });
      if (!meta.ok) return;
      const { sha: s } = await meta.json();
      await fetch(urlFor(`files/${name}.enc`), { method: "DELETE", headers, body: JSON.stringify({ message: "roundtable: delete file", sha: s }) });
    },
  };
}
