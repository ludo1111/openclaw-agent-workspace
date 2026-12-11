# Architecture

## Components

### Gateway
A single Node process that owns sessions, channel connections, the scheduler and the WebSocket API. It binds to `127.0.0.1` and requires a bearer token. Everything else — the TUI, the web UI relay, CLI commands — is a client of this gateway.

### Agent runtime
Runs one agent turn at a time per session lane. A turn is: load session history, assemble the system prompt from the workspace files (`AGENTS.md`, `SOUL.md`, `USER.md`, memory), call the model, execute any tool calls, stream results.

### Sandbox
Tool execution (`exec`, filesystem, browser) happens in a container with an allow-list. Rules worth knowing:

- The sandbox denies tools that can spawn unattended work (`cron`) unless explicitly re-enabled.
- Messaging and filesystem groups are granted explicitly; nothing is granted by default.
- Host-only automation (Windows scheduled tasks, GUI launchers) runs outside the sandbox and is started by the host, not by the agent.

### Channels
WhatsApp and Telegram adapters live in the gateway. The agent sees them as `message` calls with a channel and target. Keeping them in the gateway means the agent never holds channel credentials.

### Prime UI relay
`prime-ui/relay-server.js` serves the static UI and proxies the gateway WebSocket. The browser authenticates once with the gateway token; the relay keeps the token server-side and forwards only agent events. Cron mutations are rejected unless the client presented the token, so a read-only observer cannot schedule work.

### Scheduler
Two layers:

1. **Cron jobs** inside the gateway (reminders, briefings), persisted with the session store.
2. **Host scheduled tasks** (Windows Task Scheduler) for anything that needs the host: the morning brief, the overnight queue worker, the gateway watchdog.

The split matters: cron inside the agent is powerful and therefore sandbox-denied by default; host tasks are auditable, have their own execution limits, and survive agent restarts.

## Request flow

```
message -> channel adapter -> gateway -> session lane
        -> model (primary, then fallbacks)
        -> tool calls (sandbox)
        -> reply -> channel adapter -> recipient
```

The UI subscribes to the same lane events, so chat, tool activity and delivery status appear live without polling.

## Model routing and failover

`agents.defaults.model` defines a primary and an ordered fallback list. On provider errors the runtime logs a failover decision and retries the same turn with the next model. Two rules keep this predictable:

- Quota errors (429) and timeouts are retryable; authentication errors are not.
- Failover is visible in the logs and in the UI, so a degraded answer is never silent.

The morning brief deliberately bypasses the model entirely: it is deterministic extraction, not generation, so it cannot be affected by quota.

## Security posture

| Control | Implementation |
|---|---|
| Network exposure | Gateway binds loopback only; remote access via an authenticated tunnel |
| Authentication | Bearer token on the gateway; separate token for the UI relay |
| Secrets | `.env` only, referenced as `${VAR}` in JSON |
| Least privilege | Sandbox allow-list; `cron` and unattended spawn denied by default |
| Credential rotation | Token rotation documented; relay reads the token at startup |
| Browser isolation | Dedicated Chrome profile for automation, never the daily profile |

## Reliability notes

These are the failure modes that actually happened, and the fix that stuck.

**Frozen background tabs.** Chrome discards/freezes idle tabs; a frozen renderer never answers CDP `Runtime.evaluate`, and calls hang until timeout. Fix: open a fresh tab per read and close it afterwards. Also verified that `PUT /json/new` is fast and that cookies persist because the profile is shared.

**Slow, silent scheduled runs.** A wrapper that buffers child output makes a stuck run look like a no-op. Fix: stream child output into the log line by line, and give every read a hard deadline.

**Wedged gateway on boot.** The process can stay alive without binding its port. Fix: a watchdog checks the port and HTTP health with a boot grace period, and restarts only when the process is neither listening nor making progress.

**Chrome not running at 07:30.** The task wrapper probes the debug port and starts the browser launcher before running the brief, waiting up to 60 seconds.

**Encoding damage during scripted edits.** PowerShell 5.1 reads UTF-8-without-BOM as ANSI; a `Get-Content`/`WriteAllText` round-trip silently destroys non-ASCII characters. One corrupted regex produced zero parsed deadlines on identical-looking text. Fix: edit UTF-8 files with tools that preserve encoding, and assert on parse counts, not just on "no exception".
