# Prime UI

A single-page dashboard that observes and drives the agent in real time. It is deliberately thin: the gateway owns state, the relay owns the token, the browser owns presentation.

## Features

- **Live chat** with streaming assistant text and a tool-call timeline (start, progress, result, error).
- **Task board** — active work, approvals, and completed items, grouped by owner.
- **Cron editor** — create one-shot or recurring jobs with a readable schedule preview.
- **Model picker** — inspect the active model and the fallback chain, switch models per session.
- **Reminders** — natural-language reminders routed to a messaging channel.
- **Themes** — several CSS theme layers, including a high-contrast terminal look.
- **Device pairing** — the UI can pair as a remote client instead of using the raw token.

## Event model

The relay forwards gateway events as newline-delimited JSON over a WebSocket. The client keeps one reducer per session and renders from that state:

```
gateway event -> relay -> websocket -> reducer -> render
```

Nothing in the client is authoritative. Reloading the page rebuilds the view from the gateway's history, which is why the UI can crash and recover without data loss.

## Interaction principles

**Show the work, not just the answer.** Tool calls appear as first-class timeline items with status, so a long turn never looks frozen.

**Never block on a slow tool.** The stream stays interactive; tool items update independently.

**Failures are content.** Errors render as items in the timeline with the failing step, rather than as a toast that disappears.

**No secrets in the browser.** The relay holds the gateway token. The UI may store a local preference key, never a credential.

## Layout

```
prime-ui/
  app.js           client: stream rendering, timeline, task board, cron editor
  relay-server.js  static server + authenticated WebSocket proxy
  node-client.js   small headless client for scripting the gateway
  index.html       shell and templates
  style.css        base layout and components
  theme-cyber.css  high-contrast terminal theme
  theme-modes.css  light/dark mode tokens
```

## Implementation notes

- The client is dependency-free: no framework, no build step. State transitions are explicit functions over event objects.
- Long transcripts are windowed: only the visible tail is rendered, with older items paged in on scroll.
- Theme switching rewrites CSS custom properties, so component styles stay theme-agnostic.
- The relay authenticates once at startup and reuses the connection; it reconnects with backoff and re-authenticates after a gateway restart.
