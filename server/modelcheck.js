'use strict';
// Finds out which models your plans actually let you use, by asking each one
// to reply "OK" with the tool's own command (claude -p, codex exec, gemini).
// Each check is one tiny message, counted against your plan like any other.
// Results are saved in model-access.json, and the hub hides models that
// answered "not available" from its dropdowns.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

let FILE = null;
let saved = null;
const job = { running: false, done: 0, total: 0, current: '' };

function init(root) { FILE = path.join(root, 'model-access.json'); saved = null; }

function load() {
  if (saved) return saved;
  try { saved = JSON.parse(fs.readFileSync(FILE, 'utf8')) || {}; } catch (e) { saved = {}; }
  if (!saved.results) saved.results = {};
  return saved;
}

function store() {
  fs.writeFileSync(FILE + '.tmp', JSON.stringify(load(), null, 2));
  fs.renameSync(FILE + '.tmp', FILE);
}

// 'ok' | 'unavailable' | 'unknown' | undefined (never checked)
function access(name) { const r = load().results[name]; return r ? r.status : undefined; }
function results() { return load().results; }
function status() { return { ...job, checkedAt: load().checkedAt || '' }; }
function forget(name) { if (load().results[name]) { delete load().results[name]; store(); } }

const SAFE = /^[A-Za-z0-9._:\[\]\/-]+$/;
const ASK = 'Reply with the single word OK.\n';

// Works out the tool and model id from the model's launch line.
function probeFor(launch) {
  const words = String(launch || '').trim().split(/\s+/);
  const tool = (words[0] || '').toLowerCase();
  const i = words.indexOf('--model');
  const model = i >= 0 ? words[i + 1] : '';
  if (model && !SAFE.test(model)) return null;
  const m = model ? ['--model', model] : [];
  if (tool === 'claude') return { tool, args: ['-p', ...m, '--output-format', 'text'] };
  if (tool === 'codex') return { tool, args: ['exec', '--skip-git-repo-check', ...m, '-'] };
  if (tool === 'gemini') return { tool, args: [...m] };
  return null;
}

// What the error says decides between "your plan doesn't include it" and
// "couldn't tell right now" (usage limits, network, not signed in).
function classify(code, out, err) {
  const text = `${out}\n${err}`;
  if (code === 0 && out.trim()) return { status: 'ok', note: '' };
  const last = text.trim().split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 240);
  if (/rate.?limit|usage limit|limit reached|quota|429|overloaded|529|timed? ?out|network|ENOTFOUND|ECONNRESET|log ?in|logged in|authenticat|credential/i.test(text)) {
    return { status: 'unknown', note: last };
  }
  if (/model|not available|not supported|unsupported|access|permission|plan|subscription|upgrade|not found|invalid|400|403|404/i.test(text)) {
    return { status: 'unavailable', note: last };
  }
  return { status: 'unknown', note: last };
}

function runOne(exe, p, cwd, env) {
  return new Promise(resolve => {
    const shell = /\.(cmd|bat)$/i.test(exe);
    let child;
    try { child = spawn(shell ? `"${exe}"` : exe, p.args, { cwd, shell, windowsHide: true, env: env || process.env }); }
    catch (e) { return resolve({ status: 'unknown', note: e.message }); }
    let out = '', err = '';
    const timer = setTimeout(() => { child.kill(); resolve({ status: 'unknown', note: 'No answer within two minutes' }); }, 120000);
    child.stdout.on('data', d => { out += d; if (out.length > 20000) out = out.slice(-20000); });
    child.stderr.on('data', d => { err += d; if (err.length > 20000) err = err.slice(-20000); });
    child.on('error', e => { clearTimeout(timer); resolve({ status: 'unknown', note: e.message }); });
    child.on('close', code => { clearTimeout(timer); resolve(classify(code, out, err)); });
    child.stdin.on('error', () => {});
    child.stdin.end(ASK);
  });
}

// models: [{ name, launch }]; exes: { claude, codex, gemini } paths.
// Runs in the background, one model at a time; the page polls status().
function start(models, exes, cwd, onDone, envFor) {
  if (job.running) return status();
  const todo = models.map(m => ({ name: m.name, p: probeFor(m.launch) })).filter(m => m.p && exes[m.p.tool]);
  Object.assign(job, { running: true, done: 0, total: todo.length, current: '' });
  (async () => {
    for (const m of todo) {
      job.current = m.name;
      const r = await runOne(exes[m.p.tool], m.p, cwd, envFor ? envFor(m.p.tool) : process.env);
      load().results[m.name] = { ...r, at: new Date().toISOString() };
      store();
      job.done++;
    }
    load().checkedAt = new Date().toISOString();
    store();
    Object.assign(job, { running: false, current: '' });
    if (onDone) try { onDone(load().results); } catch (e) { /* ignore */ }
  })();
  return status();
}

module.exports = { init, access, results, status, start, forget, probeFor, classify };
