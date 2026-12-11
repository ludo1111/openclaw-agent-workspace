// Prime UI - Custom OpenClaw Client
// Build 3: multi-run tracking, per-conversation sessions, real activity feed

let ws = null;
// Relay URL: same host as the page was served from (works via tailscale serve
// from the phone or http://127.0.0.1:9001 from the PC). file:// fallback = localhost.
const GATEWAY_URL = (location.protocol === "http:" || location.protocol === "https:") && location.host
  ? (location.protocol === "https:" ? "wss://" : "ws://") + location.host
  : "ws://127.0.0.1:9001"; // via relay-server.js
let GATEWAY_TOKEN = localStorage.getItem('prime_token') || "";

const messagesEl = document.getElementById('messages');
const stageEl = document.getElementById('stage');
const inputEl = document.getElementById('input');
const sendBtn = document.getElementById('send-btn');

// ---- Scroll anchoring ----
// Live updates follow the reply only while the reader is at the bottom.
// Scrolling up to read earlier output must never be yanked back down.
const PIN_SLACK_PX = 64;
let messagesPinned = true;

function atMessagesBottom() {
  return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight <= PIN_SLACK_PX;
}

function pinMessages() {
  messagesPinned = true;
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function followMessages() {
  if (messagesPinned) pinMessages();
}

messagesEl.addEventListener("scroll", () => {
  messagesPinned = atMessagesBottom();
}, { passive: true });

// ---- State ----
const MODE_LABELS = { normal: "Normal", research: "Research", deep: "Deep work" };
const SESSION_PREFIX = "agent:main:prime-ui";

let conversations = [];
let activeConvId = null;
let stoppedRunIds = new Set();
let typingEl = null;
let welcomeTemplate = "";
let attachedFile = null;
let projects = [];
let activeProjectFilterId = null;
let sidebarCollapsed = false;
let runSawActivity = false;
let activeView = "chats"; // chats | school
let school = { modules: [], deadlines: [], tasks: [] };
let schoolEditId = null; // id currently being edited in a modal
let schoolFormBound = false;

// reminders (cron-backed) — jobs come from the gateway; the fired log is local
let cronJobs = [];
let reminderLog = []; // [{name, text, at, firedAt}] — jobs seen due, then gone from cron.list
let remindersBound = false;

// reconnect: browser keeps trying when the relay/gateway bounces
let reconnectTimer = null;
let intentionallyClosed = false;

// messages typed while a run is active — flushed when the run finishes
const pendingQueue = new Map(); // convId -> [text]

const SEND_ICON = '<svg viewBox="0 0 24 24"><path d="M12 19V5M6.5 10.5 12 5l5.5 5.5"/></svg>';
const STOP_ICON = '<svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2"/></svg>';

// streaming reply (chat deltas) — buffer lives on the conversation now

// run tracking: a conversation can keep running while you look at another one
const convByRun = new Map();   // runId -> convId
const runByConv = new Map();   // convId -> runId

// Runs whose answer has already been committed. The gateway sometimes sends a
// late `chat error` after a good final (e.g. an exec failure inside the run) —
// without this guard that error paints over the reply that just landed.
const finalizedRuns = new Set();

function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function activeConv() {
  return conversations.find(c => c.id === activeConvId) || conversations[0];
}

// ---- Persistence ----
const STATE_KEY = "prime_state_v1";

function saveState() {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify({
      conversations: conversations.map(c => ({
        ...c,
        thinkingRaw: undefined,
        streamingText: undefined,
        activity: (c.activity || []).map(a => ({ label: a.label, text: a.text, line: a.line }))
      })),
      projects,
      activeConvId,
      sidebarCollapsed,
      activeView,
      school,
      reminderLog
    }));
  } catch (e) { /* storage full — ignore */ }
}

function loadState() {
  try {
    const raw = localStorage.getItem(STATE_KEY);
    if (!raw) return false;
    const state = JSON.parse(raw);
    if (!Array.isArray(state.conversations) || !state.conversations.length) return false;
    conversations = state.conversations;
    projects = Array.isArray(state.projects) ? state.projects : [];
    activeConvId = conversations.some(c => c.id === state.activeConvId)
      ? state.activeConvId
      : conversations[0].id;
    sidebarCollapsed = !!state.sidebarCollapsed;
    activeView = ["school", "scheduled", "businesses"].includes(state.activeView) ? state.activeView : "chats";
    school = {
      modules: Array.isArray(state.school?.modules) ? state.school.modules : [],
      deadlines: Array.isArray(state.school?.deadlines) ? state.school.deadlines : [],
      tasks: Array.isArray(state.school?.tasks) ? state.school.tasks : []
    };
    reminderLog = Array.isArray(state.reminderLog) ? state.reminderLog : [];
    return true;
  } catch (e) {
    return false;
  }
}

function sessionKeyFor(conv, mode) {
  mode = mode || modeOf(conv);
  return SESSION_PREFIX + "-" + conv.id + "-" + mode;
}

function modeOf(conv) {
  if (!conv) return "normal";
  const m = /-([a-z]+)$/.exec(conv.sessionKey || "");
  return (m && MODE_LABELS[m[1]]) ? m[1] : "normal";
}

function createConversation(name) {
  const conv = {
    id: uid(),
    name: name || "New conversation " + (conversations.length + 1),
    messages: [],
    unread: false
  };
  conv.sessionKey = sessionKeyFor(conv, "normal");
  conversations.push(conv);
  saveState();
  return conv;
}

// ---- School HQ ----
const DAYS_MS = 86400000;
const SCHOOL_COLORS = ["#7786ff", "#66d9a3", "#edc270", "#bd95ff", "#ff9d9d", "#7fd4ff"];

// Load school data from the daily scrape JSON file
async function loadSchoolData() {
  try {
    const res = await fetch('school-data.json?t=' + Date.now(), { cache: 'no-store' });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    if (!data || typeof data !== 'object') return;
    let added = 0;
    // Merge deadlines from all portals
    for (const portal of ['portal', 'myStudies', 'canvas']) {
      const portalData = data[portal];
      if (!portalData || portalData.error) continue;
      // Portal: deadlines array
      if (portalData.deadlines && Array.isArray(portalData.deadlines)) {
        for (const item of portalData.deadlines) {
          if (item.title && item.due) {
            const exists = school.deadlines.some(d => d.title === item.title && d.due === item.due);
            if (!exists) {
              school.deadlines.push({
                id: uid(),
                title: item.title,
                module: item.module || 'General',
                due: item.due,
                done: false
              });
              added++;
            }
          }
        }
      }
      // MyStudies: coursework array
      if (portalData.coursework && Array.isArray(portalData.coursework)) {
        for (const item of portalData.coursework) {
          if (item.title && item.due) {
            const exists = school.deadlines.some(d => d.title === item.title && d.due === item.due);
            if (!exists) {
              school.deadlines.push({
                id: uid(),
                title: item.title,
                module: item.module || 'Coursework',
                due: item.due,
                done: false
              });
              added++;
            }
          }
        }
      }
      // Canvas: assignments array
      if (portalData.assignments && Array.isArray(portalData.assignments)) {
        for (const item of portalData.assignments) {
          if (item.title && item.due) {
            const exists = school.deadlines.some(d => d.title === item.title && d.due === item.due);
            if (!exists) {
              school.deadlines.push({
                id: uid(),
                title: item.title,
                module: item.course || 'Canvas',
                due: item.due,
                done: false
              });
              added++;
            }
          }
        }
      }
    }
    // Merge modules from all portals
    const allModules = new Set();
    for (const portal of ['portal', 'myStudies', 'canvas']) {
      const portalData = data[portal];
      if (!portalData || portalData.error) continue;
      if (portalData.modules && Array.isArray(portalData.modules)) {
        for (const m of portalData.modules) if (m.name) allModules.add(m.name);
      }
      if (portalData.courses && Array.isArray(portalData.courses)) {
        for (const c of portalData.courses) if (c.name) allModules.add(c.name);
      }
    }
    for (const name of allModules) {
      if (!school.modules.some(m => m.name.toLowerCase() === name.toLowerCase())) {
        school.modules.push({ id: uid(), name });
      }
    }
    if (added > 0) {
      saveState();
      renderSchool();
      console.log('[School] Loaded ' + added + ' new deadlines from school-data.json');
    }
  } catch (e) {
    console.warn('[School] Could not load school-data.json:', e.message);
  }
}

function schoolDueDate(d) {
  if (!d) return null;
  const dt = new Date(d + "T23:59:59");
  return isNaN(dt) ? null : dt;
}

function daysLeft(d) {
  const dt = schoolDueDate(d);
  if (!dt) return null;
  return Math.ceil((dt.getTime() - Date.now()) / DAYS_MS);
}

function dueLabel(d) {
  const n = daysLeft(d);
  if (n === null) return d || "";
  if (n < 0) return "Overdue · " + (n === -1 ? "yesterday" : Math.abs(n) + " days ago");
  if (n === 0) return "Due today";
  if (n === 1) return "Due tomorrow";
  if (n <= 7) return "Due in " + n + " days";
  const dt = schoolDueDate(d);
  return "Due " + dt.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

function deadlineUrgencyClass(d) {
  const n = daysLeft(d);
  if (n === null) return "";
  if (n < 0) return "overdue";
  if (n <= 2) return "critical";
  if (n <= 7) return "soon";
  return "";
}

function moduleColor(moduleName) {
  const idx = school.modules.findIndex(m => m.name === moduleName);
  if (idx >= 0) return SCHOOL_COLORS[idx % SCHOOL_COLORS.length];
  let h = 0;
  for (const ch of String(moduleName || "")) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return SCHOOL_COLORS[h % SCHOOL_COLORS.length];
}

function escapeSelector(s) {
  return (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/["'\\>]/g, "");
}

function renderSchool() {
  const dl = document.getElementById('deadline-list');
  const tl = document.getElementById('task-list');
  const ml = document.getElementById('module-list');
  if (!dl || !tl || !ml) return;

  // deadlines — most urgent first
  const sorted = school.deadlines.slice().sort((a, b) => {
    const da = schoolDueDate(a.due) || new Date(8640000000000000);
    const db = schoolDueDate(b.due) || new Date(8640000000000000);
    return da - db;
  });
  dl.innerHTML = "";
  sorted.forEach(item => {
    const color = moduleColor(item.module);
    const div = document.createElement('div');
    div.className = 'deadline-item ' + deadlineUrgencyClass(item.due) + (item.done ? ' done' : '');
    div.innerHTML =
      '<button class="deadline-check" type="button" aria-label="Mark done">✓</button>' +
      '<div class="deadline-main">' +
      '<strong>' + escapeHtml(item.title) + '</strong>' +
      '<span class="deadline-meta">' +
      (item.module ? '<em class="module-tag" style="color:' + color + ';border-color:' + color + '55">' + escapeHtml(item.module) + '</em>' : '') +
      '<em class="due">' + escapeHtml(dueLabel(item.due)) + '</em>' +
      '</span></div>' +
      '<div class="deadline-actions">' +
      '<button class="icon-button school-icon-btn dl-edit" type="button" aria-label="Edit">✎</button>' +
      '<button class="icon-button school-icon-btn dl-del" type="button" aria-label="Delete">×</button>' +
      '</div>';
    div.querySelector('.deadline-check').onclick = () => toggleDeadlineDone(item.id);
    div.querySelector('.dl-edit').onclick = () => openDeadlineModal(item);
    div.querySelector('.dl-del').onclick = () => { school.deadlines = school.deadlines.filter(x => x.id !== item.id); saveState(); renderSchool(); toast("Deadline removed"); };
    dl.appendChild(div);
  });

  // tasks
  tl.innerHTML = "";
  school.tasks.forEach(item => {
    const div = document.createElement('div');
    div.className = 'task-item' + (item.done ? ' done' : '');
    div.innerHTML =
      '<button class="task-check" type="button" aria-label="Toggle done">✓</button>' +
      '<div class="task-main"><span>' + escapeHtml(item.title) + '</span>' +
      (item.due ? '<em>' + escapeHtml(dueLabel(item.due)) + '</em>' : '') + '</div>' +
      '<button class="icon-button school-icon-btn tk-del" type="button" aria-label="Delete">×</button>';
    div.querySelector('.task-check').onclick = () => toggleTaskDone(item.id);
    div.querySelector('.tk-del').onclick = () => { school.tasks = school.tasks.filter(x => x.id !== item.id); saveState(); renderSchool(); toast("Task removed"); };
    tl.appendChild(div);
  });

  // modules
  ml.innerHTML = "";
  school.modules.forEach(mod => {
    const color = moduleColor(mod.name);
    const rel = school.deadlines.filter(d => d.module === mod.name && !d.done);
    const next = rel[0];
    const div = document.createElement('div');
    div.className = 'module-item';
    div.innerHTML =
      '<span class="module-dot" style="background:' + color + '"></span>' +
      '<div class="module-main"><strong>' + escapeHtml(mod.name) + '</strong>' +
      '<span>' + (next ? escapeHtml(dueLabel(next.due)) : rel.length ? rel.length + " open" : "No open deadlines") + '</span></div>' +
      '<button class="icon-button school-icon-btn mod-del" type="button" aria-label="Delete module">×</button>';
    div.querySelector('.mod-del').onclick = () => {
      school.modules = school.modules.filter(x => x.id !== mod.id);
      saveState(); renderSchool(); toast("Module removed");
    };
    ml.appendChild(div);
  });

  // counts + nav badge
  const openDl = sorted.filter(d => !d.done);
  const soon = openDl.filter(d => (daysLeft(d.due) ?? 99) <= 7).length;
  const dCount = document.getElementById('deadlines-count');
  const tCount = document.getElementById('tasks-count');
  const mCount = document.getElementById('modules-count');
  if (dCount) dCount.textContent = openDl.length;
  if (tCount) tCount.textContent = school.tasks.filter(t => !t.done).length;
  if (mCount) mCount.textContent = school.modules.length;
  const badge = document.getElementById('nav-deadline-count');
  if (badge) {
    badge.textContent = soon || "";
    badge.hidden = !soon;
    badge.classList.toggle('urgent', soon > 0 && openDl.some(d => (daysLeft(d.due) ?? 99) <= 2));
  }

  const dlEmpty = document.getElementById('deadlines-empty');
  if (dlEmpty) dlEmpty.style.display = sorted.length ? "none" : "";
  const tlEmpty = document.getElementById('tasks-empty');
  if (tlEmpty) tlEmpty.style.display = school.tasks.length ? "none" : "";
}

function toggleDeadlineDone(id) {
  const item = school.deadlines.find(d => d.id === id);
  if (!item) return;
  item.done = !item.done;
  saveState();
  renderSchool();
}

function toggleTaskDone(id) {
  const item = school.tasks.find(t => t.id === id);
  if (!item) return;
  item.done = !item.done;
  saveState();
  renderSchool();
}

// ---- Business HQ ----
// Source of truth: businesses/businesses.json, served by the relay at
// /businesses.json. Prime writes it; the UI only reads and renders it.
const BIZ_STAGE_LABELS = { proposed: "Proposed", building: "Building", live: "Live", paused: "Paused" };
const BIZ_FILTERS = [
  ["all", "All"],
  ["live", "Live"],
  ["building", "Building"],
  ["proposed", "Proposed"],
  ["paused", "Paused"]
];

let businessesData = null;
let businessesLoading = false;
let businessesLastSync = 0;
let businessFilter = localStorage.getItem("prime_biz_filter") || "all";
let businessSort = localStorage.getItem("prime_biz_sort") || "priority";
if (!BIZ_FILTERS.some(([key]) => key === businessFilter)) businessFilter = "all";

function bizNum(n) {
  const v = Number(n);
  return Number.isFinite(v) ? v : 0;
}

function bizMoney(n) {
  const currency = (businessesData && businessesData.currency) || "GBP";
  const v = bizNum(n);
  const decimals = Math.abs(v) < 100 && !Number.isInteger(v) ? 2 : 0;
  try {
    return new Intl.NumberFormat("en-GB", {
      style: "currency",
      currency,
      minimumFractionDigits: decimals,
      maximumFractionDigits: decimals
    }).format(v);
  } catch (e) {
    return "£" + v.toFixed(decimals);
  }
}

function bizPct(n) {
  return Math.max(0, Math.min(100, bizNum(n)));
}

function bizColor(c) {
  return /^#[0-9a-f]{3,8}$/i.test(String(c || "")) ? c : "#818cf8";
}

function bizTaskPrompt(b, task) {
  return "About " + b.name + ": " + task.label + ". Tell me exactly what you need from me and what it will cost (budget for this business is " +
    bizMoney(b.budget) + "). I'll confirm before you spend anything.";
}

async function loadBusinesses(force) {
  if (businessesLoading) return;
  businessesLoading = true;
  try {
    const res = await fetch("businesses.json?t=" + Date.now(), { cache: "no-store" });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const data = await res.json();
    if (!data || !Array.isArray(data.businesses)) throw new Error("missing businesses[]");
    businessesData = data;
    businessesLastSync = Date.now();
  } catch (err) {
    if (force) toast("Could not load the portfolio file");
    console.warn("[Business HQ] load failed:", err.message);
  } finally {
    businessesLoading = false;
    renderBusinesses();
  }
}

function businessPassesFilter(b) {
  return businessFilter === "all" || b.stage === businessFilter;
}

function businessSortValue(a, b) {
  if (businessSort === "name") return String(a.name || "").localeCompare(String(b.name || ""));
  if (businessSort === "progress") return bizNum(b.progress) - bizNum(a.progress);
  if (businessSort === "profit") {
    return (bizNum(b.revenue) - bizNum(b.costs)) - (bizNum(a.revenue) - bizNum(a.costs));
  }
  return bizNum(a.priority || 99) - bizNum(b.priority || 99);
}

function bizTaskRow(task) {
  const done = !!task.done;
  const owner = task.owner === "owner" ? '<span class="who you">you</span>' : "";
  return '<div class="biz-task' + (done ? " done" : "") + '">' +
    '<span class="dot">' + (done ? "✓" : "") + '</span>' +
    '<span class="label">' + escapeHtml(task.label || "") + '</span>' +
    owner + '</div>';
}

function bizKpiRow(kpi, color) {
  const raw = kpi.value;
  const targetRaw = kpi.target;
  const value = typeof raw === "number" ? raw : parseFloat(String(raw).replace(/[^0-9.-]/g, ""));
  const target = typeof targetRaw === "number" ? targetRaw : parseFloat(String(targetRaw).replace(/[^0-9.-]/g, ""));
  const pct = Number.isFinite(value) && Number.isFinite(target) && target > 0
    ? Math.max(0, Math.min(100, (value / target) * 100))
    : 0;
  return '<div class="biz-kpi">' +
    '<span class="biz-kpi-label">' + escapeHtml(kpi.label || "") + '</span>' +
    '<span class="bar"><i style="width:' + pct.toFixed(1) + '%;background:' + color + '"></i></span>' +
    '<b>' + escapeHtml(String(raw == null ? 0 : raw)) + ' / ' + escapeHtml(String(targetRaw == null ? "?" : targetRaw)) + '</b>' +
    '</div>';
}

function bizCard(b) {
  const color = bizColor(b.color);
  const revenue = bizNum(b.revenue);
  const costs = bizNum(b.costs);
  const net = revenue - costs;
  const budget = bizNum(b.budget);
  const spent = bizNum(b.spent);
  const left = budget - spent;
  const stage = BIZ_STAGE_LABELS[b.stage] ? b.stage : "proposed";
  const stageLabel = BIZ_STAGE_LABELS[stage];
  const health = b.health ? String(b.health) : "on-track";
  const tasks = Array.isArray(b.tasks) ? b.tasks : [];
  const doneTasks = tasks.filter(t => t && t.done).length;
  const kpis = Array.isArray(b.kpis) ? b.kpis : [];
  const channels = Array.isArray(b.channels) ? b.channels : [];
  const next = b.nextMilestone || null;

  const detail =
    '<div class="biz-facts">' +
      '<div class="biz-fact"><span>Budget</span><b>' + bizMoney(budget) + '</b></div>' +
      '<div class="biz-fact"><span>Spent</span><b>' + bizMoney(spent) + '</b></div>' +
      '<div class="biz-fact"><span>Budget left</span><b>' + bizMoney(left) + '</b></div>' +
      '<div class="biz-fact"><span>Revenue</span><b>' + bizMoney(revenue) + '</b></div>' +
      '<div class="biz-fact"><span>Costs</span><b>' + bizMoney(costs) + '</b></div>' +
      '<div class="biz-fact"><span>Net P&amp;L</span><b style="color:' + (net >= 0 ? "var(--green)" : "#ff7d7d") + '">' + bizMoney(net) + '</b></div>' +
    '</div>' +
    (b.model ? '<div class="biz-block"><h4>How it makes money</h4><p>' + escapeHtml(b.model) + '</p></div>' : '') +
    (next ? '<div class="biz-next"><span class="biz-next-dot"></span><span><b>' + escapeHtml(next.label || "Next step") + '</b><span>' + escapeHtml(dueLabel(next.due)) + '</span></span></div>' : '') +
    (kpis.length ? '<div class="biz-block"><h4>KPIs</h4><div class="biz-kpis">' + kpis.map(k => bizKpiRow(k, color)).join("") + '</div></div>' : '') +
    (tasks.length ? '<div class="biz-block"><h4>Tasks · ' + doneTasks + '/' + tasks.length + ' done</h4><div class="biz-tasks">' + tasks.map(bizTaskRow).join("") + '</div></div>' : '') +
    (channels.length ? '<div class="biz-block"><h4>Channels</h4><div class="biz-tags">' + channels.map(c => '<span class="biz-tag">' + escapeHtml(c) + '</span>').join("") + '</div></div>' : '') +
    (b.risk ? '<div class="biz-block biz-risk"><h4>Watch out</h4><p>' + escapeHtml(b.risk) + '</p></div>' : '') +
    (b.notes ? '<div class="biz-block"><h4>Latest note</h4><p>' + escapeHtml(b.notes) + '</p></div>' : '') +
    '<div class="biz-actions">' +
      '<button class="biz-btn primary" type="button" data-biz-prompt="' + escapeHtml("Give me a status update on " + b.name + ": what is done, what is next, and what needs my approval?") + '">Ask Prime for an update</button>' +
      '<button class="biz-btn" type="button" data-biz-prompt="' + escapeHtml("What is the fastest realistic route to the first £1 for " + b.name + "? Give me the exact next 3 steps and what you need from me.") + '">Fastest route to £1</button>' +
    '</div>';

  return '<details class="biz-card" style="--biz-color:' + color + '">' +
    '<summary>' +
      '<span class="biz-logo">' + escapeHtml(b.initials || String(b.name || "?").slice(0, 2).toUpperCase()) + '</span>' +
      '<span class="biz-headline">' +
        '<span class="biz-titleline">' +
          '<strong>' + escapeHtml(b.name || "Untitled business") + '</strong>' +
          '<em class="biz-stage ' + stage + '" title="Health: ' + escapeHtml(health) + '">' + stageLabel + '</em>' +
          (bizNum(b.priority) === 1 ? '<em class="biz-flag">start here</em>' : '') +
        '</span>' +
        '<span class="biz-tagline">' + escapeHtml(b.tagline || b.category || "") + '</span>' +
        '<span class="biz-progress"><i style="width:' + bizPct(b.progress).toFixed(1) + '%"></i></span>' +
      '</span>' +
      '<span class="biz-net ' + (net >= 0 ? "up" : "down") + '"><b>' + bizMoney(net) + '</b><small>net P&amp;L</small></span>' +
    '</summary>' +
    '<div class="biz-detail">' + detail + '</div>' +
  '</details>';
}

function renderBusinesses() {
  const grid = document.getElementById("biz-grid");
  if (!grid) return;

  const list = businessesData && Array.isArray(businessesData.businesses)
    ? businessesData.businesses.slice()
    : [];
  const counts = { all: list.length, live: 0, building: 0, proposed: 0, paused: 0 };
  list.forEach(b => { if (counts[b.stage] != null) counts[b.stage] += 1; });

  const budget = list.reduce((n, b) => n + bizNum(b.budget), 0);
  const spent = list.reduce((n, b) => n + bizNum(b.spent), 0);
  const revenue = list.reduce((n, b) => n + bizNum(b.revenue), 0);
  const costs = list.reduce((n, b) => n + bizNum(b.costs), 0);
  const net = revenue - costs;
  const left = budget - spent;
  const roi = spent > 0 ? (net / spent) * 100 : null;

  const approvals = [];
  list.forEach(b => {
    (Array.isArray(b.tasks) ? b.tasks : []).forEach(t => {
      if (t && !t.done && (t.owner === "owner" || t.needsApproval)) approvals.push({ b, t });
    });
  });

  const summary = document.getElementById("biz-summary");
  if (summary) {
    summary.innerHTML =
      '<div class="biz-stat"><span>Businesses</span><b>' + list.length + '</b><small>' + counts.live + ' live · ' + counts.building + ' building</small></div>' +
      '<div class="biz-stat"><span>Budget</span><b>' + bizMoney(budget) + '</b><small>' + bizMoney(spent) + ' deployed</small></div>' +
      '<div class="biz-stat"><span>Revenue</span><b>' + bizMoney(revenue) + '</b><small>' + list.filter(b => bizNum(b.revenue) > 0).length + ' earning</small></div>' +
      '<div class="biz-stat ' + (net >= 0 ? "up" : "down") + '"><span>Net P&amp;L</span><b>' + bizMoney(net) + '</b><small>' + (roi === null ? "No spend yet" : roi.toFixed(0) + "% ROI") + '</small></div>' +
      '<div class="biz-stat"><span>Budget left</span><b>' + bizMoney(left) + '</b><small>' + bizMoney(costs) + ' costs logged</small></div>' +
      '<div class="biz-stat"><span>Waiting on you</span><b>' + approvals.length + '</b><small>' + (approvals.length ? "approval" + (approvals.length === 1 ? "" : "s") + " needed" : "Nothing blocked") + '</small></div>';
  }

  const approvalBox = document.getElementById("biz-approvals");
  if (approvalBox) {
    approvalBox.hidden = approvals.length === 0;
    if (approvals.length) {
      approvalBox.innerHTML =
        '<h3>Waiting on you</h3>' +
        '<p>Prime can keep going on everything else. These need your yes.</p>' +
        approvals.map(({ b, t }) =>
          '<div class="biz-approval">' +
            '<div class="biz-approval-main"><strong>' + escapeHtml(b.name) + '</strong><span>' + escapeHtml(t.label) + '</span></div>' +
            '<button type="button" data-biz-prompt="' + escapeHtml(bizTaskPrompt(b, t)) + '">Reply</button>' +
          '</div>'
        ).join("");
    }
  }

  const filters = document.getElementById("biz-filters");
  if (filters) {
    filters.innerHTML = BIZ_FILTERS.map(([key, label]) =>
      '<button type="button" class="biz-filter' + (businessFilter === key ? " active" : "") + '" data-filter="' + key + '">' +
        label + '<span class="n">' + (counts[key] || 0) + '</span>' +
      '</button>'
    ).join("");
  }

  const sortEl = document.getElementById("biz-sort");
  if (sortEl) sortEl.value = businessSort;

  const filtered = list.filter(businessPassesFilter).sort(businessSortValue);
  const empty = document.getElementById("biz-empty");
  if (empty) {
    empty.hidden = filtered.length > 0;
    if (!filtered.length) {
      empty.innerHTML = list.length
        ? '<strong>No ' + escapeHtml(businessFilter) + ' businesses right now.</strong><span>Switch the filter to All to see the full portfolio.</span>'
        : '<strong>No businesses loaded yet.</strong><span>Prime writes them to <code>businesses/businesses.json</code>. Ask Prime for a status update, then hit Sync.</span>';
    }
  }

  if (!filtered.length) {
    grid.innerHTML = "";
  } else {
    grid.innerHTML = filtered.map(bizCard).join("");
  }

  const sub = document.getElementById("biz-sub");
  if (sub && businessesData && businessesData.brief) sub.textContent = businessesData.brief;

  const badge = document.getElementById("nav-business-count");
  if (badge) {
    badge.textContent = list.length || "";
    badge.hidden = !list.length;
  }

  const foot = document.getElementById("biz-foot");
  if (foot) {
    const synced = businessesLastSync
      ? new Date(businessesLastSync).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
      : "not synced";
    const updated = businessesData && businessesData.updatedAt
      ? new Date(businessesData.updatedAt).toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
      : "unknown";
    foot.innerHTML = 'Source: <b>businesses/businesses.json</b> · Prime updates this file · file updated ' +
      escapeHtml(updated) + ' · synced ' + escapeHtml(synced);
  }
}

function handleBusinessClick(target) {
  if (target.closest("#biz-sync")) {
    toast("Refreshing portfolio…");
    loadBusinesses(true);
    return true;
  }
  if (target.closest("#biz-ask")) {
    sendToChat("Give me a portfolio update on the 5 businesses. For each one: stage, money in/out, what you did since the last update, the next concrete step, and anything you need me to approve.");
    return true;
  }
  const chip = target.closest(".biz-filter");
  if (chip) {
    businessFilter = chip.dataset.filter || "all";
    localStorage.setItem("prime_biz_filter", businessFilter);
    renderBusinesses();
    return true;
  }
  const promptBtn = target.closest("[data-biz-prompt]");
  if (promptBtn) {
    sendToChat(promptBtn.dataset.bizPrompt || "");
    return true;
  }
  return false;
}

document.getElementById("biz-sort")?.addEventListener("change", (e) => {
  businessSort = e.target.value || "priority";
  localStorage.setItem("prime_biz_sort", businessSort);
  renderBusinesses();
});

function setActiveView(view) {
  activeView = view;
  saveState();
  applyView();
}

function applyView() {
  const chatsView = activeView === "chats";
  document.body.classList.toggle('school-mode', !chatsView);
  const schoolView = document.getElementById('school-view');
  if (schoolView) schoolView.hidden = activeView !== "school"; // school tab shows School HQ only
  const schedView = document.getElementById('scheduled-view');
  if (schedView) schedView.hidden = activeView !== "scheduled";
  const bizView = document.getElementById('businesses-view');
  if (bizView) bizView.hidden = activeView !== "businesses";
  document.querySelectorAll('.workspace-nav .nav-item').forEach(i => {
    const v = i.dataset.view;
    if (v) i.classList.toggle('active', v === activeView);
  });
  if (!chatsView) {
    if (activeView === "scheduled") {
      syncReminders();
      stageEl.textContent = ws && ws.readyState === WebSocket.OPEN ? "Connected ✓" : (ws ? "Reconnecting…" : "Disconnected");
      setActivitySummary("Scheduled", "Reminders and the morning brief", false);
    } else if (activeView === "businesses") {
      loadBusinesses();
      stageEl.textContent = ws && ws.readyState === WebSocket.OPEN ? "Connected ✓" : (ws ? "Reconnecting…" : "Disconnected");
      setActivitySummary("Business HQ", "Portfolio, P&L and progress", false);
    } else {
      renderSchool();
      stageEl.textContent = ws && ws.readyState === WebSocket.OPEN ? "Connected ✓" : (ws ? "Reconnecting…" : "Disconnected");
      setActivitySummary("School HQ", "Deadlines, modules and prep", false);
    }
  }
}

function sendToChat(text) {
  setActiveView("chats");
  inputEl.value = text;
  inputEl.focus();
}

function launchSchoolChat(text) {
  setActiveView("chats");
  inputEl.value = text;
  sendMessage(text);
  inputEl.value = "";
}

// ---- School modals ----
function openDeadlineModal(item) {
  closeModal();
  schoolEditId = item ? item.id : null;
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  const moduleOptions = ['<option value="">No module</option>']
    .concat(school.modules.map(m => '<option value="' + escapeHtml(m.name) + '">' + escapeHtml(m.name) + '</option>'))
    .join('');
  overlay.innerHTML = `
    <div class="modal">
      <div class="modal-head"><h3>${item ? "Edit deadline" : "New deadline"}</h3><button class="icon-button modal-close">×</button></div>
      <div class="modal-section">
        <label class="modal-field">What's it for?
          <input id="dl-title" type="text" placeholder="e.g. Marketing essay (2000 words)" maxlength="120">
        </label>
        <label class="modal-field">Module
          <select id="dl-module">${moduleOptions}</select>
        </label>
        <label class="modal-field">Due date
          <input id="dl-date" type="date">
        </label>
      </div>
      <div class="modal-section modal-actions-row">
        <button class="modal-action" id="dl-save" type="button">${item ? "Save" : "Add deadline"}</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  overlay.onmousedown = (e) => { if (e.target === overlay) closeModal(); };
  overlay.querySelector('.modal-close').onclick = closeModal;
  if (item) {
    overlay.querySelector('#dl-title').value = item.title || "";
    overlay.querySelector('#dl-module').value = item.module || "";
    overlay.querySelector('#dl-date').value = item.due || "";
  }
  const save = () => {
    const title = overlay.querySelector('#dl-title').value.trim();
    const due = overlay.querySelector('#dl-date').value;
    if (!title) { overlay.querySelector('#dl-title').focus(); return; }
    if (schoolEditId) {
      const existing = school.deadlines.find(d => d.id === schoolEditId);
      if (existing) Object.assign(existing, { title, module: overlay.querySelector('#dl-module').value, due });
    } else {
      school.deadlines.push({ id: uid(), title, module: overlay.querySelector('#dl-module').value, due, done: false });
    }
    saveState();
    renderSchool();
    closeModal();
    toast(schoolEditId ? "Deadline updated" : "Deadline added");
    schoolEditId = null;
  };
  overlay.querySelector('#dl-save').onclick = save;
  overlay.querySelector('#dl-title').focus();
}

function openTaskModal() {
  closeModal();
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.innerHTML = `
    <div class="modal">
      <div class="modal-head"><h3>New task</h3><button class="icon-button modal-close">×</button></div>
      <div class="modal-section">
        <label class="modal-field">Task
          <input id="task-title" type="text" placeholder="e.g. Read week 3 case study" maxlength="120">
        </label>
        <label class="modal-field">Due (optional)
          <input id="task-date" type="date">
        </label>
      </div>
      <div class="modal-section modal-actions-row">
        <button class="modal-action" id="task-save" type="button">Add task</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  overlay.onmousedown = (e) => { if (e.target === overlay) closeModal(); };
  overlay.querySelector('.modal-close').onclick = closeModal;
  const save = () => {
    const title = overlay.querySelector('#task-title').value.trim();
    if (!title) { overlay.querySelector('#task-title').focus(); return; }
    school.tasks.push({ id: uid(), title, due: overlay.querySelector('#task-date').value, done: false });
    saveState();
    renderSchool();
    closeModal();
    toast("Task added");
  };
  overlay.querySelector('#task-save').onclick = save;
  overlay.querySelector('#task-title').focus();
}

function handleSchoolClick(target) {
  if (target.closest('#school-add-deadline')) { openDeadlineModal(); return true; }
  if (target.closest('#school-add-task')) { openTaskModal(); return true; }
  const moduleAdd = target.closest('#module-add-btn');
  if (moduleAdd) {
    const input = document.getElementById('module-input');
    const name = (input?.value || "").trim();
    if (name && !school.modules.some(m => m.name.toLowerCase() === name.toLowerCase())) {
      school.modules.push({ id: uid(), name });
      saveState(); renderSchool(); toast('Module "' + name + '" added');
    }
    if (input) input.value = "";
    return true;
  }
  const qp = target.closest('[data-school-prompt]');
  if (qp) { launchSchoolChat(qp.dataset.schoolPrompt); return true; }
  return false;
}

// ---- Scheduled / reminders (gateway cron, see cc-findings/prime-ui-design-proposal.md R2) ----
// Jobs live in the gateway's scheduler (SQLite-persisted). One-shot `at` jobs
// auto-delete after firing; the fired log below is the UI's local memory of them.
const pendingRes = new Map(); // req id -> {method, resolve, reject}

function gatewayRequest(method, params) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== WebSocket.OPEN) { reject(new Error("Not connected to gateway")); return; }
    const id = "ui-" + uid();
    pendingRes.set(id, { method, resolve, reject });
    ws.send(JSON.stringify({ type: "req", id, method, params: params || {} }));
    setTimeout(() => {
      if (pendingRes.delete(id)) reject(new Error(method + " timed out"));
    }, 15000);
  });
}

function reminderWhen(job) {
  if (job.schedule && job.schedule.kind === "at") return job.schedule.at;
  if (job.nextRunAtMs) return new Date(job.nextRunAtMs).toISOString();
  return null;
}

function whenLabel(iso) {
  if (!iso) return "recurring";
  const d = new Date(iso);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const time = d.toTimeString().slice(0, 5);
  if (sameDay) return "Today " + time;
  const tomorrow = new Date(today); tomorrow.setDate(today.getDate() + 1);
  if (d.toDateString() === tomorrow.toDateString()) return "Tomorrow " + time;
  return d.toLocaleDateString(undefined, { day: "numeric", month: "short" }) + " " + time;
}

function applyCronJobs(fresh) {
  cronJobs = (fresh || []).map(j => ({ ...j, _when: reminderWhen(j), _whenMs: reminderWhen(j) ? Date.parse(reminderWhen(j)) : null }));
  cronJobs.forEach(j => { j._text = (j.payload && j.payload.message || "").replace(/^Reminder for the owner:\s*/i, "").replace(/\.?\s*Deliver this.*$/i, "").trim(); });
}

function syncReminders() {
  if (window.__primeMockCron) { renderScheduled(); return; } // debug: freeze the live fetch
  if (!ws || ws.readyState !== WebSocket.OPEN) { renderScheduled(); return; }
  gatewayRequest("cron.list", {}).then(payload => {
    const fresh = (payload && (payload.jobs || payload.list || payload.rows)) || [];
    // fired detection: a one-shot we saw in the past, that is now gone from the list
    const ids = new Set(fresh.map(j => j.id));
    const now = Date.now();
    (cronJobs || []).forEach(old => {
      const due = old._whenMs && old._whenMs <= now;
      if (due && !ids.has(old.id) && !reminderLog.some(r => r.id === old.id)) {
        reminderLog.push({
          id: old.id,
          name: old.name || "Reminder",
          text: old._text || "",
          at: old._when || null,
          firedAt: Date.now()
        });
        // it fired — tell the owner even if they're looking at another tab/chat
        if (!/ · toast$/.test(old.name || "")) {
          notify("⏰ " + old.name.replace(/^Reminder — /i, ""), old._text || "Reminder due now");
          flashTitle();
        }
      }
    });
    while (reminderLog.length > 50) reminderLog.shift();
    applyCronJobs(fresh);
    saveState();
    renderScheduled();
    const todayCount = cronJobs.filter(j => j.enabled !== false && j._whenMs && j._whenMs <= todayEndMs()).length;
    const navCount = document.getElementById('nav-reminder-count');
    if (navCount) { navCount.hidden = !todayCount; navCount.textContent = todayCount; }
  }).catch(() => { renderScheduled(); });
}

function todayEndMs() {
  const d = new Date();
  d.setHours(23, 59, 59, 999);
  return d.getTime();
}

function schedRow(job) {
  const row = document.createElement('div');
  row.className = 'sched-item' + (job.enabled === false ? ' paused' : '');
  const isToast = / · toast$/.test(job.name || "");
  const hasDelivery = job.delivery && job.delivery.channel;
  row.innerHTML =
    '<div class="sched-main"><strong></strong><span class="sched-text"></span></div>'
    + (isToast ? '<span class="sched-tag" title="Laptop toast">💻</span>' : (hasDelivery ? '<span class="sched-tag" title="Delivers via ' + escapeHtml(job.delivery.channel) + '">📱</span>' : ""))
    + '<span class="sched-when">' + escapeHtml(whenLabel(job._when)) + '</span>'
    + '<span class="sched-actions">'
    + '<button type="button" class="icon-button" data-rem-action="toggle" data-rem-id="' + escapeHtml(job.id) + '" title="' + (job.enabled === false ? "Resume" : "Pause") + '">' + (job.enabled === false ? "▶" : "⏸") + '</button>'
    + '<button type="button" class="icon-button" data-rem-action="edit" data-rem-id="' + escapeHtml(job.id) + '" title="Edit">✎</button>'
    + '<button type="button" class="icon-button" data-rem-action="delete" data-rem-id="' + escapeHtml(job.id) + '" title="Delete">🗑</button>'
    + '</span>';
  row.querySelector('.sched-main strong').textContent = (job.name || "Reminder").replace(/^Reminder — /i, "").replace(/ · toast$/, "") || "Reminder";
  row.querySelector('.sched-text').textContent = job._text || "";
  return row;
}

function renderScheduled() {
  const lists = {
    today: document.getElementById('sched-today'),
    upcoming: document.getElementById('sched-upcoming'),
    fired: document.getElementById('sched-fired')
  };
  const now = Date.now();
  const active = (cronJobs || []).filter(j => j.enabled !== false);
  const todayJobs = active.filter(j => j._whenMs && j._whenMs <= todayEndMs() && j._whenMs >= now - 6 * 60 * 60 * 1000); // due today incl. just-fired
  const upcoming = active.filter(j => !j._whenMs || j._whenMs > todayEndMs() || j._whenMs < now - 6 * 60 * 60 * 1000);
  const paused = (cronJobs || []).filter(j => j.enabled === false);
  if (lists.today) {
    lists.today.innerHTML = "";
    todayJobs.concat(paused).forEach(j => lists.today.appendChild(schedRow(j)));
    const empty = document.getElementById('sched-today-empty');
    if (empty) empty.hidden = (todayJobs.length + paused.length) > 0;
    const c = document.getElementById('sched-today-count');
    if (c) c.textContent = todayJobs.length + paused.length;
  }
  if (lists.upcoming) {
    lists.upcoming.innerHTML = "";
    upcoming.sort((a, b) => (a._whenMs || Infinity) - (b._whenMs || Infinity)).forEach(j => lists.upcoming.appendChild(schedRow(j)));
    const empty = document.getElementById('sched-upcoming-empty');
    if (empty) empty.hidden = upcoming.length > 0;
    const c = document.getElementById('sched-upcoming-count');
    if (c) c.textContent = upcoming.length;
  }
  if (lists.fired) {
    lists.fired.innerHTML = "";
    reminderLog.slice().reverse().forEach(r => {
      const div = document.createElement('div');
      div.className = 'sched-item fired';
      div.innerHTML = '<div class="sched-main"><strong></strong><span class="sched-text"></span></div>'
        + '<span class="sched-when">' + escapeHtml(whenLabel(r.at)) + '</span>';
      div.querySelector('strong').textContent = r.name.replace(/^Reminder — /i, "");
      div.querySelector('.sched-text').textContent = r.text;
      lists.fired.appendChild(div);
    });
    const empty = document.getElementById('sched-fired-empty');
    if (empty) empty.hidden = reminderLog.length > 0;
    const c = document.getElementById('sched-fired-count');
    if (c) c.textContent = reminderLog.length;
  }
}

function handleScheduledClick(target) {
  if (target.closest('#reminder-add')) { openReminderModal(); return true; }
  if (target.closest('#brief-enable')) { enableMorningBrief(); return true; }
  const btn = target.closest('[data-rem-action]');
  if (!btn) return false;
  const id = btn.dataset.remId;
  const job = cronJobs.find(j => j.id === id);
  if (!job) return true;
  if (btn.dataset.remAction === "toggle") {
    gatewayRequest("cron.update", { id, enabled: job.enabled === false })
      .then(() => { toast(job.enabled === false ? "Reminder resumed" : "Reminder paused"); syncReminders(); })
      .catch(err => toast(err.message, 3200));
  } else if (btn.dataset.remAction === "delete") {
    // remove the laptop-toast companion (if any) alongside the job
    const twin = cronJobs.find(j => j.name === job.name + " · toast");
    const ops = [gatewayRequest("cron.remove", { id })];
    if (twin) ops.push(gatewayRequest("cron.remove", { id: twin.id }));
    Promise.all(ops)
      .then(() => { toast("Reminder deleted"); syncReminders(); })
      .catch(err => toast(err.message, 3200));
  } else if (btn.dataset.remAction === "edit") {
    openReminderModal(job);
  }
  return true;
}

// ---- Browser notifications (proposal R2: reminders reach you, not a sheet) ----
// Surfaces: laptop = Windows toast via cron command job (toast.ps1);
// iPhone = cron delivery → WhatsApp; here = Notification API while the UI is open.
function notify(title, body) {
  try {
    if (!("Notification" in window) || Notification.permission !== "granted") return;
    const n = new Notification(title, { body, tag: "prime-ui" });
    n.onclick = () => { window.focus(); setActiveView("chats"); n.close(); };
  } catch (e) { /* notification API unavailable */ }
}

// called on the reminder-save click (user gesture) — asks once, remembers the answer
function requestNotifyPermission() {
  try {
    if (!("Notification" in window)) return Promise.resolve("unsupported");
    if (Notification.permission === "default") return Notification.requestPermission();
    return Promise.resolve(Notification.permission);
  } catch (e) { return Promise.resolve("error"); }
}

function flashTitle() {
  document.title = "🔔 Prime Workspace";
}

function clearTitle() {
  document.title = "Prime Workspace";
}

window.addEventListener("focus", clearTitle);
document.addEventListener("visibilitychange", () => { if (!document.hidden) clearTitle(); });

// keep fired-reminder detection alive without opening the Scheduled view
setInterval(() => {
  if (!document.hidden && !window.__primeMockCron && ws && ws.readyState === WebSocket.OPEN) syncReminders();
}, 60000);

function reminderConfirmMessage(text, iso, via) {
  const conv = activeConv();
  if (!conv) return;
  const viaLine = via && via.length ? "\n\nNotifies: " + via.join(" + ") : "";
  saveMessage("⏰ **Reminder set** — " + text + "\n\nFires " + whenLabel(iso).toLowerCase() + "." + viaLine + "\n\nManage it in **Scheduled**.", "agent", conv);
}

const WHATSAPP_TO = "YOUR_WHATSAPP_NUMBER"; // the owner's WhatsApp (owner allowlist in openclaw.json)
// command payloads take an argv array (gateway cron schema — a `command` string is rejected)
function toastArgvFor(text) {
  return ["powershell", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File",
    "C:\\Users\\<you>\\.openclaw\\toast.ps1",
    "-Title", "Prime reminder",
    "-Text", String(text).replace(/"/g, "'").slice(0, 180)];
}

// Phone-call companion job — argv elements stay separate so no shell quoting
// is needed; prime-call.js wraps the text itself ([calm]/[gentle]/[warm] tags).
function callArgvFor(text) {
  return ["node", "C:\\Users\\<you>\\.openclaw\\prime-call.js", String(text).slice(0, 300)];
}

function addReminder(text, whenLocal, existing, via) {
  via = via || { toast: false, whatsapp: false, call: false };
  const iso = new Date(whenLocal).toISOString();
  const payloadMsg = via.whatsapp
    ? "Reminder for the owner: " + text + ". Deliver this as a ONE-LINE reminder suitable for WhatsApp — nothing else."
    : "Reminder for the owner: " + text + ". Deliver this as a short, clear reminder — nothing else.";
  const mainJob = {
    name: "Reminder — " + text.slice(0, 40),
    schedule: { kind: "at", at: iso },
    payload: { kind: "agentTurn", message: payloadMsg },
    enabled: true
  };
  if (via.whatsapp) mainJob.delivery = { mode: "announce", channel: "whatsapp", to: WHATSAPP_TO };

  if (existing && existing.id) {
    const ops = [gatewayRequest("cron.update", { id: existing.id, ...mainJob })];
    // keep the companion jobs (if any) on the same schedule
    const twin = cronJobs.find(j => j.name === existing.name + " · toast");
    if (twin) ops.push(gatewayRequest("cron.update", { id: twin.id, name: mainJob.name + " · toast", schedule: { kind: "at", at: iso }, payload: { kind: "command", argv: toastArgvFor(text) }, enabled: true }));
    const callTwin = cronJobs.find(j => j.name === existing.name + " · call");
    if (callTwin) ops.push(gatewayRequest("cron.update", { id: callTwin.id, name: mainJob.name + " · call", schedule: { kind: "at", at: iso }, payload: { kind: "command", argv: callArgvFor(text) }, enabled: true }));
    return Promise.all(ops).then(() => { toast("Reminder updated"); syncReminders(); });
  }

  const ops = [gatewayRequest("cron.add", { ...mainJob, sessionKey: (activeConv() && activeConv().sessionKey) || SESSION_PREFIX })];
  if (via.toast) {
    ops.push(gatewayRequest("cron.add", {
      name: mainJob.name + " · toast",
      schedule: { kind: "at", at: iso },
      payload: { kind: "command", argv: toastArgvFor(text) },
      delivery: { mode: "none" }, // local toast only — no channel announce (channel is required when slack/telegram/whatsapp all exist)
      enabled: true
    }));
  }
  if (via.call) {
    ops.push(gatewayRequest("cron.add", {
      name: mainJob.name + " · call",
      schedule: { kind: "at", at: iso },
      payload: { kind: "command", argv: callArgvFor(text) },
      delivery: { mode: "none" }, // the call IS the delivery
      enabled: true
    }));
  }
  return Promise.all(ops).then(() => {
    const viaLabel = [via.toast && "💻 laptop toast", via.whatsapp && "📱 WhatsApp", via.call && "📞 phone call"].filter(Boolean);
    reminderConfirmMessage(text, iso, viaLabel);
    toast("Reminder set for " + whenLabel(iso));
    syncReminders();
  });
}

function openReminderModal(existing) {
  closeModal();
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  const editing = existing && existing.id;
  const presetWhen = editing && existing._when
    ? new Date(existing._when)
    : new Date(Date.now() + 60 * 60 * 1000);
  const pad = n => String(n).padStart(2, "0");
  const presetLocal = presetWhen.getFullYear() + "-" + pad(presetWhen.getMonth() + 1) + "-" + pad(presetWhen.getDate())
    + "T" + pad(presetWhen.getHours()) + ":" + pad(presetWhen.getMinutes());
  overlay.innerHTML =
    '<div class="modal">'
    + '<div class="modal-head"><h3>' + (editing ? "EDIT REMINDER" : "NEW REMINDER") + '</h3><button class="icon-button modal-close">×</button></div>'
    + '<p class="modal-sub">Fires at exactly this time into this chat. One-shot — auto-cleans up after firing.</p>'
    + '<div class="modal-form">'
    + '<label>What should Prime remind you about?<input id="rem-text" type="text" maxlength="200" placeholder="call the bank" value="' + escapeHtml(editing ? (existing._text || "") : "") + '"></label>'
    + '<label>When<input id="rem-when" type="datetime-local" value="' + presetLocal + '"></label>'
    + (editing ? "" :
      '<div class="notify-row"><span class="notify-label">Also notify via</span>'
      + '<label class="widget-check"><input type="checkbox" id="rem-toast" checked> 💻 Laptop toast</label>'
      + '<label class="widget-check"><input type="checkbox" id="rem-whatsapp"> 📱 WhatsApp (iPhone)</label>'
      + '<label class="widget-check"><input type="checkbox" id="rem-call"> 📞 Phone call</label></div>')
    + '</div>'
    + '<div class="modal-actions"><button class="school-btn" id="rem-cancel">Cancel</button>'
    + '<button class="school-btn primary" id="rem-save">' + (editing ? "Save" : "Set reminder") + '</button></div>'
    + '</div>';
  document.body.appendChild(overlay);
  overlay.onmousedown = (e) => { if (e.target === overlay) closeModal(); };
  overlay.querySelector('.modal-close').onclick = closeModal;
  overlay.querySelector('#rem-cancel').onclick = closeModal;
  const save = () => {
    const text = (overlay.querySelector('#rem-text').value || "").trim();
    const when = overlay.querySelector('#rem-when').value;
    const via = {
      toast: editing ? false : !!overlay.querySelector('#rem-toast')?.checked,
      whatsapp: editing ? false : !!overlay.querySelector('#rem-whatsapp')?.checked,
      call: editing ? false : !!overlay.querySelector('#rem-call')?.checked
    };
    if (!text) { toast("Reminder needs a message"); return; }
    if (!when || new Date(when).getTime() < Date.now() - 60000) { toast("Pick a time in the future"); return; }
    if (!editing) requestNotifyPermission(); // user gesture — ask once, politely
    addReminder(text, when, existing, via)
      .then(() => { closeModal(); if (editing) reminderConfirmMessage(text, new Date(when).toISOString()); })
      .catch(err => toast(err.message, 3600));
  };
  overlay.querySelector('#rem-save').onclick = save;
  setTimeout(() => overlay.querySelector('#rem-text').focus(), 60);
}

function enableMorningBrief() {
  const name = "Morning briefing";
  const briefMessage = "Morning briefing for the owner: check today's weather in your city, today's deadlines (read them from the School HQ data in this workspace if available), any reminders due today, and overnight unattended task results (work/done and recent work/*-task.md STATUS lines). Post a compact morning brief — weather line, deadlines with urgency, reminders, overnight status. Keep it tight and friendly; if nothing urgent, just wish him a good morning. Deliver the brief as your reply — the gateway will announce it to the owner on Telegram.";
  gatewayRequest("cron.add", {
    name,
    schedule: { kind: "cron", expr: "0 8 * * *" },
    payload: { kind: "agentTurn", message: briefMessage },
    delivery: { mode: "announce", channel: "telegram", to: "YOUR_TELEGRAM_CHAT_ID" },
    sessionKey: (activeConv() && activeConv().sessionKey) || SESSION_PREFIX,
    enabled: true
  }).then(() => {
    toast("Morning briefing scheduled — 8:00am");
    saveMessage("☀️ **Morning briefing scheduled** — every morning at 8:00 I'll post weather, deadlines, reminders and overnight status via Telegram.", "agent", activeConv());
    syncReminders();
  }).catch(err => toast(err.message, 3600));
}

// ---- Toasts ----
function toast(text, ms = 2200) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = text;
  document.body.appendChild(t);
  setTimeout(() => t.classList.add('show'), 10);
  setTimeout(() => {
    t.classList.remove('show');
    setTimeout(() => t.remove(), 250);
  }, ms);
}

// ---- Connection ----
function connect() {
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  intentionallyClosed = false;
  try { if (ws) { ws.onclose = null; ws.close(); } } catch (e) { /* old socket already gone */ }

  ws = new WebSocket(GATEWAY_URL);

  ws.onopen = () => {
    stageEl.textContent = "Handshaking…";
    sendConnect();
  };

  ws.onmessage = (event) => {
    let data;
    try {
      data = JSON.parse(event.data);
    } catch (e) {
      console.warn("[PrimeUI] Ignoring non-JSON frame", event.data);
      return;
    }
    handleGatewayMessage(data);
  };

  ws.onclose = (event) => {
    if (intentionallyClosed) {
      stageEl.textContent = "Disconnected (" + event.code + ")";
      console.log("[PrimeUI] Disconnected", event.code, event.reason);
      return;
    }
    // auto-reconnect: drop stale run state so spinners don't stick, then retry
    stageEl.textContent = "Reconnecting…";
    console.log("[PrimeUI] Connection lost (" + event.code + ") — retrying in 3s");
    clearStaleRuns();
    if (!reconnectTimer) reconnectTimer = setTimeout(connect, 3000);
  };

  ws.onerror = (err) => {
    console.error("[PrimeUI] WebSocket error", err);
  };
}

function clearStaleRuns() {
  runByConv.clear();
  convByRun.clear();
  hideTyping();
  clearInlineActivity();
  updateSendButton();
  renderChatList();
}

function sendConnect() {
  // The relay ignores tokens — allow connecting without one so first-run works.
  const token = GATEWAY_TOKEN || document.getElementById('token-input').value.trim();

  const connectFrame = {
    type: "req",
    id: uid(),
    method: "connect",
    params: {
      minProtocol: 4,
      maxProtocol: 4,
      client: {
        id: document.getElementById('client-id').value.trim() || "desktop",
        version: "0.1.0",
        platform: navigator.platform || "win32",
        mode: document.getElementById('client-mode').value.trim() || "desktop"
      },
      auth: token ? { token: token } : {},
      role: "operator",
      // cron.* mutations (reminders) need operator.admin — token auth grants it
      scopes: ["operator.read", "operator.write", "operator.admin"]
    }
  };

  ws.send(JSON.stringify(connectFrame));
  console.log("[PrimeUI] Sent connect frame (protocol v4)");
}

// ---- Text extraction ----
function extractAssistantText(message) {
  if (typeof message === "string") return message;
  if (!message || typeof message !== "object") return "";

  if (typeof message.text === "string") return message.text;
  if (typeof message.content === "string") return message.content;

  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => {
        if (typeof part === "string") return part;
        if (!part || typeof part !== "object") return "";
        return typeof part.text === "string"
          ? part.text
          : (typeof part.content === "string" ? part.content : "");
      })
      .join("");
  }

  return "";
}

function extractText(data) {
  if (typeof data === "string") return data;
  if (!data || typeof data !== "object") return "";
  return (typeof data.text === "string" && data.text) ||
    (typeof data.deltaText === "string" && data.deltaText) ||
    (typeof data.content === "string" && data.content) ||
    describeToolData(data) || "";
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

// The right-hand Activity panel is gone — steps live in the chat timeline now.
// Kept as a no-op so the gateway event path stays readable in one place.
function setActivitySummary() {}

function describeToolData(data) {
  if (data.query) return data.query;
  if (data.path || data.file) return data.path || data.file;
  if (data.command) return data.command;
  if (data.url) return data.url;
  if (data.subject) return data.subject;
  if (data.action) return data.action;
  if (data.input && typeof data.input === "object") return describeToolData(data.input);
  return "";
}

// ---- Markdown + widgets (agent replies) ----
function renderInlineMd(s) {
  return s
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, "<a href='$2' target='_blank' rel='noopener'>$1</a>")
    .replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, "$1<a href='$2' target='_blank' rel='noopener'>$2</a>");
}

function buildMdTable(rows) {
  const cells = rows.map(r => r.split("|").slice(1, -1).map(c => c.trim()));
  let html = "<table class='md-table'>";
  let start = 0;
  if (rows.length > 1 && rows[1].includes("-") && /^[\s|:-]+$/.test(rows[1])) {
    html += "<thead><tr>" + cells[0].map(c => "<th>" + renderInlineMd(escapeHtml(c)) + "</th>").join("") + "</tr></thead>";
    start = 2;
  }
  html += "<tbody>" + cells.slice(start).map(r =>
    "<tr>" + r.map(c => "<td>" + renderInlineMd(escapeHtml(c)) + "</td>").join("") + "</tr>"
  ).join("") + "</tbody></table>";
  return html;
}

// ---- Widget contract (see cc-findings/prime-ui-design-proposal.md R5) ----
// Cards are summaries; the chat is the source of truth. One shared shell:
// max 2 actions at the bottom, max 4–5 data points, auto-height (no inner
// scrolling), explicit loading/error states, 44px tap targets.
function widgetShell(title, bodyHtml, opts) {
  opts = opts || {};
  let html = "<div class='widget-card" + (opts.extraClass ? " " + opts.extraClass : "") + "'>"
    + "<div class='widget-title'>" + escapeHtml(title) + "</div>"
    + "<div class='widget-body'>" + bodyHtml + "</div>";
  if (opts.actions && opts.actions.length) {
    html += "<div class='widget-actions'>" + opts.actions.slice(0, 2).map((a, i) =>
      "<button type='button' class='widget-btn" + (i === 0 ? " primary" : "") + "' data-widget-action='" + escapeHtml(a.action) + "'>" + escapeHtml(a.label) + "</button>"
    ).join("") + "</div>";
  }
  if (opts.meta) html += "<div class='widget-foot'>" + escapeHtml(opts.meta) + "</div>";
  return html + "</div>";
}

// WMO weather codes → plain language (open-meteo)
function wmoText(code) {
  const map = {
    0: "Clear sky", 1: "Mainly clear", 2: "Partly cloudy", 3: "Overcast",
    45: "Fog", 48: "Icy fog", 51: "Light drizzle", 53: "Drizzle", 55: "Heavy drizzle",
    61: "Light rain", 63: "Rain", 65: "Heavy rain", 66: "Freezing rain", 67: "Freezing rain",
    71: "Light snow", 73: "Snow", 75: "Heavy snow", 77: "Snow grains",
    80: "Light showers", 81: "Showers", 82: "Heavy showers",
    85: "Snow showers", 86: "Snow showers", 95: "Thunderstorm", 96: "Storm + hail", 99: "Storm + hail"
  };
  return map[code] || "Mixed";
}

// fetch → hydrate pattern: buildWidgetHtml stays synchronous, the card renders a
// loading state and the fetch fills it in. Retry lookup in case the host node
// is appended to the document a tick later.
function hydrateWeather(uidStr, city) {
  let tries = 0;
  const findBody = (resolve) => {
    const el = document.querySelector("[data-weather='" + uidStr + "']");
    if (el) return resolve(el);
    if (++tries > 20) return; // give up silently — card keeps its loading state
    setTimeout(() => findBody(resolve), 150);
  };
  new Promise(resolve => findBody(resolve)).then(body => {
    const renderError = (msg) => {
      body.classList.remove('is-loading');
      body.classList.add('is-error');
      body.innerHTML = "<span>" + escapeHtml(msg) + "</span>"
        + "<button type='button' class='widget-btn' data-widget-action='weather-retry' data-weather-city='" + escapeHtml(city) + "'>Retry</button>";
    };
    const geocodeUrl = "https://geocoding-api.open-meteo.com/v1/search?name=" + encodeURIComponent(city) + "&count=1&language=en&format=json";
    fetch(geocodeUrl).then(r => r.json()).then(g => {
      const hit = g && g.results && g.results[0];
      if (!hit) throw new Error("Couldn't find “" + city + "”");
      const wxUrl = "https://api.open-meteo.com/v1/forecast?latitude=" + hit.latitude + "&longitude=" + hit.longitude
        + "&current=temperature_2m,weather_code,wind_speed_10m"
        + "&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&forecast_days=2&timezone=auto";
      return fetch(wxUrl).then(r => r.json()).then(wx => {
        const cur = wx.current || {};
        const day = (wx.daily && wx.daily.time && wx.daily.time[0] === cur.time ? 0 : 0);
        const hi = wx.daily && wx.daily.temperature_2m_max ? Math.round(wx.daily.temperature_2m_max[day]) : null;
        const lo = wx.daily && wx.daily.temperature_2m_min ? Math.round(wx.daily.temperature_2m_min[day]) : null;
        const rain = wx.daily && wx.daily.precipitation_probability_max ? wx.daily.precipitation_probability_max[day] : null;
        const place = hit.name + (hit.country ? ", " + hit.country : "");
        const now = new Date();
        body.classList.remove('is-loading', 'is-error');
        body.innerHTML =
          "<div class='weather-main'><span class='weather-temp'>" + Math.round(cur.temperature_2m) + "°</span>"
          + "<span class='weather-desc'>" + escapeHtml(wmoText(cur.weather_code)) + "</span></div>"
          + "<div class='weather-grid'>"
          + "<span>H " + (hi != null ? hi + "°" : "—") + "</span>"
          + "<span>L " + (lo != null ? lo + "°" : "—") + "</span>"
          + "<span>Rain " + (rain != null ? rain + "%" : "—") + "</span>"
          + "<span>Wind " + (cur.wind_speed_10m != null ? Math.round(cur.wind_speed_10m) + "km/h" : "—") + "</span>"
          + "</div>"
          + "<div class='widget-foot'>" + escapeHtml(place) + " · " + now.toTimeString().slice(0, 5) + "</div>";
      });
    }).catch(err => renderError(err && err.message ? err.message : "Weather unavailable"));
  });
}

function buildWidgetHtml(spec) {
  spec = String(spec || "").trim();
  const kind = (spec.split(/\s+/)[0] || "").toLowerCase();
  const arg = spec.slice(kind.length).trim();
  if (kind === "weather" && arg) {
    const uidStr = "wx-" + uid();
    setTimeout(() => hydrateWeather(uidStr, arg), 0);
    return widgetShell("Weather — " + arg,
      "<div class='weather-body is-loading' data-weather='" + uidStr + "'><span class='widget-spin'></span><span>Checking…</span></div>",
      { extraClass: "weather" });
  }
  if (kind === "reminder" && arg) {
    const items = arg.split(/[;\n]+/).map(x => x.trim()).filter(Boolean)
      .map(x => "<label class='widget-check'><input type='checkbox'> " + escapeHtml(x) + "</label>").join("");
    const n = arg.split(/[;\n]+/).map(x => x.trim()).filter(Boolean).length;
    return widgetShell("Reminders", items, { meta: n + (n === 1 ? " item" : " items") });
  }
  if ((kind === "recipe" || kind === "cooking") && arg) {
    const lines = arg.split(/[;\n]+/).map(x => x.trim()).filter(Boolean);
    const steps = lines.slice(1).map(x => "<li>" + escapeHtml(x) + "</li>").join("");
    return widgetShell("Cooking — " + (lines[0] || ""),
      "<ol class='widget-steps'>" + steps + "</ol>",
      { meta: lines.length > 1 ? (lines.length - 1) + " steps" : "" });
  }
  return widgetShell("Widget", "<div class='widget-plain'>" + escapeHtml(spec) + "</div>");
}

function renderMarkdown(md) {
  const lines = String(md || "").split("\n");
  let html = "";
  let inCode = false, codeBuf = [];
  let widgetMode = false;
  let inList = false, listBuf = [];
  let tableBuf = [];
  const flushList = () => {
    if (inList) { html += "<ul class='md-list'>" + listBuf.join("") + "</ul>"; inList = false; listBuf = []; }
  };
  const flushTable = () => { if (tableBuf.length) { html += buildMdTable(tableBuf); tableBuf = []; } };
  const closeCode = () => {
    if (!inCode) return;
    inCode = false;
    const content = codeBuf.join("\n").trim();
    codeBuf = [];
    if (widgetMode) {
      // drop malformed cooking blocks (generic title like "Ingredients") — auto-detection rebuilds a proper card
      if (!/^(?:cooking\s+)?(?:ingredients?|method|steps?|instructions?|notes?)\b/i.test(content)) html += buildWidgetHtml(content);
    }
    else if (/^widget\b/i.test(content)) html += buildWidgetHtml(content.replace(/^widget[:\s]*/i, ""));
    else if (content) html += "<pre class='md-code'>" + escapeHtml(content) + "</pre>";
    widgetMode = false;
  };
  lines.forEach(rawLine => {
    const t = rawLine.trim();
    if (t.startsWith("```")) {
      flushList(); flushTable();
      if (inCode) closeCode(); else { inCode = true; widgetMode = /^```\s*widget\b/i.test(t); }
      return;
    }
    if (inCode) { codeBuf.push(rawLine); return; }
    if (/^\|/.test(t) && (t.endsWith("|") || /\|/.test(t.slice(1)))) { flushList(); tableBuf.push(t); return; }
    flushTable();
    if (/^[-*•]\s+/.test(t) || /^\d+[.)]\s+/.test(t)) {
      if (!inList) { flushList(); inList = true; listBuf = []; }
      listBuf.push("<li>" + renderInlineMd(escapeHtml(t.replace(/^([-*•]|\d+[.)])\s+/, ""))) + "</li>");
      return;
    }
    flushList();
    if (!t) { html += "<div class='md-gap'></div>"; return; }
    if (/^#{1,6}\s+/.test(t)) { html += "<div class='md-h'>" + renderInlineMd(escapeHtml(t.replace(/^#{1,6}\s+/, ""))) + "</div>"; return; }
    if (/^(-{3,}|\*{3,})$/.test(t)) { html += "<hr class='md-hr'>"; return; }
    html += "<div class='md-line'>" + renderInlineMd(escapeHtml(t)) + "</div>";
  });
  closeCode(); flushList(); flushTable();
  return html;
}

// ---- Per-conversation step helpers ----
function stepLine(a) {
  return String(a.line || a.text || "").replace(/\s+/g, " ").trim();
}

// Verb-first, human step summaries (Claude-style): "Searching the web: …",
// "Opening example.com …", "Running npm test" — short enough to scan.
function baseName(p) {
  const s = String(p || "").replace(/[\\/]+$/, "");
  const i = Math.max(s.lastIndexOf("\\"), s.lastIndexOf("/"));
  return i >= 0 ? s.slice(i + 1) : s;
}

function shortUrl(u) {
  try {
    const url = new URL(String(u));
    return url.hostname.replace(/^www\./, "") + (url.pathname !== "/" ? url.pathname.slice(0, 40) : "");
  } catch {
    return String(u || "").slice(0, 50);
  }
}

function shortStepText(a) {
  const label = String(a.label || "");
  const text = stepLine(a);
  if (label.startsWith("tool · ")) {
    const tool = label.slice("tool · ".length);
    if (tool === "web_search") return text ? "Searching the web: " + text : "Searching the web";
    if (tool === "web_fetch") return text ? "Opening " + shortUrl(text) : "Opening a page";
    if (tool === "exec" || tool === "bash") return text ? "Running: " + text : "Running a command";
    if (tool === "read") return text ? "Reading " + baseName(text) : "Reading a file";
    if (tool === "write" || tool === "edit" || tool === "apply_patch") return text ? "Writing " + baseName(text) : "Writing a file";
    return text ? "Using " + tool + ": " + text : "Using " + tool;
  }
  if (label === "thinking") return text;
  return text || label;
}

// ---- Live reasoning ----
// agent.stream=thinking sends CUMULATIVE snapshots — replace the buffer, never
// append, or the same paragraph piles up dozens of times. Each fresh segment
// becomes one "Thinking…" row that the next tool absorbs as its "why".
function setThinking(conv, raw) {
  if (!conv) return;
  // Keep paragraph breaks (Claude renders prose, not one long line) but never
  // let cumulative snapshots pile up or carry runaway blank lines.
  const s = String(raw || "")
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!s) return;
  conv.thinkingRaw = s;
  let row = lastReasonStep(conv);
  if (!row || row.status === "done") {
    row = { kind: "reason", key: "reason-" + uid(), text: s, status: "live", startTs: Date.now(), open: false };
    convTimeline(conv).push(row);
  } else {
    row.text = s;
  }
  if (conv.id === activeConvId) updateInlineActivity(conv);
}

function runSeconds(conv) {
  if (!conv) return 0;
  if (typeof conv.runDurationMs === "number" && conv.runDurationMs > 0) {
    return Math.max(1, Math.round(conv.runDurationMs / 1000));
  }
  if (!conv.runStartTs) return 0;
  const end = conv.thinkingDoneAt || Date.now();
  return Math.max(0, Math.round((end - conv.runStartTs) / 1000));
}

// The gateway's item.title is already human ("exec print text"), it just needs
// the workspace suffix trimming. Never fall through to a raw stream name.
function stepTitle(data) {
  const raw = String(
    data.title || data.summary || data.progressText || data.name || data.tool || "Working"
  )
    .replace(/\s*\((?:workspace|sandbox|host|session)\)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  return raw || "Working";
}

// tool:/command: prefixes share one call id — addToolStep keys the row on the
// bare call id so the duplicate command event updates the same row.
// `item` streams tool/command lifecycle; `command_output` repeats the command
// item verbatim and is ignored by the event handler. The `tool:*` and
// `command:*` items share a toolCallId, so they update one timeline row.
function addToolStep(conv, data) {
  if (!conv || !data) return;
  const tl = convTimeline(conv);
  const tool = toolNameOf(data);
  const callId = String(data.toolCallId || data.itemId || data.id || "")
    .replace(/^(tool|command|patch|approval):/, "") || uid();
  const key = "tool-" + callId;
  const arg = toolArgOf(data);
  let step = tl.find(s => s.key === key);

  if (!step) {
    // The thought segment that led here becomes this action's "why".
    const reason = lastReasonStep(conv);
    const why = reason ? String(reason.text || "").trim() : "";
    let insertAt = reason ? tl.indexOf(reason) : tl.length;
    // Assistant prose before a tool is narration: freeze it before the action
    // so the next step starts underneath it instead of overwriting the reply.
    if (String(conv.streamingText || "").trim()) {
      tl.splice(insertAt, 0, {
        kind: "say", key: "say-" + uid(),
        text: String(conv.streamingText).trim().slice(0, 4000),
      });
      insertAt += 1;
      conv.streamingText = "";
      if (conv.id === activeConvId) clearStreaming(true);
    }
    step = {
      kind: "action",
      key,
      tool,
      title: actionTitleFor(tool, arg, data),
      arg,
      command: "",
      output: "",
      error: "",
      status: "running",
      why,
      startTs: typeof data.startedAt === "number" ? data.startedAt : Date.now(),
      open: false,
    };
    if (reason) tl.splice(insertAt, 1, step);
    else tl.splice(insertAt, 0, step);
    conv.thinkingRaw = "";
  }

  const isCmd = /^(exec|bash|command|shell)$/i.test(tool);
  if (arg) {
    step.arg = arg;
    step.command = isCmd ? arg : "";
    step.title = actionTitleFor(tool, arg, data);
  }
  const status = String(data.status || "").toLowerCase();
  if (status === "failed" || status === "error") step.status = "failed";
  else if (status === "completed" || status === "done" || status === "success") step.status = "done";
  else if (status) step.status = "running";

  const out = String(
    data.summary || data.progressText || data.output || data.result || data.content || data.detail || ""
  ).trim();
  if (out && out !== "[object Object]") step.output = out.slice(0, 4000);
  if (data.error) {
    step.error = String(data.error).trim().slice(0, 800);
    if (!status || step.status === "running") step.status = "failed";
  }
  if (typeof data.startedAt === "number") step.startTs = data.startedAt;
  if (typeof data.endedAt === "number") {
    step.endTs = data.endedAt;
    step.seconds = Math.max(0, Math.round((data.endedAt - (step.startTs || data.endedAt)) / 1000));
  } else if (step.status !== "running") {
    step.endTs = step.endTs || Date.now();
    step.seconds = Math.max(0, Math.round((step.endTs - (step.startTs || step.endTs)) / 1000));
  }

  while (tl.length > 60) tl.shift();
  if (conv.id === activeConvId) {
    hideTyping();
    syncTimeline(conv);
    startTimelineTimer(conv);
  }
}

// ---- Claude-style step timeline (live, collapsible) ----
// One row per action, one for each reasoning segment, plus plain-text narration.
// Rows are tiny and gray; expanding one shows the reasoning and the real tool
// input/output. All rows start collapsed so nothing blurts at the reader.
let timelineTimer = null;
// Message timestamps whose reasoning is being summarised by the relay's free
// summariser. Kept outside the DOM so a re-render mid-request keeps the hint.
const summarisingTs = new Set();

function formatThinkTime(seconds) {
  const s = Math.max(0, Math.round(seconds || 0));
  if (s < 60) return s + "s";
  const m = Math.floor(s / 60);
  const r = s % 60;
  return r ? m + "m " + r + "s" : m + "m";
}

// Claude shows a short model-written summary, not raw chain-of-thought. The
// relay asks a small free model to rewrite this run's reasoning once the reply
// is committed; the raw text stays on screen until the summary arrives.
function panelForMsg(ts) {
  const key = String(ts);
  return [...messagesEl.querySelectorAll('.tl-row[data-msg-ts]')]
    .find(el => el.dataset.msgTs === key && el.classList.contains('tl-reason')) || null;
}

function setSummarisingHint(panel, on) {
  if (!panel) return;
  const hint = panel.querySelector('.tl-sum');
  if (hint) hint.hidden = !on;
}

async function summariseThinking(conv, msg) {
  const raw = String((msg && msg.thinking) || '').trim();
  if (!raw || window.__primeNoSummary) return;
  const ts = msg.ts;
  const isActive = () => conv.id === activeConvId;
  summarisingTs.add(ts);
  if (isActive()) setSummarisingHint(panelForMsg(ts), true);
  try {
    const res = await fetch('/summarise-think', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: raw, answer: String(msg.text || '').slice(0, 600) }),
      signal: AbortSignal.timeout(25000),
    });
    const data = await res.json().catch(() => null);
    const summary = String((data && data.summary) || '').trim();
    if (!data || !data.ok || !summary) throw new Error((data && data.error) || 'no summary');
    const target = (conv.messages || []).find(m => m.ts === ts);
    if (!target) return; // message was deleted while the request was in flight
    target.thinking = summary.slice(0, 2000);
    target.thinkingSummary = true;
    const closingStep = [...(target.steps || [])].reverse().find(s => s.kind === 'reason');
    if (closingStep) closingStep.text = target.thinking;
    saveState();
    if (isActive()) {
      const panel = panelForMsg(ts);
      if (panel) {
        const text = panel.querySelector('.tl-text');
        if (text) { text.textContent = target.thinking; text.hidden = false; }
      }
    }
  } catch (err) {
    // keep the raw reasoning — it is already on screen and still truthful
    if (window.__primeSummaryDebug) console.warn('[PrimeUI] summary failed:', err.message);
  } finally {
    summarisingTs.delete(ts);
    if (isActive()) setSummarisingHint(panelForMsg(ts), false);
  }
}

// ---- Step timeline data + rendering ----
// conv.timeline is the live run: say | reason | action rows, in order.
function convTimeline(conv) {
  if (!conv) return [];
  if (!Array.isArray(conv.timeline)) conv.timeline = [];
  return conv.timeline;
}

function resetTimeline(conv) {
  if (!conv) return;
  conv.timeline = [];
  stopTimelineTimer();
  messagesEl.querySelector('.tl-group-live')?.remove();
}

function lastReasonStep(conv) {
  const tl = convTimeline(conv);
  const last = tl[tl.length - 1];
  return last && last.kind === "reason" ? last : null;
}

function toolNameOf(data) {
  const name = String((data && (data.name || data.tool)) || "").trim().toLowerCase();
  if (name) return name;
  const head = String((data && (data.title || data.meta)) || "").trim().split(/\s+/)[0].toLowerCase();
  return head || "tool";
}

function toolArgOf(data) {
  if (!data) return "";
  let v = data.meta ?? data.command ?? data.query ?? data.path ?? data.file ?? data.url ?? "";
  // some tools pass an args object instead of a string
  if (v && typeof v === "object") {
    v = v.path || v.file || v.query || v.url || v.command || v.cmd || v.pattern || "";
  }
  return String(v || "")
    .replace(/^(?:from|in|to|at)\s+(?=(?:[A-Za-z]:[\\/]|https?:\/\/|~?[\\/]|\.{0,2}[\\/]))/i, "")
    .replace(/\s*\((?:workspace|sandbox|host|session)\)\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

// Deterministic, verb-first action titles. No extra model call, no raw tool ids.
function actionTitleFor(tool, arg, data) {
  const t = String(tool || "").toLowerCase();
  const path = String(arg || "").replace(/^(?:from|in|to|at)\s+/i, "").trim();
  if (t === "exec" || t === "bash" || t === "command" || t === "shell") return "Running a command";
  if (t === "read" || t === "open" || t === "cat") return path ? "Reading " + baseName(path) : "Reading a file";
  if (t === "write" || t === "edit" || t === "apply_patch" || t === "patch") return path ? "Editing " + baseName(path) : "Editing a file";
  if (t === "web_search" || t === "search" || t === "websearch") return "Searching the web";
  if (t === "web_fetch" || t === "fetch" || t === "browser") return path ? "Opening " + shortUrl(path) : "Opening a page";
  if (t === "grep" || t === "search_files") return "Searching the files";
  const fallback = String((data && (data.title || data.summary)) || "")
    .replace(/\s*\((?:workspace|sandbox|host|session)\)\s*$/i, "")
    .replace(/^\S+\s+/, "")
    .trim();
  if (fallback) return fallback.length > 60 ? fallback.slice(0, 59).trim() + "…" : fallback;
  return t && t !== "tool" ? "Using " + t : "Working";
}

function rowTimeText(step) {
  if (step.kind === "reason") {
    if (step.status !== "live") return "";
    return formatThinkTime((Date.now() - (step.startTs || Date.now())) / 1000);
  }
  if (step.kind === "action") {
    if (step.status === "running") {
      return step.startTs ? formatThinkTime((Date.now() - step.startTs) / 1000) : "";
    }
    return step.seconds ? formatThinkTime(step.seconds) : "";
  }
  return "";
}

function timelineTitle(step) {
  if (step.kind === "reason") {
    if (step.status === "live") return "Thinking…";
    return step.seconds ? "Thought for " + formatThinkTime(step.seconds) : "Thought";
  }
  return String(step.title || "Working");
}

function appendTimelinePart(body, label, text, mono) {
  if (!text) return;
  const part = document.createElement("div");
  part.className = "tl-part" + (mono ? " mono" : "");
  const lab = document.createElement("span");
  lab.className = "tl-label";
  lab.textContent = label;
  const val = document.createElement(mono ? "pre" : "div");
  val.className = "tl-value";
  val.textContent = text;
  part.append(lab, val);
  body.appendChild(part);
}

function timelineSignature(step) {
  return [step.kind, step.status, step.title, step.text, step.why, step.arg,
    step.command, step.output, step.error, step.seconds].join("\u0001");
}

function fillTimelineBody(el, step) {
  const body = el.querySelector(".tl-body");
  if (!body) return;
  body.textContent = "";
  if (step.kind === "reason") {
    const text = document.createElement("div");
    text.className = "tl-text";
    text.textContent = step.text || "";
    body.appendChild(text);
    const hint = document.createElement("div");
    hint.className = "tl-sum";
    hint.textContent = "Summarising…";
    hint.hidden = true;
    body.appendChild(hint);
    return;
  }
  if (step.why) appendTimelinePart(body, "Why", step.why, false);
  if (step.command) appendTimelinePart(body, "Command", step.command, true);
  else if (step.arg) appendTimelinePart(body, "Input", step.arg, true);
  if (step.output) appendTimelinePart(body, "Output", step.output, true);
  if (step.error) appendTimelinePart(body, "Error", step.error, true);
}

function updateTimelineRow(el, step) {
  el.classList.toggle("live", step.status === "live" || step.status === "running");
  el.classList.toggle("failed", step.status === "failed");
  const title = el.querySelector(".tl-title");
  if (title) title.textContent = timelineTitle(step);
  const time = el.querySelector(".tl-time");
  if (time) time.textContent = rowTimeText(step);
  const sig = timelineSignature(step);
  if (el.dataset.tlSig === sig) return;
  el.dataset.tlSig = sig;
  fillTimelineBody(el, step);
}

function buildTimelineRow(step, live) {
  if (step.kind === "say") {
    const el = document.createElement("div");
    el.className = "tl-row tl-say";
    el.dataset.tlKey = step.key;
    if (live) el.dataset.tlLive = "1";
    const text = document.createElement("span");
    text.className = "tl-say-text";
    text.textContent = step.text || "";
    el.appendChild(text);
    return el;
  }
  const el = document.createElement("details");
  el.className = "tl-row tl-" + step.kind;
  el.dataset.tlKey = step.key;
  if (live) el.dataset.tlLive = "1";
  el.open = !!step.open;
  el.innerHTML =
    '<summary class="tl-head">'
    + '<span class="tl-chev" aria-hidden="true">›</span>'
    + '<span class="tl-title"></span>'
    + '<span class="tl-time"></span>'
    + '</summary>'
    + '<div class="tl-body"></div>';
  el.addEventListener("toggle", () => { step.open = el.open; });
  updateTimelineRow(el, step);
  return el;
}

function liveTimelineGroup() {
  let group = messagesEl.querySelector(".tl-group-live");
  if (group) return group;
  group = document.createElement("div");
  group.className = "tl-group tl-group-live";
  // Place the live timeline in the flow - try to insert after the last user message
  // or before streaming reply, so it appears when actions start
  const stage = messagesEl.querySelector(".message.agent.streaming");
  if (stage) {
    messagesEl.insertBefore(group, stage);
    return group;
  }
  const userMsgs = [...messagesEl.querySelectorAll(".message.user")];
  const lastUser = userMsgs[userMsgs.length - 1];
  if (lastUser && lastUser.nextSibling) {
    messagesEl.insertBefore(group, lastUser.nextSibling);
    return group;
  }
  if (lastUser) {
    messagesEl.appendChild(group);
    return group;
  }
  messagesEl.appendChild(group);
  return group;
}

// Keep one DOM node per step (so an open detail stays open) and keep them in
// timeline order, interleaved with messages as they progress.
function syncTimeline(conv) {
  if (!conv || conv.id !== activeConvId) return;
  const tl = convTimeline(conv);
  let group = messagesEl.querySelector(".tl-group-live");
  if (!tl.length) {
    if (group) group.remove();
    return;
  }
  if (!group) {
    group = document.createElement("div");
    group.className = "tl-group tl-group-live";
    // Insert after the last user message if it exists, otherwise before streaming reply
    const userMsgs = [...messagesEl.querySelectorAll(".message.user")];
    const lastUser = userMsgs[userMsgs.length - 1];
    const stage = messagesEl.querySelector(".message.agent.streaming");
    if (lastUser && lastUser.nextSibling && lastUser.nextSibling !== stage) {
      messagesEl.insertBefore(group, lastUser.nextSibling);
    } else if (stage) {
      messagesEl.insertBefore(group, stage);
    } else if (lastUser) {
      messagesEl.insertBefore(group, null);
    } else {
      messagesEl.appendChild(group);
    }
  }
  const existing = new Map();
  group.querySelectorAll(".tl-row").forEach(el => existing.set(el.dataset.tlKey, el));
  const keys = new Set(tl.map(s => s.key));
  existing.forEach((el, key) => { if (!keys.has(key)) el.remove(); });
  tl.forEach((step, idx) => {
    let el = existing.get(step.key);
    if (!el) {
      el = buildTimelineRow(step, true);
      if (group.children[idx]) {
        group.insertBefore(el, group.children[idx]);
      } else {
        group.appendChild(el);
      }
    } else {
      updateTimelineRow(el, step);
      if (group.children[idx] && group.children[idx] !== el) {
        group.insertBefore(el, group.children[idx]);
      }
    }
  });
  if (!group.children.length) group.remove();
}

function stopTimelineTimer() {
  if (timelineTimer) { clearInterval(timelineTimer); timelineTimer = null; }
}

function updateTimelineTimes(conv) {
  const group = messagesEl.querySelector(".tl-group-live");
  if (!group || !conv) return;
  const rows = [...group.querySelectorAll(".tl-row")];
  convTimeline(conv).forEach(step => {
    if (step.status !== "live" && step.status !== "running") return;
    const el = rows.find(r => r.dataset.tlKey === step.key);
    if (!el) return;
    const time = el.querySelector(".tl-time");
    if (time) time.textContent = rowTimeText(step);
  });
}

function startTimelineTimer(conv) {
  if (!conv || conv.id !== activeConvId) return;
  if (!convTimeline(conv).some(s => s.status === "live" || s.status === "running")) {
    stopTimelineTimer();
    return;
  }
  if (timelineTimer) return;
  timelineTimer = setInterval(() => {
    if (!conv || conv.id !== activeConvId) return stopTimelineTimer();
    updateTimelineTimes(conv);
  }, 1000);
  updateTimelineTimes(conv);
}

// Closing reasoning with no tool after it becomes "Thought for Ns". If an
// action starts later, addToolStep folds that thought into the action instead.
function closeLiveReason(conv) {
  if (!conv) return;
  const row = lastReasonStep(conv);
  if (!row || row.status === "done") return;
  row.status = "done";
  row.endTs = Date.now();
  row.seconds = Math.max(1, Math.round((row.endTs - (row.startTs || row.endTs)) / 1000));
  conv.thinkingDoneAt = conv.thinkingDoneAt || row.endTs;
}

function showInlineActivity(conv) {
  if (!conv || conv.id !== activeConvId) return;
  removeWelcome();
  if (convTimeline(conv).length) hideTyping();
  syncTimeline(conv);
  startTimelineTimer(conv);
  followMessages();
}

function updateInlineActivity(conv) {
  if (!conv || conv.id !== activeConvId) return;
  if (!convTimeline(conv).length) return;
  hideTyping();
  syncTimeline(conv);
  startTimelineTimer(conv);
  followMessages();
}

function finishThinkingPanel(conv) {
  if (!conv || conv.id !== activeConvId) return;
  settleTimeline(conv);
  syncTimeline(conv);
  startTimelineTimer(conv);
}

// Close the trailing thought and any still-running action for this run. Used by
// lifecycle end AND by finalizeRun, because chat.final can land first.
function settleTimeline(conv) {
  if (!conv) return;
  closeLiveReason(conv);
  convTimeline(conv).forEach(step => {
    if (step.kind !== "action" || step.status !== "running") return;
    step.status = "done";
    step.endTs = step.endTs || Date.now();
    if (!step.seconds) step.seconds = Math.max(0, Math.round((step.endTs - (step.startTs || step.endTs)) / 1000));
  });
}

function clearInlineActivity() {
  stopTimelineTimer();
}

// Persisted form of a timeline row (no DOM state, capped).
function compactTimelineStep(step) {
  const out = { kind: step.kind, key: step.key };
  if (step.tool) out.tool = step.tool;
  if (step.kind === "action") out.title = String(step.title || "").slice(0, 200);
  if (step.text) out.text = String(step.text).slice(0, 6000);
  if (step.why) out.why = String(step.why).slice(0, 4000);
  if (step.arg) out.arg = String(step.arg).slice(0, 800);
  if (step.command) out.command = String(step.command).slice(0, 800);
  if (step.output) out.output = String(step.output).slice(0, 4000);
  if (step.error) out.error = String(step.error).slice(0, 800);
  out.status = step.kind === "reason" ? "done" : (step.status || "done");
  if (step.seconds) out.seconds = step.seconds;
  return out;
}

// Old messages stored one thinking blob + a flat activity list; map them into
// the same timeline shape so history keeps working.
function historyStepsForMsg(m) {
  if (Array.isArray(m.steps) && m.steps.length) {
    return m.steps.map(s => ({ ...s, open: false, status: s.kind === "reason" ? "done" : (s.status || "done") }));
  }
  const out = [];
  if (m.thinking) {
    out.push({
      kind: "reason", key: "reason-" + m.ts, text: m.thinking,
      status: "done", seconds: m.thinkSeconds || 0, open: false,
    });
  }
  (m.activity || []).filter(a => a.label !== "run").forEach((a, i) => {
    out.push({
      kind: "action", key: "act-" + m.ts + "-" + i,
      title: shortStepText(a), tool: a.tool || "",
      arg: stepLine(a), why: String(a.raw || "").slice(0, 600),
      status: a.status === "failed" ? "failed" : "done", open: false,
    });
  });
  return out;
}

// ---- Gateway event handling ----
function convForPayload(payload) {
  const runId = payload.runId;
  if (runId && convByRun.has(runId)) return conversations.find(c => c.id === convByRun.get(runId));
  // fall back to matching by session key
  if (payload.sessionKey) return conversations.find(c => c.sessionKey === payload.sessionKey);
  return null;
}

function handleGatewayMessage(msg) {
  // Debug logging - set to false in production
  const DEBUG = false;
  if (DEBUG) {
    console.log("[PrimeUI] Received:", msg);
  }

  if (msg.type === "event" && msg.event === "connect.challenge") return;

  if (msg.type === "event" && msg.event === "agent") {
    const payload = msg.payload || {};
    const conv = convForPayload(payload);
    if (!conv) return; // not one of our runs/conversations

    const stream = payload.stream || "lifecycle";
    const data = payload.data || {};
    const isActive = conv.id === activeConvId;

    if (stream === "lifecycle") {
      if (data.phase === "start") {
        runSawActivity = false;
        if (payload.runId) {
          convByRun.set(payload.runId, conv.id);
          runByConv.set(conv.id, payload.runId);
        }
        // new run: fresh reasoning buffer, fresh timeline, fresh timer
        conv.thinkingRaw = "";
        conv.thinkingDoneAt = null;
        conv.runDurationMs = null;
        conv.lastRunSeconds = null;
        conv.pendingFinalRunId = payload.runId || null;
        conv.runStartTs = Date.now();
        resetTimeline(conv);
        if (isActive) {
          showInlineActivity(conv);
          stageEl.textContent = "Thinking…";
          setActivitySummary("Thinking", "Working through your message", true);
          updateSendButton();
        }
        renderChatList();
      } else if (data.phase === "finishing") {
        if (!conv.thinkingDoneAt) conv.thinkingDoneAt = Date.now();
        if (isActive) setActivitySummary("Finishing up", "Writing the reply", true);
      } else if (data.phase === "end" || data.phase === "error") {
        if (typeof data.durationMs === "number") conv.runDurationMs = data.durationMs;
        if (!conv.thinkingDoneAt) conv.thinkingDoneAt = Date.now();
        conv.pendingFinalRunId = payload.runId || conv.pendingFinalRunId || null;
        if (isActive) {
          finishThinkingPanel(conv);
          setActivitySummary("Wrapping up", "Finishing the reply", true);
        }
        // chat.final normally lands milliseconds later. If it never does, keep
        // the buffered reply instead of dropping it: save it and finish.
        const rid = conv.pendingFinalRunId;
        setTimeout(() => {
          if (conv.pendingFinalRunId === rid) finalizeRun(conv, rid, conv.streamingText || "");
        }, 6000);
      }
      return;
    }

    if (stream === "thinking" || stream === "reasoning" || stream === "thought") {
      const text = typeof data.text === "string" ? data.text
        : (typeof data.deltaText === "string" ? data.deltaText : "");
      if (text) setThinking(conv, text);
      if (isActive) setActivitySummary("Thinking", "Reasoning through your message", true);
      return;
    }

    if (stream === "assistant") {
      // cumulative snapshot of the answer — works even when chat deltas are lost
      const text = typeof data.text === "string" ? data.text : "";
      if (text) setStreamingText(conv, text, true);
      return;
    }

    if (stream === "item" || stream === "tool" || stream === "patch") {
      runSawActivity = true;
      addToolStep(conv, data);
      if (isActive) setActivitySummary("Working on it", stepTitle(data), true);
      return;
    }

    if (stream === "command_output") {
      // repeats the command item verbatim — rendering it would duplicate every step
      return;
    }

    if (stream === "error") {
      const text = typeof data.message === "string" ? data.message
        : (typeof data.errorMessage === "string" ? data.errorMessage : "");
      if (text && isActive) stageEl.textContent = text.slice(0, 160);
      return;
    }

    // stdout/stderr/plan/compaction/... are internal: never render raw stream names
    return;
  }

  if (msg.type === "event" && msg.event === "session.tool") {
    const payload = msg.payload || {};
    const conv = convForPayload(payload);
    if (!conv) return;
    runSawActivity = true;
    addToolStep(conv, payload.data || payload);
    if (conv.id === activeConvId) setActivitySummary("Working on it", stepTitle(payload.data || payload), true);
    return;
  }

  if (msg.type === "event" && msg.event === "chat") {
    const payload = msg.payload || {};
    const runId = payload.runId;

    if (runId && stoppedRunIds.has(runId)) return;

    const conv = convForPayload(payload);
    if (!conv) return;
    const isActive = conv.id === activeConvId;

    if (payload.state === "error") {
      if (runId && finalizedRuns.has(runId)) return; // late error after a good reply
      // The gateway can emit a stale tool-failure error after the run already
      // finished. Only surface errors that aren't that noise.
      const benign = !/(auth|token|api key|rate.?limit|model|session|not found|timed? ?out)/i
        .test(String(payload.errorMessage || ""));
      if (benign && !runByConv.get(conv.id) && !conv.hasActiveRun
        && Date.now() - (conv.lastFinalAt || 0) < 20000) return;
      const partial = String(conv.streamingText || "").trim();
      finalizeRun(conv, runId, partial || "⚠️ " + (payload.errorMessage || "The run failed."));
      if (isActive) setActivitySummary("Prime is ready", "Tool activity will appear here", false);
      return;
    }

    if (payload.state !== "final") {
      if (payload.state === "delta") {
        const snapshot = extractAssistantText(payload.message);
        if (snapshot) setStreamingText(conv, snapshot, true);
        else if (typeof payload.deltaText === "string" && payload.deltaText) {
          setStreamingText(conv, payload.deltaText, false);
        }
      }
      if (isActive && !conv.streamingText) stageEl.textContent = "Thinking…";
      return;
    }

    const message = payload.message;
    if (message?.role && message.role !== "assistant") return;

    const text = extractAssistantText(message)
      || (typeof payload.text === "string" ? payload.text : "")
      || (typeof payload.content === "string" ? payload.content : "")
      || conv.streamingText || "";
    finalizeRun(conv, runId, text);
    if (isActive) setActivitySummary("Prime is ready", "Tool activity will appear here", false);
    return;
  }

  if (msg.type === "res" && msg.method === "connect") {
    stageEl.textContent = msg.ok ? "Connected ✓" : "Connect failed";
    if (msg.ok) { requestSessionList(); syncReminders(); requestModelList(); }
    return;
  }

  if (msg.type === "res" && msg.method === "models.list" && msg.ok) {
    populateModelPicker(msg.payload);
    return;
  }

  if (msg.type === "res" && msg.method === "sessions.list" && msg.ok) {
    applySessionRows(msg.payload);
    return;
  }

  if (msg.type === "res" && msg.method === "chat.send") {
    if (msg.ok) {
      const runId = msg.payload?.runId || null;
      // chat.send was issued against whatever conversation was active at send time
      if (runId && pendingSendConvId) {
        convByRun.set(runId, pendingSendConvId);
        runByConv.set(pendingSendConvId, runId);
      }
      pendingSendConvId = null;
      updateSendButton();
      // session row (incl. model) may only exist once the run has started
      setTimeout(requestSessionList, 1200);
      if (activeConvId && runByConv.get(activeConvId) === runId) {
        if (!messagesEl.querySelector('.tl-group-live')) showTyping();
        stageEl.textContent = "Thinking…";
        setActivitySummary("Working on it", "Waiting for first activity", true);
      }
    } else {
      const error = msg.error;
      stageEl.textContent = "Message error: " + (
        (Array.isArray(error) ? error[0]?.message : error?.message) || "unknown"
      );
      if (pendingSendConvId) finishRun(activeConv(), null);
      pendingSendConvId = null;
      setActivitySummary("Prime is ready", "Tool activity will appear here", false);
    }
  }

  // generic res dispatch — cron.* and other RPCs made via gatewayRequest()
  if (msg.type === "res") {
    const p = pendingRes.get(msg.id)
      || (msg.method ? Array.from(pendingRes.values()).find(x => x.method === msg.method) : null);
    if (p) {
      pendingRes.delete(msg.id);
      if (msg.ok) p.resolve(msg.payload);
      else {
        const err = msg.error;
        const msgText = (Array.isArray(err) ? err[0]?.message : err?.message) || p.method + " failed";
        p.reject(new Error(msgText));
      }
      return;
    }
  }
}

let pendingSendConvId = null;

// ---- Model display ----
function requestSessionList() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify({ type: "req", id: "sess-" + uid(), method: "sessions.list", params: {} }));
}

function shortModelName(m) {
  if (!m) return "";
  const s = String(m);
  const tail = s.includes("/") ? s.split("/").pop() : s;
  return tail.replace(/-/g, " ").trim();
}

function applySessionRows(payload) {
  const rows = (payload && (payload.sessions || payload.list || payload.rows)) ||
    (Array.isArray(payload) ? payload : []);
  if (!Array.isArray(rows)) return;
  let changed = false;
  rows.forEach(row => {
    if (!row || typeof row !== "object") return;
    const key = row.key || row.sessionKey || row.id;
    if (typeof key !== "string") return;
    const conv = conversations.find(c => c.sessionKey === key);
    if (!conv) return;
    let model = row.model ?? row.modelId ?? row.modelOverride ?? row.defaultModel ?? null;
    if (model && typeof model === "object") {
      model = model.id ?? model.model ?? model.modelId ?? null;
    }
    if (model && typeof model === "string") {
      const provider = typeof row.modelProvider === "string" ? row.modelProvider : "";
      // The gateway stores the session model as a bare id (e.g. "z-ai/glm-5.3-flash"
      // or "claude-sonnet-5") with modelProvider separate — rebuild the picker's
      // qualified form. Never trust "contains /" as an already-qualified sign:
      // OpenRouter ids contain slashes themselves.
      const qualified = provider && !model.startsWith(provider + "/") ? provider + "/" + model : model;
      const short = shortModelName(model);
      if (short && conv.model !== short) {
        conv.model = short;
        changed = true;
      }
      if (conv.modelQualified !== qualified) {
        conv.modelQualified = qualified;
        changed = true;
      }
    }
    // Track runs that are live on the gateway, not just ones we started in this
    // tab. After a reload this is the only way to know a run is still going.
    // Ignore rows that started before the run we just finished — they are stale.
    const startedAt = typeof row.startedAt === "number" ? row.startedAt : 0;
    const staleRow = !!(conv.runEndedAt && startedAt && startedAt <= conv.runEndedAt);
    const serverActive = !staleRow && (row.hasActiveRun === true || row.status === "running" || row.status === "queued");
    if (conv.hasActiveRun !== serverActive) {
      conv.hasActiveRun = serverActive;
      changed = true;
    }
    if (serverActive) {
      conv.runStartTs = startedAt || Date.now();
    } else if (!conv.hasActiveRun) {
      conv.runStartTs = null;
    }
  });
  if (changed) {
    saveState();
    renderModelBadge();
    renderChatList(document.getElementById('chat-search')?.value || "");
  }
  // If a run survived a reload, show it instead of a silent screen.
  const active = activeConv();
  if (active && active.hasActiveRun && !runByConv.get(active.id) && !typingEl) {
    showTyping();
    if (typeof active.runStartTs === "number") {
      typingStartedAt = active.runStartTs;
      updateTyping();
    }
  }
}

function renderModelBadge() {
  const conv = activeConv();
  const select = document.getElementById('model-select');
  const m = (conv && conv.model) || "";
  if (select) {
    const loaded = select.options.length > 1;
    select.hidden = !loaded;
    const want = (conv && conv.modelQualified) || "";
    // Only assign when the value exists as an option; otherwise leave the
    // select on "Default" — avoids a stale long id landing as an option text.
    const has = Array.from(select.options).some(o => o.value === want);
    if (has) select.value = want; else if (!want) select.value = "";
    if (!has && want) {
      // Model not in the picker list (e.g. override set elsewhere): append it
      // so the truth from sessions.list is visible and switchable back.
      const opt = document.createElement('option');
      opt.value = want;
      opt.textContent = shortModelName(want);
      select.appendChild(opt);
      select.value = want;
    }
  }
}

// ---- Model picker (per-conversation override via sessions.patch) ----
// Live-probed shapes: models.list -> [{id, name, provider, available, ...}];
// sessions.patch {key, model:"provider/id"}; sessions.list rows carry
// model + modelProvider. See cc-findings/prime-ui-model-picker.md.
let modelPickerLoading = null;

function populateModelPicker(payload) {
  const select = document.getElementById('model-select');
  if (!select) return;
  const list = Array.isArray(payload) ? payload : (payload && (payload.models || payload.items || payload.list)) || [];
  const usable = list.filter(m => m && m.id && m.provider && m.available !== false)
    .map(m => ({ value: m.provider + "/" + m.id, label: m.name || m.id }));
  if (!usable.length) return;
  select.innerHTML = "";
  const def = document.createElement('option');
  def.value = "";
  def.textContent = "Default";
  select.appendChild(def);
  usable.forEach(o => {
    const opt = document.createElement('option');
    opt.value = o.value;
    opt.textContent = o.label;
    select.appendChild(opt);
  });
  renderModelBadge();
}

function requestModelList() {
  if (!ws || ws.readyState !== WebSocket.OPEN) return;
  if (modelPickerLoading) return;
  modelPickerLoading = gatewayRequest("models.list", {})
    .then(payload => { modelPickerLoading = null; populateModelPicker(payload); })
    .catch(() => { modelPickerLoading = null; });
}

async function onModelSelected() {
  const select = document.getElementById('model-select');
  const conv = activeConv();
  if (!select || !conv) return;
  const value = select.value;
  const prev = conv.modelQualified || "";
  try {
    await gatewayRequest("sessions.patch", { key: conv.sessionKey, model: value || null });
    conv.modelQualified = value || null;
    conv.model = value ? shortModelName(value) : "";
    renderModelBadge();
    saveState();
    // Gateway truth check — picks up the new override row for this session.
    setTimeout(requestSessionList, 800);
  } catch (e) {
    // Revert the visual to what the gateway last reported, surface the error.
    conv.modelQualified = prev;
    renderModelBadge();
    stageEl.textContent = "Model switch failed: " + ((e && e.message) || "unknown");
  }
}

function finishRun(conv, runId, skipFlush) {
  if (runId) {
    convByRun.delete(runId);
    if (runByConv.get(conv?.id) === runId) runByConv.delete(conv.id);
  } else if (conv) {
    const r = runByConv.get(conv.id);
    if (r) { convByRun.delete(r); runByConv.delete(conv.id); }
  }
  if (conv) {
    conv.hasActiveRun = false;
    conv.runStartTs = null;
    // sessions.list can lag behind the final event; remember when the run
    // ended so an older row can't resurrect the Stop button.
    conv.runEndedAt = Date.now();
  }
  hideTyping();
  // NOTE: never clear the reply buffer here. The answer is committed by
  // finalizeRun() AFTER the final text is saved; clearing here was what made
  // the whole response vanish when lifecycle end arrived first.
  updateSendButton();
  if (conv && conv.id === activeConvId && !runByConv.get(conv.id)) {
    stageEl.textContent = ws && ws.readyState === WebSocket.OPEN ? "Connected ✓" : "Reconnecting…";
  }
  renderChatList();
  if (!skipFlush) flushQueue(conv);
}

// Commit one finished run exactly once: pick up the buffered reply (chat deltas
// or the assistant stream), attach this run's reasoning + steps, save, then
// release the run lock. Safe to call twice — the run id is remembered.
function finalizeRun(conv, runId, text) {
  if (!conv) return;
  if (runId && finalizedRuns.has(runId)) return;
  if (runId) {
    finalizedRuns.add(runId);
    if (finalizedRuns.size > 60) {
      const oldest = finalizedRuns.values().next().value;
      finalizedRuns.delete(oldest);
    }
  }
  conv.pendingFinalRunId = null;
  conv.lastFinalAt = Date.now();
  if (!conv.thinkingDoneAt) conv.thinkingDoneAt = Date.now();
  // chat.final can arrive before lifecycle end — settle the rows here too, so
  // the closing thought keeps its "Thought for Ns" duration either way.
  settleTimeline(conv);
  // capture duration before finishRun clears runStartTs
  conv.lastRunSeconds = runSeconds(conv);
  const body = String(text || conv.streamingText || "").trim();
  conv.streamingText = "";
  clearStreaming(true);
  clearInlineActivity();
  finishRun(conv, runId, true); // release the run before history re-renders
  if (body) {
    const msg = saveMessage(body, "agent", conv);
    if (msg && msg.thinking) summariseThinking(conv, msg);
  } else if (conv.id === activeConvId) {
    conv.timeline = [];
    conv.thinkingRaw = "";
    renderConversation();
  }
  flushQueue(conv);
}

// ---- Streaming reply (chat deltas) ----
// The partial reply is buffered on the conversation (conv.streamingText), so
// switching chats mid-run and coming back restores the in-flight text.
function streamingDomEl() {
  let el = messagesEl.querySelector('.message.agent.streaming');
  if (!el) {
    el = document.createElement('div');
    el.className = 'message agent streaming';
    messagesEl.appendChild(el);
  }
  return el;
}

function setStreamingText(conv, text, replace) {
  if (!conv) return;
  const incoming = String(text == null ? "" : text);
  if (!incoming) return;
  const prev = String(conv.streamingText || "");
  // assistant + chat both send cumulative snapshots; tolerate true deltas too
  conv.streamingText = (replace || (prev && incoming.startsWith(prev))) ? incoming : prev + incoming;
  if (conv.id !== activeConvId) return;
  hideTyping();
  removeWelcome();
  streamingDomEl().textContent = conv.streamingText;
  // The answer is starting: freeze the closing reasoning as "Thought for Ns".
  if (conv.streamingText.trim()) {
    closeLiveReason(conv);
    syncTimeline(conv);
    startTimelineTimer(conv);
  }
  followMessages();
}

function streamDelta(delta, replace) {
  const conv = activeConv();
  if (!conv) return;
  setStreamingText(conv, delta, replace);
}

function clearStreaming(keepBuffer) {
  const el = messagesEl.querySelector('.message.agent.streaming');
  if (el) el.remove();
  if (!keepBuffer) {
    const conv = activeConv();
    if (conv) conv.streamingText = "";
  }
}

function stopRun() {
  const conv = activeConv();
  if (!conv) return;
  const runId = runByConv.get(conv.id);
  if (runId) stoppedRunIds.add(runId);
  // Tell the gateway too — otherwise the run keeps the session lock and the
  // next message queues behind a reply nobody is waiting for.
  abortOnGateway(conv, runId);
  const partial = String(conv.streamingText || "").trim();
  if (partial) {
    // keep what already streamed — Stop should truncate, not erase
    if (!conv.thinkingDoneAt) conv.thinkingDoneAt = Date.now();
    finalizeRun(conv, runId, partial);
    stageEl.textContent = "Stopped";
  } else {
    if (runId) finalizedRuns.add(runId);
    conv.pendingFinalRunId = null;
    conv.streamingText = "";
    clearStreaming(true);
    clearInlineActivity();
    finishRun(conv, runId);
    stageEl.textContent = "Stopped";
  }
  setActivitySummary("Prime is ready", "Tool activity will appear here", false);
}

function abortOnGateway(conv, runId) {
  if (!ws || ws.readyState !== WebSocket.OPEN || !conv) return;
  const params = { sessionKey: conv.sessionKey };
  if (runId) params.runId = runId;
  ws.send(JSON.stringify({ type: "req", id: "abort-" + uid(), method: "chat.abort", params }));
}

// ---- Typing indicator ----
// Slow free-model runs (cold sandbox ~45s) must never look frozen: show elapsed
// time, explain the first-reply delay, and offer a clear way out.
let typingStartedAt = 0;
let typingTimer = null;

function fmtElapsed(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return s < 60 ? s + "s" : Math.floor(s / 60) + "m " + (s % 60) + "s";
}

function updateTyping() {
  if (!typingEl) return;
  const elapsed = Date.now() - typingStartedAt;
  const label = typingEl.querySelector(".typing-label");
  const note = typingEl.querySelector(".typing-note");
  if (label) label.textContent = "Prime is thinking · " + fmtElapsed(elapsed);
  if (note) {
    if (elapsed >= 150000) {
      note.hidden = false;
      note.textContent = "Still working — this run is taking a while. Press Stop if you want to cancel.";
    } else if (elapsed >= 20000) {
      note.hidden = false;
      note.textContent = "First reply can take up to a minute while the workspace starts.";
    } else {
      note.hidden = true;
    }
  }
}

function showTyping() {
  if (typingEl) return;
  removeWelcome();
  typingStartedAt = Date.now();
  typingEl = document.createElement('div');
  typingEl.className = 'message agent typing';
  typingEl.innerHTML = '<span class="typing-row"><span class="typing-label">Prime is thinking</span><span class="typing-dots"><i></i><i></i><i></i></span></span><span class="typing-note" hidden></span>';
  messagesEl.appendChild(typingEl);
  if (typingTimer) clearInterval(typingTimer);
  typingTimer = setInterval(updateTyping, 1000);
  updateTyping();
  followMessages();
}

function hideTyping() {
  if (typingTimer) { clearInterval(typingTimer); typingTimer = null; }
  if (typingEl) { typingEl.remove(); typingEl = null; }
}

// ---- Rendering ----
function removeWelcome() {
  const welcomeState = messagesEl.querySelector('.welcome-state');
  if (welcomeState) welcomeState.remove();
}

function saveMessage(text, who, conv) {
  conv = conv || activeConv();
  const msg = { who, text, ts: Date.now() };
  if (who === "agent") {
    // snapshot the run's timeline onto the reply, so the tiny step log (and the
    // closing "Thought for Ns") survives reloads and chat switches.
    const tl = convTimeline(conv);
    const closing = [...tl].reverse().find(s => s.kind === "reason");
    const thinking = String((closing && closing.text) || conv.thinkingRaw || "")
      .replace(/\r\n?/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    if (thinking) msg.thinking = thinking.slice(0, 6000);
    const steps = tl.filter(s => s.kind !== "say" || String(s.text || "").trim());
    if (steps.length) msg.steps = steps.slice(0, 60).map(compactTimelineStep);
    const seconds = (closing && closing.seconds)
      || (typeof conv.lastRunSeconds === "number" ? conv.lastRunSeconds : runSeconds(conv));
    if (seconds > 0 && (thinking || steps.length)) msg.thinkSeconds = seconds;
    conv.timeline = [];
    stopTimelineTimer();
    conv.lastRunSeconds = null;
    conv.thinkingRaw = "";
    conv.thinkingDoneAt = null;
    conv.runDurationMs = null;
  }
  conv.messages.push(msg);
  saveState();

  if (conv.id === activeConvId) {
    renderConversation({ keepPosition: who === "agent" });
  } else {
    conv.unread = true;
    renderChatList();
    // reply landed in a background chat while the tab is hidden — surface it
    if (document.hidden) {
      notify("Prime replied", String(text || "").slice(0, 90));
      flashTitle();
    }
  }
  return msg;
}

function addMessage(text, who) {
  // local-only echo (user's own message)
  saveMessage(text, who, activeConv());
}

function renderTitle() {
  const conv = activeConv();
  const title = document.querySelector('.title-row h1');
  if (conv && title && !document.querySelector('.title-input')) title.textContent = conv.name;
}

// ---- Home "Today" card (proposal R3: greeting + composer + chips + ONE card) ----
// Contents: next deadlines, reminders due today, current weather (your city
// fallback). Rendered only when there's something to show.
function injectTodayCard() {
  const welcome = messagesEl.querySelector('.welcome-state');
  if (!welcome) return;
  const now = Date.now();
  const deadlines = (school.deadlines || [])
    .filter(d => d && !d.done && d.due)
    .map(d => ({ ...d, ts: Date.parse(d.due) }))
    .filter(d => !isNaN(d.ts) && d.ts >= now - 24 * 60 * 60 * 1000)
    .sort((a, b) => a.ts - b.ts)
    .slice(0, 2);
  const dueToday = (cronJobs || []).filter(j => j.enabled !== false && j._whenMs && j._whenMs <= todayEndMs() && j._whenMs >= now - 6 * 60 * 60 * 1000);
  if (!deadlines.length && !dueToday.length) return; // nothing due — keep the calm home

  const card = document.createElement('div');
  card.className = 'today-card widget-card';
  let rows = "";
  deadlines.forEach(d => {
    rows += "<div class='today-row'><span class='today-dot deadline " + escapeHtml(deadlineUrgencyClass(d.due)) + "'></span>"
      + "<span class='today-text'>" + escapeHtml(d.title || "Deadline") + "</span>"
      + "<span class='today-when'>" + escapeHtml(dueLabel(d.due)) + "</span></div>";
  });
  dueToday.forEach(j => {
    rows += "<div class='today-row'><span class='today-dot reminder'></span>"
      + "<span class='today-text'>" + escapeHtml((j.name || "Reminder").replace(/^Reminder — /i, "")) + "</span>"
      + "<span class='today-when'>" + escapeHtml(whenLabel(j._when)) + "</span></div>";
  });
  card.innerHTML = "<div class='widget-title'>Today</div>"
    + "<div class='today-rows'>" + rows + "</div>"
    + "<div class='weather-body is-loading' data-weather='today-wx'><span class='widget-spin'></span><span>Checking weather…</span></div>"
    + "<div class='today-foot'><button type='button' class='widget-btn' id='today-sched'>Open Scheduled</button></div>";
  welcome.querySelector('.starter-grid').after(card);
  const schedBtn = card.querySelector('#today-sched');
  if (schedBtn) schedBtn.onclick = () => setActiveView('scheduled');
  hydrateWeather('today-wx', "your city");
}

function renderConversation(opts = {}) {
  const conv = activeConv();
  if (!conv) return;
  // A reply that lands while the reader is scrolled up must not drag them to
  // the bottom. Measure the gap now, before the DOM is rebuilt.
  const keepPosition = opts.keepPosition === true && !messagesPinned;
  const bottomGap = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
  hideTyping();
  clearStreaming(true); // keep the streaming buffer — it's re-attached below if mid-run
  conv.unread = false;
  messagesEl.innerHTML = "";
  if (conv.messages.length === 0) {
    messagesEl.innerHTML = welcomeTemplate;
    wireStarterCards();
    injectTodayCard();
  } else {
    conv.messages.forEach(m => {
      const steps = m.who === "agent" ? historyStepsForMsg(m) : [];
      if (steps.length) {
        const group = document.createElement("div");
        group.className = "tl-group tl-group-history";
        steps.forEach(step => {
          const row = buildTimelineRow(step, false);
          row.dataset.msgTs = String(m.ts);
          // lets a late summary replace the closing thought without a full re-render
          if (step.kind === "reason" && summarisingTs.has(m.ts)) setSummarisingHint(row, true);
          group.appendChild(row);
        });
        messagesEl.appendChild(group);
      }
      const div = document.createElement('div');
      div.className = `message ${m.who}`;
      if (m.who === "agent") div.innerHTML = renderMarkdown(m.text);
      else div.textContent = m.text;
      messagesEl.appendChild(div);
    });
    if (conv.streamingText) {
      // reply still streaming — put the partial text back after history
      streamingDomEl().textContent = conv.streamingText;
    }
    // a run that survived a reload/chat switch keeps its live step log
    if (convTimeline(conv).length) {
      syncTimeline(conv);
      startTimelineTimer(conv);
    }
    if (keepPosition) {
      messagesEl.scrollTop = Math.max(0, messagesEl.scrollHeight - messagesEl.clientHeight - bottomGap);
    } else {
      pinMessages();
    }
  }
  renderTitle();
  renderModelBadge();
  // restore stop state if this conversation has a live run
  updateSendButton();
  if (runByConv.get(conv.id) || conv.hasActiveRun) {
    if (!convTimeline(conv).length) {
      showTyping();
      if (!runByConv.get(conv.id) && typeof conv.runStartTs === "number") {
        typingStartedAt = conv.runStartTs;
        updateTyping();
      }
    }
    if (runByConv.get(conv.id)) showInlineActivity(conv);
    stageEl.textContent = "Thinking…";
    setActivitySummary("Working on it", "Run in progress", true);
  } else {
    stageEl.textContent = stageEl.textContent.startsWith("Disconnected") ? stageEl.textContent : "Connected ✓";
  }
}

function renderChatList(filter = "") {
  const list = document.querySelector('.chat-list');
  if (!list) return;
  list.innerHTML = "";
  if (activeProjectFilterId) {
    const proj = projects.find(p => p.id === activeProjectFilterId);
    const clear = document.createElement('div');
    clear.className = 'chat-item project-filter';
    clear.title = 'Show all conversations';
    clear.textContent = 'Showing: ' + (proj ? proj.name : "project");
    clear.onclick = () => {
      activeProjectFilterId = null;
      renderChatList(filter);
    };
    list.appendChild(clear);
  }
  conversations
    .filter(c => (!activeProjectFilterId || c.projectId === activeProjectFilterId)
      && c.name.toLowerCase().includes(filter.toLowerCase()))
    .forEach(conv => {
      const item = document.createElement('div');
      item.className = 'chat-item' + (conv.id === activeConvId ? ' active' : '');
      const label = document.createElement('span');
      label.className = 'chat-label';
      label.textContent = conv.name;
      item.appendChild(label);
      if (conv.unread) {
        const dot = document.createElement('span');
        dot.className = 'unread-dot';
        item.appendChild(dot);
      }
      if (runByConv.get(conv.id)) {
        const spinner = document.createElement('span');
        spinner.className = 'chat-running';
        spinner.title = 'Run in progress';
        item.appendChild(spinner);
      }
      item.title = conv.name + " · " + (MODE_LABELS[modeOf(conv)] || conv.sessionKey);

      const del = document.createElement('button');
      del.className = 'chat-delete';
      del.type = 'button';
      del.innerHTML = '<svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V5h4v2M7 7l1 13h8l1-13"/></svg>';
      del.setAttribute('aria-label', 'Delete conversation');
      del.onclick = (e) => {
        e.stopPropagation();
        deleteConversation(conv.id);
      };
      item.appendChild(del);

      item.onclick = () => switchConversation(conv.id);
      list.appendChild(item);
    });
  const navCount = document.getElementById('nav-chat-count');
  if (navCount) navCount.textContent = String(conversations.length);
}

function switchConversation(id) {
  if (id === activeConvId) return;
  activeConvId = id;
  saveState();
  const conv = activeConv();
  const mode = modeOf(conv);
  document.querySelectorAll('.mode-tabs .tab').forEach(t => {
    t.classList.toggle('active', t.dataset.tab === mode);
  });
  renderChatList(document.getElementById('chat-search')?.value || "");
  renderConversation();
}

function deleteConversation(id) {
  const conv = conversations.find(c => c.id === id);
  if (!conv) return;
  if (!confirm('Delete "' + conv.name + '"? This cannot be undone.')) return;

  const runId = runByConv.get(id);
  if (runId) stoppedRunIds.add(runId);
  convByRun.delete(runId);
  runByConv.delete(id);

  conversations = conversations.filter(c => c.id !== id);
  if (activeProjectFilterId && !projects.some(p => p.id === activeProjectFilterId)) activeProjectFilterId = null;
  if (conversations.length === 0) {
    const fresh = createConversation("Main session");
    activeConvId = fresh.id;
    renderConversation();
  } else if (id === activeConvId) {
    activeConvId = conversations[0].id;
    renderConversation();
  }
  renderChatList(document.getElementById('chat-search')?.value || "");
  saveState();
  toast('Deleted "' + conv.name + '"');
}

function renameConversation() {
  const conv = activeConv();
  const h1 = document.querySelector('.title-row h1');
  if (!conv || !h1 || document.querySelector('.title-input')) return;

  const input = document.createElement('input');
  input.className = 'title-input';
  input.value = conv.name;
  h1.replaceWith(input);
  input.focus();
  input.select();

  const commit = () => {
    conv.name = input.value.trim() || conv.name;
    input.replaceWith(h1);
    renderTitle();
    renderChatList(document.getElementById('chat-search')?.value || "");
    saveState();
  };
  const cancel = () => {
    input.replaceWith(h1);
    renderTitle();
  };
  input.onblur = commit;
  input.onkeydown = (e) => {
    if (e.key === 'Enter') { e.preventDefault(); input.blur(); }
    if (e.key === 'Escape') { input.onblur = null; cancel(); }
  };
}

// ---- Sending ----
function sendMessage(text) {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    stageEl.textContent = "Not connected";
    toast("Not connected — check gateway settings");
    return;
  }

  const conv = activeConv();

  // One run per session. Starting a second chat.send on the same session while
  // one is live corrupts the run (session takeover) — make the user stop first.
  const busy = runByConv.get(conv.id) || conv.hasActiveRun === true || pendingSendConvId === conv.id;
  if (busy) {
    toast("Prime is still working — press Stop, then send");
    updateSendButton();
    return;
  }

  // First real message names the chat, so Recent stops saying "Main session".
  const genericName = !conv.name || conv.name === "Main session" || /^New conversation\b/.test(conv.name);
  if (genericName && text.trim()) {
    conv.name = text.trim().replace(/\s+/g, " ").slice(0, 48);
    saveState();
    renderChatList(document.getElementById('chat-search')?.value || "");
    renderTitle();
  }

  let fullText = text;
  if (attachedFile) {
    fullText += "\n\n[Attached file: " + attachedFile.name + "]";
    if (attachedFile.text) {
      fullText += "\n```\n" + attachedFile.text.slice(0, 100000) + "\n```";
    }
  }

  addMessage(text + (attachedFile ? "  📎 " + attachedFile.name : ""), "user");

  const requestId = uid();
  pendingSendConvId = conv.id;

  const msgFrame = {
    type: "req",
    id: requestId,
    method: "chat.send",
    params: {
      sessionKey: conv.sessionKey,
      message: fullText,
      idempotencyKey: requestId
    }
  };

  ws.send(JSON.stringify(msgFrame));
  clearAttachment();
  updateSendButton();
}

function resetAgentStream() {
  hideTyping();
}

function updateSendButton() {
  const conv = activeConv();
  const hasLiveRun = !!(
    (activeConvId && runByConv.get(activeConvId)) ||
    (conv && (conv.hasActiveRun === true || pendingSendConvId === conv.id))
  );
  sendBtn.classList.toggle('stop', hasLiveRun);
  sendBtn.innerHTML = hasLiveRun ? STOP_ICON : SEND_ICON;
  sendBtn.setAttribute('aria-label', hasLiveRun ? 'Stop' : 'Send message');
  sendBtn.title = hasLiveRun ? 'Stop the current run, or type a message to queue it' : 'Send message';
}

// Force clear a stuck run (e.g. when gateway says it finished but UI never got the final event)
function forceClearStuckRun(conv) {
  if (!conv) conv = activeConv();
  if (!conv) return;
  const runId = runByConv.get(conv.id);
  if (runId) {
    stoppedRunIds.add(runId);
    convByRun.delete(runId);
  }
  runByConv.delete(conv.id);
  conv.hasActiveRun = false;
  conv.runStartTs = null;
  conv.runEndedAt = Date.now();
  conv.pendingFinalRunId = null;
  conv.lastRunSeconds = null;
  if (!conv.thinkingDoneAt) conv.thinkingDoneAt = Date.now();
  hideTyping();
  clearStreaming(true);
  conv.timeline = [];
  stopTimelineTimer();
  messagesEl.querySelector('.tl-group-live')?.remove();
  finishRun(conv, runId, true);
  updateSendButton();
  renderChatList();
  if (conv.id === activeConvId) {
    stageEl.textContent = ws && ws.readyState === WebSocket.OPEN ? "Connected ✓" : "Reconnecting…";
    setActivitySummary("Prime is ready", "Run cleared (stuck)", false);
    renderConversation();
  }
  try { saveState(); } catch (e) {}
  toast("Cleared stuck run");
}

window.forceClearStuck = forceClearStuckRun;
window.forceClearStuckRun = forceClearStuckRun;

// ---- Attachments ----
function clearAttachment() {
  attachedFile = null;
  const fileInput = document.getElementById('file-input');
  if (fileInput) fileInput.value = "";
  inputEl.placeholder = "Message Prime…";
  const chip = document.querySelector('.attach-chip');
  if (chip) chip.remove();
}

function handleFileSelected(file) {
  if (!file) return;
  attachedFile = { name: file.name, text: null };

  const isTextLike = /\.(txt|md|json|csv|js|css|html|py|log|xml|yml|yaml)$/i.test(file.name) || file.type.startsWith('text/');
  if (isTextLike && file.size < 1024 * 1024) {
    const reader = new FileReader();
    reader.onload = () => { attachedFile.text = String(reader.result || ""); };
    reader.readAsText(file);
  }

  inputEl.placeholder = "Message about " + file.name + "…";

  const tools = document.querySelector('.composer-tools');
  const old = document.querySelector('.attach-chip');
  if (old) old.remove();
  const chip = document.createElement('button');
  chip.type = 'button';
  chip.className = 'attach-chip';
  const isImage = /\.(png|jpe?g|gif|webp|bmp)$/i.test(file.name) || (file.type || "").startsWith('image/');
  chip.title = isImage
    ? 'Remove attachment (image: filename only — image content cannot be delivered to the agent yet)'
    : 'Remove attachment (text content will be embedded in the message)';
  chip.textContent = '📎 ' + file.name + (isImage ? ' (name only)' : '') + ' ×';
  chip.onclick = clearAttachment;
  tools.insertBefore(chip, tools.firstChild);
  toast("Attached " + file.name + (isImage ? " — image content can't be sent yet, filename only" : ""));
}

// ---- Projects / Files modals ----
function closeModal() {
  document.querySelector('.overlay')?.remove();
}

function openProjectsModal() {
  closeModal();
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  const rows = projects.map(p => {
    const count = conversations.filter(c => c.projectId === p.id).length;
    return `<div class="modal-row project-row" data-project="${p.id}">
      <span class="project-name">${escapeHtml(p.name)}</span>
      <small>${count} chat${count === 1 ? "" : "s"}</small>
      <button class="modal-mini project-open" type="button">Open</button>
      <button class="modal-mini project-delete" type="button">Delete</button>
    </div>`;
  }).join('');
  const conv = activeConv();
  overlay.innerHTML = `
    <div class="modal">
      <div class="modal-head"><h3>Projects</h3><button class="icon-button modal-close">×</button></div>
      <p class="modal-sub">Group conversations into projects. "Open" filters your sidebar to that project.</p>
      <div class="modal-section">
        <div class="modal-create">
          <input id="project-name-input" type="text" placeholder="New project name…">
          <button class="modal-action" id="project-create" type="button">Create</button>
        </div>
      </div>
      <div class="modal-section">
        <div class="modal-row">
          <span>Current conversation:</span>
          <select id="project-select">
            <option value="">No project</option>
            ${projects.map(p => `<option value="${p.id}" ${conv && conv.projectId === p.id ? "selected" : ""}>${escapeHtml(p.name)}</option>`).join('')}
          </select>
        </div>
      </div>
      <div class="modal-section">
        <h4>All projects</h4>
        ${rows || '<div class="modal-row">No projects yet</div>'}
      </div>
    </div>`;
  document.body.appendChild(overlay);
  overlay.onmousedown = (e) => { if (e.target === overlay) closeModal(); };
  overlay.querySelector('.modal-close').onclick = closeModal;
  overlay.querySelector('#project-create').onclick = () => {
    const name = overlay.querySelector('#project-name-input').value.trim();
    if (!name) return;
    const p = { id: uid(), name };
    projects.push(p);
    if (conv && !conv.projectId) conv.projectId = p.id;
    saveState();
    renderChatList(document.getElementById('chat-search')?.value || "");
    openProjectsModal();
    toast('Project "' + p.name + '" created');
  };
  overlay.querySelector('#project-select').onchange = (e) => {
    const c = activeConv();
    if (!c) return;
    c.projectId = e.target.value || null;
    saveState();
    renderChatList(document.getElementById('chat-search')?.value || "");
    toast(c.projectId ? "Conversation added to project" : "Removed from project");
  };
  overlay.querySelectorAll('.project-row').forEach(row => {
    const pid = row.dataset.project;
    row.querySelector('.project-open').onclick = () => {
      activeProjectFilterId = pid;
      closeModal();
      renderChatList("");
      toast("Sidebar filtered to project");
    };
    row.querySelector('.project-delete').onclick = () => {
      projects = projects.filter(p => p.id !== pid);
      conversations.forEach(c => { if (c.projectId === pid) c.projectId = null; });
      if (activeProjectFilterId === pid) activeProjectFilterId = null;
      saveState();
      renderChatList(document.getElementById('chat-search')?.value || "");
      openProjectsModal();
    };
  });
}

function openFilesModal() {
  closeModal();
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.innerHTML = `
    <div class="modal">
      <div class="modal-head"><h3>Files</h3><button class="icon-button modal-close">×</button></div>
      <p class="modal-sub">Files you attach in chats are listed here. Direct gateway file browsing is coming next.</p>
      <div class="modal-section">
        <button class="modal-action" id="modal-attach">📎 Attach a file</button>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  overlay.onmousedown = (e) => { if (e.target === overlay) closeModal(); };
  overlay.querySelector('.modal-close').onclick = closeModal;
  overlay.querySelector('#modal-attach').onclick = () => {
    closeModal();
    document.getElementById('file-input')?.click();
  };
}

// ---- Event listeners (delegated where possible) ----
sendBtn.onclick = () => {
  const text = inputEl.value.trim();
  const conv = activeConv();
  const busy = runByConv.get(activeConvId) || (conv && conv.hasActiveRun === true) || pendingSendConvId === activeConvId;
  if (busy) {
    // run in progress: typed text gets queued, empty click stops the run
    if (text) queueMessage(conv, text);
    else stopRun();
    return;
  }
  if (text) {
    // If stuck, allow clearing with /reset or just clear if it looks stuck
    if (text.trim() === '/reset' || text.trim() === '/clear' || text.trim() === '/fix') {
      forceClearStuckRun(activeConv());
      inputEl.value = "";
      return;
    }
    sendMessage(text);
    inputEl.value = "";
  }
};

function queueMessage(conv, text) {
  if (!conv) return;
  const q = pendingQueue.get(conv.id) || [];
  q.push(text);
  pendingQueue.set(conv.id, q);
  inputEl.value = "";
  toast(q.length === 1
    ? "Queued — sends when the current run finishes"
    : "Queued (" + q.length + " messages waiting)");
}

function flushQueue(conv) {
  if (!conv || conv.id !== activeConvId) return;
  const q = pendingQueue.get(conv.id);
  if (!q || !q.length) return;
  pendingQueue.delete(conv.id);
  const next = q.shift();
  if (q.length) pendingQueue.set(conv.id, q);
  // small delay so the finished run's message render settles first
  setTimeout(() => { if (conv.id === activeConvId && !runByConv.get(conv.id)) sendMessage(next); }, 400);
}

let growRaf = null;
function autoGrowInput() {
  if (!inputEl) return;
  if (growRaf) cancelAnimationFrame(growRaf);
  growRaf = requestAnimationFrame(() => {
    if (!inputEl) return;
    // Avoid layout thrashing by reading once
    const scrollH = inputEl.scrollHeight;
    inputEl.style.height = Math.min(scrollH, 180) + 'px';
  });
}

inputEl.addEventListener('input', autoGrowInput, { passive: true });
inputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    sendBtn.click();
  }
}, { passive: false });
// Set initial height
autoGrowInput();

// Ctrl/Cmd+K → command palette; Esc closes palette, then modals
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (paletteEl && paletteEl.classList.contains('active')) closePalette();
    else openPalette();
    return;
  }
  if (e.key === 'Escape') {
    if (paletteEl && paletteEl.classList.contains('active')) { closePalette(); return; }
    closeModal();
  }
});

function newConversation() {
  const conv = createConversation();
  activeConvId = conv.id;
  renderChatList(document.getElementById('chat-search')?.value || "");
  renderConversation();
  inputEl.focus();
  toast("New conversation — " + conv.name);
}

function wireStarterCards() {
  document.querySelectorAll('[data-prompt]').forEach((button) => {
    button.onclick = () => {
      inputEl.value = button.dataset.prompt || '';
      inputEl.focus();
    };
  });
}

// Mode tabs: switch this conversation to that mode's own session (keeps other chats untouched)
document.querySelectorAll('.mode-tabs .tab').forEach(tab => {
  tab.onclick = () => {
    document.querySelectorAll('.mode-tabs .tab').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    const mode = tab.dataset.tab || 'normal';
    const conv = activeConv();
    if (conv) {
      conv.sessionKey = sessionKeyFor(conv, mode);
      conv.model = "";
      saveState();
      renderChatList(document.getElementById('chat-search')?.value || "");
      requestSessionList();
      toast(MODE_LABELS[mode] + " mode — fresh session for this chat");
    }
  };
});

// School view inputs
const moduleInput = document.getElementById('module-input');
if (moduleInput) {
  moduleInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); document.getElementById('module-add-btn')?.click(); }
  });
}

// Delegated clicks: works even if elements re-render
document.addEventListener('click', (e) => {
  if (handleBusinessClick(e.target)) return;
  if (handleSchoolClick(e.target)) return;
  if (handleScheduledClick(e.target)) return;

  const newChat = e.target.closest('.new-chat');
  if (newChat) { newConversation(); return; }

  if (e.target.closest('.sidebar-collapse')) {
    document.querySelector('.app')?.classList.add('sidebar-hidden');
    sidebarCollapsed = true;
    saveState();
    return;
  }

  if (e.target.closest('.sidebar-expand')) {
    document.querySelector('.app')?.classList.remove('sidebar-hidden');
    sidebarCollapsed = false;
    saveState();
    return;
  }

  if (e.target.closest('.title-edit')) { renameConversation(); return; }

  const moreOptions = e.target.closest('[aria-label="More options"]');
  if (moreOptions) { openConversationModal(); return; }

  const nav = e.target.closest('.workspace-nav .nav-item');
  if (nav) {
    const view = nav.dataset.view;
    if (view === 'school') { setActiveView('school'); return; }
    if (view === 'chats') { setActiveView('chats'); return; }
    if (view === 'scheduled') { setActiveView('scheduled'); return; }
    if (view === 'businesses') { setActiveView('businesses'); return; }
    document.querySelectorAll('.workspace-nav .nav-item').forEach(i => i.classList.remove('active'));
    nav.classList.add('active');
    const name = nav.querySelector('span')?.textContent.trim().toLowerCase() || "";
    if (name.startsWith('project')) openProjectsModal();
    else if (name.startsWith('file')) openFilesModal();
    else closeModal();
    return;
  }

  if (e.target.closest('#stats-btn')) { openStatsModal(); return; }
  if (e.target.closest('#lock-btn')) { lockNow(); return; }
  if (e.target.closest('#settings-btn')) {
    const details = document.querySelector('details.connection-menu');
    if (details) details.open = true;
  }
});

// Attach + web buttons
document.getElementById('attach-btn')?.addEventListener('click', () => {
  document.getElementById('file-input')?.click();
});

// Conversation modal (for ••• button)
function openConversationModal() {
  closeModal();
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  overlay.innerHTML = `
    <div class="modal">
      <div class="modal-head"><h3>Conversation options</h3><button class="icon-button modal-close">×</button></div>
      <div class="modal-section">
        <label class="modal-field">
          <button class="school-btn" id="conv-rename" type="button">Rename</button>
        </label>
        <label class="modal-field">
          <button class="school-btn" id="conv-pin" type="button">Pin</button>
        </label>
        <label class="modal-field">
          <button class="school-btn" id="conv-archive" type="button">Archive</button>
        </label>
        <label class="modal-field">
          <button class="school-btn" id="conv-delete" type="button">Delete</button>
        </label>
      </div>
      <div class="modal-actions"><button class="school-btn" id="conv-cancel">Cancel</button>
        <button class="school-btn primary" id="conv-delete-confirm">Delete</button></div>
    </div>`;
  document.body.appendChild(overlay);
  overlay.onmousedown = (e) => { if (e.target === overlay) closeModal(); };
  overlay.querySelector('.modal-close').onclick = closeModal;
  overlay.querySelector('#conv-cancel').onclick = closeModal;

  // Rename button opens rename dialog
  overlay.querySelector('#conv-rename').onclick = () => {
    closeModal();
    renameConversation();
  };

  // For now, other buttons just show toast
  overlay.querySelector('#conv-pin').onclick = () => { closeModal(); toast("Pin feature coming soon"); };
  overlay.querySelector('#conv-archive').onclick = () => { closeModal(); toast("Archive feature coming soon"); };
  overlay.querySelector('#conv-delete').onclick = () => {
    // Show confirmation
    overlay.querySelector('#conv-delete-confirm').style.display = 'block';
    overlay.querySelector('#conv-delete').style.display = 'none';
  };
  overlay.querySelector('#conv-delete-confirm').onclick = () => {
    closeModal();
    // Actually delete the conversation
    const conv = activeConv();
    if (conv) {
      conversations = conversations.filter(c => c.id !== conv.id);
      if (conversations.length === 0) {
        createConversation();
      } else {
        activeConvId = conversations[0].id;
      }
      saveState();
      renderChatList();
      renderConversation();
      toast("Conversation deleted");
    }
  };
}
document.getElementById('file-input')?.addEventListener('change', (e) => {
  handleFileSelected(e.target.files[0]);
});

// Paste-to-attach: pasting a copied file or screenshot into the composer
// attaches it (text files embed content; images attach by name).
inputEl.addEventListener('paste', (e) => {
  const files = e.clipboardData && e.clipboardData.files;
  if (files && files.length) {
    e.preventDefault();
    handleFileSelected(files[0]);
  }
});

// Drag-and-drop files anywhere over the chat area
document.addEventListener('dragover', (e) => {
  if (e.dataTransfer && e.dataTransfer.types.includes('Files')) e.preventDefault();
});
document.addEventListener('drop', (e) => {
  const files = e.dataTransfer && e.dataTransfer.files;
  if (files && files.length) {
    e.preventDefault();
    handleFileSelected(files[0]);
  }
});

document.getElementById('web-btn')?.addEventListener('click', () => {
  const researchTab = document.querySelector('.mode-tabs .tab[data-tab="research"]');
  if (researchTab) researchTab.click();
});

document.getElementById('model-select')?.addEventListener('change', onModelSelected);

// Conversation search
const searchInput = document.getElementById('chat-search');
if (searchInput) {
  searchInput.addEventListener('input', () => renderChatList(searchInput.value.trim()));
}

// Wire up connect button + token
document.getElementById('connect-btn').onclick = () => {
  const token = document.getElementById('token-input').value.trim();
  if (token) {
    GATEWAY_TOKEN = token;
    localStorage.setItem('prime_token', token);
  }
  connect(); // connect() closes any old socket without tripping the reconnect timer
};

// Auto-fill token if saved
if (GATEWAY_TOKEN) {
  document.getElementById('token-input').value = GATEWAY_TOKEN;
}

// ---- Accent themes (live-switchable from the palette) ----
const ACCENTS = {
  cyan:    { rgb: "34 211 238",   hue: "160deg"  },
  ice:     { rgb: "125 175 255",  hue: "0deg"    },
  violet:  { rgb: "167 139 250",  hue: "30deg"   },
  amber:   { rgb: "251 178 60",   hue: "170deg"  },
  emerald: { rgb: "16 224 138",   hue: "120deg"  },
};

function applyAccent(name) {
  const a = ACCENTS[name] || ACCENTS.cyan;
  const root = document.documentElement;
  root.style.setProperty("--accent-rgb", a.rgb);
  root.style.setProperty("--ambient-hue", a.hue);
  localStorage.setItem("prime_accent", name);
}

// apply saved accent immediately (before boot paints)
applyAccent(localStorage.getItem("prime_accent") || "cyan");

// ---- Screen modes (dark | light | cream) ----
// Surfaces + ink only; accent colour stays independent (prime_accent).
// Applied pre-paint in index.html head; this makes it live-switchable.
const SCREEN_MODES = ["dark", "light", "cream"];

function applyMode(mode) {
  const root = document.documentElement;
  if (mode === "light" || mode === "cream") root.dataset.mode = mode;
  else delete root.dataset.mode;
  try { localStorage.setItem("prime_mode", mode); } catch (e) { /* ignore */ }
  const btn = document.getElementById('mode-btn');
  if (btn) btn.title = "Screen colour: " + mode + " (click to change)";
  return mode;
}

document.getElementById('mode-btn')?.addEventListener('click', () => {
  const cur = localStorage.getItem("prime_mode") || "dark";
  const next = SCREEN_MODES[(SCREEN_MODES.indexOf(cur) + 1) % SCREEN_MODES.length];
  applyMode(next);
  toast("Screen → " + next);
});

// ---- Boot sequence ----
function runBootSequence() {
  return new Promise((resolve) => {
    const el = document.getElementById('boot-screen');
    const linesEl = document.getElementById('boot-lines');
    const bar = document.getElementById('boot-bar-fill');
    if (!el || !linesEl || !bar) { resolve(); return; }
    el.classList.add('active');
    const lines = [
      "PRIME OS v3 // boot sequence",
      "loading workspace .............. <ok>",
      "attaching gateway relay ........ <ok>",
      "restoring session memory ....... <ok>",
    ];
    let i = 0;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearInterval(tick);
      document.removeEventListener('keydown', skip);
      el.classList.remove('active');
      resolve();
    };
    const tick = setInterval(() => {
      if (i < lines.length) {
        const div = document.createElement('div');
        div.innerHTML = lines[i].replace('<ok>', '<span class="ok">[ OK ]</span>');
        linesEl.querySelectorAll('.stale').forEach(x => x.classList.add('stale-x'));
        linesEl.querySelectorAll('div').forEach(x => x.classList.add('stale'));
        linesEl.querySelectorAll('.stale-x').forEach(x => x.remove());
        div.classList.add('boot-cursor');
        linesEl.appendChild(div);
        bar.style.width = Math.round(((i + 1) / lines.length) * 100) + "%";
        i++;
      } else {
        finish();
      }
    }, 380);
    const skip = () => finish();
    el.addEventListener('click', skip);
    document.addEventListener('keydown', skip);
    // hard cap
    setTimeout(finish, 3200);
  });
}

// ---- PIN lock gate ----
function sha256Hex(text) {
  // subtle crypto needs a secure context; file:// counts, but keep a fallback
  if (!(window.crypto && crypto.subtle)) {
    let h = 5381;
    for (let i = 0; i < text.length; i++) h = ((h << 5) + h + text.charCodeAt(i)) >>> 0;
    return Promise.resolve("djb2:" + h.toString(16));
  }
  const data = new TextEncoder().encode("prime::" + text);
  return crypto.subtle.digest("SHA-256", data).then(buf =>
    Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("")
  );
}

function runLockGate() {
  return new Promise(async (resolve) => {
    const el = document.getElementById('lock-screen');
    const dots = document.getElementById('pin-dots');
    const input = document.getElementById('pin-input');
    const hint = document.getElementById('lock-hint');
    if (!el || !dots || !input || !hint) { resolve(); return; }

    const savedHash = localStorage.getItem('prime_pin_hash') || "";
    const setting = !savedHash; // first run: choose a PIN
    let firstEntry = "";
    let buffer = "";

    const renderDots = () => {
      Array.from(dots.children).forEach((d, idx) => d.classList.toggle('filled', idx < buffer.length));
    };
    const showHint = (text, bad) => {
      hint.textContent = text;
      hint.classList.toggle('bad', !!bad);
    };

    el.classList.add('active');
    buffer = "";
    input.value = "";
    renderDots();
    if (setting) {
      showHint("first run — choose a 4-6 digit pin, then confirm it");
    } else {
      showHint("enter pin — press enter to unlock");
    }

    const fail = () => {
      dots.classList.add('shake');
      setTimeout(() => dots.classList.remove('shake'), 450);
      buffer = "";
      input.value = "";
      renderDots();
    };

    const complete = async () => {
      el.classList.remove('active');
      document.removeEventListener('keydown', onKey);
      document.body.classList.remove('locked');
      input.value = "";
      setTimeout(() => inputEl.focus(), 50);
      resolve();
    };

    const submit = async () => {
      const pin = buffer || input.value.replace(/[^0-9]/g, "");
      if (pin.length < 4) { showHint("pin must be 4-6 digits", true); fail(); return; }
      const h = await sha256Hex(pin);
      if (setting) {
        if (!firstEntry) {
          firstEntry = h;
          buffer = "";
          input.value = "";
          renderDots();
          showHint("confirm your pin");
        } else if (h === firstEntry) {
          localStorage.setItem('prime_pin_hash', h);
          showHint("pin set — welcome");
          complete();
        } else {
          firstEntry = "";
          showHint("pins didn't match — start over", true);
          fail();
        }
      } else if (h === savedHash) {
        showHint("access granted");
        complete();
      } else {
        showHint("wrong pin", true);
        fail();
      }
    };

    const onKey = (e) => {
      if (/^[0-9]$/.test(e.key) && buffer.length < 6) {
        buffer += e.key;
        renderDots();
      } else if (e.key === 'Backspace') {
        buffer = buffer.slice(0, -1);
        renderDots();
      } else if (e.key === 'Enter') {
        submit();
      } else if (e.key === 'Escape') {
        buffer = "";
        firstEntry = "";
        renderDots();
        showHint(setting ? "choose a 4-6 digit pin" : "enter pin — press enter to unlock");
      }
    };

    // focus a hidden input so mobile keyboards work too
    el.addEventListener('click', () => input.focus());
    setTimeout(() => input.focus(), 100);
    input.addEventListener('input', () => {
      // mobile numeric keyboards fire input events — sync the dots, no auto-submit
      const v = input.value.replace(/[^0-9]/g, "").slice(0, 6);
      input.value = v;
      if (v.length > buffer.length) { buffer = v; renderDots(); }
    });
    document.addEventListener('keydown', onKey);
  });
}

function lockNow() {
  document.body.classList.add('locked');
  runLockGate(); // re-arms the key handlers — the previous gate removed its listeners on unlock
}

// ---- Live status orbit (driven by the stage text) ----
function wireStatusOrbit() {
  const dot = document.querySelector('.status-dot');
  const stage = document.getElementById('stage');
  if (!dot || !stage) return;
  const apply = () => {
    const t = stage.textContent || "";
    dot.classList.remove('working', 'bad', 'warn');
    if (/thinking|using|working|handshak|run/i.test(t)) dot.classList.add('working');
    else if (/reconnect|disconnected|failed|error|no token|not connected/i.test(t)) dot.classList.add('bad');
    else if (/stopped/i.test(t)) dot.classList.add('warn');
  };
  new MutationObserver(apply).observe(stage, { childList: true, characterData: true, subtree: true });
  apply();
}

// ---- Command palette (Ctrl+K) ----
const paletteEl = document.getElementById('palette-overlay');
let paletteSel = 0;
let paletteItems = [];

function paletteData() {
  const items = [
    { icon: "＋", kind: "action", label: "New conversation", run: () => newConversation() },
    { icon: "▣", kind: "action", label: "Open School HQ", run: () => setActiveView('school') },
    { icon: "◇", kind: "action", label: "Go to chats", run: () => setActiveView('chats') },
    { icon: "▤", kind: "action", label: "Toggle sidebar", run: () => document.querySelector('.app')?.classList.toggle('sidebar-hidden') },
    { icon: "⟳", kind: "action", label: "Reconnect gateway", run: () => connect() },
    { icon: "📊", kind: "action", label: "Session stats", run: () => openStatsModal() },
    { icon: "🔒", kind: "action", label: "Lock now", run: () => lockNow() },
    ...Object.keys(ACCENTS).map(name => ({
      icon: "◑", kind: "theme", label: "Accent: " + name + (name === (localStorage.getItem("prime_accent") || "cyan") ? "  ✓" : ""),
      run: () => { applyAccent(name); toast("Accent → " + name); }
    })),
    ...SCREEN_MODES.map(name => ({
      icon: "◑", kind: "theme", label: "Screen: " + name + (name === (localStorage.getItem("prime_mode") || "dark") ? "  ✓" : ""),
      run: () => { applyMode(name); toast("Screen → " + name); }
    })),
    { icon: "⏰", kind: "action", label: "Open Scheduled", run: () => setActiveView('scheduled') },
  ];
  MODE_LABELS && Object.keys(MODE_LABELS).forEach(mode => {
    items.push({
      icon: "⇄", kind: "mode", label: "Switch to " + MODE_LABELS[mode] + " mode (this chat)",
      run: () => {
        const tab = document.querySelector('.mode-tabs .tab[data-tab="' + mode + '"]');
        if (tab) tab.click();
      }
    });
  });
  conversations.forEach(c => {
    items.push({
      icon: "▷", kind: "chat", label: c.name,
      run: () => switchConversation(c.id)
    });
  });
  return items;
}

function openPalette() {
  if (!paletteEl) return;
  paletteEl.classList.add('active');
  const inp = document.getElementById('palette-input');
  if (inp) { inp.value = ""; inp.focus(); }
  renderPalette("");
}

function closePalette() {
  if (paletteEl) paletteEl.classList.remove('active');
}

function renderPalette(filter) {
  const list = document.getElementById('palette-list');
  if (!list) return;
  const f = filter.trim().toLowerCase();
  paletteItems = paletteData().filter(it => !f || it.label.toLowerCase().includes(f));
  paletteSel = 0;
  list.innerHTML = "";
  if (!paletteItems.length) {
    list.innerHTML = '<div class="palette-empty">no matches — try another word</div>';
    return;
  }
  paletteItems.forEach((it, idx) => {
    const div = document.createElement('div');
    div.className = 'palette-item' + (idx === 0 ? ' sel' : '');
    div.innerHTML = '<span class="p-icon"></span><span class="p-label"></span><span class="p-kind"></span>';
    div.querySelector('.p-icon').textContent = it.icon;
    div.querySelector('.p-label').textContent = it.label;
    div.querySelector('.p-kind').textContent = it.kind;
    div.onclick = () => { closePalette(); it.run(); };
    list.appendChild(div);
  });
}

function paletteKeydown(e) {
  const list = document.getElementById('palette-list');
  if (!list || !paletteItems.length) return;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    paletteSel = (paletteSel + (e.key === 'ArrowDown' ? 1 : -1) + paletteItems.length) % paletteItems.length;
    Array.from(list.children).forEach((el, idx) => el.classList.toggle('sel', idx === paletteSel));
    const sel = list.children[paletteSel];
    if (sel) sel.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    const it = paletteItems[paletteSel];
    if (it) { closePalette(); it.run(); }
  }
}

if (paletteEl) {
  paletteEl.addEventListener('mousedown', (e) => { if (e.target === paletteEl) closePalette(); });
  document.getElementById('palette-input')?.addEventListener('input', (e) => renderPalette(e.target.value));
  document.getElementById('palette-input')?.addEventListener('keydown', paletteKeydown);
}

// ---- Session stats ----
function openStatsModal() {
  closeModal();
  const overlay = document.createElement('div');
  overlay.className = 'overlay';
  const totalMsgs = conversations.reduce((n, c) => n + c.messages.length, 0);
  const userMsgs = conversations.reduce((n, c) => n + c.messages.filter(m => m.who === 'user').length, 0);
  const agentMsgs = totalMsgs - userMsgs;
  const models = {};
  conversations.forEach(c => { if (c.model) models[c.model] = (models[c.model] || 0) + 1; });
  const topModel = Object.entries(models).sort((a, b) => b[1] - a[1])[0];
  let storage = 0;
  try { storage = (localStorage.getItem(STATE_KEY) || "").length; } catch (e) { /* ignore */ }
  const running = Array.from(runByConv.values()).length;
  overlay.innerHTML = `
    <div class="modal">
      <div class="modal-head"><h3>SESSION STATS</h3><button class="icon-button modal-close">×</button></div>
      <p class="modal-sub">Local telemetry from your workspace history.</p>
      <div class="stats-grid">
        <div class="stat-cell"><b>${conversations.length}</b><span>conversations</span></div>
        <div class="stat-cell"><b>${totalMsgs}</b><span>messages</span></div>
        <div class="stat-cell"><b>${userMsgs} / ${agentMsgs}</b><span>you / prime</span></div>
        <div class="stat-cell"><b>${running}</b><span>runs live now</span></div>
        <div class="stat-cell"><b>${school.modules.length} / ${school.deadlines.length} / ${school.tasks.length}</b><span>modules / deadlines / tasks</span></div>
        <div class="stat-cell"><b>${topModel ? topModel[0].split("/").pop() : "default"}</b><span>top model</span></div>
        <div class="stat-cell"><b>${(storage / 1024).toFixed(1)} KB</b><span>local storage</span></div>
        <div class="stat-cell"><b>${projects.length}</b><span>projects</span></div>
      </div>
    </div>`;
  document.body.appendChild(overlay);
  overlay.onmousedown = (e) => { if (e.target === overlay) closeModal(); };
  overlay.querySelector('.modal-close').onclick = closeModal;
}

// ---- Boot / lock / init ----
function startApp() {
  welcomeTemplate = document.querySelector('.welcome-state')?.outerHTML || "";
  if (sidebarCollapsed) document.querySelector('.app')?.classList.add('sidebar-hidden');
  const kbd = document.querySelector('.new-chat kbd');
  if (kbd && !/Mac/i.test(navigator.platform || "")) kbd.textContent = "Ctrl K";
  renderChatList();
  renderConversation();
  wireStarterCards();
  if (activeView !== 'chats') applyView();
  wireStatusOrbit();
  connect(); // relay doesn't need a token — always connect on load
}

(async function init() {
  window.__initStages = [];
  const mark = (s) => { try { window.__initStages.push(s + '@' + Math.round(performance.now())); } catch (e) {} };
  mark('init');
  welcomeTemplate = document.querySelector('.welcome-state')?.outerHTML || "";
  loadState();
  if (!conversations.length) {
    const main = createConversation("Main session");
    activeConvId = main.id;
  }
  mark('state(convs=' + conversations.length + ')');
  // Load school data from daily scrape (async, non-blocking)
  await loadSchoolData();
  mark('school-data');
  // Returning users go straight to the PIN pad. The 2s boot animation used to
  // hide the lock screen and swallow any PIN typed during it, which read as
  // "the app is broken" — keep the flourish for the first run only.
  const returning = !!localStorage.getItem('prime_pin_hash');
  if (!returning) {
    await runBootSequence();
    mark('boot');
  } else {
    document.getElementById('boot-screen')?.classList.remove('active');
    mark('boot-skipped');
  }
  await runLockGate();
  mark('unlock');
  try {
    startApp();
    mark('startApp');
  } catch (e) {
    mark('startApp-ERROR:' + (e && e.message));
    throw e;
  }
})();

// Business HQ: keep the portfolio fresh while the view is open. Prime writes
// businesses.json out-of-band, so a poll is enough — no gateway events needed.
setInterval(() => {
  if (activeView === "businesses" && document.visibilityState === "visible") loadBusinesses();
}, 60000);

// Test helpers
window.renderMarkdown = renderMarkdown;
window.handleGatewayMessage = handleGatewayMessage; // lets debug scripts replay real gateway events
window.testConv = () => { const c = activeConv(); return { id: c.id, sessionKey: c.sessionKey }; };
window.testReasoning = () => {
  const conv = activeConv();
  const tl = convTimeline(conv);
  tl.push({
    kind: "action", key: "test-" + uid(), tool: "web_search",
    title: "Searching the web", arg: "OpenClaw gateway protocol v4",
    why: "Checking the current gateway protocol version.", status: "done", seconds: 2, open: false,
  });
  updateInlineActivity(conv);
};

window.sendTestMessage = (text = "Hello from Prime UI") => {
  addMessage(text, "user");
};

// debug hooks for ui-debug-*.js regression scripts — mirrors the real event path
window.__debug = {
  conversations: () => conversations,
  activeConvId: () => activeConvId,
  activeConv,
  cronJobs: () => cronJobs,
  setCronJobs: (list) => { applyCronJobs(list); renderScheduled(); },
  setMockCron: (on) => { window.__primeMockCron = !!on; },
  newConversation: (name) => newConversation(name),
  applyMode,
  syncReminders,
  setSchool: (s) => { school = { ...school, ...s }; saveState(); },
  pendingResCount: () => pendingRes.size,
  lifecycle: (phase, runId, durMs) => handleGatewayMessage({
    type: "event", event: "agent",
    payload: { stream: "lifecycle", runId, sessionKey: activeConv().sessionKey, data: { phase, durationMs: durMs } }
  }),
  tool: (name, data, runId) => handleGatewayMessage({
    type: "event", event: "agent",
    payload: { stream: "tool", runId, sessionKey: activeConv().sessionKey, data: { name, ...data } }
  }),
  think: (raw, runId) => handleGatewayMessage({
    type: "event", event: "agent",
    payload: { stream: "thinking", runId, sessionKey: activeConv().sessionKey, data: { text: raw } }
  }),
  final: (text, runId) => handleGatewayMessage({
    type: "event", event: "chat",
    payload: { state: "final", runId, sessionKey: activeConv().sessionKey, message: { role: "assistant", content: text } }
  }),
  res: (method, payload, ok = true) => {
    const entry = Array.from(pendingRes.entries()).find(([, p]) => p.method === method);
    if (!entry) return false;
    handleGatewayMessage({ type: "res", id: entry[0], method, ok, payload });
    return true;
  }
};
