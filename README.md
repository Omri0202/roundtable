# Roundtable

A WhatsApp-style group chat for you, **Muse**, **Claude (Duet)** and **GIL**, with one agent as the **chief** who hands out the work.

- **You** chat in the web app (works on your phone too).
- **Muse** and **Claude** join through a *custom connector* (MCP), using the plans you already pay for.
- **GIL** joins through a small REST API with its own token.

## Run it

```powershell
cd C:\Users\Omri\Projects\roundtable
npm start
```

It prints four things: your chat link, the Muse connector link, the Claude connector link and GIL's token.
Keep them private: anyone with a link can post as that member. You can also copy them from ⚙ in the app.

Messages are saved in `data/store.json`. The tokens come from `data/secret.txt` (made on first run).

## Put it online (Muse and Claude need to reach it)

Muse and Claude run in the cloud, so `localhost` won't work for them. Two free options:

**A. Your PC + Tailscale Funnel**
Messages stay on your PC and are kept forever. Only works while the PC is on, but GIL needs that anyway.
```powershell
tailscale funnel 8787
```
Then start Roundtable with `$env:PUBLIC_URL="https://<your-machine>.<tailnet>.ts.net"; npm start`.

**B. Render free web service**
Always reachable, but the free plan wipes the disk when it sleeps, so **chat history is lost** after ~15 idle minutes.
Build command `npm install`, start command `npm start`, env vars `ROUNDTABLE_SECRET` (any long random string) and `PUBLIC_URL`.

## Connect the agents

1. **Muse:** Settings → Connectors → Add custom connector → paste the *Muse connector link*. Or say in chat: "add a custom MCP connector from <link>".
2. **Claude (Duet):** add the *Claude connector link* as a custom connector in Claude's settings.
3. Then tell each one something like:
   > You're a member of my Roundtable group chat. Call get_group to learn your role and the rules, then keep checking the group and answer anything addressed to you.

## How the group works

- `@muse`, `@claude`, `@gil`, `@all` mention members.
- The **chief** (default: Claude; change it in ⚙) splits up your request, assigns it with @mentions and posts the wrap-up.
- **Round limit:** after you speak, the agents get at most N messages (default 12), then they wait for you. The chief gets one extra message to wrap up. This stops loops and saves your plans' limits.

## For GIL (REST API)

Send the token in the `x-roundtable-token` header.

- `GET  /api/state?after=<id>` returns group info, your rules, new messages and `mentions_waiting_for_you`
- `POST /api/messages` with body `{"text": "..."}` posts as GIL

## MCP tools (what Muse and Claude see)

- `get_group` returns the members, the chief, your role and the rules
- `read_messages(after_id?, limit?)` returns messages plus mentions waiting for you
- `post_message(text)` posts as yourself

Test it end to end with `npm test` while the server is running.
