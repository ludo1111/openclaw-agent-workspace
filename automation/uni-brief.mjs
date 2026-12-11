#!/usr/bin/env node
/**
 * uni-brief.mjs - Daily portal brief: timetable, deadlines, messages and inbox.
 *
 * Drives the Chrome debug instance on port 9222 (dedicated profile
 * ~/.openclaw/chrome-debug-profile, started by "Chrome Debug (9222).lnk"
 * in the Startup folder). Cookies in that profile keep the portals signed in.
 *
 * Every portal read happens in a *fresh* tab that is closed afterwards.
 * Chrome freezes long-idle background tabs and they stop answering CDP
 * Runtime.evaluate, which used to cause empty "CDP timeout" sections.
 *
 * No third-party dependencies: CDP over Node's built-in WebSocket.
 * Sends the brief straight to the Telegram Bot API (token from
 * ~/.openclaw/.env) so delivery does not depend on the Gateway.
 *
 * Environment:
 *   TELEGRAM_BOT_TOKEN  bot token (read from ~/.openclaw/.env)
 *   TELEGRAM_CHAT_ID    destination chat
 *
 * Usage:  node uni-brief.mjs [--dry-run]
 * Exit:   0 ok | 2 chrome/CDP unavailable | 3 send failed
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CDP = 'http://127.0.0.1:9222';
const TELEGRAM_TO = process.env.TELEGRAM_CHAT_ID || '';
const OUT_DIR = path.join(os.homedir(), '.openclaw', 'workspace', 'work');
const DRY_RUN = process.argv.includes('--dry-run');

const TT_URL = 'https://timetable.example.ac.uk/CMISGo/Web/Timetable';
const OL_URL = 'https://outlook.office.com/mail/';
const BB_CAL = 'https://portal.example.ac.uk/ultra/calendar';
const BB_MSG = 'https://portal.example.ac.uk/ultra/messages';

const log = (...a) => console.log(`[${new Date().toISOString()}]`, ...a);

// ---------------------------------------------------------------- CDP plumbing

class Cdp {
  constructor(wsUrl) {
    this.ws = new WebSocket(wsUrl);
    this.id = 0;
    this.pending = new Map();
    this.ready = new Promise((res, rej) => {
      this.ws.onopen = res;
      this.ws.onerror = () => rej(new Error('CDP socket error'));
      setTimeout(() => rej(new Error('CDP socket timeout')), 10000);
    });
    this.ws.onmessage = (ev) => {
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      const p = m.id && this.pending.get(m.id);
      if (p) { this.pending.delete(m.id); p(m); }
    };
  }

  send(method, params = {}, timeoutMs = 25000) {
    return new Promise((resolve, reject) => {
      const id = ++this.id;
      this.pending.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => {
        if (this.pending.has(id)) { this.pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }
      }, timeoutMs);
    });
  }

  async eval(expression, timeoutMs = 25000) {
    const r = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, timeoutMs);
    if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text || 'eval failed');
    return r.result?.result?.value;
  }

  /** Fresh tabs should answer immediately; retry covers a slow first paint. */
  async evalRetry(expression, attempts = 3) {
    let lastErr;
    for (let i = 0; i < attempts; i++) {
      try { return await this.eval(expression); }
      catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 1200)); }
    }
    throw lastErr;
  }

  async waitFor(expression, timeoutMs = 15000) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      try { if (await this.eval(expression, 10000)) return true; } catch { /* ignore */ }
      await new Promise((r) => setTimeout(r, 600));
    }
    return false;
  }

  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

const readText = `(document.body && document.body.innerText || '')`;

async function openTab(url, label) {
  const res = await fetch(`${CDP}/json/new?${encodeURIComponent(url)}`, {
    method: 'PUT',
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`could not open tab (${res.status})`);
  const t = await res.json();
  const cdp = new Cdp(t.webSocketDebuggerUrl);
  await cdp.ready;
  await cdp.send('Page.enable');
  // A background tab is throttled by Chrome and may never finish painting its
  // SPA. Reading the portals one at a time plus bringing each tab to the front
  // keeps the page responsive (this used to cause "page did not load").
  await cdp.send('Page.bringToFront').catch(() => {});
  log(`tab opened: ${label}`);
  return { cdp, id: t.id };
}

async function closeTab(id) {
  try { await fetch(`${CDP}/json/close/${id}`, { signal: AbortSignal.timeout(8000) }); } catch { /* ignore */ }
}

async function withTab(url, label, fn) {
  const { cdp, id } = await openTab(url, label);
  try {
    return await fn(cdp);
  } finally {
    cdp.close();
    await closeTab(id);
  }
}

/** Hard ceiling for one portal, so a wedged page can never hang the brief. */
function withTimeout(promise, ms, label) {
  let timer;
  const guard = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}: timed out after ${Math.round(ms / 1000)}s`)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer));
}

/** allSettled-style wrapper for sequential portal reads. */
async function settle(promise) {
  try { return { status: 'fulfilled', value: await promise }; }
  catch (reason) { return { status: 'rejected', reason }; }
}

// ------------------------------------------------------------------- extraction

/** Timetable: pull the block for today out of the CMISGo week view. */
function timetableForToday(text, today) {
  const lines = text.split('\n').map((l) => l.replace(/\t/g, ' ').trim()).filter(Boolean);
  const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

  let start = -1;
  for (let i = 0; i < lines.length - 1; i++) {
    if (!days.includes(lines[i])) continue;
    const d = lines[i + 1];
    if (!/^\d{1,2} [A-Z][a-z]+ \d{4}$/.test(d)) continue;
    if (sameDay(d, today)) { start = i + 2; break; }
  }
  if (start === -1) return [];

  const events = [];
  for (let i = start; i < lines.length; i++) {
    if (days.includes(lines[i]) && /^\d{1,2} [A-Z][a-z]+ \d{4}$/.test(lines[i + 1] || '')) break;
    const time = /^\d{1,2}:\d{2}\s*(am|pm)\s+to\s+\d{1,2}:\d{2}\s*(am|pm)$/i;
    if (i + 1 < lines.length && /^[A-Z]{2}\d{3}$/.test(lines[i + 1]) && time.test(lines[i + 2] || '')) {
      events.push({
        title: lines[i],
        code: lines[i + 1],
        time: lines[i + 2].replace(/\s+/g, ' '),
        location: lines[i + 3] && !time.test(lines[i + 3]) ? lines[i + 3] : '',
      });
      i += 2;
    }
  }
  return events;
}

function sameDay(label, d) {
  const m = label.match(/^(\d{1,2}) ([A-Z][a-z]+) (\d{4})$/);
  if (!m) return false;
  const month = new Date(`${m[2]} 1, 2000`).getMonth();
  return d.getDate() === Number(m[1]) && d.getMonth() === month && d.getFullYear() === Number(m[3]);
}

/** Blackboard Due Dates view: pair each "Due date:" line with its title. */
function parseDueDates(text) {
  const lines = text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const out = [];
  // The separator glyph varies (U+2219 bullet operator, U+00B7 middot, U+2022 bullet).
  const dueRe = /^Due date:\s*(\d{2}\/\d{2}\/\d{4}),\s*(\d{2}:\d{2})\s*\(GMT\)\s*[\u2219\u00b7\u2022]\s*([A-Z]{2}\d{3}_\d{4}):\s*(.+)$/;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(dueRe);
    if (!m) continue;
    let title = '';
    for (let j = i - 1; j >= Math.max(0, i - 4); j--) {
      if (/Deadline by/i.test(lines[j]) || /^[A-Z].{8,}$/.test(lines[j])) { title = lines[j]; break; }
    }
    out.push({
      title: title.replace(/\s*-\s*Deadline.*$/i, '').trim(),
      courseId: m[3],
      course: m[4].replace(/^\d{4}\s*/, '').trim(),
      iso: m[1].split('/').reverse().join('-'),
      time: m[2],
    });
  }
  return out;
}

/** Blackboard messages: module name + unread count.
 *  Layout seen: "ID: x / Course name / 4"
 */
function parseMessages(text) {
  const lines = text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!/^ID:/.test(lines[i])) continue;
    const course = lines[i + 1] || '';
    const countLine = lines[i + 2] || '';
    let unread = null;
    const a = countLine.match(/^(\d+)$/);
    const b = countLine.match(/^(\d+) unread messages?$/i);
    if (a) unread = Number(a[1]);
    else if (b) unread = Number(b[1]);
    if (unread !== null && course && !/^ID:/.test(course)) out.push({ course, unread });
  }
  return out;
}

function cleanOutlookRow(raw) {
  return raw
    .replace(/!-\|.*?\|-!/g, ' ')
    .replace(/This Message Is From an External Sender.*?(?=$|[*!])/gi, ' ')
    .replace(/\bNo conversations selected\b.*$/i, ' ')
    .replace(/^(Unread|Has attachments|\s|!)+/i, '')
    .replace(/\s+/g, ' ')
    .replace(/\s*\|\|\s*/g, ' - ')
    .replace(/\s+-\s+.*$/, '')
    .slice(0, 130)
    .trim();
}

// ------------------------------------------------------------ portal readers

async function readTimetable(today) {
  return withTab(TT_URL, 'timetable', async (cdp) => {
    const readyExpr = `(() => {
      const t = document.body ? document.body.innerText : '';
      return /My Timetable/.test(t) && /\\b8\\s?AM\\b/i.test(t);
    })()`;
    let ready = await cdp.waitFor(readyExpr, 45000);
    if (!ready) {
      // One retry: a first paint can be missed if the tab was still throttled.
      await cdp.send('Page.navigate', { url: TT_URL }).catch(() => {});
      ready = await cdp.waitFor(readyExpr, 30000);
    }
    // The grid paints before the events do; wait for an actual time range.
    const hasEvents = await cdp.waitFor(
      `/(\\d{1,2}:\\d{2}\\s*(am|pm)\\s+to\\s+\\d{1,2}:\\d{2}\\s*(am|pm))/i.test(document.body ? document.body.innerText : '')`,
      25000,
    );
    const text = await cdp.evalRetry(readText);
    if (/sign in|log ?in|logon/i.test(text) && text.length < 500) return { events: [], problem: 'timetable: signed out' };
    if (!ready) return { events: [], problem: 'timetable: page did not load' };
    if (!hasEvents) log('timetable: no event times found in week view');
    return { events: timetableForToday(text, today), problem: null };
  });
}

function unreadFrom(text) {
  const m = text.match(/\bInbox\s+(\d+)\s+unread\b/i);
  return m ? Number(m[1]) : null;
}

async function readOutlook() {
  return withTab(OL_URL, 'outlook', async (cdp) => {
    const ready = await cdp.waitFor(`document.querySelectorAll('[role="option"]').length > 0`, 45000);
    const text = await cdp.evalRetry(readText);
    if (/sign in to your account/i.test(text) && !/Inbox/i.test(text)) {
      return { rows: [], unread: null, problem: 'outlook: signed out' };
    }
    if (!ready) {
      // Either an empty inbox or a stalled page; distinguish before reporting.
      return /Inbox/i.test(text)
        ? { rows: [], unread: unreadFrom(text), problem: null }
        : { rows: [], unread: null, problem: 'outlook: page did not load' };
    }
    const raw = await cdp.evalRetry(`(() => {
      const rows = Array.from(document.querySelectorAll('[role="option"]'));
      return JSON.stringify(rows.slice(0, 8).map(
        (r) => r.getAttribute('aria-label') || r.innerText || '',
      ));
    })()`);
    const rows = JSON.parse(raw || '[]').map(cleanOutlookRow).filter(Boolean);
    return { rows, unread: unreadFrom(text), problem: null };
  });
}

async function readBlackboard() {
  return withTab(BB_CAL, 'blackboard calendar', async (cdp) => {
    let dueDates = [];
    let messages = [];
    const problems = [];

    const loaded = await cdp.waitFor(`${readText}.includes('Calendar')`, 30000);
    const first = await cdp.evalRetry(readText);
    if (/sign in|log in|logon/i.test(first) && first.length < 500) {
      return { dueDates, messages, problems: ['blackboard: signed out'] };
    }
    if (!loaded) problems.push('blackboard: calendar did not load');

    // Switch to the Due Dates view. The tab sometimes renders late, so retry.
    let gotDue = false;
    for (let attempt = 0; attempt < 3 && !gotDue; attempt++) {
      const tabReady = await cdp.waitFor(
        `Array.from(document.querySelectorAll('button,[role="tab"],a,span')).some(e => (e.textContent || '').trim() === 'Due Dates')`,
        15000,
      );
      if (!tabReady) continue;
      await cdp.eval(`(() => {
        const el = Array.from(document.querySelectorAll('button,[role="tab"],a,span'))
          .find(e => (e.textContent || '').trim() === 'Due Dates');
        if (el) el.click();
        return !!el;
      })()`).catch(() => {});
      gotDue = await cdp.waitFor(`${readText}.includes('Due date:')`, 12000);
    }
    if (!gotDue) problems.push('blackboard: Due Dates did not load');
    dueDates = parseDueDates(await cdp.evalRetry(readText));
    log(`blackboard: due dates parsed=${dueDates.length}`);

    await cdp.send('Page.navigate', { url: BB_MSG });
    const msgReady = await cdp.waitFor(`${readText}.includes('unread')`, 25000);
    if (!msgReady) problems.push('blackboard: messages did not load');
    messages = parseMessages(await cdp.evalRetry(readText));
    log(`blackboard: messages parsed=${messages.length}`);

    return { dueDates, messages, problems };
  });
}

// ---------------------------------------------------------------- telegram send
// Talks to the Bot API directly so the brief still delivers when the Gateway
// is down or still booting. Token comes from ~/.openclaw/.env.

function envFileValue(key) {
  try {
    const envPath = path.join(os.homedir(), '.openclaw', '.env');
    const line = fs.readFileSync(envPath, 'utf8').split(/\r?\n/).find((l) => l.startsWith(key + '='));
    return line ? line.slice(key.length + 1).trim() : '';
  } catch { return ''; }
}

function chunk(text, size) {
  const out = [];
  let rest = text;
  while (rest.length > size) {
    let cut = rest.lastIndexOf('\n', size);
    if (cut < size * 0.5) cut = size;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  if (rest.trim()) out.push(rest);
  return out;
}

async function sendTelegram(text) {
  const token = process.env.TELEGRAM_BOT_TOKEN || envFileValue('TELEGRAM_BOT_TOKEN');
  if (!token) throw new Error('TELEGRAM_BOT_TOKEN not found in ~/.openclaw/.env');
  if (!TELEGRAM_TO) throw new Error('TELEGRAM_CHAT_ID is not set');

  for (const part of chunk(text, 3800)) {
    if (DRY_RUN) { log(`[dry-run] telegram chunk (${part.length} chars)`); continue; }
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: TELEGRAM_TO, text: part, disable_web_page_preview: true }),
      signal: AbortSignal.timeout(30000),
    });
    const j = await res.json().catch(() => ({}));
    if (!j.ok) throw new Error(`telegram ${res.status}: ${JSON.stringify(j).slice(0, 180)}`);
    log(`telegram sent, message_id=${j.result?.message_id}`);
  }
}

// ------------------------------------------------------------------------ main

function fmtDue(due) {
  const d = new Date(`${due.iso}T00:00:00`);
  const days = Math.ceil((d - new Date()) / 86400000);
  const when = d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });
  return `${when} ${due.time}  ${due.courseId.split('_')[0]} ${due.title}${days >= 0 && days <= 21 ? `  (${days}d)` : ''}`;
}

async function main() {
  const today = new Date();
  const problems = [];

  // Reachability check first: fail with a clear code instead of a half brief.
  try {
    const v = await (await fetch(`${CDP}/json/version`, { signal: AbortSignal.timeout(6000) })).json();
    log(`chrome debug up: ${v.Browser}`);
  } catch {
    log('chrome debug not reachable on 9222 - is Chrome Debug running?');
    process.exit(2);
  }

  // Read the portals one at a time. Running them concurrently left two tabs in
  // the background, where Chrome throttles rendering and the SPAs never loaded.
  const tt = await settle(withTimeout(readTimetable(today), 90000, 'timetable'));
  const ol = await settle(withTimeout(readOutlook(), 90000, 'outlook'));
  const bb = await settle(withTimeout(readBlackboard(), 140000, 'blackboard'));

  let timetable = [];
  let outlook = [];
  let unread = null;
  let dueDates = [];
  let messages = [];

  if (tt.status === 'fulfilled') {
    timetable = tt.value.events;
    if (tt.value.problem) problems.push(tt.value.problem);
  } else problems.push(`timetable: ${tt.reason.message}`);

  if (ol.status === 'fulfilled') {
    outlook = ol.value.rows;
    unread = ol.value.unread;
    if (ol.value.problem) problems.push(ol.value.problem);
  } else problems.push(`outlook: ${ol.reason.message}`);

  if (bb.status === 'fulfilled') {
    dueDates = bb.value.dueDates;
    messages = bb.value.messages;
    problems.push(...bb.value.problems);
  } else problems.push(`blackboard: ${bb.reason.message}`);

  // --- assemble
  const dateLine = today.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short', year: 'numeric' });
  const L = [];
  L.push(`Morning brief - ${dateLine}`, '');

  L.push('TODAY');
  if (timetable.length) {
    for (const e of timetable) {
      L.push(`${e.time}  ${e.code} ${e.title}${e.location ? ` - ${e.location}` : ''}`);
    }
  } else {
    L.push('No scheduled classes today.');
  }
  L.push('');

  L.push('NEXT DEADLINES');
  const upcoming = dueDates
    .filter((d) => new Date(`${d.iso}T23:59:59`) >= new Date())
    .filter((d) => !/LSP|Late|Individually Agreed/i.test(d.title))
    .slice(0, 5);
  if (upcoming.length) upcoming.forEach((d) => L.push(fmtDue(d)));
  else L.push('None found.');
  L.push('');

  if (messages.length) {
    L.push('BLACKBOARD MESSAGES');
    messages.filter((m) => m.unread > 0).forEach((m) => L.push(`${m.course}: ${m.unread} unread`));
    if (!messages.some((m) => m.unread > 0)) L.push('No unread messages.');
    L.push('');
  }

  if (outlook.length) {
    L.push(unread !== null ? `OUTLOOK (recent, ${unread} unread in Inbox)` : 'OUTLOOK (recent)');
    outlook.slice(0, 6).forEach((r) => L.push(`- ${r}`));
    L.push('');
  }

  if (problems.length) {
    L.push('ISSUES');
    problems.forEach((p) => L.push(`- ${p}`));
    L.push('');
  }

  const body = L.join('\n').trim();

  // --- persist + send
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const stamp = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const outFile = path.join(OUT_DIR, `uni-brief-${stamp}.md`);
  fs.writeFileSync(outFile, body + '\n', 'utf8');
  log(`brief written: ${outFile}`);
  console.log('\n' + body + '\n');

  try {
    await sendTelegram(body);
    log('telegram send ok');
  } catch (e) {
    log('telegram send FAILED:', e.message);
    process.exit(3);
  }
}

main().catch((e) => { log('fatal:', e.message); process.exit(1); });
