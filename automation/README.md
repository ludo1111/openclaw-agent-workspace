# Automation

Two automation patterns are included, both designed to run unattended on the host.

## Morning brief (`uni-brief.mjs` + `run-uni-brief.ps1`)

A deterministic daily digest, not a model call:

1. Connect to a Chrome instance with remote debugging enabled.
2. Open a **fresh tab per source** (timetable, portal deadlines, portal messages, mail), read the rendered text, close the tab.
3. Parse with small, testable functions; log parse counts.
4. Assemble a short plain-text brief, write it to disk, and post it to Telegram.

Why fresh tabs: Chrome freezes idle background tabs, and a frozen renderer stops answering CDP entirely. Fresh tabs read in milliseconds.

Why no Puppeteer: the whole thing is CDP over Node's built-in `WebSocket`. No install, no version drift, no browser download.

Why direct Telegram: the brief must arrive even while the gateway is restarting.

Reliability:
- 75 s / 75 s / 140 s hard caps per source.
- Wrapper streams child output to a log so a stuck run is visible.
- Wrapper starts the debug browser if the port is down, then waits up to 60 s.
- Exit codes: `0` delivered, `2` browser unreachable, `3` delivery failed.

Configure the portal URLs and element waits at the top of the file. Set `TELEGRAM_BOT_TOKEN` and `TELEGRAM_CHAT_ID` in the environment.

## Overnight queue (`overnight-queue.ps1`)

A file-drop work queue for long-running tasks:

```
work/queue/*.md  ->  worker takes oldest  ->  runs  ->  work/done/
```

Properties:
- One worker at a time, enforced with a lock file; stale locks expire after a fixed age.
- Each file is a self-contained prompt/task; the filename is the task name.
- Output and status are written back next to the completed task, so the morning brief can summarise what happened overnight.
- Runs from a host scheduled task every few minutes, which keeps model-driven work out of the critical path.

## Scheduling rules that matter

- **Start when available** — a missed start (machine asleep) runs at the next opportunity.
- **Wake the computer** — the task is allowed to wake the host for the daily brief.
- **Do not stop on battery** — laptops still deliver.
- **Bounded execution** — a task execution limit prevents a wedged run from occupying the schedule forever.
