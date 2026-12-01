'use strict';
// The hub's own chat box. Talks to a project's Codex or Claude Code chat without
// a PowerShell window: each message runs the tool once in its non-interactive
// mode, picking the same saved chat back up, and the page watches the replies
// arrive. The transcript the tool saves is the history, so messages typed in a
// window and messages typed here end up in one conversation.

const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const live = new Map(); // key -> { child, running, events, listeners, seq }

function slot(key) {
  let s = live.get(key);
  if (!s) { s = { child: null, running: false, events: [], listeners: new Set(), seq: 0, startedAt: '' }; live.set(key, s); }
  return s;
}

function emit(key, ev) {
  const s = slot(key);
  ev.seq = ++s.seq;
  ev.at = ev.at || new Date().toISOString();
  s.events.push(ev);
  if (s.events.length > 500) s.events.shift();
  for (const l of s.listeners) { try { l(ev); } catch (e) { /* listener gone */ } }
}

function isRunning(key) { const s = live.get(key); return !!(s && s.running); }

// What the page needs to catch up: the live events of the turn in progress.
function snapshot(key) {
  const s = slot(key);
  return { running: s.running, startedAt: s.startedAt, seq: s.seq, events: s.running ? s.events.slice() : [] };
}

function listen(key, fn) {
  const s = slot(key);
  s.listeners.add(fn);
  return () => s.listeners.delete(fn);
}

// ---------- describing what the agent did ----------

function short(s, n = 90) {
  s = String(s || '').replace(/\s+/g, ' ').trim();
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
}

function commandText(c) {
  if (Array.isArray(c)) {
    // powershell.exe -Command "<the real command>"
    const i = c.findIndex(x => /^-c(ommand)?$/i.test(String(x)));
    return i >= 0 && c[i + 1] ? c[i + 1] : c.join(' ');
  }
  // "C:\...\powershell.exe" -Command 'the real command'
  const m = String(c || '').match(/^\s*"?[^"]*?(?:powershell|pwsh|cmd|bash)(?:\.exe)?"?\s+(?:-NoProfile\s+)?(?:-c(?:ommand)?|\/c)\s+([\s\S]*)$/i);
  if (m) return m[1].replace(/^(['"])([\s\S]*)\1$/, '$2');
  return String(c || '');
}

// Codex `exec --json` events, one per line.
function fromCodexEvent(e) {
  const out = [];
  const it = e.item || {};
  switch (e.type) {
    case 'thread.started': out.push({ type: 'thread', id: e.thread_id }); break;
    case 'turn.started': out.push({ type: 'working' }); break;
    case 'item.started':
      if (it.type === 'command_execution') out.push({ type: 'step', id: it.id, state: 'running', text: `Running ${short(commandText(it.command))}` });
      else if (it.type === 'mcp_tool_call') out.push({ type: 'step', id: it.id, state: 'running', text: `Using ${it.server || 'a tool'} › ${it.tool || ''}` });
      break;
    case 'item.updated':
      if (it.type === 'todo_list' && Array.isArray(it.items)) out.push({ type: 'plan', items: it.items.map(x => ({ text: x.text, done: !!x.completed })) });
      break;
    case 'item.completed':
      if (it.type === 'agent_message') out.push({ type: 'agent', text: it.text || '' });
      else if (it.type === 'command_execution') out.push({ type: 'step', id: it.id, state: it.exit_code === 0 || it.status === 'completed' ? 'done' : 'failed', text: `Ran ${short(commandText(it.command))}` });
      else if (it.type === 'mcp_tool_call') out.push({ type: 'step', id: it.id, state: it.status === 'failed' ? 'failed' : 'done', text: `Used ${it.server || 'a tool'} › ${it.tool || ''}` });
      else if (it.type === 'file_change') {
        const files = (it.changes || []).map(c => path.basename(String(c.path || '')));
        out.push({ type: 'step', id: it.id, state: it.status === 'failed' ? 'failed' : 'done', text: files.length ? `Changed ${files.slice(0, 4).join(', ')}${files.length > 4 ? ` and ${files.length - 4} more` : ''}` : 'Changed files' });
      } else if (it.type === 'web_search') out.push({ type: 'step', id: it.id, state: 'done', text: `Searched the web for ${short(it.query, 60)}` });
      else if (it.type === 'todo_list' && Array.isArray(it.items)) out.push({ type: 'plan', items: it.items.map(x => ({ text: x.text, done: !!x.completed })) });
      else if (it.type === 'error' && !/under-development features/i.test(it.message || '')) out.push({ type: 'note', text: it.message || 'Something went wrong' });
      break;
    case 'turn.completed': out.push({ type: 'done' }); break;
    case 'turn.failed': out.push({ type: 'error', text: (e.error && e.error.message) || 'The turn failed' }); break;
    case 'error': if (!/under-development features/i.test(e.message || '')) out.push({ type: 'error', text: e.message || 'Something went wrong' }); break;
  }
  return out;
}

// Claude Code `--output-format stream-json` events.
function fromClaudeEvent(e) {
  const out = [];
  if (e.type === 'system' && e.subtype === 'init' && e.session_id) out.push({ type: 'thread', id: e.session_id });
  else if (e.type === 'assistant' && e.message && Array.isArray(e.message.content)) {
    for (const c of e.message.content) {
      if (c.type === 'text' && c.text) out.push({ type: 'agent', text: c.text });
      else if (c.type === 'tool_use') out.push({ type: 'step', id: c.id, state: 'done', text: `Used ${c.name}${c.input && c.input.command ? ': ' + short(c.input.command, 70) : c.input && c.input.file_path ? ' on ' + path.basename(c.input.file_path) : ''}` });
    }
  } else if (e.type === 'result') {
    if (e.is_error) out.push({ type: 'error', text: short(e.result || e.subtype || 'The turn failed', 400) });
    else out.push({ type: 'done' });
  }
  return out;
}

// ---------- running one turn ----------

// npm installs a .cmd wrapper; running the JavaScript behind it directly avoids
// cmd.exe quoting rules and leaves no extra console window.
function resolveExe(exe) {
  if (/\.(cmd|ps1)$/i.test(exe)) {
    const dir = path.dirname(exe);
    for (const js of [
      path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'),
      path.join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'),
    ]) {
      const base = path.basename(exe).toLowerCase();
      if ((base.startsWith('codex') && js.includes('codex')) || (base.startsWith('claude') && js.includes('claude'))) {
        if (fs.existsSync(js)) return { cmd: process.execPath, pre: [js], shell: false };
      }
    }
    return { cmd: `"${exe}"`, pre: [], shell: true };
  }
  return { cmd: exe, pre: [], shell: false };
}

// o: { tool, exe, id, folder, model, reasoning, text, onThread(id) }
function send(key, o) {
  const s = slot(key);
  if (s.running) throw new Error('It\'s still working on your last message. Wait for it, or press Stop.');
  const text = String(o.text || '').replace(/\r\n/g, '\n').trim();
  if (!text) throw new Error('Write a message first');
  if (!o.exe) throw new Error(`${o.tool === 'claude' ? 'Claude Code' : 'Codex'} isn't installed where the hub can find it.`);

  let args, parse, newId = '';
  if (o.tool === 'codex') {
    args = ['exec', '--json', '--skip-git-repo-check'];
    if (o.model) args.push('--model', o.model);
    if (o.reasoning) args.push('-c', `model_reasoning_effort=${o.reasoning}`);
    if (o.extra) args.push(...o.extra);
    if (o.id) args.push('resume', o.id);
    args.push('-');
    parse = fromCodexEvent;
  } else if (o.tool === 'claude') {
    args = ['-p', '--output-format', 'stream-json', '--verbose'];
    if (o.model) args.push('--model', o.model);
    if (o.reasoning) args.push('--effort', o.reasoning);
    if (o.extra) args.push(...o.extra);
    if (o.id) args.push('--resume', o.id);
    else { newId = crypto.randomUUID(); args.push('--session-id', newId); }
    parse = fromClaudeEvent;
  } else {
    throw new Error('The chat box works with Codex and Claude Code chats. Use Start for this model.');
  }

  const run = resolveExe(o.exe);
  const child = spawn(run.cmd, [...run.pre, ...args], { cwd: o.folder || undefined, shell: run.shell, windowsHide: true, env: o.env || process.env });
  s.child = child; s.running = true; s.events = []; s.startedAt = new Date().toISOString();
  emit(key, { type: 'user', text: o.shown || text });
  emit(key, { type: 'working' });
  if (newId && o.onThread) o.onThread(newId);

  let buf = '', err = '', sawEnd = false;
  child.stdout.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let e; try { e = JSON.parse(line); } catch (x) { continue; }
      for (const ev of parse(e)) {
        if (ev.type === 'thread') { if (ev.id && o.onThread) o.onThread(ev.id); continue; }
        if (ev.type === 'done' || ev.type === 'error') sawEnd = true;
        emit(key, ev);
      }
    }
  });
  child.stderr.on('data', d => { err += d; if (err.length > 100000) err = err.slice(-20000); });
  child.on('error', e => { emit(key, { type: 'error', text: `Couldn't start it: ${e.message}` }); });
  child.on('close', (code, signal) => {
    s.running = false; s.child = null;
    if (s.stopped) { s.stopped = false; emit(key, { type: 'note', text: 'Stopped.' }); }
    else if (!sawEnd && code !== 0) {
      const why = err.split('\n').map(x => x.trim()).filter(x => x && !/under-development features|^warning:|Reading additional input|rmcp::transport|^\s*at |NativeCommandError|CategoryInfo|FullyQualifiedErrorId/i.test(x)).slice(-3).join(' ');
      emit(key, { type: 'error', text: short(why || `It stopped unexpectedly (exit code ${code}).`, 500) });
    }
    emit(key, { type: 'idle' });
  });
  child.stdin.on('error', () => {});
  child.stdin.end(text + '\n');
  return { started: true };
}

function stop(key) {
  const s = live.get(key);
  if (!s || !s.running || !s.child) return { stopped: false };
  s.stopped = true;
  const pid = s.child.pid;
  if (process.platform === 'win32') execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
  else { try { s.child.kill(); } catch (e) { /* gone */ } }
  return { stopped: true };
}

// ---------- history from the saved transcript ----------

function codexHome() { return process.env.CODEX_HOME || path.join(os.homedir(), '.codex'); }
function claudeHome() { return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'); }

// Finds a Codex transcript by its id, newest days first.
function findCodexFile(id) {
  if (!id) return '';
  const root = path.join(codexHome(), 'sessions');
  const walk = (dir, depth) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return ''; }
    ents.sort((a, b) => b.name.localeCompare(a.name));
    for (const d of ents) {
      const full = path.join(dir, d.name);
      if (depth < 3 && d.isDirectory()) { const f = walk(full, depth + 1); if (f) return f; }
      else if (depth === 3 && d.isFile() && d.name.includes(id) && d.name.endsWith('.jsonl')) return full;
    }
    return '';
  };
  return walk(root, 0);
}

function findClaudeFile(id) {
  const dir = path.join(claudeHome(), 'projects');
  let subs = [];
  try { subs = fs.readdirSync(dir, { withFileTypes: true }).filter(d => d.isDirectory()); } catch (e) { return ''; }
  for (const d of subs) { const f = path.join(dir, d.name, id + '.jsonl'); if (fs.existsSync(f)) return f; }
  return '';
}

function tailText(file, bytes = 4 * 1024 * 1024) {
  try {
    const size = fs.statSync(file).size;
    const start = Math.max(0, size - bytes);
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString('utf8').split('\n');
      if (start > 0) lines.shift();
      return lines;
    } finally { fs.closeSync(fd); }
  } catch (e) { return []; }
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content.map(c => (c && (c.text || c.content)) || '').filter(x => typeof x === 'string').join('\n');
}

function codexHistory(file) {
  const out = [];
  for (const line of tailText(file)) {
    let d; try { d = JSON.parse(line); } catch (e) { continue; }
    const p = d && d.payload;
    if (!p || p.type !== 'item_completed' || !p.item) continue;
    const it = p.item, at = d.timestamp || '';
    if (it.type === 'UserMessage') { const t = textOf(it.content); if (t.trim()) out.push({ type: 'user', text: t, at }); }
    else if (it.type === 'AgentMessage') { const t = textOf(it.content); if (t.trim()) out.push({ type: 'agent', text: t, at, phase: it.phase || '' }); }
    else if (it.type === 'CommandExecution') out.push({ type: 'step', state: it.exit_code && it.exit_code !== 0 ? 'failed' : 'done', text: `Ran ${short(commandText(it.command))}`, at });
    else if (it.type === 'McpToolCall') out.push({ type: 'step', state: it.status === 'failed' ? 'failed' : 'done', text: `Used ${it.server || 'a tool'} › ${it.tool || ''}`, at });
    else if (it.type === 'FileChange' || it.type === 'PatchApply') out.push({ type: 'step', state: 'done', text: 'Changed files', at });
    else if (it.type === 'WebSearch') out.push({ type: 'step', state: 'done', text: `Searched the web${it.query ? ' for ' + short(it.query, 60) : ''}`, at });
  }
  return out;
}

function claudeHistory(file) {
  const out = [];
  for (const line of tailText(file)) {
    let o; try { o = JSON.parse(line); } catch (e) { continue; }
    if (!o || o.isSidechain || !o.message) continue;
    const at = o.timestamp || '';
    if (o.type === 'user') {
      const c = o.message.content;
      if (typeof c === 'string') { if (c.trim() && !/^<(command|local-command|system)/.test(c)) out.push({ type: 'user', text: c, at }); }
      else if (Array.isArray(c)) { const t = c.filter(x => x.type === 'text').map(x => x.text).join('\n'); if (t.trim()) out.push({ type: 'user', text: t, at }); }
    } else if (o.type === 'assistant' && Array.isArray(o.message.content)) {
      for (const c of o.message.content) {
        if (c.type === 'text' && c.text && c.text.trim()) out.push({ type: 'agent', text: c.text, at });
        else if (c.type === 'tool_use') out.push({ type: 'step', state: 'done', text: `Used ${c.name}`, at });
      }
    }
  }
  return out;
}

// Where a chat's transcript is saved. rec: the chat record from sessions.json
function transcriptFile(rec) {
  if (!rec || !rec.id) return '';
  let file = rec.file && fs.existsSync(rec.file) ? rec.file : '';
  if (!file) file = rec.tool === 'codex' ? findCodexFile(rec.id) : rec.tool === 'claude' ? findClaudeFile(rec.id) : '';
  return file;
}

// rec: the chat record from sessions.json
function history(rec) {
  const file = transcriptFile(rec);
  if (!file) return [];
  const all = rec.tool === 'codex' ? codexHistory(file) : claudeHistory(file);
  return all.slice(-400);
}

module.exports = { send, stop, isRunning, snapshot, listen, history, transcriptFile, findCodexFile, findClaudeFile };
