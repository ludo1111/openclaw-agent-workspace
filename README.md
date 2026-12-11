# Prime — a self-hosted personal AI agent

Prime is a personal AI agent I built on top of [OpenClaw](https://github.com/openclaw/openclaw). It runs on a Windows machine, answers over WhatsApp and Telegram, drives a custom real-time web UI, executes scheduled work while I am asleep, and can read signed-in browser tabs without any third-party automation library.

This repository is the engineering showcase: the UI, the configuration model, the automation patterns, and the reliability work. It contains no personal data, conversations, credentials or account details.

---

## What it does

| Capability | How it works |
|---|---|
| Chat over messaging apps | Gateway routes WhatsApp and Telegram messages into the agent runtime |
| Custom dashboard | WebSocket relay + single-page UI: live chat, tool activity, task board, cron jobs, model picker, themes |
| Sandboxed tools | The agent's shell/file/browser tools run inside a container, not on the host |
| Model routing | Primary model with an ordered free-tier fallback chain and automatic failover |
| Scheduled autonomy | Overnight task queue, guarded cron jobs, and a daily briefing job |
| Browser automation | Raw Chrome DevTools Protocol over Node's built-in `WebSocket` — no Puppeteer |
| Failure recovery | Gateway watchdog, task retry-on-miss, per-operation hard timeouts |

## Architecture

```
 WhatsApp / Telegram            Browser (Prime UI)
          |                          |
          v                          v
   +--------------+          +---------------+
   |   Channels   |          |  relay-server |  (HTTP + WebSocket)
   +------+-------+          +-------+-------+
          |                          |
          +------------+-------------+
                       v
              +------------------+
              |     Gateway      |   127.0.0.1:18789, token auth
              +--------+---------+
                       v
              +------------------+
              |  Agent runtime   |   sessions, memory, scheduler
              +--------+---------+
                       v
              +------------------+
              |     Sandbox      |   exec / files / browser
              +------------------+
                       |
                       v
              Host Chrome (CDP 9222)  <- signed-in tabs
```

The gateway is the only entry point. It binds to loopback, requires a token, and holds the channel credentials. The agent's tools never run directly on the host: they execute in a sandbox container with an explicit allow-list.

## Repository layout

```
config/         Sanitised OpenClaw configuration and workspace templates
prime-ui/       The custom web UI (client, relay server, themes)
automation/     Scheduled work: portal brief, overnight task queue
bin/            Small integration scripts (SMS bridge template)
docs/           Architecture and UI design notes
examples/       Fictional overnight-task outputs
```

## Design decisions

**Secrets never live in config.** `openclaw.json` holds `${VAR}` references only; values live in `~/.openclaw/.env`, which is ignored by git. The same pattern is used for the dashboard token and every API key.

**The UI is an observer, not a second brain.** The relay server authenticates to the gateway's WebSocket API and forwards events. All state — sessions, history, cron jobs — belongs to the gateway, so the UI can restart without losing anything.

**Fresh tabs beat warm tabs for automation.** Chrome freezes long-idle background tabs, and a frozen renderer stops answering `Runtime.evaluate` entirely (even `1 + 1` times out). The portal brief therefore opens a new tab per source, reads it, and closes it. Reads went from 30-second timeouts to roughly 50 ms.

**Every external read has a deadline.** Each source has a hard cap (75 s / 75 s / 140 s) plus an overall delivery step with its own timeout. A wedged page can degrade the output but can never hang the scheduled job.

**Delivery does not depend on the gateway.** The morning brief posts directly to the Telegram Bot API, so it still arrives when the gateway is restarting.

**Failover is explicit and ordered.** A primary model plus a fallback chain, with the failover decision logged. Free-tier quota limits (HTTP 429) degrade the model, not the service.

## Running it

```bash
# 1. Install OpenClaw and the workspace
npm install -g openclaw
mkdir -p ~/.openclaw/workspace && cd ~/.openclaw/workspace

# 2. Copy the templates and fill in your own environment
cp config/openclaw.json.template ~/.openclaw/openclaw.json
cp config/*.template .

# 3. Put secrets in ~/.openclaw/.env (never in the JSON)
#    OPENCLAW_GATEWAY_TOKEN=...
#    TELEGRAM_BOT_TOKEN=...
#    TELEGRAM_CHAT_ID=...

# 4. Start the gateway and the UI relay
openclaw gateway start
node prime-ui/relay-server.js
```

The automation scripts document their own prerequisites at the top of each file.

## Notes for reviewers

- `prime-ui/app.js` is a single-file client: event stream rendering, tool-call timeline, task board, cron editor, model picker and theming.
- `automation/uni-brief.mjs` is dependency-free browser automation: CDP session handling, resilient parsers, timeouts, and chunked message delivery.
- `docs/ARCHITECTURE.md` covers the security posture and the failure modes that shaped the design.
- `docs/PRIME-UI.md` covers the UI's interaction model.

## License

MIT — see [LICENSE](LICENSE).
