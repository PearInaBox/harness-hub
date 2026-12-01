'use strict';
// One chat per agent. The hub remembers the window it opened for each project
// and for the front desk, so it can tell whether that chat is still running,
// close it (Reset), reopen it (Continue), have it write a handoff before it
// goes, and show how full its context window is.
//
// What it reads, and only this:
// - Claude Code: the transcript of the chat the hub started, found by the
//   session id the hub gave it (~/.claude/projects/<folder>/<id>.jsonl). Only
//   the token counts on the latest reply are used.
// - Codex: the session file Codex wrote for that chat (~/.codex/sessions/...),
//   matched by folder and start time. Only its token_count lines are used.
// Gemini CLI doesn't say how full its context is, so the hub shows nothing.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

let FILE = null;          // sessions.json in the hub folder, set by init()
let cache = null;
let cacheMtime = 0;

function init(root) { FILE = path.join(root, 'sessions.json'); cache = null; }

// The hub page and the agents' tool server both start chats, so re-read the
// file whenever the other one has changed it.
function load() {
  let m = 0;
  try { m = fs.statSync(FILE).mtimeMs; } catch (e) { /* not written yet */ }
  if (cache && m === cacheMtime) return cache;
  try { cache = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (e) { cache = {}; }
  cacheMtime = m;
  return cache;
}

function save() {
  const data = cache || {};
  const tmp = FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, FILE);
  try { cacheMtime = fs.statSync(FILE).mtimeMs; } catch (e) { /* fine */ }
}

function get(key) { return load()[key] || null; }
function set(key, rec) { cache = null; load()[key] = rec; save(); }
function all() { return Object.entries(load()); }
function remove(key) { cache = null; if (load()[key]) { delete load()[key]; save(); } }
function patch(key, fields) { cache = null; const r = get(key); if (!r) return; Object.assign(r, fields); save(); }

// Which tool a launch line runs.
function toolOf(launch) {
  const first = String(launch || '').trim().split(/\s+/)[0].toLowerCase();
  return ['claude', 'codex', 'gemini'].includes(first) ? first : '';
}

// Is the window still open? Its PowerShell process stays alive until you close it.
function alive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Closes the window and everything running in it.
function kill(pid) {
  return new Promise(resolve => {
    if (!alive(pid)) return resolve(false);
    // Waits (up to two seconds) until the process is really gone.
    const settle = () => { let n = 0; const t = setInterval(() => { if (!alive(pid) || ++n > 20) { clearInterval(t); resolve(true); } }, 100); };
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, settle);
    } else {
      try { process.kill(pid); } catch (e) { /* already gone */ }
      settle();
    }
  });
}

// ---------- launch lines for a new chat and for picking an old one back up ----------

// Gives a new Claude Code chat an id the hub chooses, so it can find its transcript.
function newChatLine(launch, tool) {
  if (tool !== 'claude') return { launch, id: '' };
  const id = crypto.randomUUID();
  return { launch: launch.replace(/^\s*claude\b/i, `claude --session-id ${id}`), id };
}

// Reopens an earlier chat with the same model settings, without a new prompt.
function resumeLine(launch, tool, id) {
  if (!id || !/^[0-9a-f-]{8,64}$/i.test(id)) return '';
  const noPrompt = launch.replace(/\s*\{prompt\}/g, '');
  if (tool === 'claude') return noPrompt.replace(/^\s*claude\b/i, `claude --resume ${id}`);
  if (tool === 'codex') return noPrompt.replace(/^\s*codex\b/i, `codex resume ${id}`);
  return '';
}

// ---------- finding a chat's transcript ----------

function claudeHome() { return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'); }
function codexHome() { return process.env.CODEX_HOME || path.join(os.homedir(), '.codex'); }

function claudeTranscript(id) {
  const dir = path.join(claudeHome(), 'projects');
  let subs = [];
  try { subs = fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()); } catch (e) { return ''; }
  for (const d of subs) {
    const f = path.join(dir, d.name, id + '.jsonl');
    if (fs.existsSync(f)) return f;
  }
  return '';
}

function firstLine(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.slice(0, n).toString('utf8').split('\n')[0];
  } catch (e) { return ''; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

const samePath = (a, b) => {
  const n = s => path.resolve(String(s || '')).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? n(a).toLowerCase() === n(b).toLowerCase() : n(a) === n(b);
};

// Codex names its own sessions, so the hub looks for the one that started in
// this folder just after it opened the window.
function codexSession(rec, taken) {
  const started = Date.parse(rec.started);
  const root = path.join(codexHome(), 'sessions');
  const found = [];
  for (let i = 0; i < 3; i++) {
    const d = new Date(started + i * 86400000);
    const dir = path.join(root, String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
    let files = [];
    try { files = fs.readdirSync(dir).filter(f => /^rollout-.*\.jsonl$/.test(f)); } catch (e) { continue; }
    for (const f of files) {
      const full = path.join(dir, f);
      if (taken.has(full)) continue;
      let meta;
      try { meta = JSON.parse(firstLine(full)); } catch (e) { continue; }
      const p = meta && (meta.payload || meta);
      if (!p || !p.id || !p.cwd || !samePath(p.cwd, rec.folder)) continue;
      const t = Date.parse(p.timestamp || meta.timestamp || '');
      if (!(t >= started - 30000)) continue;
      found.push({ file: full, id: String(p.id), t });
    }
  }
  found.sort((a, b) => a.t - b.t);
  return found[0] || null;
}

// The last part of a file, as lines, newest last.
function tailLines(file, bytes = 512 * 1024) {
  let fd;
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - bytes);
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    const lines = buf.toString('utf8').split('\n');
    if (start > 0) lines.shift();   // probably cut in half
    return lines.filter(Boolean);
  } catch (e) { return []; } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function claudeContext(file) {
  const lines = tailLines(file);
  for (let i = lines.length - 1; i >= 0; i--) {
    let o; try { o = JSON.parse(lines[i]); } catch (e) { continue; }
    if (o.isSidechain || o.type !== 'assistant' || !o.message || !o.message.usage) continue;
    const u = o.message.usage;
    const used = (u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.output_tokens || 0);
    const model = String(o.message.model || '');
    const limit = /1m/i.test(model) || used > 200000 ? 1000000 : 200000;
    return { used, limit, model, at: o.timestamp || '' };
  }
  return null;
}

function codexContext(file) {
  const lines = tailLines(file);
  for (let i = lines.length - 1; i >= 0; i--) {
    let o; try { o = JSON.parse(lines[i]); } catch (e) { continue; }
    const p = o.payload || o;
    if (!p || p.type !== 'token_count' || !p.info) continue;
    const last = p.info.last_token_usage || {};
    const used = last.total_tokens || ((last.input_tokens || 0) + (last.output_tokens || 0));
    const limit = p.info.model_context_window || 272000;
    if (!used) continue;
    return { used, limit, model: '', at: o.timestamp || '' };
  }
  return null;
}

// Finds the transcript for a chat (and, for Codex, its id), then reads how full it is.
const ctxCache = new Map();
function context(key) {
  const rec = get(key);
  if (!rec) return null;
  const hit = ctxCache.get(key);
  if (hit && hit.rec === rec && Date.now() - hit.at < 4000) return hit.value;
  let value = null;
  if (rec.tool === 'claude' && rec.id) {
    if (!rec.file || !fs.existsSync(rec.file)) { const f = claudeTranscript(rec.id); if (f) patch(key, { file: f }); }
    if (rec.file) value = claudeContext(rec.file);
  } else if (rec.tool === 'codex') {
    if (!rec.file) {
      const taken = new Set(Object.values(load()).map(r => r && r.file).filter(Boolean));
      const s = codexSession(rec, taken);
      if (s) patch(key, { file: s.file, id: s.id });
    }
    if (rec.file) value = codexContext(rec.file);
  }
  if (value) value.pct = Math.min(100, Math.round(value.used / value.limit * 100));
  ctxCache.set(key, { rec, at: Date.now(), value });
  return value;
}

// ---------- handoffs written by the chat itself ----------

const HANDOFF_ASK =
  'This chat is ending now and a fresh one will take over. Write the handoff the next chat will start from. ' +
  'Use these Markdown headings: Where things stand, What I was in the middle of, Next steps, Decisions and gotchas, Files I changed. ' +
  'Be specific: name files, commands and open questions. Keep it under 700 words. ' +
  'Reply with only the handoff: no tools, no preamble.';

// Picks the closed chat back up without a window, asks it for a handoff and
// returns its reply. The prompt goes in on stdin, so nothing typed by an agent
// or by you ends up on a command line.
function writeHandoff(rec, exe, rt) {
  return new Promise((resolve, reject) => {
    if (!rec.id) return reject(new Error('The hub could not find that chat\'s transcript, so it can\'t pick it up to write a handoff.'));
    let args;
    if (rec.tool === 'claude') args = ['-p', '--resume', rec.id, '--output-format', 'text'];
    else if (rec.tool === 'codex') args = ['exec', '--skip-git-repo-check', ...((rt && rt.args) || []), 'resume', rec.id, '-'];
    else return reject(new Error('Only Claude Code and Codex chats can write a handoff for you.'));
    if (!exe) return reject(new Error(`${rec.tool} isn't installed where the hub can find it.`));
    const shell = /\.(cmd|bat)$/i.test(exe);
    const child = spawn(shell ? `"${exe}"` : exe, args, { cwd: rec.folder || undefined, shell, windowsHide: true, env: (rt && rt.env) || process.env });
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('Writing the handoff took more than five minutes, so the hub stopped it.')); }, 5 * 60 * 1000);
    child.stdout.on('data', d => { out += d; if (out.length > 200000) child.kill(); });
    child.stderr.on('data', d => { err += d; if (err.length > 200000) err = err.slice(-20000); });
    child.on('error', e => { clearTimeout(timer); reject(e); });
    child.on('close', code => {
      clearTimeout(timer);
      const text = out.trim();
      if (code === 0 && text) return resolve(text);
      const why = err.trim().split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 300);
      reject(new Error(`The chat didn't write a handoff${why ? ': ' + why : '.'}`));
    });
    child.stdin.on('error', () => {});
    child.stdin.end(HANDOFF_ASK + '\n');
  });
}

module.exports = { init, get, set, patch, remove, all, toolOf, alive, kill, newChatLine, resumeLine, context, writeHandoff, HANDOFF_ASK };
