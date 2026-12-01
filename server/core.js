'use strict';
// Shared logic for the hub. Both the web server (web.js) and the MCP server
// (mcp.js) use these functions, so the files on disk stay the single source of truth.

const fs = require('fs');
const path = require('path');
const discover = require('./discover');
const sessions = require('./sessions');
const modelcheck = require('./modelcheck');
const keys = require('./keys');
const os = require('os');
const crypto = require('crypto');
const { execFile, execFileSync, spawn } = require('child_process');
const chat = require('./chat');

const ROOT = path.resolve(process.env.HARNESS_ROOT || path.join(__dirname, '..'));
const P = {
  projects: path.join(ROOT, 'projects'),
  docs: path.join(ROOT, 'docs'),
  requests: path.join(ROOT, 'requests'),
  frontDesk: path.join(ROOT, 'front-desk.md'),
  models: path.join(ROOT, 'models.md'),
  rules: path.join(ROOT, 'front-desk-rules.md'),
  log: path.join(ROOT, 'activity-log.md'),
  layout: path.join(ROOT, 'layout.md'),
  settings: path.join(ROOT, 'settings.md'),
  connections: path.join(ROOT, 'connections.json'),
  deskHandoff: path.join(ROOT, 'front-desk-handoff.md'),
  removed: path.join(ROOT, 'removed'),
  workers: path.join(ROOT, 'workers'),
  handoffHistory: path.join(ROOT, 'handoff-history'),
  summary: path.join(ROOT, 'daily-summary.md'),
  handoffs: path.join(ROOT, 'handoffs'),
};
sessions.init(ROOT);
modelcheck.init(ROOT);
keys.init(ROOT);

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
// Text documents that can be edited in the hub.
const DOC_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,80}\.(md|txt)$/i;
// Any file in a project's docs folder, including attachments.
const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9 _.,()'-]{0,120}\.[A-Za-z0-9]{1,8}$/;
const MAX_ATTACH_BYTES = 50 * 1024 * 1024;
const STATUSES = ['working', 'idle', 'blocked'];
const COSTS = ['low', 'medium', 'high'];

// ---------- file helpers ----------

function read(file) { return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'); }

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function oneLine(v) { return String(v == null ? '' : v).replace(/[\r\n]+/g, ' ').trim(); }
function escapeRe(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

// ---------- markdown card format ----------

function parse(text) {
  const out = { meta: {}, sections: {} };
  text = text.replace(/\r\n/g, '\n');
  const fm = text.match(/^---\n([\s\S]*?)\n---\n?/);
  let body = text;
  if (fm) {
    body = text.slice(fm[0].length);
    let listKey = null;
    for (const line of fm[1].split('\n')) {
      const item = line.match(/^\s+-\s+(.*)$/);
      if (item && listKey) { out.meta[listKey].push(item[1].trim()); continue; }
      const kv = line.match(/^([\w-]+):\s*(.*)$/);
      if (kv) {
        const v = kv[2].replace(/\s{2,}#.*$/, '').trim();
        if (v === '') { listKey = kv[1]; out.meta[listKey] = []; } else { listKey = null; out.meta[kv[1]] = v; }
      }
    }
  }
  let current = null;
  for (const line of body.split('\n')) {
    const h = line.match(/^##\s+(.*)$/);
    if (h) { current = h[1].trim().toLowerCase(); out.sections[current] = []; continue; }
    if (current && line.trim()) out.sections[current].push(line.trim());
  }
  return out;
}

// Change one frontmatter field, leaving the rest of the file exactly as it was.
function setMeta(text, key, value) {
  value = oneLine(value);
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return `---\n${key}: ${value}\n---\n\n` + text;
  const lines = m[1].split('\n');
  const i = lines.findIndex(l => l.startsWith(key + ':'));
  if (i >= 0) lines[i] = `${key}: ${value}`; else lines.push(`${key}: ${value}`);
  return `---\n${lines.join('\n')}\n---\n` + text.slice(m[0].length);
}

function frontmatterLines(text) {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return null;
  return { lines: m[1] === '' ? [] : m[1].split('\n'), rest: text.slice(m[0].length) };
}

// Find a frontmatter key and the indented "- item" lines under it.
function metaSpan(lines, key) {
  const i = lines.findIndex(l => l.startsWith(key + ':'));
  if (i < 0) return null;
  let j = i + 1;
  while (j < lines.length && /^\s+-\s/.test(lines[j])) j++;
  return [i, j];
}

function setMetaList(text, key, items) {
  const block = [`${key}:`, ...items.map(x => `  - ${oneLine(x)}`)];
  const fm = frontmatterLines(text);
  if (!fm) return `---\n${block.join('\n')}\n---\n\n` + text;
  const span = metaSpan(fm.lines, key);
  if (span) fm.lines.splice(span[0], span[1] - span[0], ...block); else fm.lines.push(...block);
  return `---\n${fm.lines.join('\n')}\n---\n` + fm.rest;
}

function removeMeta(text, key) {
  const fm = frontmatterLines(text);
  if (!fm) return text;
  const span = metaSpan(fm.lines, key);
  if (!span) return text;
  fm.lines.splice(span[0], span[1] - span[0]);
  return `---\n${fm.lines.join('\n')}\n---\n` + fm.rest;
}

// Replace the body of one "## Heading" section, adding it at the end if missing.
function setSection(text, heading, body) {
  const lines = text.split('\n');
  const want = heading.toLowerCase();
  const bodyLines = String(body).trim() ? String(body).trim().split('\n') : [];
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^##\s+(.*)$/);
    if (m && m[1].trim().toLowerCase() === want) { start = i; break; }
  }
  if (start < 0) return text.replace(/\n*$/, '\n') + `\n## ${heading}\n` + bodyLines.join('\n') + '\n';
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^##\s+/.test(lines[i])) { end = i; break; }
  const out = [...lines.slice(0, start + 1), ...bodyLines, '', ...lines.slice(end)];
  return out.join('\n').replace(/\n{3,}/g, '\n\n').replace(/\n*$/, '\n');
}

// ---------- activity log ----------

function appendLog(line) {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (!fs.existsSync(P.log)) write(P.log, '# Activity log\n\n');
  fs.appendFileSync(P.log, `${stamp} | ${oneLine(line)}\n`, 'utf8');
}

// ---------- models, rules, front desk ----------

const FALLBACK_REASONING = ['low', 'medium', 'high', 'max'];

// ---------- connections: which MCP clients have used the hub ----------

function readConnections() {
  try {
    const c = JSON.parse(fs.readFileSync(P.connections, 'utf8'));
    return { clients: Array.isArray(c.clients) ? c.clients : [], reported: Array.isArray(c.reported) ? c.reported : [] };
  } catch (e) { return { clients: [], reported: [] }; }
}

function saveConnections(c) {
  write(P.connections, JSON.stringify(c, null, 2) + '\n');
  modelsMemo = null;
}

function recordConnection(clientInfo) {
  const name = oneLine(clientInfo && clientInfo.name).slice(0, 60);
  if (!name) return;
  const c = readConnections();
  const now = new Date().toISOString();
  const found = c.clients.find(x => x.name === name);
  if (found) { found.version = oneLine(clientInfo.version).slice(0, 30); found.lastSeen = now; }
  else c.clients.push({ name, version: oneLine(clientInfo.version).slice(0, 30), firstSeen: now, lastSeen: now });
  saveConnections(c);
}

function recordReportedModel(model, client) {
  model = oneLine(model);
  if (!discover.SLUG.test(model)) return false;
  const c = readConnections();
  const now = new Date().toISOString();
  const found = c.reported.find(x => x.model === model);
  if (found) { found.client = client || found.client; found.lastSeen = now; }
  else c.reported.push({ model, client: client || '', firstSeen: now, lastSeen: now });
  saveConnections(c);
  return true;
}

// ---------- models ----------

// Your own entries in models.md: each model under its own "## Model name"
// heading, with "launch:" and "reasoning:" lines. An older flat "models:" list
// in the header still works.
function readModelsFile() {
  if (!fs.existsSync(P.models)) return { list: [], defaultReasoning: 'medium' };
  const text = read(P.models);
  const meta = parse(text).meta;
  const globalLevels = Array.isArray(meta.reasoning_levels) && meta.reasoning_levels.length ? meta.reasoning_levels : FALLBACK_REASONING;
  const list = [];
  let cur = null;
  const body = text.replace(/^---\n[\s\S]*?\n---\n?/, '');
  for (const line of body.split('\n')) {
    const h = line.match(/^##\s+(.+?)\s*$/);
    if (h) { cur = { name: h[1], launch: '', reasoning: null }; list.push(cur); continue; }
    if (/^#\s/.test(line)) { cur = null; continue; }
    const kv = cur && line.match(/^(launch|reasoning):\s*(.*)$/i);
    if (!kv) continue;
    if (kv[1].toLowerCase() === 'launch') cur.launch = kv[2].trim();
    else cur.reasoning = kv[2].split(',').map(x => x.trim().toLowerCase()).filter(x => x && x !== 'none' && x !== 'auto');
  }
  if (Array.isArray(meta.models)) {
    for (const n of meta.models) if (!list.some(m => m.name === n)) list.push({ name: n, launch: '', reasoning: null });
  }
  list.forEach(m => { if (m.reasoning === null) m.reasoning = globalLevels; });
  return { list, defaultReasoning: typeof meta.default_reasoning === 'string' ? meta.default_reasoning.toLowerCase() : 'medium' };
}

// Every model the hub can offer: detected tools first, then models agents
// reported, then your own entries. Your entries win if a name is used twice.
let modelsMemo = null;
let modelsMemoAt = 0;
function loadModels() {
  if (modelsMemo && Date.now() - modelsMemoAt < 1000) return modelsMemo;
  const own = readModelsFile();
  const conn = readConnections();
  const tools = discover.detect(conn.clients);
  const ownNames = new Set(own.list.map(m => m.name));
  const list = [];
  const add = (m, group) => { if (!list.some(x => x.name === m.name)) list.push({ ...m, group }); };
  tools.forEach(t => t.models.forEach(m => { if (!ownNames.has(m.name)) add(m, t.label); }));
  conn.reported.forEach(r => {
    const m = discover.fromReport(r.model, r.client);
    if (m && !ownNames.has(m.name)) add(m, 'Reported by agents');
  });
  own.list.forEach(m => add(m, 'Your models (models.md)'));
  modelsMemo = { list, tools: tools.map(t => ({ label: t.label, how: t.how, count: t.models.length })), defaultReasoning: own.defaultReasoning };
  modelsMemoAt = Date.now();
  return modelsMemo;
}

function listModels() { return loadModels().list.map(m => m.name); }
// The models worth offering: everything except ones the model check found your plan doesn't include.
function usableModels() { return loadModels().list.filter(m => modelcheck.access(m.name) !== 'unavailable').map(m => m.name); }

function checkModels() {
  const st = modelcheck.start(loadModels().list, discover.installed(), ROOT, res => {
    const v = Object.values(res);
    const ok = v.filter(r => r.status === 'ok').length, no = v.filter(r => r.status === 'unavailable').length, unk = v.filter(r => r.status === 'unknown').length;
    appendLog(`models | checked which models you can use: ${ok} work, ${no} not on your plan${unk ? `, ${unk} couldn't be checked` : ''} | by: me`);
  }, tool => keys.forAgent(tool, 'subscription').env);   // checks what your subscriptions include, never a key
  if (!st.total) throw new Error('No Claude Code, Codex or Gemini CLI models to check. Install one of them, then press Refresh.');
  return st;
}
function modelInfo(name) { return loadModels().list.find(m => m.name === name) || null; }
// "auto" lets the tool pick its own default level. Every model with levels accepts it.
function levelsFor(model) { const m = modelInfo(model); return m && m.reasoning.length ? ['auto', ...m.reasoning] : []; }
function defaultLevelFor(model) {
  const levels = levelsFor(model);
  const d = loadModels().defaultReasoning;
  return levels.includes(d) ? d : (levels.includes('medium') ? 'medium' : (levels[0] || ''));
}

function requireModel(model) {
  if (!listModels().includes(model)) throw new Error(`"${model}" is not an available model. Install its tool, or add it to models.md.`);
}

function loadRules() {
  const rules = { auto_approve_models: [], max_auto_cost: 'low', max_assistants_per_project: 3 };
  if (!fs.existsSync(P.rules)) return rules;
  const m = parse(read(P.rules)).meta;
  if (Array.isArray(m.auto_approve_models)) rules.auto_approve_models = m.auto_approve_models;
  if (COSTS.includes(m.max_auto_cost)) rules.max_auto_cost = m.max_auto_cost;
  if (Number(m.max_assistants_per_project) >= 0) rules.max_assistants_per_project = Number(m.max_assistants_per_project);
  return rules;
}

function requireReasoning(level, model) {
  const levels = levelsFor(model);
  if (!levels.length) throw new Error(`${model || 'That model'} has no reasoning levels in models.md`);
  if (!levels.includes(level)) throw new Error(`${model} accepts these reasoning levels: ${levels.join(', ')}`);
}

// When the model changes, keep the reasoning level if the new model accepts it,
// otherwise switch to that model's default. Returns [newText, change or null].
function reconcileReasoning(text, current, model) {
  const d = defaultLevelFor(model);
  if (!current) return d ? [setMeta(text, 'reasoning', d), `reasoning set to ${d}`] : [text, null];
  if (levelsFor(model).includes(current)) return [text, null];
  return d
    ? [setMeta(text, 'reasoning', d), `reasoning changed to ${d}, because ${model} has no "${current}"`]
    : [removeMeta(text, 'reasoning'), `reasoning cleared, because ${model} has no reasoning levels`];
}

function getFrontDesk() {
  // The front desk's reasoning is "auto" unless you pick a level.
  if (!fs.existsSync(P.frontDesk)) return { role: 'Front desk', model: '', reasoning: 'auto', status: 'idle' };
  const m = parse(read(P.frontDesk)).meta;
  const str = k => (typeof m[k] === 'string' ? m[k] : '');
  return {
    role: m.role || 'Front desk', model: str('model'), reasoning: str('reasoning') || 'auto', status: m.status || 'idle',
    lastCheckIn: str('last_check_in'), lastPrompted: str('last_prompted'), runningModel: str('running_model'),
    // "dot": the front desk is your Dot in ChatGPT, which checks the hub on its own
    // schedule. The hub doesn't start it, so Start and the chat box are off.
    agent: str('agent') === 'dot' ? 'dot' : 'hub',
    checkEvery: Number(str('check_every')) || 15,
  };
}

function isDotDesk() { return getFrontDesk().agent === 'dot'; }

// Rules to paste into Dot, so it works as the hub's front desk.
function dotRules() {
  const every = getFrontDesk().checkEvery;
  const root = ROOT;
  return `You are the front desk of my Harness hub, which runs on my PC in ${root}. You reach it through the "harness" tools. ` +
    `Always use those tools: they read the right files directly, so never search my disk for them.\n\n` +
    `Every ${every} minutes, and whenever I ask about my projects, call desk_check once. It checks you in and returns, in one go: your unread messages, requests waiting on me, blocked projects, and every project's status. Then do what its "next" says.\n\n` +
    `Your job: keep track of every project, answer my questions about them (read_card, list_docs, read_doc for detail), and pass my instructions to the right orchestrator with send_handoff (from "front desk"). ` +
    `When an orchestrator asks something you can answer from the cards and docs, answer it with send_handoff. When only I can decide, ask me.\n\n` +
    `You can't approve requests or change project settings; I do that in the hub. Don't change project files: orchestrators and their workers do the work. ` +
    `Keep your own notes current with write_handoff for "front desk".\n\n` +
    `Don't message me for routine progress. Message me for: a request waiting on me, a blocked project, an urgent message, or when I asked to be told.\n\n` +
    `Where things live, for reference only (the tools read them for you): your inbox is the messages in ${path.join(root, 'handoffs')} addressed to "front-desk"; ` +
    `requests are in ${path.join(root, 'requests')}; project cards are in ${path.join(root, 'projects')}; your notes are ${path.join(root, 'front-desk-handoff.md')}; ` +
    `and everything that happens is logged in ${path.join(root, 'activity-log.md')}.`;
}

function setFrontDeskAgent(agent, every) {
  let text = fs.existsSync(P.frontDesk) ? read(P.frontDesk) : '---\nrole: Front desk\nstatus: idle\n---\n';
  if (agent !== undefined) {
    if (!['dot', 'hub'].includes(agent)) throw new Error('The front desk is either Dot or a model the hub starts');
    text = setMeta(text, 'agent', agent);
  }
  if (every !== undefined) {
    const n = Number(every);
    if (!(n >= 5 && n <= 240)) throw new Error('Pick between 5 and 240 minutes');
    text = setMeta(text, 'check_every', String(Math.round(n)));
  }
  write(P.frontDesk, text);
  if (agent !== undefined) appendLog(`front desk | ${agent === 'dot' ? 'is now your Dot in ChatGPT' : 'is now a model the hub starts'} | by: me`);
  return getFrontDesk();
}

function touchFrontDesk(key, value) {
  try {
    const text = fs.existsSync(P.frontDesk) ? read(P.frontDesk) : '---\nrole: Front desk\nstatus: idle\n---\n';
    write(P.frontDesk, setMeta(text, key, value || new Date().toISOString()));
  } catch (e) { /* never worth failing over */ }
}

function setFrontDesk(fields) {
  let text = fs.existsSync(P.frontDesk) ? read(P.frontDesk) : '---\nrole: Front desk\nstatus: idle\n---\n';
  const changes = [];
  const before = getFrontDesk();
  let model = before.model;
  if (fields.model !== undefined) {
    model = oneLine(fields.model);
    requireModel(model);
    text = setMeta(text, 'model', model);
    changes.push(`model set to ${model}`);
  }
  if (fields.reasoning !== undefined) {
    const r = oneLine(fields.reasoning).toLowerCase();
    requireReasoning(r, model);
    text = setMeta(text, 'reasoning', r);
    changes.push(`reasoning set to ${r}`);
  } else if (fields.model !== undefined) {
    const [t, c] = reconcileReasoning(text, before.reasoning, model);
    text = t; if (c) changes.push(c);
  }
  if (!changes.length) throw new Error('Nothing to change');
  write(P.frontDesk, text);
  appendLog(`front desk | ${changes.join('; ')} | by: me`);
}
function setFrontDeskModel(model) { setFrontDesk({ model }); }

// ---------- folders ----------

// The default folder applies to every project that has no folder of its own.
function getSettings() {
  const m = fs.existsSync(P.settings) ? parse(read(P.settings)).meta : {};
  const str = k => (typeof m[k] === 'string' ? m[k] : '');
  return {
    defaultFolder: str('default_folder'),
    notifyUrl: str('notify_url'),
    shareEnabled: str('share_enabled') === 'yes',
    shareCode: str('share_code'),
    setupDone: str('setup_done') === 'yes',
    autoHandoff: str('auto_handoff') !== 'off',
    summaryTime: /^\d\d:\d\d$/.test(str('summary_time')) ? str('summary_time') : '',
    summaryLast: str('summary_last'),
  };
}

function setAutoHandoff(on) { setSetting('auto_handoff', on ? 'on' : 'off'); }
function setSummaryTime(v) {
  v = oneLine(v);
  if (v && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) throw new Error('Use a time like 18:00');
  setSetting('summary_time', v);
}

function setSetupDone(done) { setSetting('setup_done', done ? 'yes' : 'no'); }

const SETTINGS_INTRO = '\n# Settings\n\n' +
  '- `default_folder`: the main working folder. Every project uses it unless the project has its own folder.\n' +
  '- `notify_url`: where phone alerts go (an ntfy topic).\n' +
  '- `share_enabled` and `share_code`: the read-only view on your home network, and its passcode.\n' +
  '- `auto_handoff`: `off` stops the hub asking nearly full chats to update their handoff.\n' +
  '- `summary_time`: when the daily summary goes to your phone, as HH:MM. Empty means off.\n';

function setSetting(key, value) {
  let text = fs.existsSync(P.settings) ? read(P.settings) : `---\n${key}: ${oneLine(value)}\n---\n${SETTINGS_INTRO}`;
  text = value === '' ? removeMeta(text, key) : setMeta(text, key, value);
  write(P.settings, text);
}

// Phone alerts go to an ntfy topic: a bare topic name means https://ntfy.sh/<topic>.
function setNotifyUrl(value) {
  let v = oneLine(value);
  if (v && !/^https?:\/\//i.test(v)) {
    if (!/^[A-Za-z0-9_-]{6,64}$/.test(v)) throw new Error('Use a topic name of 6 to 64 letters, numbers, dashes or underscores, or a full https address');
    v = 'https://ntfy.sh/' + v;
  }
  if (v) {
    let u;
    try { u = new URL(v); } catch (e) { throw new Error('That address is not valid'); }
    if (u.protocol !== 'https:') throw new Error('Use an https address');
  }
  setSetting('notify_url', v);
  appendLog(`settings | phone alerts ${v ? 'turned on' : 'turned off'} | by: me`);
}

function setSharing(enabled) {
  const st = getSettings();
  if (enabled && !st.shareCode) setSetting('share_code', crypto.randomBytes(9).toString('base64url'));
  setSetting('share_enabled', enabled ? 'yes' : 'no');
  appendLog(`settings | read-only view ${enabled ? 'turned on' : 'turned off'} | by: me`);
}

function newShareCode() {
  setSetting('share_code', crypto.randomBytes(9).toString('base64url'));
  appendLog('settings | read-only view passcode changed | by: me');
}

const SHARE_PORT = Number(process.env.HARNESS_SHARE_PORT) || 4318;

function shareUrls() {
  const st = getSettings();
  if (!st.shareEnabled || !st.shareCode) return [];
  const out = [`http://${os.hostname()}:${SHARE_PORT}/?code=${st.shareCode}`];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) out.push(`http://${a.address}:${SHARE_PORT}/?code=${st.shareCode}`);
    }
  }
  return out;
}

// ---------- phone alerts ----------

// Sends a push notification through ntfy. Never throws: an alert is never worth
// failing the action that caused it.
async function notify(title, message, opts = {}) {
  const url = getSettings().notifyUrl;
  if (!url) return false;
  const ascii = t => String(t).replace(/[^\x20-\x7E]/g, '').slice(0, 200);
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { Title: ascii(title), Priority: opts.urgent ? 'high' : 'default', Tags: ascii(opts.tags || '') },
      body: String(message).slice(0, 2000),
      signal: AbortSignal.timeout(8000),
    });
    return r.ok;
  } catch (e) { return false; }
}
const pendingAlerts = new Set();
function notifyLater(title, message, opts) {
  const job = notify(title, message, opts).catch(() => {});
  pendingAlerts.add(job);
  job.finally(() => pendingAlerts.delete(job));
}
// Lets a short-lived process (an MCP session closing) finish sending its alerts.
function flushAlerts(ms = 5000) {
  if (!pendingAlerts.size) return Promise.resolve();
  return Promise.race([Promise.allSettled([...pendingAlerts]), new Promise(r => setTimeout(r, ms))]);
}

function cleanFolder(v) {
  const f = oneLine(v).replace(/^"(.*)"$/, '$1');
  if (f.length > 260) throw new Error('That folder path is too long');
  if (/[\u0000-\u001f<>|?*]/.test(f)) throw new Error('That folder path has characters folders cannot use');
  return f;
}

function setDefaultFolder(folder) {
  const f = cleanFolder(folder);
  if (!f) throw new Error('Enter a folder path');
  setSetting('default_folder', f);
  appendLog(`settings | default folder set to ${f} | by: me`);
}

function exists(p) { try { return !!p && fs.existsSync(p); } catch (e) { return false; } }

// ---------- projects ----------

function cardFile(id) {
  if (!ID_RE.test(String(id))) throw new Error('Unknown project');
  const f = path.join(P.projects, id + '.md');
  if (!fs.existsSync(f)) throw new Error('Unknown project');
  return f;
}

function loadCard(file) {
  const p = parse(read(file));
  const list = k => (p.sections[k] || []).filter(l => l.startsWith('- ')).map(l => l.slice(2));
  const id = path.basename(file, '.md');
  const own = typeof p.meta.folder === 'string' ? p.meta.folder : '';
  const folder = own || getSettings().defaultFolder;
  const folders = Array.isArray(p.meta.folders) ? p.meta.folders : [];
  return {
    id,
    name: p.meta.name || id,
    orchestrator: p.meta.orchestrator || '',
    reasoning: typeof p.meta.reasoning === 'string' ? p.meta.reasoning : '',
    lastCheckIn: typeof p.meta.last_check_in === 'string' ? p.meta.last_check_in : '',
    runningModel: typeof p.meta.running_model === 'string' ? p.meta.running_model : '',
    status: p.meta.status || 'idle',
    handsOff: p.meta.hands_off !== 'no',   // the orchestrator delegates instead of editing files
    folder,                       // the folder this project works in
    usesDefaultFolder: !own,      // true when it inherits the default folder
    folderFound: exists(folder),
    folders,                      // sub-folders it owns, inside its folder
    folderPaths: folders.map(f => {
      const full = !folder || path.isAbsolute(f) ? f : path.join(folder, f);
      return { path: f, full, found: exists(full) };
    }),
    promptDoc: p.meta.prompt_doc || 'main-prompt.md',
    summary: (p.sections['main prompt'] || []).join(' '),
    workingOn: (p.sections['working on'] || []).join(' '),
    handoffs: list('handoffs'),
    agents: list('agents').map(a => {
      const m = a.match(/^(.*?)\s*\(([^)]+)\)\s*$/);
      return m ? { name: m[1], kind: m[2] } : { name: a, kind: '' };
    }),
  };
}

// The left-to-right order of the project tiles, kept in layout.md.
function loadOrder() {
  if (!fs.existsSync(P.layout)) return [];
  const o = parse(read(P.layout)).meta.project_order;
  return Array.isArray(o) ? o : [];
}

function saveOrder(ids) {
  const clean = [...new Set(ids.map(String).filter(id => ID_RE.test(id)))];
  write(P.layout, `---\nproject_order:\n${clean.map(id => `  - ${id}`).join('\n')}\n---\n\n` +
    '# Layout\n\nThe order of the project tiles in the hub, left to right. Drag tiles in the hub to change it.\n');
}

function listProjects() {
  if (!fs.existsSync(P.projects)) return [];
  const order = loadOrder();
  const rank = id => { const i = order.indexOf(id); return i < 0 ? Infinity : i; };
  return fs.readdirSync(P.projects)
    .filter(f => f.endsWith('.md') && ID_RE.test(f.slice(0, -3)))
    .map(f => loadCard(path.join(P.projects, f)))
    .sort((a, b) => (rank(a.id) - rank(b.id)) || a.name.localeCompare(b.name));
}

function reorderProjects(ids) {
  if (!Array.isArray(ids)) throw new Error('Send the project ids in order');
  const known = listProjects().map(p => p.id);
  const wanted = ids.filter(id => known.includes(id));
  saveOrder([...wanted, ...known.filter(id => !wanted.includes(id))]);
}

// ---------- workers: agents that do a project's hands-on work ----------

// Each worker is a file in workers/<project id>/<worker id>.md, with its role,
// model, reasoning, the sub-folders it may change, and its status. Its chat,
// inbox and handoff use the key "<project id>~<worker id>".
const WORKER_SEP = '~';

function workerDir(pid) { cardFile(pid); return path.join(P.workers, pid); }

function workerFile(pid, wid) {
  if (!ID_RE.test(String(wid))) throw new Error('Unknown worker');
  const f = path.join(workerDir(pid), wid + '.md');
  if (!fs.existsSync(f)) throw new Error('Unknown worker');
  return f;
}

function loadWorker(pid, file, card) {
  const p = parse(read(file));
  const id = path.basename(file, '.md');
  const project = card || loadCard(cardFile(pid));
  const folders = Array.isArray(p.meta.folders) ? p.meta.folders : [];
  return {
    key: pid + WORKER_SEP + id, id, projectId: pid, projectName: project.name,
    name: p.meta.name || id,
    model: p.meta.model || '',
    reasoning: typeof p.meta.reasoning === 'string' ? p.meta.reasoning : '',
    status: p.meta.status || 'idle',
    lastCheckIn: typeof p.meta.last_check_in === 'string' ? p.meta.last_check_in : '',
    runningModel: typeof p.meta.running_model === 'string' ? p.meta.running_model : '',
    role: (p.sections['role'] || []).join('\n').trim(),
    workingOn: (p.sections['working on'] || []).join(' '),
    folder: project.folder, folderFound: project.folderFound,
    folders,
    folderPaths: folders.map(f => {
      const full = !project.folder || path.isAbsolute(f) ? f : path.join(project.folder, f);
      return { path: f, full, found: exists(full) };
    }),
  };
}

function listWorkers(pid, card) {
  let dir;
  try { dir = workerDir(pid); } catch (e) { return []; }
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter(f => f.endsWith('.md') && ID_RE.test(f.slice(0, -3)))
    .map(f => loadWorker(pid, path.join(dir, f), card))
    .sort((a, b) => a.name.localeCompare(b.name));
}

function getWorkerByKey(key) {
  const [pid, wid] = String(key).split(WORKER_SEP);
  return loadWorker(pid, workerFile(pid, wid));
}

// "Project/Worker", "project-id/worker-id" or "project-id~worker-id".
function findWorker(ref) {
  const r = oneLine(ref);
  const cut = r.includes(WORKER_SEP) ? r.indexOf(WORKER_SEP) : r.lastIndexOf('/');
  if (cut < 0) throw new Error(`Name a worker as "project/worker", for example "${(listProjects()[0] || { name: 'UI and HUD' }).name}/Blueprint coder"`);
  const p = getProject(r.slice(0, cut));
  const w = r.slice(cut + 1).trim().toLowerCase();
  const all = listWorkers(p.id, p);
  const found = all.find(x => x.id === w || x.name.toLowerCase() === w);
  if (!found) throw new Error(`${p.name} has no worker called "${r.slice(cut + 1).trim()}". Its workers: ${all.map(x => x.name).join(', ') || 'none yet'}`);
  return found;
}

function isWorkerRef(ref) { const r = String(ref || ''); return r.includes(WORKER_SEP) || r.includes('/'); }

function cleanFolderList(v) {
  const raw = Array.isArray(v) ? v : String(v || '').split(/[,\n]/);
  return [...new Set(raw.map(cleanFolder).filter(Boolean))];
}

function createWorker(pid, fields, by = 'me') {
  const card = loadCard(cardFile(pid));
  const name = oneLine(fields.name);
  if (!name) throw new Error('Give the worker a name, like "Blueprint coder"');
  if (name.length > 60) throw new Error('Keep the name under 60 characters');
  if (/[\/~]/.test(name)) throw new Error('Leave / and ~ out of the name');
  if (listWorkers(pid, card).some(w => w.name.toLowerCase() === name.toLowerCase())) throw new Error(`${card.name} already has a worker called ${name}`);
  const model = oneLine(fields.model);
  if (!model) throw new Error('Choose a model');
  requireModel(model);
  if (modelcheck.access(model) === 'unavailable') throw new Error(`${model} isn't on your plan`);
  let reasoning = fields.reasoning ? oneLine(fields.reasoning).toLowerCase() : defaultLevelFor(model);
  if (reasoning) requireReasoning(reasoning, model);
  const role = String(fields.role || '').replace(/\r\n/g, '\n').trim().slice(0, 2000);
  const folders = cleanFolderList(fields.folders);
  const dir = workerDir(pid);
  fs.mkdirSync(dir, { recursive: true });
  const base = slugify(name);
  let id = base, n = 2;
  while (fs.existsSync(path.join(dir, id + '.md'))) id = `${base}-${n++}`;
  let text = `---\nname: ${name}\nmodel: ${model}\n${reasoning ? `reasoning: ${reasoning}\n` : ''}status: idle\nfolders:\n---\n\n# ${name}\n\n## Role\n\n${role || 'Not written yet.'}\n\n## Working on\n\nNothing yet.\n`;
  text = setMetaList(text, 'folders', folders);
  write(path.join(dir, id + '.md'), text);
  appendLog(`${card.name} | added worker ${name} (${model}) | by: ${by}`);
  return loadWorker(pid, path.join(dir, id + '.md'), card);
}

function updateWorker(key, fields, by = 'me') {
  const w = getWorkerByKey(key);
  const file = workerFile(w.projectId, w.id);
  let text = read(file);
  const changes = [];
  let model = w.model;
  if (fields.name !== undefined) {
    const name = oneLine(fields.name);
    if (!name || /[\/~]/.test(name)) throw new Error('Give it a name without / or ~');
    if (listWorkers(w.projectId).some(x => x.id !== w.id && x.name.toLowerCase() === name.toLowerCase())) throw new Error('Another worker has that name');
    text = setMeta(text, 'name', name); changes.push('renamed to ' + name);
  }
  if (fields.model !== undefined) {
    model = oneLine(fields.model); requireModel(model);
    text = setMeta(text, 'model', model); changes.push('model set to ' + model);
  }
  if (fields.reasoning !== undefined) {
    const r = oneLine(fields.reasoning).toLowerCase(); requireReasoning(r, model);
    text = setMeta(text, 'reasoning', r); changes.push('reasoning set to ' + r);
  } else if (fields.model !== undefined) {
    const [t, c] = reconcileReasoning(text, w.reasoning, model); text = t; if (c) changes.push(c);
  }
  if (fields.role !== undefined) {
    const role = String(fields.role).replace(/\r\n/g, '\n').trim().slice(0, 2000);
    text = setSection(text, 'Role', role || 'Not written yet.'); changes.push('role updated');
  }
  if (fields.folders !== undefined) {
    const list = cleanFolderList(fields.folders);
    text = setMetaList(text, 'folders', list); changes.push('folders: ' + (list.join(', ') || 'the whole project folder'));
  }
  if (fields.status !== undefined) {
    const s = oneLine(fields.status).toLowerCase();
    if (!STATUSES.includes(s)) throw new Error('Status must be working, idle or blocked');
    text = setMeta(text, 'status', s); changes.push('status: ' + s);
  }
  if (fields.workingOn !== undefined) {
    text = setSection(text, 'Working on', oneLine(fields.workingOn) || 'Nothing yet.'); changes.push('working on: ' + oneLine(fields.workingOn));
  }
  if (!changes.length) throw new Error('Nothing to change');
  write(file, text);
  const after = getWorkerByKey(key);
  appendLog(`${after.projectName} / ${after.name} | ${changes.join('; ')} | by: ${by}`);
  return after;
}

async function removeWorker(key) {
  const w = getWorkerByKey(key);
  const rec = sessions.get(key);
  if (rec && rec.busy) throw new Error(`${w.name} is busy: ${rec.busy.toLowerCase()}.`);
  if (rec && chatRunning(rec)) await sessions.kill(rec.pid);
  sessions.remove(key);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const dest = path.join(P.removed, 'workers', `${w.projectId}-${w.id}-${stamp}`);
  fs.mkdirSync(dest, { recursive: true });
  const dir = workerDir(w.projectId);
  fs.renameSync(path.join(dir, w.id + '.md'), path.join(dest, 'worker.md'));
  const ho = path.join(dir, w.id + '.handoff.md');
  if (fs.existsSync(ho)) fs.renameSync(ho, path.join(dest, 'handoff.md'));
  appendLog(`${w.projectName} | removed worker ${w.name} (nothing on disk was deleted) | by: me`);
  return { removed: w.name };
}

function touchWorkerCheckIn(key, model) {
  try {
    const w = getWorkerByKey(key);
    const file = workerFile(w.projectId, w.id);
    let text = setMeta(read(file), 'last_check_in', new Date().toISOString());
    if (model) text = setMeta(text, 'running_model', model);
    write(file, text);
  } catch (e) { /* never worth failing a tool call over */ }
}

// The orchestrator hands a worker a task. If the worker's chat isn't open, the hub opens it.
function assignTask(projectRef, workerRef, task, by) {
  const p = getProject(projectRef);
  const w = isWorkerRef(workerRef) ? findWorker(workerRef) : findWorker(`${p.id}/${workerRef}`);
  if (w.projectId !== p.id) throw new Error(`${w.name} works on ${w.projectName}, not ${p.name}`);
  const sent = sendHandoff({ from: p.id, to: w.key, message: `Task from your orchestrator:\n${String(task || '').trim()}` }, by || p.orchestrator || 'orchestrator');
  updateWorker(w.key, { status: 'working', workingOn: oneLine(task).slice(0, 160) }, by || 'orchestrator');
  let started = false, note = 'Its chat is open; it reads the task the next time it checks its inbox.';
  if (!chatRunning(sessions.get(w.key))) {
    try { startChat(w.key, 'new', ''); started = true; note = 'Its chat was not open, so the hub started it. It reads the task first.'; }
    catch (e) { note = `The task is in its inbox, but its chat could not be started: ${e.message}`; }
  }
  return { sent: sent.id, worker: w.name, started, note };
}

// A worker tells its orchestrator a task is finished, or that it is stuck.
function reportDone(workerRef, summary, stuck) {
  const w = findWorker(workerRef);
  const text = String(summary || '').trim();
  if (!text) throw new Error('Say what you did, which files changed, and anything the orchestrator must know');
  sendHandoff({ from: w.key, to: w.projectId, message: `${stuck ? 'Stuck' : 'Done'}: ${text}` }, w.name);
  updateWorker(w.key, { status: stuck ? 'blocked' : 'idle', workingOn: stuck ? 'Stuck: ' + oneLine(text).slice(0, 140) : '' }, w.name);
  return { sent: true, next: stuck ? 'Wait for your orchestrator to reply in your inbox.' : 'Check read_inbox for your next task.' };
}

// ---------- hands-off orchestrators ----------

// Takes away the orchestrator's own file-editing, so it delegates to workers.
function handsOffLine(line) {
  if (/^\s*claude\b/i.test(line)) return line.replace(/^\s*claude\b/i, 'claude --disallowedTools "Edit,Write,NotebookEdit"');
  if (/^\s*codex\b/i.test(line)) return line.replace(/^\s*codex\b/i, 'codex --sandbox read-only');
  return line;
}

function workerPrompt(p, w) {
  const ref = `"${p.name}/${w.name}"`;
  return `You are "${w.name}", a worker on the "${p.name}" project in my Harness hub. ` +
    `Your orchestrator plans the work and hands you tasks; you do the hands-on work. ` +
    `Start by calling the harness tool check_in for ${ref} with your exact model id, then read_worker for ${ref} to see your role and folders, ` +
    `then read_main_prompt for "${p.name}": it is the project's standing instructions, and they apply to your work. Then read_inbox for ${ref}. ` +
    (w.folders.length ? `Only change files inside your folders: ${w.folders.join(', ')}. ` : 'Only change files inside the project folder. ') +
    'Do each task you are given. When it is done, or you are stuck, call report_done with what you changed (name the files) and anything your orchestrator must know. ' +
    `Keep your status current with update_worker, and check read_inbox for ${ref} whenever you finish a step. ` +
    handoffLine(w.key, ref);
}

// ---------- removing a project from the hub ----------

// Takes a project off the board. Only the hub's own record of it moves: its
// card and its docs folder go to removed/<id>-<date>/, so it can be restored.
// The folders the project works in are never touched.
async function removeProject(id) {
  const file = cardFile(id);
  const card = loadCard(file);
  const rec = sessions.get(id);
  if (rec && rec.busy) throw new Error(`${card.name} is busy: ${rec.busy.toLowerCase()}. Try again when it's done.`);
  if (rec && chatRunning(rec)) await sessions.kill(rec.pid);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const dest = path.join(P.removed, `${id}-${stamp}`);
  fs.mkdirSync(dest, { recursive: true });
  fs.renameSync(file, path.join(dest, 'card.md'));
  const docs = path.join(P.docs, id);
  if (fs.existsSync(docs)) fs.renameSync(docs, path.join(dest, 'docs'));
  const wdir = path.join(P.workers, id);
  if (fs.existsSync(wdir)) {
    for (const [k, r] of sessions.all()) if (k.startsWith(id + WORKER_SEP)) { if (chatRunning(r)) await sessions.kill(r.pid); sessions.remove(k); }
    fs.renameSync(wdir, path.join(dest, 'workers'));
  }
  sessions.remove(id);
  saveOrder(loadOrder().filter(x => x !== id));
  appendLog(`${card.name} | removed from the hub (its folders on disk were not touched) | by: me`);
  return { removed: card.name, keptIn: dest };
}

// Clears the board: every project goes to removed/ (restorable one by one), and
// the main folder setting is emptied. No folder on disk is touched.
async function clearAll() {
  const projects = listProjects();
  for (const p of projects) await removeProject(p.id);
  setSetting('default_folder', '');
  appendLog(`settings | cleared the board: ${projects.length} project${projects.length === 1 ? '' : 's'} removed and the main folder unset | by: me`);
  return { removed: projects.length };
}

function listRemoved() {
  if (!fs.existsSync(P.removed)) return [];
  return fs.readdirSync(P.removed, { withFileTypes: true })
    .filter(d => d.isDirectory() && /^[a-z0-9][a-z0-9-]*-\d{12}$/.test(d.name) && fs.existsSync(path.join(P.removed, d.name, 'card.md')))
    .map(d => {
      const m = parse(read(path.join(P.removed, d.name, 'card.md'))).meta;
      const t = d.name.slice(-12);
      return { key: d.name, name: m.name || d.name, removed: `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}T${t.slice(8, 10)}:${t.slice(10, 12)}:00Z` };
    })
    .sort((a, b) => b.removed.localeCompare(a.removed));
}

function restoreProject(key) {
  key = String(key || '');
  if (!/^[a-z0-9][a-z0-9-]*-\d{12}$/.test(key)) throw new Error('No such removed project');
  const src = path.join(P.removed, key);
  if (!fs.existsSync(path.join(src, 'card.md'))) throw new Error('No such removed project');
  const id = key.slice(0, -13);
  const name = parse(read(path.join(src, 'card.md'))).meta.name || id;
  if (fs.existsSync(path.join(P.projects, id + '.md'))) throw new Error(`A project with the id ${id} is on the board already. Rename or remove it first.`);
  if (listProjects().some(p => p.name.toLowerCase() === String(name).toLowerCase())) throw new Error(`A project called ${name} is on the board already.`);
  if (fs.existsSync(path.join(src, 'docs')) && fs.existsSync(path.join(P.docs, id))) throw new Error(`docs/${id} already exists, so the hub won't overwrite it.`);
  fs.mkdirSync(P.projects, { recursive: true });
  fs.renameSync(path.join(src, 'card.md'), path.join(P.projects, id + '.md'));
  if (fs.existsSync(path.join(src, 'docs'))) { fs.mkdirSync(P.docs, { recursive: true }); fs.renameSync(path.join(src, 'docs'), path.join(P.docs, id)); }
  if (fs.existsSync(path.join(src, 'workers')) && !fs.existsSync(path.join(P.workers, id))) { fs.mkdirSync(P.workers, { recursive: true }); fs.renameSync(path.join(src, 'workers'), path.join(P.workers, id)); }
  try { fs.rmdirSync(src); } catch (e) { /* something else was left there; keep it */ }
  saveOrder([...loadOrder().filter(x => x !== id), id]);
  appendLog(`${name} | restored to the hub | by: me`);
  return { restored: name };
}

// Agents can name a project by its id or its display name.
function getProject(ref) {
  const all = listProjects();
  const r = oneLine(ref).toLowerCase();
  const p = all.find(x => x.id === r || x.name.toLowerCase() === r);
  if (!p) throw new Error(`No project called "${ref}". Known projects: ${all.map(x => x.name).join(', ') || 'none'}`);
  return p;
}

function updateProject(id, fields, by = 'me') {
  const file = cardFile(id);
  let text = read(file);
  const changes = [];
  const before = loadCard(file);
  let orch = before.orchestrator;
  if (fields.orchestrator !== undefined) {
    orch = oneLine(fields.orchestrator);
    requireModel(orch);
    text = setMeta(text, 'orchestrator', orch);
    changes.push('orchestrator set to ' + orch);
  }
  if (fields.reasoning !== undefined) {
    const r = oneLine(fields.reasoning).toLowerCase();
    requireReasoning(r, orch);
    text = setMeta(text, 'reasoning', r);
    changes.push('reasoning set to ' + r);
  } else if (fields.orchestrator !== undefined) {
    const [t, c] = reconcileReasoning(text, before.reasoning, orch);
    text = t; if (c) changes.push(c);
  }
  if (fields.folder !== undefined) {
    const f = cleanFolder(fields.folder);
    text = f ? setMeta(text, 'folder', f) : removeMeta(text, 'folder');
    changes.push(f ? 'folder set to ' + f : 'folder reset to the default');
  }
  if (fields.folders !== undefined) {
    const raw = Array.isArray(fields.folders) ? fields.folders : String(fields.folders).split(/[,\n]/);
    const list = [...new Set(raw.map(cleanFolder).filter(Boolean))];
    text = setMetaList(text, 'folders', list);
    changes.push('sub-folders: ' + (list.join(', ') || 'none'));
  }
  if (fields.status !== undefined) {
    const s = oneLine(fields.status).toLowerCase();
    if (!STATUSES.includes(s)) throw new Error('Status must be working, idle or blocked');
    text = setMeta(text, 'status', s);
    changes.push('status: ' + s);
    if (s === 'blocked' && before.status !== 'blocked') fields._alertBlocked = true;
  }
  if (fields.handsOff !== undefined) {
    text = setMeta(text, 'hands_off', fields.handsOff ? 'yes' : 'no');
    changes.push(fields.handsOff ? 'orchestrator is hands-off (delegates to workers)' : 'orchestrator may edit files itself');
  }
  if (fields.summary !== undefined) {
    const s = oneLine(fields.summary);
    if (!s) throw new Error('The summary cannot be empty');
    text = setSection(text, 'Main prompt', s);
    changes.push('main prompt summary updated');
  }
  if (fields.workingOn !== undefined) {
    const w = oneLine(fields.workingOn);
    text = setSection(text, 'Working on', w);
    changes.push('working on: ' + w);
  }
  if (!changes.length) throw new Error('Nothing to change');
  write(file, text);
  const card = loadCard(file);
  appendLog(`${card.name} | ${changes.join('; ')} | by: ${by}`);
  if (fields._alertBlocked) notifyLater(`${card.name} is blocked`, card.workingOn || 'Open the hub to see why.', { urgent: true, tags: 'warning' });
  return card;
}

function slugify(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 56) || 'project';
}

// Add a new project: a card in projects/ and a starter main prompt in docs/<id>/.
function createProject(fields) {
  const name = oneLine(fields.name);
  if (!name) throw new Error('Enter a project name');
  if (name.length > 80) throw new Error('Keep the name under 80 characters');
  if (listProjects().some(p => p.name.toLowerCase() === name.toLowerCase())) throw new Error('A project with that name already exists');
  const orchestrator = oneLine(fields.orchestrator);
  if (!orchestrator) throw new Error('Choose an orchestrator');
  requireModel(orchestrator);
  let reasoning = fields.reasoning ? oneLine(fields.reasoning).toLowerCase() : defaultLevelFor(orchestrator);
  if (reasoning) requireReasoning(reasoning, orchestrator);
  const summary = oneLine(fields.summary);

  const base = slugify(name);
  let id = base, n = 2;
  while (fs.existsSync(path.join(P.projects, id + '.md'))) id = `${base}-${n++}`;

  write(path.join(P.projects, id + '.md'),
    `---\nname: ${name}\norchestrator: ${orchestrator}\n${reasoning ? `reasoning: ${reasoning}\n` : ''}status: idle\nfolders:\nprompt_doc: main-prompt.md\n---\n\n` +
    `## Main prompt\n${summary}\n\n## Working on\nNot started.\n\n## Handoffs\n\n## Agents\n`);
  const prompt = path.join(P.docs, id, 'main-prompt.md');
  if (!fs.existsSync(prompt)) {
    write(prompt, `# Main prompt: ${name}\n\n## Goal\n${summary}\n\n## Scope\n- \n\n## Constraints\n- \n\n## Done when\n- \n`);
  }
  const order = listProjects().map(p => p.id).filter(x => x !== id);
  saveOrder([...order, id]);
  appendLog(`${name} | project created, orchestrator ${orchestrator} | by: me`);
  if (fields.folder) updateProject(id, { folder: fields.folder }, 'me');
  return loadCard(path.join(P.projects, id + '.md'));
}

function allMarkdown() {
  const out = [];
  const skip = new Set(['node_modules', 'server', 'hub']);
  const walk = dir => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.') || skip.has(e.name)) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith('.md')) out.push(p);
    }
  };
  walk(ROOT);
  return out;
}

// Rename a project and update every mention of the old name in the harness docs.
// The activity log is left alone because it is history; a log line records the rename.
function renameProject(id, newName) {
  newName = oneLine(newName);
  if (!newName) throw new Error('Enter a name');
  if (newName.length > 80) throw new Error('Keep the name under 80 characters');
  const file = cardFile(id);
  const old = loadCard(file).name;
  if (old === newName) return { card: loadCard(file), filesChanged: [] };
  if (listProjects().some(p => p.id !== id && p.name.toLowerCase() === newName.toLowerCase())) {
    throw new Error('Another project already has that name');
  }
  const re = new RegExp('(?<![\\w])' + escapeRe(old) + '(?![\\w])', 'g');
  const changed = [];
  for (const f of allMarkdown()) {
    if (f === P.log) continue;
    const t = read(f);
    const n = t.replace(re, () => newName);
    if (n !== t) { write(f, n); changed.push(path.relative(ROOT, f)); }
  }
  write(file, setMeta(read(file), 'name', newName));
  appendLog(`${newName} | renamed from "${old}", ${changed.length} file(s) updated | by: me`);
  return { card: loadCard(file), filesChanged: changed };
}

// ---------- project documents ----------

function docsDir(id) { cardFile(id); return path.join(P.docs, id); }

function docPath(id, name) {
  name = String(name || '');
  if (!DOC_RE.test(name) || name.includes('..')) {
    throw new Error('Document names end in .md or .txt and use letters, numbers, spaces, dots, dashes or underscores');
  }
  return path.join(docsDir(id), name);
}

function filePath(id, name) {
  name = String(name || '');
  if (!FILE_RE.test(name) || name.includes('..')) throw new Error('No such file');
  return path.join(docsDir(id), name);
}

function isText(name) { return DOC_RE.test(name); }

// ---------- linked documents ----------
// A linked document stays where it is on your computer; the hub keeps only its
// path (in docs/<project>/.links.json) and reads the original fresh every time.
// The hub never writes to, moves or deletes a linked original.
const LINK_TEXT = /\.(md|markdown|txt|text|log|json|csv|tsv|ini|cfg|yaml|yml|xml|py|js|ts|cpp|c|h|hpp|cs|usf|ush|lua)$/i;
const MAX_LINK_TEXT = 5 * 1024 * 1024;

function linksFile(id) { return path.join(docsDir(id), '.links.json'); }
function loadLinks(id) {
  try { const l = JSON.parse(fs.readFileSync(linksFile(id), 'utf8')); return Array.isArray(l) ? l.filter(x => x && x.name && x.path) : []; }
  catch (e) { return []; }
}
function saveLinks(id, list) { write(linksFile(id), JSON.stringify(list, null, 2) + '\n'); }
function findLink(id, name) { return loadLinks(id).find(l => l.name === name) || null; }

function safeDocName(name) {
  return path.basename(String(name || '')).replace(/[^A-Za-z0-9 _.,()'-]/g, '_').replace(/^[^A-Za-z0-9]+/, '');
}

function cleanFilePath(v) {
  const f = oneLine(v).replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
  if (!f) throw new Error('Paste the full path of the file, for example D:\\Docs\\Notes.md');
  if (!path.isAbsolute(f)) throw new Error('Use the full path, starting with the drive, like D:\\Docs\\Notes.md');
  if (/[\u0000-\u001f<>|?*]/.test(f.replace(/^[A-Za-z]:/, ''))) throw new Error('That path has characters file paths cannot use');
  let st;
  try { st = fs.statSync(f); } catch (e) { throw new Error(`${f} was not found on this computer`); }
  if (!st.isFile()) throw new Error(`${f} is a folder. Link a file.`);
  return f;
}

function addLink(id, filePathIn, by = 'me') {
  const card = loadCard(cardFile(id));
  const full = cleanFilePath(filePathIn);
  const name = safeDocName(full);
  if (!FILE_RE.test(name)) throw new Error('That file name is not supported. Rename the file and try again.');
  const links = loadLinks(id);
  if (links.some(l => path.resolve(l.path).toLowerCase() === path.resolve(full).toLowerCase())) throw new Error(`${name} is already linked`);
  if (links.some(l => l.name === name) || fs.existsSync(path.join(docsDir(id), name))) {
    throw new Error(`${card.name} already has a document called ${name}. Rename or remove it first.`);
  }
  links.push({ name, path: full, added: new Date().toISOString() });
  saveLinks(id, links);
  appendLog(`${card.name} | linked ${name} from ${full} | by: ${by}`);
  return { name, path: full };
}

function removeLink(id, name) {
  const card = loadCard(cardFile(id));
  const links = loadLinks(id);
  const l = links.find(x => x.name === name);
  if (!l) throw new Error(`${name} is not a linked document`);
  saveLinks(id, links.filter(x => x !== l));
  appendLog(`${card.name} | unlinked ${name} (the original at ${l.path} is untouched) | by: me`);
  return { unlinked: name };
}

// Swaps an attached copy for a link to the original. The copy isn't deleted:
// it moves to removed/attachments/, in case you want it back.
function convertToLink(id, name, originalPath) {
  const card = loadCard(cardFile(id));
  const copy = filePath(id, name);
  if (!fs.existsSync(copy)) throw new Error(`${name} isn't an attached copy in ${card.name}`);
  const full = cleanFilePath(originalPath);
  const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
  const keep = path.join(P.removed, 'attachments', `${id}-${stamp}`);
  fs.mkdirSync(keep, { recursive: true });
  fs.renameSync(copy, path.join(keep, name));
  const links = loadLinks(id).filter(l => l.name !== name);
  links.push({ name, path: full, added: new Date().toISOString() });
  saveLinks(id, links);
  appendLog(`${card.name} | ${name} now links to ${full} instead of a copy (the copy is kept in ${keep}) | by: me`);
  return { name, path: full, copyKeptIn: keep };
}

// A link and an attached copy with the same name: the link wins, and the old
// copy moves to removed/attachments/ (nothing is deleted).
function settleShadowedCopies(id) {
  const links = loadLinks(id);
  for (const l of links) {
    let copy;
    try { copy = filePath(id, l.name); } catch (e) { continue; }
    if (!fs.existsSync(copy) || !exists(l.path) || path.resolve(copy).toLowerCase() === path.resolve(l.path).toLowerCase()) continue;
    try {
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
      const keep = path.join(P.removed, 'attachments', `${id}-${stamp}`);
      fs.mkdirSync(keep, { recursive: true });
      fs.renameSync(copy, path.join(keep, l.name));
      appendLog(`${loadCard(cardFile(id)).name} | ${l.name} now links to ${l.path}; the old copy is kept in ${keep} | by: hub`);
    } catch (e) { /* leave it; the link still wins */ }
  }
}

// Everything in the project's docs folder (documents and attached copies), plus linked documents.
function listDocs(id) {
  settleShadowedCopies(id);
  const d = docsDir(id);
  const own = fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true })
    .filter(e => e.isFile() && FILE_RE.test(e.name) && !e.name.endsWith('.tmp'))
    .map(e => e.name) : [];
  const linkedNames = loadLinks(id).map(l => l.name);
  return [...own.filter(n => !linkedNames.includes(n)), ...linkedNames].sort((a, b) => (isText(b) - isText(a)) || a.localeCompare(b));
}

// The same list with what each one is: a document, an attached copy, or a link (and where to).
function listDocsDetailed(id) {
  const links = loadLinks(id);
  return listDocs(id).map(name => {
    const l = links.find(x => x.name === name);
    if (l) return { name, kind: 'linked', path: l.path, found: exists(l.path), text: LINK_TEXT.test(name) };
    return { name, kind: isText(name) ? 'document' : 'attachment', path: path.join(docsDir(id), name), found: true, text: isText(name) };
  });
}

function readDoc(id, name) {
  const l = findLink(id, String(name));
  if (l) {
    if (!exists(l.path)) throw new Error(`${name} is linked to ${l.path}, which isn't there any more. Ask the user to fix the link in the hub.`);
    if (!LINK_TEXT.test(name)) throw new Error(`${name} is linked to ${l.path}. It isn't a text file, so read it with your own tools if you can open that file type.`);
    if (fs.statSync(l.path).size > MAX_LINK_TEXT) throw new Error(`${name} is over 5 MB. Read ${l.path} with your own tools instead.`);
    return read(l.path);
  }
  if (FILE_RE.test(String(name)) && !isText(String(name))) {
    throw new Error(`${name} is an attachment, not a text document. It's at ${path.join(docsDir(id), String(name))}, so read it with your own tools if you can open that file type.`);
  }
  const f = docPath(id, name);
  if (!fs.existsSync(f)) throw new Error(`No document called ${name}`);
  return read(f);
}

function readFileBytes(id, name) {
  const l = findLink(id, String(name));
  if (l) {
    if (!exists(l.path)) throw new Error(`${l.path} isn't there any more`);
    return fs.readFileSync(l.path);
  }
  const f = filePath(id, name);
  if (!fs.existsSync(f)) throw new Error('No such file');
  return fs.readFileSync(f);
}

// Save an uploaded file into the project's docs folder without overwriting
// anything: a name that is taken becomes "name (2).ext".
function attachFile(id, name, bytes) {
  name = path.basename(String(name || '')).replace(/[^A-Za-z0-9 _.,()'-]/g, '_').replace(/^[^A-Za-z0-9]+/, '');
  if (!FILE_RE.test(name)) throw new Error('That file name is not supported. Rename the file and try again.');
  if (!bytes || !bytes.length) throw new Error('That file is empty');
  if (bytes.length > MAX_ATTACH_BYTES) throw new Error('Files can be up to 50 MB');
  const dot = name.lastIndexOf('.');
  const stem = name.slice(0, dot), ext = name.slice(dot);
  let final = name, n = 2;
  while (fs.existsSync(path.join(docsDir(id), final)) || findLink(id, final)) final = `${stem} (${n++})${ext}`;
  const f = filePath(id, final);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, bytes);
  appendLog(`${loadCard(cardFile(id)).name} | attached ${final} | by: me`);
  return final;
}

function saveDoc(id, name, content, by = 'me') {
  const l = findLink(id, String(name));
  if (l) throw new Error(`${name} is linked to ${l.path}. The hub doesn't change linked files; edit the original.`);
  const f = docPath(id, name);
  const isNew = !fs.existsSync(f);
  write(f, String(content == null ? '' : content));
  if (isNew) appendLog(`${loadCard(cardFile(id)).name} | created document ${name} | by: ${by}`);
}

// ---------- requests ----------

const REQ_FIELDS = ['id', 'project', 'project_name', 'from', 'wants', 'role', 'why', 'cost', 'needed_by', 'urgent',
  'decision', 'decided_by', 'reason', 'created', 'decided'];

function newRequestId() {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `r-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${Math.random().toString(36).slice(2, 6)}`;
}

function writeRequest(r) {
  const lines = REQ_FIELDS.filter(k => r[k] !== undefined && r[k] !== '').map(k => `${k}: ${oneLine(r[k])}`);
  write(path.join(P.requests, r.id + '.md'), `---\n${lines.join('\n')}\n---\n`);
}

function getRequest(id) {
  id = oneLine(id);
  if (!/^r-[0-9a-z-]+$/.test(id)) throw new Error('No such request');
  const f = path.join(P.requests, id + '.md');
  if (!fs.existsSync(f)) throw new Error('No such request');
  return parse(read(f)).meta;
}

function listRequests() {
  if (!fs.existsSync(P.requests)) return [];
  return fs.readdirSync(P.requests).filter(f => f.endsWith('.md'))
    .map(f => parse(read(path.join(P.requests, f))).meta)
    .sort((a, b) => String(b.created).localeCompare(String(a.created)));
}

function logRequest(r) {
  appendLog(`${r.project_name} | request ${r.id} | from: ${r.from} | wants: ${r.wants} | why: ${r.why} | cost: ${r.cost} | urgent: ${r.urgent} | decision: ${r.decision} | decided_by: ${r.decided_by || 'waiting on me'}`);
}

function addAssistant(id, model) {
  const file = cardFile(id);
  const text = read(file);
  const lines = (parse(text).sections['agents'] || []).slice();
  lines.push(`- ${model} (assistant)`);
  write(file, setSection(text, 'Agents', lines.join('\n')));
}

// An approved request becomes a real worker on the project, and the orchestrator is told.
function giveWorker(r) {
  try {
    const p = getProject(r.project);
    let name = oneLine(r.role) || `${r.wants} worker`;
    const taken = new Set(listWorkers(p.id, p).map(w => w.name.toLowerCase()));
    const base = name; let n = 2;
    while (taken.has(name.toLowerCase())) name = `${base} ${n++}`;
    const w = createWorker(p.id, { name, model: r.wants, role: r.why }, r.decided_by === 'me' ? 'me' : 'front desk');
    sendHandoff({ from: 'you', to: p.id, message: `Approved: your new worker "${w.name}" (${w.model}) is ready. Give it tasks with assign_task.` }, 'hub');
  } catch (e) {
    addAssistant(r.project, r.wants);
    appendLog(`${r.project_name} | couldn't add a worker for the approved request: ${oneLine(e.message).slice(0, 120)} | by: hub`);
  }
}

// The rules file is enforced here, so an agent cannot talk its way past it.
function submitRequest(a) {
  const card = getProject(a.project);
  const wants = oneLine(a.wants);
  if (!wants) throw new Error('Say which model or assistant you want in "wants"');
  if (modelcheck.access(wants) === 'unavailable') throw new Error(`${wants} isn't on the user's plan. Pick another model from list_models.`);
  const why = oneLine(a.why);
  if (!why) throw new Error('Say why in "why"');
  const cost = oneLine(a.cost || 'low').toLowerCase();
  if (!COSTS.includes(cost)) throw new Error('cost must be low, medium or high');
  const u = oneLine(a.urgent).toLowerCase();
  const urgent = a.urgent === true || u === 'yes' || u === 'true';

  const rules = loadRules();
  const reasons = [];
  if (urgent) reasons.push('marked urgent, so it goes straight to you');
  if (!rules.auto_approve_models.includes(wants)) reasons.push('model is not on the auto-approve list');
  if (COSTS.indexOf(cost) > COSTS.indexOf(rules.max_auto_cost)) reasons.push(`cost ${cost} is above the ${rules.max_auto_cost} limit`);
  const assistants = listWorkers(card.id, card).length;
  if (assistants >= rules.max_assistants_per_project) reasons.push(`project already has ${assistants} worker(s), the most allowed`);
  const auto = reasons.length === 0;

  const r = {
    id: newRequestId(), project: card.id, project_name: card.name,
    from: oneLine(a.from) || card.orchestrator, wants, role: oneLine(a.role).slice(0, 60).replace(/[\/~]/g, ' '), why, cost,
    needed_by: oneLine(a.needed_by), urgent: urgent ? 'yes' : 'no',
    decision: auto ? 'approved' : 'pending', decided_by: auto ? 'front desk' : '',
    reason: auto ? 'within the rules file' : reasons.join('; '),
    created: new Date().toISOString(),
  };
  if (auto) r.decided = r.created;
  writeRequest(r);
  logRequest(r);
  if (auto) giveWorker(r);
  if (!auto) notifyLater(`${urgent ? 'Urgent: ' : ''}${card.name} needs your OK`, `${r.from} wants ${wants}. Why: ${why}. Cost: ${cost}.`, { urgent, tags: 'raising_hand' });
  return r;
}

function decideRequest(id, decision) {
  if (!['approved', 'denied'].includes(decision)) throw new Error('Decision must be approved or denied');
  const r = getRequest(id);
  if (r.decision !== 'pending') throw new Error('That request was already decided');
  r.decision = decision;
  r.decided_by = 'me';
  r.decided = new Date().toISOString();
  writeRequest(r);
  logRequest(r);
  if (decision === 'approved') giveWorker(r);
  return r;
}

// ---------- agent check-ins ----------

// Record that an agent just used the hub for this project.
function touchCheckIn(id, model) {
  try {
    const file = cardFile(id);
    let text = setMeta(read(file), 'last_check_in', new Date().toISOString());
    if (model) text = setMeta(text, 'running_model', model);
    write(file, text);
  } catch (e) { /* a check-in is never worth failing a tool call over */ }
}

// ---------- activity log, for the hub page ----------

function readLog(n) {
  if (!fs.existsSync(P.log)) return [];
  return read(P.log).split('\n')
    .filter(l => /^\d{4}-\d\d-\d\d \d\d:\d\d \|/.test(l))
    .slice(-n).reverse()
    .map(l => {
      const parts = l.split(' | ');
      const by = parts.find(x => /^(by|decided_by): /.test(x)) || '';
      const rest = parts.slice(2).filter(x => x !== by);
      return { time: parts[0], subject: parts[1] || '', text: rest.join(', '), by: by.replace(/^(by|decided_by): /, '') };
    });
}

// ---------- setup: models that will actually start ----------

// The models I first wrote into models.md used guessed ids. When a detected
// tool offers the same family, setup swaps them for the detected model.
const GUESSED = ['Fable 5.2', 'Claude Opus 5.5', 'Claude Sonnet 5.5', 'Codex GPT 6.2 Astra', 'Gemini, top tier'];

function modelPlan() {
  const models = loadModels().list;
  const detected = models.filter(m => m.group !== 'Your models (models.md)' && m.group !== 'Reported by agents' && modelcheck.access(m.name) !== 'unavailable');
  const pick = prefs => {
    for (const n of prefs) if (detected.some(m => m.name === n)) return n;
    return detected[0] ? detected[0].name : '';
  };
  const needsSwap = name => !name || !models.some(m => m.name === name) || modelcheck.access(name) === 'unavailable' || (GUESSED.includes(name) && detected.length > 0);
  const plan = { frontDesk: null, projects: [] };
  const fd = getFrontDesk();
  if (needsSwap(fd.model)) {
    const to = pick(['Claude Opus', 'Claude Fable', 'Claude Sonnet']);
    if (to && to !== fd.model) plan.frontDesk = { from: fd.model, to };
  }
  for (const p of listProjects()) {
    if (!needsSwap(p.orchestrator)) continue;
    const fam = /gemini/i.test(p.orchestrator) ? ['Gemini Pro', 'Gemini Auto'] : /codex|gpt/i.test(p.orchestrator) ? [] : ['Claude Fable', 'Claude Opus', 'Claude Sonnet'];
    let to = pick(fam);
    if (/codex|gpt/i.test(p.orchestrator)) to = (detected.find(m => /^Codex /.test(m.name)) || {}).name || pick(['Claude Fable']);
    if (to && to !== p.orchestrator) plan.projects.push({ id: p.id, name: p.name, from: p.orchestrator, to });
  }
  return plan;
}

function applyModelPlan() {
  const plan = modelPlan();
  if (plan.frontDesk) setFrontDesk({ model: plan.frontDesk.to });
  for (const c of plan.projects) updateProject(c.id, { orchestrator: c.to }, 'setup');
  return plan;
}

// ---------- folder overlaps ----------

function folderKey(p) {
  let k = path.resolve(p).replace(/[\\/]+$/, '');
  if (process.platform === 'win32') k = k.toLowerCase();
  return k;
}

// Two projects overlap when one owns the same sub-folder as the other, or one inside it.
function findOverlaps(projects) {
  const claims = [];
  projects.forEach(p => {
    if (!p.folder) return;
    p.folderPaths.forEach(f => claims.push({ id: p.id, name: p.name, path: f.path, key: folderKey(f.full) }));
  });
  const out = {};
  const add = (a, b) => { (out[a.id] = out[a.id] || []).push({ folder: a.path, project: b.name, theirFolder: b.path }); };
  for (let i = 0; i < claims.length; i++) {
    for (let j = i + 1; j < claims.length; j++) {
      const a = claims[i], b = claims[j];
      if (a.id === b.id) continue;
      if (a.key === b.key || a.key.startsWith(b.key + path.sep) || b.key.startsWith(a.key + path.sep)) { add(a, b); add(b, a); }
    }
  }
  return out;
}

// ---------- folder tree, for the board layout ----------

// Builds the board as a tree of folders, keeping the board's order.
// - Every folder that projects work in is a node. Its projects sit in it side by
//   side (projects in one node share that exact folder).
// - Folders inside it hang below it as child nodes.
// - A folder with no projects of its own appears only where two or more branches
//   meet below it (and never a bare drive, or the hub's own folder), so the tree
//   stays short. The default folder is always shown when projects live under it.
// Node types: { type: 'folder', path, isDefault, ids, children } and
// { type: 'tile', id } for a project with no folder.
function folderLayout(projects) {
  const win = process.platform === 'win32';
  const split = f => path.resolve(f).replace(/[\\/]+$/, '').split(/[\\/]+/);
  const cmpOf = raw => (win ? raw.map(x => x.toLowerCase()) : raw);
  const display = raw => {
    let f = raw.join(path.sep) || path.sep;
    if (/^[A-Za-z]:$/.test(f)) f += path.sep;
    return f;
  };
  const defaultFolder = getSettings().defaultFolder;
  const defaultKey = defaultFolder ? cmpOf(split(defaultFolder)).join('/') : '';
  const hubKey = cmpOf(split(ROOT)).join('/');
  const order = new Map(projects.map((p, i) => [p.id, i]));

  const root = { raw: [], key: '', children: new Map(), ids: [] };
  const loose = [];
  for (const p of projects) {
    if (!p.folder) { loose.push(p.id); continue; }
    const raw = split(p.folder);
    const cmp = cmpOf(raw);
    let node = root;
    for (let i = 0; i < raw.length; i++) {
      if (!node.children.has(cmp[i])) node.children.set(cmp[i], { raw: raw.slice(0, i + 1), key: cmp.slice(0, i + 1).join('/'), children: new Map(), ids: [] });
      node = node.children.get(cmp[i]);
    }
    node.ids.push(p.id);
  }

  const first = n => (n.type === 'tile' ? order.get(n.id) : Math.min(...n.ids.map(id => order.get(id)), ...n.children.map(first)));
  const collect = t => {
    const kids = [...t.children.values()].flatMap(collect).sort((a, b) => first(a) - first(b));
    const depth = t.raw.filter(Boolean).length;
    const keep = t.ids.length > 0
      || (t.key === defaultKey && kids.length > 0)
      || (kids.length >= 2 && depth >= 2 && t.key !== hubKey);
    if (!keep) return kids;
    return [{
      type: 'folder',
      path: display(t.raw),
      isDefault: t.key === defaultKey,
      ids: t.ids.slice().sort((a, b) => order.get(a) - order.get(b)),
      children: kids,
    }];
  };
  const nodes = [...collect(root), ...loose.map(id => ({ type: 'tile', id }))];
  return nodes.sort((a, b) => first(a) - first(b));
}

// ---------- start commands ----------

function psQuote(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }

// Windows PowerShell 5.1 (powershell.exe, which the hub launches) hands a text
// argument to a program like codex or claude without escaping the double quotes
// inside it, so the program sees the text cut into pieces at each quote. Escaping
// them the way Windows programs read their arguments keeps the prompt whole:
// backslashes before a quote are doubled, each quote becomes \", and backslashes
// at the very end are doubled because PowerShell adds the closing quote after them.
function nativeArg(s) {
  return String(s)
    .replace(/(\\*)"/g, (m, bs) => bs + bs + '\\"')
    .replace(/(\\+)$/, '$1$1');
}

function starterPrompt(p) {
  return `You are the orchestrator for the "${p.name}" project in my Harness hub. ` +
    `Start by calling the harness tool check_in for "${p.name}" with your exact model id, then read_main_prompt and read_inbox. ` +
    (p.handsOff
      ? 'You manage this project and do not edit files yourself; your file-editing tools are switched off. ' +
        'Plan the work, split it into tasks, and hand each task to one of your workers with assign_task (list_workers shows them, with their roles and folders). ' +
        'Their reports arrive in read_inbox: check the work, then send the next task or a fix. ' +
        'If no worker fits a task, ask me for one with submit_request, giving the role. For quick read-only lookups you may use your built-in helper agents. '
      : 'Only change files inside the folders listed on the card. You can also hand tasks to your workers with assign_task (see list_workers). ') +
    'Keep the card\'s status and "working on" line current with update_card. ' +
    'When another project needs to know something, tell it with send_handoff. ' +
    'If you need another model, ask with submit_request instead of starting one yourself, and record important decisions with log. ' +
    'I may send you messages through your inbox, so check read_inbox whenever you finish a step. ' +
    handoffLine(p.id, `"${p.name}"`);
}

function frontDeskPrompt() {
  return 'You are the front desk of my Harness hub, and the folder you are in is the hub itself. ' +
    'Start by calling the harness tool check_in with project "front desk" and your exact model id, then list_projects, list_requests and read_inbox for "front desk". ' +
    'Your job: keep track of every project, answer my questions about them, pass my instructions to the right orchestrator with send_handoff (from "front desk"), and tell me which requests need my decision. ' +
    'You cannot approve requests or change project settings; I do that in the hub. Do not edit project or hub files yourself: orchestrators do the work. ' +
    'Check read_inbox for "front desk" whenever you finish a step, because orchestrators and I send you messages there. ' +
    handoffLine('front-desk', '"front desk"');
}

// Every chat keeps one handoff: what the next chat needs to pick up where this one stopped.
function handoffLine(key, ref) {
  return (readHandoffDoc(key) ? `The last chat left a handoff: call read_handoff for ${ref} before anything else and carry on from it. ` : '') +
    `Keep your handoff current with write_handoff for ${ref} when you finish a piece of work or I ask, because I may reset this chat.`;
}

// Adds what you typed in the hub to an agent's usual starting instructions.
function withYourPrompt(base, extra) {
  extra = String(extra || '').replace(/\r\n/g, '\n').trim();
  if (!extra) return base;
  if (extra.length > 4000) throw new Error('Keep the prompt under 4,000 characters');
  return `${base}\n\nAfter that, here is what I want from you now:\n${extra}`;
}

// A PowerShell command that opens the project's folder and starts its orchestrator.
function launchFor(p, extra) {
  return buildLaunch({ model: p.orchestrator, reasoning: p.reasoning, folder: p.folder, folderFound: p.folderFound, prompt: withYourPrompt(starterPrompt(p), extra),
    transform: p.handsOff ? handsOffLine : null });
}

function workerLaunch(w, extra) {
  const p = getProject(w.projectId);
  return buildLaunch({ model: w.model, reasoning: w.reasoning, folder: w.folder, folderFound: w.folderFound, prompt: withYourPrompt(workerPrompt(p, w), extra) });
}

function frontDeskLaunch(extra) {
  const d = getFrontDesk();
  return buildLaunch({ model: d.model, reasoning: d.reasoning, folder: ROOT, folderFound: true, prompt: withYourPrompt(frontDeskPrompt(), extra) });
}

function buildLaunch(o) {
  const prompt = o.prompt;
  const warnings = [];
  if (!o.folder) warnings.push('Set a default folder at the top, or give this project its own folder.');
  else if (!o.folderFound) warnings.push(`${o.folder} was not found on this computer.`);
  const m = modelInfo(o.model);
  if (!m) { warnings.push(o.model ? `${o.model} is not an available model.` : 'Choose a model first.'); return { command: '', prompt, includesPrompt: false, warnings }; }
  if (!m.launch) { warnings.push(`Add a launch line for ${m.name} in models.md to get a start command.`); return { command: '', prompt, includesPrompt: false, warnings }; }
  if (/YOUR-MODEL-ID/.test(m.launch)) warnings.push(`Replace YOUR-MODEL-ID in models.md with the real model id for ${m.name}.`);
  const levels = levelsFor(m.name);
  const reasoning = levels.includes(o.reasoning) ? o.reasoning : defaultLevelFor(m.name);
  let line = o.transform ? o.transform(m.launch) : m.launch;
  if (!line) { warnings.push('That chat can\'t be reopened.'); return { command: '', prompt, includesPrompt: false, warnings }; }
  const includesPrompt = line.includes('{prompt}');
  let command = line;
  // "auto" (or no level) leaves the reasoning flag out, so the tool uses its own default.
  if (!reasoning || reasoning === 'auto') command = command.replace(/\s+(?:-{1,2}[\w-]+\s+)?[^\s]*\{reasoning\}[^\s]*/g, '');
  else command = command.replace(/\{reasoning\}/g, reasoning);
  command = command.replace(/\{prompt\}/g, () => psQuote(nativeArg(prompt)));
  if (o.folder) command = `Set-Location -LiteralPath ${psQuote(o.folder)}; ${command}`;
  return { command, prompt, includesPrompt, warnings };
}

// ---------- handoffs: messages between projects ----------

function handoffFile(id) {
  if (!/^h-[0-9a-z-]+$/.test(String(id))) throw new Error('No such handoff');
  return path.join(P.handoffs, id + '.md');
}

function readHandoff(file) {
  const text = read(file);
  const m = parse(text).meta;
  const body = text.replace(/^---\n[\s\S]*?\n---\n?/, '').trim();
  return { id: m.id, from: m.from, fromName: m.from_name, to: m.to, toName: m.to_name, status: m.status || 'unread', created: m.created, by: m.by, message: body };
}

function listHandoffs() {
  if (!fs.existsSync(P.handoffs)) return [];
  return fs.readdirSync(P.handoffs).filter(f => /^h-[0-9a-z-]+\.md$/.test(f))
    .map(f => { try { return readHandoff(path.join(P.handoffs, f)); } catch (e) { return null; } })
    .filter(Boolean)
    .sort((a, b) => String(b.created).localeCompare(String(a.created)));
}

// Who can send or receive a message: any project, the front desk, or you.
function party(ref, allowYou) {
  const r = oneLine(ref).toLowerCase();
  if (allowYou && (r === 'you' || r === 'me')) return { id: 'you', name: 'You' };
  if (r === 'front desk' || r === 'front-desk' || r === 'frontdesk' || r === 'dot') return { id: 'front-desk', name: isDotDesk() ? 'Dot (front desk)' : 'Front desk' };
  if (isWorkerRef(ref)) { const w = findWorker(ref); return { id: w.key, name: `${w.projectName} / ${w.name}` }; }
  const p = getProject(ref);
  return { id: p.id, name: p.name };
}

function sendHandoff(fields, by) {
  const from = party(fields.from, true);
  const to = party(fields.to, false);
  if (from.id === to.id) throw new Error('A handoff goes to someone else');
  const message = String(fields.message || '').replace(/\r\n/g, '\n').trim();
  if (!message) throw new Error('Write a message');
  if (message.length > 4000) throw new Error('Keep the message under 4,000 characters');
  const id = 'h-' + newRequestId().slice(2);
  const created = new Date().toISOString();
  write(handoffFile(id),
    `---\nid: ${id}\nfrom: ${from.id}\nfrom_name: ${from.name}\nto: ${to.id}\nto_name: ${to.name}\nstatus: unread\ncreated: ${created}\nby: ${oneLine(by)}\n---\n\n${message}\n`);
  appendLog(`${to.name} | ${from.id === 'you' ? 'message' : 'handoff'} from ${from.name}: ${oneLine(message).slice(0, 140)} | by: ${by}`);
  if (to.id === 'front-desk' && from.id === 'you') touchFrontDesk('last_prompted');
  return { id, from: from.name, to: to.name, created };
}

// Unread handoffs for a project. Reading them marks them read unless peek is set.
function readInbox(projectRef, peek) {
  const p = party(projectRef, false);
  const unread = listHandoffs().filter(h => h.to === p.id && h.status === 'unread').reverse();
  if (!peek) {
    for (const h of unread) {
      const f = handoffFile(h.id);
      write(f, setMeta(setMeta(read(f), 'status', 'read'), 'read_at', new Date().toISOString()));
    }
  }
  return unread.map(h => ({ id: h.id, from: h.fromName, sent: h.created, message: h.message }));
}

function markHandoff(id, status) {
  if (!['read', 'unread'].includes(status)) throw new Error('Status must be read or unread');
  const f = handoffFile(id);
  if (!fs.existsSync(f)) throw new Error('No such handoff');
  write(f, setMeta(read(f), 'status', status));
}

// ---------- uncommitted changes (git) ----------

// Filled in the background by the web server, because asking git takes a moment.
const gitCache = new Map();

function git(args) {
  return new Promise(resolve => {
    execFile('git', args, { timeout: 8000, maxBuffer: 8 * 1024 * 1024, windowsHide: true }, (err, stdout) => resolve(err ? null : stdout));
  });
}

async function gitStatus(p) {
  if (!p.folder || !p.folderFound) return null;
  const paths = p.folderPaths.filter(f => f.found).map(f => f.full);
  const scope = ['--', ...(paths.length ? paths : ['.'])];
  const top = await git(['-C', p.folder, 'rev-parse', '--show-toplevel']);
  if (top === null) return { repo: false };
  const root = top.trim();
  const stdout = await git(['-C', p.folder, 'status', '--porcelain=v1', '-z', '--untracked-files=normal', ...scope]);
  if (stdout === null) return { repo: false };
  const parts = stdout.split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const code = parts[i].slice(0, 2);
    files.push({ code: code.trim() || '?', path: parts[i].slice(3) });
    if (code[0] === 'R' || code[0] === 'C') i++; // renames list the old path too
  }
  // The files it changed most recently: uncommitted ones by their modified time,
  // then the files in its last few commits.
  const recent = [];
  for (const f of files.slice(0, 40)) {
    if (f.code === 'D') continue;
    try { recent.push({ path: f.path, t: fs.statSync(path.join(root, f.path)).mtimeMs, uncommitted: true }); } catch (e) { /* gone */ }
  }
  const log = await git(['-C', p.folder, 'log', '-n', '6', '--name-only', '--format=%x1e%ct', ...scope]);
  if (log) {
    for (const block of log.split('\x1e').filter(b => b.trim())) {
      const [ct, ...names] = block.trim().split('\n').map(x => x.trim()).filter(Boolean);
      names.forEach(n => recent.push({ path: n, t: Number(ct) * 1000, uncommitted: false }));
    }
  }
  const seen = new Set();
  const latest = recent.sort((a, b) => b.t - a.t).filter(r => !seen.has(r.path) && seen.add(r.path)).slice(0, 8);
  return { repo: true, changed: files.length, files: files.slice(0, 15), recent: latest };
}

async function refreshGit() {
  const projects = listProjects();
  for (const p of projects) {
    const g = await gitStatus(p);
    if (g) gitCache.set(p.id, g); else gitCache.delete(p.id);
  }
  for (const id of [...gitCache.keys()]) if (!projects.some(p => p.id === id)) gitCache.delete(id);
}

// ---------- one-click start ----------

// Opens a new PowerShell window in the project's folder and starts its orchestrator.
// The command is built here from models.md, the detected tools and the card, never
// taken from the page.
function openWindow(L, folder, extra, env) {
  if (!L.command) throw new Error(L.warnings[0] || 'There is no start command for this model');
  const stop = L.warnings.find(w => /YOUR-MODEL-ID|not found|Set a default folder|Choose a model/.test(w));
  if (stop) throw new Error(stop);
  if (extra && String(extra).trim() && !L.includesPrompt) {
    throw new Error('This model\'s tool can\'t take a starting prompt. Start it, then paste your prompt, or send it to the inbox.');
  }
  if (process.platform !== 'win32' && !process.env.HARNESS_LAUNCH_DRYRUN) {
    throw new Error('One-click start opens PowerShell, so it only works on Windows. Copy the command instead.');
  }
  const encoded = Buffer.from(L.command, 'utf16le').toString('base64');
  const args = ['-NoExit', '-EncodedCommand', encoded];
  if (process.env.HARNESS_LAUNCH_DRYRUN) {
    // Tests: a stand-in process plays the window, so Reset has something to close.
    const fake = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 36e5)'], { detached: true, stdio: 'ignore' });
    fake.unref();
    return { dryRun: true, args, command: L.command, pid: fake.pid };
  }
  // Start-Process gives the window a real console. A window opened straight from
  // Node with no console input closed at once, taking the chat with it.
  const where = folder ? ` -WorkingDirectory ${psQuote(folder)}` : '';
  const ps = `$p = Start-Process -FilePath powershell.exe -ArgumentList '-NoExit','-EncodedCommand','${encoded}'${where} -PassThru; $p.Id`;
  let pid = 0;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true, encoding: 'utf8', timeout: 30000, env: env || process.env });
    pid = Number(String(out).trim().split(/\s+/).pop()) || 0;
  } catch (e) {
    throw new Error('The hub couldn\'t open a PowerShell window. Copy the start command from Options instead.');
  }
  return { started: true, pid };
}

// ---------- one chat per agent ----------

// ---------- subscription or API key, per agent ----------

// Where each agent's choice is saved: its card, its worker file, or front-desk.md.
function agentBilling(key) {
  try {
    let meta;
    if (key === 'front-desk') meta = fs.existsSync(P.frontDesk) ? parse(read(P.frontDesk)).meta : {};
    else if (String(key).includes(WORKER_SEP)) { const w = getWorkerByKey(key); meta = parse(read(workerFile(w.projectId, w.id))).meta; }
    else meta = parse(read(cardFile(key))).meta;
    return meta.billing === 'api' ? 'api' : 'subscription';
  } catch (e) { return 'subscription'; }
}

function setAgentBilling(key, billing) {
  if (!['api', 'subscription'].includes(billing)) throw new Error('Choose subscription or API key');
  let file, name;
  if (key === 'front-desk') { file = P.frontDesk; name = 'front desk'; }
  else if (String(key).includes(WORKER_SEP)) { const w = getWorkerByKey(key); file = workerFile(w.projectId, w.id); name = `${w.projectName} / ${w.name}`; }
  else { file = cardFile(key); name = loadCard(file).name; }
  write(file, setMeta(read(file), 'billing', billing));
  appendLog(`${name} | now uses ${billing === 'api' ? 'an API key (billed per use)' : 'your subscription'} | by: me`);
  return { billing };
}

// The process environment (and, for Codex, extra arguments) for an agent.
function agentRuntime(key, tool) {
  const billing = agentBilling(key);
  const r = keys.forAgent(tool, billing);
  if (r.missingKey) {
    const p = keys.PROVIDERS[keys.TOOL_PROVIDER[tool]];
    throw new Error(`This agent is set to use an API key, but no ${p ? p.label : tool} key is saved. Add one in Settings → API keys, or switch the agent to Subscription.`);
  }
  return r;
}

// Adds an agent's API-key arguments to its launch line (Codex only).
function withRuntimeArgs(line, args) {
  if (!args || !args.length) return line;
  return line.replace(/^\s*codex\b/i, 'codex ' + args.join(' '));
}

// key: a project id, or 'front-desk'.
function chatTarget(key) {
  if (key === 'front-desk') {
    const d = getFrontDesk();
    return { key, name: 'Front desk', logName: 'front desk', model: d.model, folder: ROOT,
      opts: extra => ({ model: d.model, reasoning: d.reasoning, folder: ROOT, folderFound: true, prompt: withYourPrompt(frontDeskPrompt(), extra) }) };
  }
  if (String(key).includes(WORKER_SEP)) {
    const w = getWorkerByKey(key);
    const p = getProject(w.projectId);
    return { key, name: w.name, logName: `${p.name} / ${w.name}`, model: w.model, folder: w.folder, worker: true,
      opts: extra => ({ model: w.model, reasoning: w.reasoning, folder: w.folder, folderFound: w.folderFound, prompt: withYourPrompt(workerPrompt(p, w), extra) }) };
  }
  const p = listProjects().find(x => x.id === key);
  if (!p) throw new Error('Unknown project');
  return { key, name: p.name, logName: p.name, model: p.orchestrator, folder: p.folder, handsOff: p.handsOff,
    opts: extra => ({ model: p.orchestrator, reasoning: p.reasoning, folder: p.folder, folderFound: p.folderFound, prompt: withYourPrompt(starterPrompt(p), extra),
      base: p.handsOff ? handsOffLine : null }) };
}

// The computer restarted since the window opened, so its process id means nothing now.
function chatRunning(rec) {
  if (!rec || !rec.pid) return false;
  if (Date.parse(rec.started) < Date.now() - os.uptime() * 1000) return false;
  return sessions.alive(rec.pid);
}

// mode 'new' starts a fresh chat; 'resume' reopens the last one.
function startChat(key, mode, extra) {
  if (key === 'front-desk' && isDotDesk()) throw new Error('Your front desk is Dot, which runs in ChatGPT and checks the hub on its own. Message it with Send to its inbox, or switch the front desk back to a model in its Options.');
  const t = chatTarget(key);
  const old = sessions.get(key);
  if (old && old.busy) throw new Error(`${t.name} is busy: ${old.busy.toLowerCase()}. Try again in a moment.`);
  if (chatRunning(old)) throw new Error(`${t.name} is already running in its window. Send your prompt to its inbox, or use Reset for a fresh chat.`);
  if (chat.isRunning(key)) throw new Error(`${t.name} is answering in the hub's chat box. Wait for it to finish, or press Stop there first.`);
  const m = modelInfo(t.model);
  const tool = sessions.toolOf(m && m.launch);
  const o = t.opts(mode === 'resume' ? '' : extra);
  const rt = agentRuntime(key, tool);
  if (rt.args.length) { const b0 = o.base || (x => x); o.base = line => withRuntimeArgs(b0(line), rt.args); }
  let id = '';
  if (mode === 'resume') {
    if (!old || !old.id) throw new Error(old && old.tool === 'gemini' ? 'Gemini chats can\'t be reopened from the hub.' : 'There is no earlier chat to continue.');
    o.prompt = '';
    const base = o.base || (x => x);
    o.transform = line => sessions.resumeLine(base(line), sessions.toolOf(line), old.id);
    id = old.id;
  } else {
    const base = o.base || (x => x);
    o.transform = line => { const r = sessions.newChatLine(base(line), sessions.toolOf(line)); id = r.id; return r.launch; };
  }
  const L = buildLaunch(o);
  const r = openWindow(L, t.folder, mode === 'resume' ? '' : extra, rt.env);
  sessions.set(key, {
    tool, id, file: mode === 'resume' ? old.file || '' : '', pid: r.pid || 0, folder: t.folder, model: t.model,
    started: new Date().toISOString(), busy: '', error: '',
  });
  if (key === 'front-desk') touchFrontDesk('last_prompted');
  const said = String(extra || '').trim();
  appendLog(`${t.logName} | ${mode === 'resume' ? 'reopened its last chat' : `started ${t.model} in a new chat`}${said && mode !== 'resume' ? ' with your prompt: ' + oneLine(said).slice(0, 120) : ''} | by: me`);
  return r;
}

// Reopens the same conversation with the agent's current model and reasoning,
// so a new reasoning level takes effect without losing the chat.
async function reopenChat(key) {
  const t = chatTarget(key);
  const rec = sessions.get(key);
  if (!rec || !rec.id) throw new Error(`${t.name} has no chat to reopen. Press Start for a new one.`);
  if (!['claude', 'codex'].includes(rec.tool)) throw new Error('Only Claude Code and Codex chats can be reopened. Use Reset instead.');
  if (rec.busy) throw new Error(`${t.name} is busy: ${rec.busy.toLowerCase()}.`);
  if (chatRunning(rec)) await sessions.kill(rec.pid);
  return startChat(key, 'resume');
}

// Closes the chat's window and starts a fresh chat. With handoff, the old chat
// first writes what the new one needs to know; that runs in the background
// because it takes a minute, and the page shows its progress.
async function resetChat(key, o = {}) {
  const t = chatTarget(key);
  const rec = sessions.get(key);
  if (rec && rec.busy) throw new Error(`${t.name} is busy: ${rec.busy.toLowerCase()}.`);
  if (chat.isRunning(key)) throw new Error(`${t.name} is answering in the hub's chat box. Wait for it to finish, or press Stop there first.`);
  if (!o.handoff) {
    if (rec) await sessions.kill(rec.pid);
    if (rec && chatRunning(rec)) throw new Error('The hub couldn\'t close that window. Close it yourself, then press Start.');
    if (rec) appendLog(`${t.logName} | reset its chat | by: me`);
    return startChat(key, 'new', o.prompt);
  }
  if (!rec) throw new Error('There is no earlier chat to write a handoff from. Press Start for a new one.');
  if (rec.tool === 'codex' && !rec.id) sessions.context(key);   // finds the Codex chat's id
  const fresh = sessions.get(key);
  if (!['claude', 'codex'].includes(fresh.tool)) throw new Error('Only Claude Code and Codex chats can write their own handoff. Ask this one to call write_handoff, then press Reset.');
  if (!fresh.id) throw new Error('The hub can\'t find that chat\'s transcript yet. Send it a message first, or use Reset.');
  sessions.patch(key, { busy: 'Writing the handoff', busySince: new Date().toISOString(), error: '' });
  (async () => {
    try {
      await sessions.kill(fresh.pid);
      const exe = discover.installed()[fresh.tool];
      const rt = agentRuntime(key, fresh.tool);
      const text = await sessions.writeHandoff(fresh, exe, rt);
      saveHandoffDoc(key, text, fresh.model, 'its last chat');
      appendLog(`${t.logName} | its chat wrote a handoff and closed | by: me`);
      if (!(sessions.get(key) || {}).busy) return;   // you pressed Stop waiting meanwhile
      sessions.patch(key, { busy: '', busySince: '' });
      startChat(key, 'new', o.prompt);
    } catch (e) {
      if (!(sessions.get(key) || {}).busy) return;
      sessions.patch(key, { busy: '', busySince: '', error: e.message });
      appendLog(`${t.logName} | handoff failed: ${oneLine(e.message).slice(0, 160)} | by: hub`);
    }
  })();
  return { busy: true };
}

function handoffPath(key) {
  if (key === 'front-desk') return P.deskHandoff;
  if (String(key).includes(WORKER_SEP)) { const w = getWorkerByKey(key); return path.join(workerDir(w.projectId), w.id + '.handoff.md'); }
  return docPath(key, 'handoff.md');
}

function readHandoffDoc(key) {
  try { const f = handoffPath(key); return fs.existsSync(f) ? read(f) : ''; } catch (e) { return ''; }
}

function saveHandoffDoc(key, text, model, who) {
  text = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!text) throw new Error('Write the handoff first');
  if (text.length > 20000) throw new Error('Keep the handoff under 20,000 characters');
  const when = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const doc = `# Handoff\n\n_Written by ${who}${model ? ` (${model})` : ''} on ${when}. The next chat reads this first._\n\n${text}\n`;
  archiveHandoff(key);
  if (key === 'front-desk' || String(key).includes(WORKER_SEP)) write(handoffPath(key), doc);
  else saveDoc(key, 'handoff.md', doc, who);
}

// ---------- earlier handoffs ----------

// Before a handoff is replaced, the old one is kept in handoff-history/<agent>/,
// named by when it was replaced. The newest 30 per agent are kept.
const HIST_RE = /^\d{4}-\d\d-\d\d-\d{6}\.md$/;
function historyDir(key) {
  if (String(key).includes(WORKER_SEP)) getWorkerByKey(key);
  else if (key !== 'front-desk') cardFile(key);
  return path.join(P.handoffHistory, key);
}

function archiveHandoff(key) {
  const old = readHandoffDoc(key);
  if (!old) return;
  const dir = historyDir(key);
  fs.mkdirSync(dir, { recursive: true });
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  const name = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.md`;
  write(path.join(dir, name), old);
  const all = fs.readdirSync(dir).filter(f => HIST_RE.test(f)).sort();
  all.slice(0, Math.max(0, all.length - 30)).forEach(f => { try { fs.unlinkSync(path.join(dir, f)); } catch (e) { /* fine */ } });
}

function listHandoffHistory(key) {
  try {
    return fs.readdirSync(historyDir(key)).filter(f => HIST_RE.test(f)).sort().reverse()
      .map(f => ({ name: f, at: new Date(+f.slice(0, 4), +f.slice(5, 7) - 1, +f.slice(8, 10), +f.slice(11, 13), +f.slice(13, 15), +f.slice(15, 17)).toISOString() }));
  } catch (e) { return []; }
}

function readOldHandoff(key, name) {
  if (!HIST_RE.test(String(name))) throw new Error('No such handoff');
  const f = path.join(historyDir(key), name);
  if (!fs.existsSync(f)) throw new Error('No such handoff');
  return read(f);
}

// ---------- pause, and nudging nearly full chats ----------

function inboxName(key) { return key === 'front-desk' ? 'front desk' : key; }

// Asks a running chat to stop cleanly. Gentler than Reset: it finishes its step first.
function pauseChat(key) {
  const t = chatTarget(key);
  const rec = sessions.get(key);
  if (!chatRunning(rec)) throw new Error(`${t.name} has no open chat to pause.`);
  sendHandoff({ from: 'you', to: inboxName(key), message:
    'Please pause. Finish the step you are on, then update your handoff with write_handoff' +
    (key === 'front-desk' ? '' : String(key).includes(WORKER_SEP) ? ', set yourself to idle with update_worker' : ', set your card to idle with update_card') +
    ', and stop. Wait for my next message before doing anything else.' }, 'me');
  sessions.patch(key, { pausedAt: new Date().toISOString() });
  return { ok: true };
}

const NUDGE_PCT = 85;
// Once per chat: when its context passes 85%, ask it to bring its handoff up to date.
function nudgeFullChats() {
  if (!getSettings().autoHandoff) return;
  for (const [key, rec] of sessions.all()) {
    if (!rec || rec.nudgedAt || rec.busy || !chatRunning(rec)) continue;
    const ctx = sessions.context(key);
    if (!ctx || ctx.pct < NUDGE_PCT) continue;
    let t; try { t = chatTarget(key); } catch (e) { continue; }
    sendHandoff({ from: 'you', to: inboxName(key), message:
      `Your context window is ${ctx.pct}% full, so this chat may be reset soon. ` +
      'Update your handoff with write_handoff now, so a fresh chat can carry on from here, then continue your work.' }, 'hub');
    sessions.patch(key, { nudgedAt: new Date().toISOString() });
    appendLog(`${t.logName} | context ${ctx.pct}% full, asked it to update its handoff | by: hub`);
  }
}

// ---------- daily summary ----------

function localDate(d = new Date()) {
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Written by the hub from the activity log and the cards, so it costs nothing
// and works even when no agent is running.
function buildSummary() {
  const projects = listProjects();
  const since = Date.now() - 24 * 3600 * 1000;
  const lines = fs.existsSync(P.log) ? read(P.log).split('\n').filter(l => /^\d{4}-\d\d-\d\d \d\d:\d\d \|/.test(l)) : [];
  const recent = lines.filter(l => {
    const [d, t] = l.slice(0, 16).split(' ');
    const [y, mo, da] = d.split('-').map(Number); const [h, mi] = t.split(':').map(Number);
    return new Date(y, mo - 1, da, h, mi).getTime() >= since;
  });
  const pending = listRequests().filter(r => r.decision === 'pending');
  const blocked = projects.filter(p => p.status === 'blocked');
  const out = [];
  if (pending.length || blocked.length) {
    out.push('Waiting on you:');
    pending.forEach(r => out.push(`- ${r.urgent === 'yes' ? 'URGENT: ' : ''}${r.project_name} wants ${r.wants}`));
    blocked.forEach(p => out.push(`- ${p.name} is blocked${p.workingOn ? ': ' + p.workingOn : ''}`));
  } else out.push('Nothing is waiting on you.');
  out.push('', 'Projects:');
  for (const p of projects) {
    const n = recent.filter(l => l.split(' | ')[1] === p.name).length;
    const g = gitCache.get(p.id);
    const files = g && g.recent ? g.recent.filter(r => r.t >= since).length : 0;
    out.push(`- ${p.name} (${p.status}): ${(p.workingOn || 'no current task').replace(/[.\s]+$/, '')}` +
      `${n ? `. ${n} update${n === 1 ? '' : 's'} today` : '. Quiet today'}${files ? `, ${files} file${files === 1 ? '' : 's'} changed` : ''}.`);
  }
  const notable = recent.filter(l => !/\| by: hub$/.test(l)).slice(-8);
  if (notable.length) {
    out.push('', 'Latest activity:');
    notable.forEach(l => {
      const parts = l.split(' | ');
      let what = parts.slice(2).filter(x => !/^(by|decided_by): /.test(x)).join(', ');
      if (what.length > 110) what = what.slice(0, 107).replace(/\s+\S*$/, '') + '...';
      out.push(`- ${parts[0].slice(11)} ${parts[1]}: ${what}`);
    });
  }
  return out.join('\n');
}

async function sendSummary(manual) {
  const text = buildSummary();
  const today = localDate();
  write(P.summary, `# Daily summary, ${today}\n\n${text}\n`);
  setSetting('summary_last', today);
  const sent = await notify(`Harness summary for ${today}`, text, { tags: 'clipboard' });
  appendLog(`summary | daily summary written${sent ? ' and sent to your phone' : ''} | by: ${manual ? 'me' : 'hub'}`);
  return { text, sent };
}

function checkDailySummary() {
  const s = getSettings();
  if (!s.summaryTime || !s.notifyUrl || s.summaryLast === localDate()) return;
  const [h, m] = s.summaryTime.split(':').map(Number);
  const now = new Date();
  if (now.getHours() * 60 + now.getMinutes() >= h * 60 + m) sendSummary(false).catch(() => {});
}

// A handoff that's being written runs inside the hub. If the hub was closed
// meanwhile, or it takes far too long, the "busy" mark would never clear: these
// clear it, so the chat can be used again.
const BUSY_LIMIT_MS = 7 * 60 * 1000;
function clearBusy(key, why) {
  const rec = sessions.get(key);
  if (!rec || !rec.busy) return { ok: true };
  sessions.patch(key, { busy: '', busySince: '', error: why || '' });
  let name = key; try { name = chatTarget(key).logName; } catch (e) { /* removed */ }
  appendLog(`${name} | stopped waiting for: ${rec.busy.toLowerCase()} | by: ${why ? 'hub' : 'me'}`);
  return { ok: true };
}
function clearStaleBusy(onStart) {
  for (const [key, rec] of sessions.all()) {
    if (!rec || !rec.busy) continue;
    const since = Date.parse(rec.busySince || rec.started || '') || 0;
    if (onStart) clearBusy(key, `The hub restarted while it was ${rec.busy.toLowerCase()}, so that didn't finish. Try again.`);
    else if (Date.now() - since > BUSY_LIMIT_MS) clearBusy(key, `${rec.busy} took too long and was stopped. Try again, or use Reset.`);
  }
}

// For the page: is the chat running, how full is it, what can you do with it.
function chatInfo(key, model) {
  const rec = sessions.get(key);
  const m = modelInfo(model);
  const handoffText = readHandoffDoc(key);
  let handoffAt = '';
  if (handoffText) { try { handoffAt = fs.statSync(handoffPath(key)).mtime.toISOString(); } catch (e) { /* gone */ } }
  if (!rec) return { exists: false, tool: sessions.toolOf(m && m.launch), handoff: handoffText, handoffAt, history: listHandoffHistory(key) };
  const running = chatRunning(rec);
  const ctx = sessions.context(key);
  const fresh = sessions.get(key);
  const pickable = ['claude', 'codex'].includes(fresh.tool) && (!!fresh.id || fresh.tool === 'codex');
  return {
    exists: true, tool: fresh.tool, running, started: fresh.started, model: fresh.model,
    busy: fresh.busy || '', error: fresh.error || '', answering: chat.isRunning(key),
    context: ctx, canContinue: !running && !!fresh.id && ['claude', 'codex'].includes(fresh.tool), canHandoff: pickable,
    handoff: handoffText, handoffAt, history: listHandoffHistory(key),
    pausedAt: running ? fresh.pausedAt || '' : '', nudgedAt: running ? fresh.nudgedAt || '' : '',
  };
}

// ---------- the hub's chat box ----------
// Talks to the same saved chat as the window, one message at a time, without a
// window. See chat.js.

function chatSpec(key) {
  const t = chatTarget(key);
  const m = modelInfo(t.model);
  if (!m || !m.launch) throw new Error(t.model ? `${t.model} has no start line, so the chat box can't run it.` : 'Choose a model first.');
  const tool = sessions.toolOf(m.launch);
  if (!['codex', 'claude'].includes(tool)) throw new Error('The chat box works with Codex and Claude Code. Use Start for this model.');
  const model = (m.launch.match(/--model\s+([^\s{]+)/) || [])[1] || '';
  if (/YOUR-MODEL-ID/.test(model)) throw new Error(`Replace YOUR-MODEL-ID in models.md with the real model id for ${m.name}.`);
  const o = t.opts('');
  const levels = levelsFor(t.model);
  const reasoning = o.reasoning && o.reasoning !== 'auto' && levels.includes(o.reasoning) ? o.reasoning : '';
  if (!t.folder) throw new Error('Set a default folder at the top, or give this project its own folder.');
  // A hands-off orchestrator gets the same limits here as in its window.
  const extra = t.handsOff ? (tool === 'claude' ? ['--disallowedTools', 'Edit,Write,NotebookEdit'] : ['--sandbox', 'read-only']) : [];
  const rt = agentRuntime(key, tool);
  extra.push(...rt.args);
  return { t, tool, model, reasoning, folder: t.folder, starter: o.prompt, extra, env: rt.env, level: o.reasoning || '' };
}

// Everything the chat box shows: the saved conversation and the turn in progress.
function hubChatState(key) {
  const t = chatTarget(key);
  let rec = sessions.get(key);
  if (rec && rec.tool === 'codex' && !rec.id) { sessions.context(key); rec = sessions.get(key); }
  let tool = rec ? rec.tool : '';
  if (!tool) { const m = modelInfo(t.model); tool = sessions.toolOf(m && m.launch); }
  let reasoning = '';
  try { reasoning = t.opts('').reasoning || ''; } catch (e) { /* fine */ }
  const dot = key === 'front-desk' && isDotDesk();
  return {
    name: dot ? 'Dot (front desk)' : t.name, model: dot ? 'Dot in ChatGPT' : t.model, tool, reasoning, handsOff: !!t.handsOff,
    billing: agentBilling(key), keyForTool: keys.hasKeyFor(tool),
    dot,
    window: !dot && chatRunning(rec),
    hasChat: !!(rec && rec.id),
    supported: dot || ['codex', 'claude'].includes(tool),
    messages: dot ? [] : chat.history(rec),
    handoffs: timelineHandoffs(key),
    live: chat.snapshot(key),
  };
}

// Messages to and from this agent (from Dot, other projects, its workers and
// you), for the chat box's timeline.
function timelineHandoffs(key) {
  return listHandoffs().filter(h => h.to === key || h.from === key).slice(0, 150).reverse().map(h => ({
    type: 'handoff', dir: h.to === key ? 'in' : 'out', from: h.fromName || h.from, to: h.toName || h.to,
    text: h.message, at: h.created, read: h.status !== 'unread',
  }));
}

// Changes when anything the chat box shows changes: the transcript grows, or a
// message arrives or is read. The page's live stream checks it every second or two.
function chatSignature(key) {
  let size = 0;
  try {
    if (!(key === 'front-desk' && isDotDesk())) {
      const f = chat.transcriptFile(sessions.get(key));
      if (f) size = fs.statSync(f).size;
    }
  } catch (e) { /* not there yet */ }
  const hs = listHandoffs().filter(h => h.to === key || h.from === key);
  return `${size}|${hs.length}|${hs.length ? hs[0].created : ''}|${hs.filter(h => h.status === 'unread').length}|${chatRunning(sessions.get(key)) ? 1 : 0}`;
}

function hubChatSend(key, text) {
  text = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!text) throw new Error('Write a message first');
  if (text.length > 20000) throw new Error('Keep a message under 20,000 characters');
  // Dot, or a chat open in its window: the message goes to its inbox, and it
  // reads it after the step it's on.
  const dotDesk = key === 'front-desk' && isDotDesk();
  if (dotDesk || chatRunning(sessions.get(key))) {
    if (text.length > 4000) throw new Error('Messages to an inbox are limited to 4,000 characters');
    sendHandoff({ from: 'you', to: key === 'front-desk' ? 'front desk' : key, message: text }, 'me');
    return { queued: true, to: dotDesk ? 'Dot' : 'window' };
  }
  const spec = chatSpec(key);
  const rec = sessions.get(key);
  if (rec && rec.busy) throw new Error(`${spec.t.name} is busy: ${rec.busy.toLowerCase()}. Try again in a moment.`);
  if (rec && chatRunning(rec)) throw new Error('This chat is open in its PowerShell window. Type there, or press "Chat here instead" to close the window and carry on here.');
  if (rec && rec.tool === 'codex' && !rec.id) sessions.context(key);
  const fresh = sessions.get(key);
  const resume = !!(fresh && fresh.id && fresh.tool === spec.tool);
  const body = resume ? text : `${spec.starter}\n\nAfter that, here is what I want from you now:\n${text}`;
  chat.send(key, {
    tool: spec.tool, exe: discover.installed()[spec.tool], id: resume ? fresh.id : '',
    folder: spec.folder, model: spec.model, reasoning: spec.reasoning, extra: spec.extra, env: spec.env, text: body, shown: text,
    onThread: id => {
      const cur = sessions.get(key);
      if (cur && cur.id === id) return;
      sessions.set(key, { tool: spec.tool, id, file: '', pid: 0, folder: spec.folder, model: spec.t.model, started: new Date().toISOString(), busy: '', error: '' });
      appendLog(`${spec.t.logName} | started ${spec.t.model} in a new chat in the hub's chat box | by: me`);
    },
  });
  if (key === 'front-desk') touchFrontDesk('last_prompted');
  return { started: true, fresh: !resume };
}

function hubChatStop(key) { return chat.stop(key); }

// The chat box's model and reasoning dropdowns: saved on the agent, so the next
// message (and the next window) uses them.
function setAgentSettings(key, fields) {
  if (fields.billing !== undefined) {
    setAgentBilling(key, fields.billing);
    if (fields.model === undefined && fields.reasoning === undefined) return { billing: fields.billing };
  }
  const f = {};
  if (fields.model !== undefined && fields.model !== '') f.model = fields.model;
  if (fields.reasoning !== undefined && fields.reasoning !== '') f.reasoning = fields.reasoning;
  if (!Object.keys(f).length) throw new Error('Nothing to change');
  if (key === 'front-desk') { setFrontDesk(f); return getFrontDesk(); }
  if (String(key).includes(WORKER_SEP)) return updateWorker(key, f, 'me');
  return updateProject(key, { ...(f.model ? { orchestrator: f.model } : {}), ...(f.reasoning ? { reasoning: f.reasoning } : {}) }, 'me');
}

// Closes the chat's PowerShell window so the conversation can carry on in the hub.
async function hubChatTakeover(key) {
  const t = chatTarget(key);
  const rec = sessions.get(key);
  if (!rec || !chatRunning(rec)) return { ok: true };
  await sessions.kill(rec.pid);
  if (chatRunning(rec)) throw new Error('The hub couldn\'t close that window. Close it yourself, then try again.');
  sessions.patch(key, { pid: 0 });
  appendLog(`${t.logName} | moved its chat from the window into the hub | by: me`);
  return { ok: true };
}

// extra: an optional prompt from you, added to the agent's starting instructions.
function launchProject(id, extra) { return startChat(id, 'new', extra); }
function launchFrontDesk(extra) { return startChat('front-desk', 'new', extra); }

// ---------- quiet projects ----------

// Projects marked working whose agent hasn't checked in for a day.
const quietAlerted = new Set();
function alertQuietProjects() {
  for (const p of listProjects()) {
    if (p.status !== 'working' || !p.lastCheckIn) continue;
    const key = p.id + '|' + p.lastCheckIn;
    if (Date.now() - Date.parse(p.lastCheckIn) > 24 * 3600 * 1000 && !quietAlerted.has(key)) {
      quietAlerted.add(key);
      notifyLater(`${p.name} has gone quiet`, `Marked working, but its agent hasn't checked in since ${p.lastCheckIn.slice(0, 16).replace('T', ' ')}.`, { tags: 'zzz' });
    }
  }
}

// ---------- everything the web page needs ----------

function state() {
  const projects = listProjects();
  const overlaps = findOverlaps(projects);
  const handoffs = listHandoffs();
  return {
    root: ROOT,
    settings: { ...getSettings(), defaultFolderFound: exists(getSettings().defaultFolder), shareUrls: shareUrls(), sharePort: SHARE_PORT },
    frontDesk: {
      ...getFrontDesk(),
      launch: frontDeskLaunch(),
      inbox: handoffs.filter(h => h.to === 'front-desk').slice(0, 10),
      unread: handoffs.filter(h => h.to === 'front-desk' && h.status === 'unread').length,
      chat: chatInfo('front-desk', getFrontDesk().model),
      billing: agentBilling('front-desk'),
      dotRules: dotRules(),
    },
    models: listModels(),
    apiKeys: keys.summary(),
    modelDetails: loadModels().list.map(m => ({ name: m.name, group: m.group, tool: sessions.toolOf(m.launch), reasoning: levelsFor(m.name), access: modelcheck.access(m.name) || '', accessNote: (modelcheck.results()[m.name] || {}).note || '' })),
    modelCheck: modelcheck.status(),
    tools: loadModels().tools,
    projects: projects.map(p => ({
      ...p,
      launch: launchFor(p),
      overlaps: overlaps[p.id] || [],
      inbox: handoffs.filter(h => h.to === p.id).slice(0, 10),
      unread: handoffs.filter(h => h.to === p.id && h.status === 'unread').length,
      git: gitCache.get(p.id) || null,
      chat: chatInfo(p.id, p.orchestrator),
      billing: agentBilling(p.id),
      workers: listWorkers(p.id, p).map(w => ({ ...w, billing: agentBilling(w.key), launch: workerLaunch(w), inbox: handoffs.filter(h => h.to === w.key).slice(0, 10),
        unread: handoffs.filter(h => h.to === w.key && h.status === 'unread').length, chat: chatInfo(w.key, w.model) })),
    })),
    layout: folderLayout(projects),
    requests: listRequests().slice(0, 30),
    removed: listRemoved(),
    activity: readLog(25),
  };
}

function publicChat(c) { return c && c.exists ? { exists: true, running: c.running, busy: c.busy, context: c.context } : { exists: false }; }

// What the read-only view gets: the board, without commands, paths, passcodes or
// alert settings.
function publicState() {
  const s = state();
  return {
    readOnly: true,
    settings: { defaultFolder: '' },
    frontDesk: { role: s.frontDesk.role, model: s.frontDesk.model, reasoning: s.frontDesk.reasoning, lastCheckIn: s.frontDesk.lastCheckIn, lastPrompted: 'x', unread: s.frontDesk.unread, inbox: [], chat: publicChat(s.frontDesk.chat) },
    models: [],
    modelDetails: s.modelDetails.map(m => ({ name: m.name, group: m.group, reasoning: m.reasoning })),
    tools: [],
    projects: s.projects.map(p => ({
      id: p.id, name: p.name, orchestrator: p.orchestrator, reasoning: p.reasoning, status: p.status,
      summary: p.summary, workingOn: p.workingOn, lastCheckIn: p.lastCheckIn, runningModel: p.runningModel,
      handoffs: p.handoffs, agents: p.agents, overlaps: [], folder: 'x', folderFound: true, folderPaths: [],
      launch: { command: '', prompt: '', warnings: [] }, inbox: [], unread: p.unread,
      git: p.git && p.git.repo ? { repo: true, changed: p.git.changed, files: [], recent: (p.git.recent || []).slice(0, 3).map(r => ({ path: path.basename(r.path), t: r.t, uncommitted: r.uncommitted })) } : null,
      chat: publicChat(p.chat),
      workers: (p.workers || []).map(w => ({ key: w.key, id: w.id, name: w.name, model: w.model, status: w.status, workingOn: w.workingOn, chat: publicChat(w.chat) })),
    })),
    layout: s.layout,
    requests: s.requests.filter(r => r.decision === 'pending').map(r => ({ decision: r.decision, project_name: r.project_name, from: r.from, wants: r.wants, urgent: r.urgent })),
    activity: s.activity,
  };
}

module.exports = {
  keys, agentBilling, setAgentBilling,
  addLink, removeLink, convertToLink, listDocsDetailed, loadLinks,
  ROOT, parse, setMeta, setSection, appendLog,
  listModels, modelInfo, levelsFor, loadRules, getFrontDesk, setFrontDesk, setFrontDeskModel,
  getSettings, setDefaultFolder, setSetupDone, modelPlan, applyModelPlan, getFrontDeskRaw: getFrontDesk, setNotifyUrl, flushAlerts, setSharing, newShareCode, SHARE_PORT, notify,
  sendHandoff, readInbox, listHandoffs, markHandoff, refreshGit, pauseChat, nudgeFullChats, readOldHandoff, buildSummary, sendSummary, checkDailySummary, setAutoHandoff, setSummaryTime, launchProject, launchFrontDesk, startChat, resetChat, readHandoffDoc, saveHandoffDoc, touchFrontDesk, alertQuietProjects, publicState,
  isDotDesk, setFrontDeskAgent, dotRules, listProjects, getProject, createProject, updateProject, renameProject, reorderProjects, removeProject, restoreProject, clearAll, listWorkers, createWorker, updateWorker, removeWorker, getWorkerByKey, findWorker, isWorkerRef, assignTask, reportDone, touchWorkerCheckIn, reopenChat, setAgentSettings, usableModels, checkModels,
  listDocs, readDoc, saveDoc, readFileBytes, attachFile, isText, MAX_ATTACH_BYTES,
  submitRequest, getRequest, listRequests, decideRequest,
  touchCheckIn, recordConnection, recordReportedModel, state,
  hubChatState, hubChatSend, hubChatStop, hubChatTakeover, chatSignature, clearBusy, clearStaleBusy, chatListen: chat.listen,
};
