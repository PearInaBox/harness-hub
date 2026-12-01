'use strict';
// First-run setup: connects the AI tools on this computer to the hub, and
// suggests folders to work in from where Claude Code and Codex have been used.
//
// What it reads, all on this computer and never sent anywhere:
// - Claude Code: ~/.claude.json (its list of project folders and MCP servers)
//   and, in ~/.claude/projects, the folder each session ran in.
// - Codex: ~/.codex/config.toml (trusted project folders and MCP servers) and,
//   in ~/.codex/sessions, the folder each session ran in.
// - Gemini CLI: ~/.gemini/settings.json (its MCP servers).
// From session files it reads only the "cwd" (working folder) field, never the
// conversation.
//
// What it changes, only when you press a button in the hub:
// - Claude Code: runs `claude mcp add --scope user harness ...`, its own command.
// - Codex: adds an [mcp_servers.harness] section to config.toml, after saving a
//   copy as config.toml.harness-backup.
// - Gemini CLI: adds "harness" to mcpServers in settings.json, after saving a
//   copy as settings.json.harness-backup.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec, execFile } = require('child_process');

const MCP_PATH = path.join(__dirname, 'mcp.js');
const NODE = process.execPath;
const home = () => os.homedir();
const claudeJson = () => path.join(home(), '.claude.json');
const claudeProjects = () => path.join(home(), '.claude', 'projects');
const codexHome = () => process.env.CODEX_HOME || path.join(home(), '.codex');
const geminiSettings = () => path.join(home(), '.gemini', 'settings.json');

function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return null; }
}
function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) { return ''; }
}
function backup(file) {
  if (fs.existsSync(file)) fs.copyFileSync(file, file + '.harness-backup');
}

// ---------- is each tool connected? ----------

function claudeConnected() {
  const j = readJson(claudeJson());
  return !!(j && j.mcpServers && j.mcpServers.harness);
}
function codexConnected() {
  return /^\s*\[mcp_servers\.(harness|"harness")\]/m.test(readText(path.join(codexHome(), 'config.toml')));
}
function geminiConnected() {
  const j = readJson(geminiSettings());
  return !!(j && j.mcpServers && j.mcpServers.harness);
}

function toolStatus(found) {
  return [
    { id: 'claude', label: 'Claude Code', installed: !!found.claude, connected: claudeConnected() },
    { id: 'codex', label: 'Codex', installed: !!found.codex, connected: codexConnected() },
    { id: 'gemini', label: 'Gemini CLI', installed: !!found.gemini, connected: geminiConnected() },
  ];
}

// ---------- connecting ----------

function run(file, args) {
  return new Promise((resolve, reject) => {
    const done = (err, stdout, stderr) => {
      if (err) reject(new Error((String(stderr || stdout || err.message).trim().split('\n').pop() || 'The command failed').slice(0, 300)));
      else resolve(String(stdout));
    };
    // .cmd and .bat files need cmd.exe, which needs the arguments quoted by hand.
    if (/\.(cmd|bat)$/i.test(file)) {
      const q = a => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '')}"` : a);
      exec([file, ...args].map(q).join(' '), { timeout: 30000, windowsHide: true }, done);
    } else {
      execFile(file, args, { timeout: 30000, windowsHide: true }, done);
    }
  });
}

async function connectClaude(claudePath) {
  if (claudeConnected()) return 'already connected';
  if (!claudePath) throw new Error('Claude Code is not installed');
  await run(claudePath, ['mcp', 'add', '--scope', 'user', 'harness', '--', NODE, MCP_PATH]);
  return 'connected';
}

function tomlLiteral(s) {
  if (s.includes("'")) return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
  return "'" + s + "'";
}

function connectCodex() {
  if (codexConnected()) return 'already connected';
  const file = path.join(codexHome(), 'config.toml');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  backup(file);
  const before = readText(file);
  const block = `${before && !before.endsWith('\n') ? '\n' : ''}\n# Added by the Harness hub\n[mcp_servers.harness]\ncommand = ${tomlLiteral(NODE)}\nargs = [${tomlLiteral(MCP_PATH)}]\n`;
  fs.appendFileSync(file, block, 'utf8');
  return 'connected';
}

function connectGemini() {
  if (geminiConnected()) return 'already connected';
  const file = geminiSettings();
  let j = {};
  if (fs.existsSync(file)) {
    j = readJson(file);
    if (!j || typeof j !== 'object') throw new Error('Gemini CLI\'s settings.json could not be read, so it was left alone');
    backup(file);
  } else fs.mkdirSync(path.dirname(file), { recursive: true });
  j.mcpServers = j.mcpServers && typeof j.mcpServers === 'object' ? j.mcpServers : {};
  j.mcpServers.harness = { command: NODE, args: [MCP_PATH] };
  fs.writeFileSync(file, JSON.stringify(j, null, 2) + '\n', 'utf8');
  return 'connected';
}

async function connect(tool, found) {
  if (tool === 'claude') return connectClaude(found.claude);
  if (tool === 'codex') { if (!found.codex) throw new Error('Codex is not installed'); return connectCodex(); }
  if (tool === 'gemini') { if (!found.gemini) throw new Error('Gemini CLI is not installed'); return connectGemini(); }
  throw new Error('Unknown tool');
}

// ---------- suggested folders ----------

// Reads the start of a session file and pulls out the folder it ran in.
function cwdFromSession(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(64 * 1024);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const m = buf.slice(0, n).toString('utf8').match(/"cwd"\s*:\s*("(?:[^"\\]|\\.)*")/);
    return m ? JSON.parse(m[1]) : null;
  } catch (e) { return null; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch (e) { /* ignore */ } }
}

function listFiles(dir, depth, out, limit) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const e of entries) {
    if (out.length >= limit) return;
    const p = path.join(dir, e.name);
    if (e.isDirectory() && depth > 0) listFiles(p, depth - 1, out, limit);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
  }
}

function newest(files, n) {
  return files
    .map(f => { try { return { f, t: fs.statSync(f).mtimeMs }; } catch (e) { return null; } })
    .filter(Boolean).sort((a, b) => b.t - a.t).slice(0, n);
}

let suggestCache = null;
let suggestAt = 0;

function suggestFolders(hubRoot, usedFolders) {
  if (suggestCache && Date.now() - suggestAt < 60 * 1000) return mark(suggestCache, usedFolders);
  const found = new Map();
  const add = (folder, source, when) => {
    if (!folder || typeof folder !== 'string') return;
    const key = process.platform === 'win32' ? path.resolve(folder).toLowerCase() : path.resolve(folder);
    const f = found.get(key) || { path: path.resolve(folder), sources: new Set(), lastUsed: 0, sessions: 0 };
    f.sources.add(source);
    if (when) { f.lastUsed = Math.max(f.lastUsed, when); f.sessions++; }
    found.set(key, f);
  };

  // Claude Code
  const cj = readJson(claudeJson());
  if (cj && cj.projects && typeof cj.projects === 'object') for (const p of Object.keys(cj.projects)) add(p, 'Claude Code', 0);
  let claudeDirs = [];
  try { claudeDirs = fs.readdirSync(claudeProjects(), { withFileTypes: true }).filter(e => e.isDirectory()).map(e => path.join(claudeProjects(), e.name)); } catch (e) { /* none */ }
  for (const d of claudeDirs) {
    const files = [];
    listFiles(d, 0, files, 500);
    for (const { f, t } of newest(files, 3)) add(cwdFromSession(f), 'Claude Code', t);
  }

  // Codex
  const toml = readText(path.join(codexHome(), 'config.toml'));
  for (const m of toml.matchAll(/^\s*\[projects\.(?:"((?:[^"\\]|\\.)*)"|'([^']*)')\]/gm)) {
    const p = m[1] !== undefined ? m[1].replace(/\\\\/g, '\\').replace(/\\"/g, '"') : m[2];
    add(p, 'Codex', 0);
  }
  const codexFiles = [];
  listFiles(path.join(codexHome(), 'sessions'), 4, codexFiles, 5000);
  for (const { f, t } of newest(codexFiles, 300)) add(cwdFromSession(f), 'Codex', t);

  // Keep real folders that are worth suggesting.
  const homeKey = path.resolve(home());
  const hub = path.resolve(hubRoot);
  const tmp = path.resolve(os.tmpdir());
  const list = [];
  for (const f of found.values()) {
    const p = f.path;
    if (p === homeKey || p === hub || p.startsWith(hub + path.sep) || p.startsWith(tmp + path.sep) || p === tmp) continue;
    if (/^[A-Za-z]:\\?$/.test(p) || p === path.sep) continue;
    let st;
    try { st = fs.statSync(p); } catch (e) { continue; }
    if (!st.isDirectory()) continue;
    let unreal = '', git = false;
    try {
      const names = fs.readdirSync(p);
      unreal = names.find(n => n.toLowerCase().endsWith('.uproject')) || '';
      git = names.includes('.git');
    } catch (e) { /* unreadable */ }
    list.push({ path: p, name: path.basename(p), sources: [...f.sources], lastUsed: f.lastUsed ? new Date(f.lastUsed).toISOString() : '', sessions: f.sessions, unreal, git });
  }
  list.sort((a, b) => (!!b.unreal - !!a.unreal) || (Date.parse(b.lastUsed || 0) - Date.parse(a.lastUsed || 0)) || a.path.localeCompare(b.path));
  suggestCache = list.slice(0, 30);
  suggestAt = Date.now();
  return mark(suggestCache, usedFolders);
}

// Notes which suggestions the hub already uses.
function mark(list, used) {
  const norm = p => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const u = new Set(used.filter(Boolean).map(norm));
  return list.map(s => ({ ...s, inUse: u.has(norm(s.path)) }));
}

function refresh() { suggestCache = null; }

module.exports = { toolStatus, connect, suggestFolders, refresh, MCP_PATH, NODE };
