'use strict';
// API keys, kept on this computer only, in api-keys.json in the hub folder.
// The page never gets a key back: only whether it's set and its last 4
// characters. Keys never go into launch commands, the activity log or the
// read-only view; they reach an agent only as environment variables of the
// process the hub starts for it.
//
// Which agents use a key is chosen per agent ("Subscription" or "API key").
// Keys for other services can be given to agents set to "API key", or to every agent.

const fs = require('fs');
const path = require('path');

let FILE = null;
function init(root) { FILE = path.join(root, 'api-keys.json'); }

// The three tools the hub starts, and the variable each reads its key from.
const PROVIDERS = {
  anthropic: { label: 'Anthropic (Claude Code)', tool: 'claude', env: 'ANTHROPIC_API_KEY', hint: 'Starts with sk-ant-' },
  openai: { label: 'OpenAI (Codex)', tool: 'codex', env: 'HARNESS_OPENAI_API_KEY', hint: 'Starts with sk-' },
  gemini: { label: 'Google Gemini (Gemini CLI)', tool: 'gemini', env: 'GEMINI_API_KEY', hint: 'From Google AI Studio' },
};
const TOOL_PROVIDER = { claude: 'anthropic', codex: 'openai', gemini: 'gemini' };
const ENV_RE = /^[A-Z_][A-Z0-9_]{1,63}$/;
// Variables a custom key must not replace: they decide how programs run.
const RESERVED = /^(PATH|PATHEXT|HOME|USERPROFILE|APPDATA|LOCALAPPDATA|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|NODE_OPTIONS|HARNESS_.*)$/;

function load() {
  try {
    const d = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return { providers: d.providers || {}, custom: Array.isArray(d.custom) ? d.custom : [] };
  } catch (e) { return { providers: {}, custom: [] }; }
}

function save(d) {
  const tmp = FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(d, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, FILE);
}

function cleanValue(v) {
  const s = String(v || '').trim();
  if (!s) throw new Error('Paste the key first');
  if (s.length > 400) throw new Error('That is too long to be an API key');
  if (/\s/.test(s)) throw new Error('API keys have no spaces in them. Check you copied only the key.');
  return s;
}

const tail = s => (s ? '…' + s.slice(-4) : '');

// What the page sees: never the keys themselves.
function summary() {
  const d = load();
  return {
    providers: Object.entries(PROVIDERS).map(([id, p]) => ({ id, label: p.label, tool: p.tool, hint: p.hint, set: !!d.providers[id], ends: tail(d.providers[id]) })),
    custom: d.custom.map(c => ({ env: c.env, label: c.label, scope: c.scope, ends: tail(c.value) })),
  };
}

function setProvider(id, value) {
  if (!PROVIDERS[id]) throw new Error('Unknown provider');
  const d = load();
  d.providers[id] = cleanValue(value);
  save(d);
  return { set: true, ends: tail(d.providers[id]) };
}

function removeProvider(id) {
  if (!PROVIDERS[id]) throw new Error('Unknown provider');
  const d = load();
  delete d.providers[id];
  save(d);
  return { removed: true };
}

function setCustom(fields) {
  const env = String(fields.env || '').trim().toUpperCase();
  if (!ENV_RE.test(env)) throw new Error('Name the variable in capitals and underscores, like XAI_API_KEY');
  if (RESERVED.test(env) || Object.values(PROVIDERS).some(p => p.env === env)) throw new Error(`${env} is used by the hub or the system. Pick another name.`);
  const label = String(fields.label || env).trim().slice(0, 60) || env;
  const scope = fields.scope === 'all' ? 'all' : 'api';
  const d = load();
  const existing = d.custom.find(c => c.env === env);
  const value = fields.value ? cleanValue(fields.value) : existing ? existing.value : cleanValue('');
  d.custom = d.custom.filter(c => c.env !== env);
  d.custom.push({ env, label, scope, value });
  save(d);
  return { env, label, scope, ends: tail(value) };
}

function removeCustom(env) {
  const d = load();
  const before = d.custom.length;
  d.custom = d.custom.filter(c => c.env !== String(env));
  if (d.custom.length === before) throw new Error('No such key');
  save(d);
  return { removed: true };
}

function hasKeyFor(tool) { const id = TOOL_PROVIDER[tool]; return !!(id && load().providers[id]); }

// Codex reads an API key from the environment only through a model provider,
// so an agent on its key uses this provider, defined on the command line.
const CODEX_PROVIDER = 'harnessapikey';
function codexApiArgs() {
  const p = `model_providers.${CODEX_PROVIDER}`;
  return ['-c', `model_provider=${CODEX_PROVIDER}`, '-c', `${p}.name=OpenAI-API-key`, '-c', `${p}.base_url=https://api.openai.com/v1`,
    '-c', `${p}.env_key=${PROVIDERS.openai.env}`, '-c', `${p}.wire_api=responses`];
}

// The environment for an agent's process.
// tool: claude | codex | gemini. billing: 'api' or 'subscription'.
// Returns { env, args, using } where args are extra command-line arguments (Codex only).
function forAgent(tool, billing) {
  const d = load();
  const env = { ...process.env };
  const id = TOOL_PROVIDER[tool];
  const key = id ? d.providers[id] : '';
  const api = billing === 'api' && !!key;
  let args = [];
  if (tool === 'claude') {
    // Claude Code prefers an ANTHROPIC_API_KEY over your subscription whenever
    // one is set, so subscription agents never get one, not even from Windows.
    if (api) env.ANTHROPIC_API_KEY = key; else delete env.ANTHROPIC_API_KEY;
  } else if (tool === 'codex' && api) {
    env[PROVIDERS.openai.env] = key;
    args = codexApiArgs();
  } else if (tool === 'gemini' && api) {
    env.GEMINI_API_KEY = key;
    env.GEMINI_DEFAULT_AUTH_TYPE = 'gemini-api-key';
  }
  for (const c of d.custom) if (c.scope === 'all' || (c.scope === 'api' && billing === 'api')) env[c.env] = c.value;
  return { env, args, using: api ? 'api' : 'subscription', missingKey: billing === 'api' && !key };
}

module.exports = { init, PROVIDERS, TOOL_PROVIDER, summary, setProvider, removeProvider, setCustom, removeCustom, hasKeyFor, forAgent, codexApiArgs };
