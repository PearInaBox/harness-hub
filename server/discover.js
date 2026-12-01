'use strict';
// Finds the AI tools installed on this computer and the models each one offers,
// so the hub's model lists fill themselves in.
//
// - Claude Code: model aliases (fable, opus, sonnet, haiku). Each alias always
//   points at that family's current model, so the list never goes stale.
// - Codex: the model list Codex itself caches in its home folder
//   (models_cache.json), or the model set in its config.toml.
// - Gemini CLI: its model aliases (auto, pro, flash, flash-lite).
//
// A tool counts as available when its command is installed, or when an agent
// from it has connected to the hub over MCP.

const fs = require('fs');
const path = require('path');
const os = require('os');

const CLAUDE_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const CODEX_LEVELS = ['low', 'medium', 'high', 'xhigh'];
// Model ids end up inside a command line, so only plain ids are accepted.
const SLUG = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,80}$/;
const CACHE_MS = 30 * 1000;

let cache = null;
let cacheAt = 0;

function searchDirs() {
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const home = os.homedir();
  dirs.push(path.join(home, '.local', 'bin'));
  if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
  return [...new Set(dirs)];
}

function findTool(name) {
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', '.ps1', ''] : [''];
  for (const dir of searchDirs()) {
    for (const ext of exts) {
      const f = path.join(dir, name + ext);
      try { if (fs.statSync(f).isFile()) return f; } catch (e) { /* not here */ }
    }
  }
  return null;
}

function codexHome() { return process.env.CODEX_HOME || path.join(os.homedir(), '.codex'); }

function levelsFrom(entry) {
  for (const k of ['supported_reasoning_levels', 'supported_reasoning_efforts', 'supportedReasoningEfforts', 'reasoning_efforts']) {
    const v = entry[k];
    if (!Array.isArray(v) || !v.length) continue;
    const out = v
      .map(x => (typeof x === 'string' ? x : x && (x.effort || x.reasoning_effort || x.reasoningEffort || x.id)))
      .filter(x => typeof x === 'string')
      .map(x => x.toLowerCase())
      .filter(x => /^[a-z]+$/.test(x) && x !== 'none');
    if (out.length) return [...new Set(out)];
  }
  return CODEX_LEVELS;
}

// Only models_cache.json and config.toml are read. Nothing else in Codex's folder is touched.
function codexModels() {
  const home = codexHome();
  const out = [];
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(home, 'models_cache.json'), 'utf8'));
    const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.models) ? raw.models : []);
    list
      .filter(e => e && typeof e === 'object')
      .filter(e => e.supported_in_api !== false && !/^hid(e|den)$/i.test(String(e.visibility || '')))
      .map(e => ({
        slug: String(e.slug || e.id || e.model || '').trim(),
        display: String(e.display_name || e.displayName || '').trim().slice(0, 60),
        rank: typeof e.priority === 'number' ? e.priority : 10000,
        levels: levelsFrom(e),
      }))
      .filter(e => SLUG.test(e.slug))
      .sort((a, b) => (a.rank - b.rank) || a.slug.localeCompare(b.slug))
      .forEach(e => { if (!out.some(o => o.slug === e.slug)) out.push(e); });
  } catch (e) { /* no cache yet */ }
  if (!out.length) {
    try {
      const toml = fs.readFileSync(path.join(home, 'config.toml'), 'utf8');
      const top = toml.split(/^\s*\[/m)[0];
      const m = top.match(/^\s*model\s*=\s*"([^"]+)"/m);
      if (m && SLUG.test(m[1])) out.push({ slug: m[1], display: '', levels: CODEX_LEVELS });
    } catch (e) { /* no config */ }
  }
  return out;
}

function scan() {
  if (cache && Date.now() - cacheAt < CACHE_MS) return cache;
  cache = {
    claude: findTool('claude'),
    codex: findTool('codex'),
    gemini: findTool('gemini'),
    codexModels: codexModels(),
  };
  cacheAt = Date.now();
  return cache;
}

// clients: MCP clients that have connected to the hub, from connections.json.
function detect(clients) {
  const s = scan();
  const seen = re => clients.some(c => re.test(c.name || ''));
  const how = (found, re) => (found ? 'installed' : seen(re) ? 'connected' : '');
  const tools = [];

  const claudeHow = how(s.claude, /claude/i);
  if (claudeHow) {
    tools.push({
      id: 'claude', label: 'Claude Code', how: claudeHow,
      models: [['Claude Fable', 'fable'], ['Claude Opus', 'opus'], ['Claude Sonnet', 'sonnet'], ['Claude Haiku', 'haiku']]
        .map(([name, alias]) => ({ name, launch: `claude --model ${alias} --effort {reasoning} {prompt}`, reasoning: CLAUDE_LEVELS })),
    });
  }

  const codexHow = how(s.codex, /codex/i);
  if (codexHow) {
    const models = s.codexModels.length
      ? s.codexModels.map(m => ({
        name: `Codex ${m.display || m.slug}`,
        launch: `codex --model ${m.slug} -c model_reasoning_effort="{reasoning}" {prompt}`,
        reasoning: m.levels,
      }))
      : [{ name: 'Codex (its default model)', launch: 'codex -c model_reasoning_effort="{reasoning}" {prompt}', reasoning: CODEX_LEVELS }];
    tools.push({ id: 'codex', label: 'Codex', how: codexHow, models });
  }

  const geminiHow = how(s.gemini, /gemini/i);
  if (geminiHow) {
    tools.push({
      id: 'gemini', label: 'Gemini CLI', how: geminiHow,
      models: [['Gemini Auto', 'auto'], ['Gemini Pro', 'pro'], ['Gemini Flash', 'flash'], ['Gemini Flash-Lite', 'flash-lite']]
        .map(([name, alias]) => ({ name, launch: `gemini --model ${alias}`, reasoning: [] })),
    });
  }
  return tools;
}

// A model an agent reported through check_in. Its launch command depends on
// which tool the agent connected from.
function fromReport(model, client) {
  if (!SLUG.test(model)) return null;
  if (/claude/i.test(client)) return { name: model, launch: `claude --model ${model} --effort {reasoning} {prompt}`, reasoning: CLAUDE_LEVELS };
  if (/codex/i.test(client)) return { name: model, launch: `codex --model ${model} -c model_reasoning_effort="{reasoning}" {prompt}`, reasoning: CODEX_LEVELS };
  if (/gemini/i.test(client)) return { name: model, launch: `gemini --model ${model}`, reasoning: [] };
  return { name: model, launch: '', reasoning: [] };
}

function refresh() { cache = null; }

// Paths of the installed tools (or null), for setup.
function installed() { const s = scan(); return { claude: s.claude, codex: s.codex, gemini: s.gemini }; }

module.exports = { detect, fromReport, refresh, installed, SLUG };
