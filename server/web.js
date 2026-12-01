'use strict';
// Local web server for the hub page. Only listens on this computer (127.0.0.1).
// Start it with start-hub.cmd, or: node server/web.js --open

const http = require('http');
const fs = require('fs');
const path = require('path');
const core = require('./core');
const setup = require('./setup');
const discover = require('./discover');

const PORT = Number(process.env.HARNESS_PORT) || 4317;
const HTML = path.join(__dirname, '..', 'hub', 'index.html');
const ALLOWED_ORIGINS = new Set([`http://localhost:${PORT}`, `http://127.0.0.1:${PORT}`]);

function send(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 2e6) { reject(new Error('That is too large')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(new Error('Bad request')); }
    });
  });
}

function readRaw(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', c => {
      size += c.length;
      if (size > limit) { reject(new Error('Files can be up to 50 MB')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Types the browser may show inline. Everything else downloads.
const INLINE_TYPES = {
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8',
  '.json': 'text/plain; charset=utf-8', '.csv': 'text/plain; charset=utf-8', '.mp4': 'video/mp4', '.mp3': 'audio/mpeg', '.wav': 'audio/wav',
};

function sendFile(res, name, bytes) {
  const ext = path.extname(name).toLowerCase();
  const type = INLINE_TYPES[ext];
  res.writeHead(200, {
    'Content-Type': type || 'application/octet-stream',
    'Content-Disposition': `${type ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(name)}`,
    'Content-Security-Policy': 'sandbox',
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  res.end(bytes);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(fs.readFileSync(HTML));
    }
    if (parts[0] !== 'api') return send(res, 404, { error: 'Not found' });

    // Only this page may change files, not some other website open in the browser.
    if (req.method !== 'GET') {
      const origin = req.headers.origin;
      if (origin && !ALLOWED_ORIGINS.has(origin)) return send(res, 403, { error: 'Forbidden' });
    }

    if (req.method === 'GET' && parts[1] === 'state') return send(res, 200, core.state());

    // ---------- first-run setup ----------
    if (parts[1] === 'setup' && parts.length === 2 && req.method === 'GET') {
      const used = [core.getSettings().defaultFolder, ...core.listProjects().map(p => p.folder)];
      return send(res, 200, {
        tools: setup.toolStatus(discover.installed()),
        suggestions: setup.suggestFolders(core.ROOT, used),
        models: core.modelPlan(),
      });
    }
    if (parts[1] === 'setup' && parts[2] === 'connect' && req.method === 'POST') {
      const b = await readBody(req);
      const found = discover.installed();
      const which = b.tool === 'all' ? setup.toolStatus(found).filter(t => t.installed && !t.connected).map(t => t.id) : [b.tool];
      const results = [];
      for (const t of which) {
        try { results.push({ tool: t, result: await setup.connect(t, found) }); core.appendLog(`setup | connected ${t} to the hub | by: me`); }
        catch (e) { results.push({ tool: t, error: e.message }); }
      }
      discover.refresh();
      return send(res, 200, { results, tools: setup.toolStatus(found) });
    }
    if (parts[1] === 'setup' && parts[2] === 'models' && req.method === 'POST') {
      return send(res, 200, core.applyModelPlan());
    }
    if (parts[1] === 'setup' && parts[2] === 'done' && req.method === 'POST') {
      const b = await readBody(req);
      core.setSetupDone(b.done !== false);
      return send(res, 200, { ok: true });
    }

    // ---------- the chat box: /api/front-desk/chat[/...] and /api/projects/<id>/chat[/...] ----------
    if ((parts[1] === 'front-desk' && parts[2] === 'chat') || ((parts[1] === 'projects' || parts[1] === 'agents') && parts[2] && parts[3] === 'chat')) {
      const key = parts[1] === 'front-desk' ? 'front-desk'
        : parts[1] === 'agents' ? (parts[2] === 'front-desk' ? 'front-desk' : parts[2].includes('~') ? core.getWorkerByKey(parts[2]).key : core.getProject(parts[2]).id)
        : core.getProject(parts[2]).id;
      const rest = parts.slice(parts[1] === 'front-desk' ? 3 : 4);
      const sub = rest[0] || '';
      if (rest.length > 1) return send(res, 404, { error: 'Not found' });
      if (!sub && req.method === 'GET') return send(res, 200, core.hubChatState(key));
      if (!sub && req.method === 'POST') {
        const b = await readBody(req);
        return send(res, 200, core.hubChatSend(key, b.message));
      }
      if (sub === 'stop' && req.method === 'POST') return send(res, 200, core.hubChatStop(key));
      if (sub === 'takeover' && req.method === 'POST') return send(res, 200, await core.hubChatTakeover(key));
      if (sub === 'stream' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
        res.write(': connected\n\n');
        const off = core.chatListen(key, ev => res.write(`data: ${JSON.stringify(ev)}\n\n`));
        const keepAlive = setInterval(() => res.write(': still here\n\n'), 20000);
        // Live view: chats running in a window, and messages from other agents,
        // show up as they happen.
        let sig = '';
        try { sig = core.chatSignature(key); } catch (e) { /* fine */ }
        const watch = setInterval(() => {
          let now;
          try { now = core.chatSignature(key); } catch (e) { return; }
          if (now !== sig) { sig = now; res.write(`data: ${JSON.stringify({ type: 'refresh', at: new Date().toISOString() })}\n\n`); }
        }, 1500);
        req.on('close', () => { off(); clearInterval(keepAlive); clearInterval(watch); });
        return;
      }
      return send(res, 404, { error: 'Not found' });
    }

    if (parts[1] === 'front-desk' && parts[2] === 'launch' && req.method === 'POST') {
      const b = await readBody(req);
      return send(res, 200, core.launchFrontDesk(b.prompt));
    }
    if (parts[1] === 'removed' && parts[3] === 'restore' && parts.length === 4 && req.method === 'POST') {
      return send(res, 200, core.restoreProject(decodeURIComponent(parts[2])));
    }
    if (parts[1] === 'front-desk' && parts[2] === 'reset' && req.method === 'POST') {
      const b = await readBody(req);
      return send(res, 200, await core.resetChat('front-desk', { handoff: !!b.handoff, prompt: b.prompt }));
    }
    if (parts[1] === 'front-desk' && parts[2] === 'pause' && req.method === 'POST') {
      return send(res, 200, core.pauseChat('front-desk'));
    }
    if (parts[1] === 'front-desk' && parts[2] === 'continue' && req.method === 'POST') {
      return send(res, 200, core.startChat('front-desk', 'resume'));
    }
    if (parts[1] === 'front-desk' && parts[2] === 'message' && req.method === 'POST') {
      const b = await readBody(req);
      return send(res, 200, core.sendHandoff({ from: 'you', to: 'front desk', message: b.message }, 'me'));
    }

    if (parts[1] === 'front-desk' && parts.length === 2 && req.method === 'POST') {
      const b = await readBody(req);
      if (b.agent !== undefined || b.checkEvery !== undefined) {
        core.setFrontDeskAgent(b.agent, b.checkEvery);
        if (b.model === undefined && b.reasoning === undefined) return send(res, 200, { ok: true });
      }
      const fields = {};
      if (b.model !== undefined) fields.model = b.model;
      if (b.reasoning !== undefined) fields.reasoning = b.reasoning;
      core.setFrontDesk(fields);
      return send(res, 200, { ok: true });
    }

    if (parts[1] === 'settings' && req.method === 'POST') {
      const b = await readBody(req);
      if (b.defaultFolder !== undefined) core.setDefaultFolder(b.defaultFolder);
      if (b.notifyUrl !== undefined) core.setNotifyUrl(b.notifyUrl);
      if (b.share !== undefined) { core.setSharing(!!b.share); syncShare(); }
      if (b.newShareCode) core.newShareCode();
      if (b.autoHandoff !== undefined) core.setAutoHandoff(!!b.autoHandoff);
      if (b.summaryTime !== undefined) core.setSummaryTime(b.summaryTime);
      return send(res, 200, { ok: true });
    }

    // Any agent's chat, by key: "front-desk", a project id, or "<project id>~<worker id>".
    if (parts[1] === 'agents' && parts.length === 4 && req.method === 'POST') {
      const key = parts[2];
      const act = parts[3];
      const b = await readBody(req);
      if (act === 'launch') return send(res, 200, core.startChat(key, 'new', b.prompt));
      if (act === 'continue') return send(res, 200, core.startChat(key, 'resume'));
      if (act === 'reopen') return send(res, 200, await core.reopenChat(key));
      if (act === 'pause') return send(res, 200, core.pauseChat(key));
      if (act === 'reset') return send(res, 200, await core.resetChat(key, { handoff: !!b.handoff, prompt: b.prompt }));
      if (act === 'settings') return send(res, 200, core.setAgentSettings(key, b));
      if (act === 'unbusy') return send(res, 200, core.clearBusy(key, ''));
      if (act === 'message') {
        const to = key === 'front-desk' ? 'front desk' : key;
        return send(res, 200, core.sendHandoff({ from: 'you', to, message: b.message }, 'me'));
      }
      if (key.includes('~') && act === 'update') return send(res, 200, core.updateWorker(key, b, 'me'));
      if (key.includes('~') && act === 'remove') return send(res, 200, await core.removeWorker(key));
      return send(res, 404, { error: 'Not found' });
    }
    if (parts[1] === 'models' && parts[2] === 'check' && req.method === 'POST') return send(res, 200, core.checkModels());
    // API keys. Saving or removing one never sends a key back: only whether it's set.
    if (parts[1] === 'keys') {
      const k = core.keys;
      if (req.method === 'GET' && parts.length === 2) return send(res, 200, k.summary());
      if (req.method === 'POST' && parts.length === 2) {
        const b = await readBody(req);
        if (b.provider) {
          const r = k.setProvider(b.provider, b.value);
          core.appendLog(`settings | saved the ${k.PROVIDERS[b.provider].label} API key | by: me`);
          return send(res, 200, r);
        }
        const r = k.setCustom(b);
        core.appendLog(`settings | saved the ${r.label} key (${r.env}) for ${r.scope === 'all' ? 'every agent' : 'agents set to API key'} | by: me`);
        return send(res, 200, r);
      }
      if (req.method === 'DELETE' && parts.length === 3) {
        const r = k.removeProvider(parts[2]);
        core.appendLog(`settings | removed the ${k.PROVIDERS[parts[2]].label} API key | by: me`);
        return send(res, 200, r);
      }
      if (req.method === 'DELETE' && parts.length === 4 && parts[2] === 'custom') {
        const r = k.removeCustom(parts[3]);
        core.appendLog(`settings | removed the ${parts[3]} key | by: me`);
        return send(res, 200, r);
      }
      return send(res, 404, { error: 'Not found' });
    }
    if (parts[1] === 'clear-all' && req.method === 'POST') return send(res, 200, await core.clearAll());
    if (parts[1] === 'summary' && req.method === 'GET') return send(res, 200, { text: core.buildSummary() });
    if (parts[1] === 'summary' && req.method === 'POST') return send(res, 200, await core.sendSummary(true));
    if (parts[1] === 'handoff-history' && parts.length === 4 && req.method === 'GET') {
      const hk = parts[2] === 'front-desk' || parts[2].includes('~') ? parts[2] : core.getProject(parts[2]).id;
      return send(res, 200, { text: core.readOldHandoff(hk, parts[3]) });
    }

    if (parts[1] === 'test-alert' && req.method === 'POST') {
      if (!core.getSettings().notifyUrl) return send(res, 400, { error: 'Set up phone alerts first' });
      const ok = await core.notify('Harness hub', 'Test alert. If you can read this on your phone, alerts work.', { tags: 'white_check_mark' });
      return ok ? send(res, 200, { ok: true }) : send(res, 400, { error: 'The alert could not be sent. Check the topic and your internet connection.' });
    }

    if (parts[1] === 'handoffs' && parts[2] && parts[3] === 'mark' && req.method === 'POST') {
      const b = await readBody(req);
      core.markHandoff(parts[2], b.status);
      return send(res, 200, { ok: true });
    }

    if (parts[1] === 'order' && req.method === 'POST') {
      const b = await readBody(req);
      core.reorderProjects(b.ids);
      return send(res, 200, { ok: true });
    }

    if (parts[1] === 'projects' && parts.length === 2 && req.method === 'POST') {
      const b = await readBody(req);
      const card = core.createProject({ name: b.name, orchestrator: b.orchestrator, reasoning: b.reasoning, summary: b.summary, folder: b.folder });
      return send(res, 200, { id: card.id });
    }

    if (parts[1] === 'projects' && parts[2]) {
      const id = parts[2];
      if (parts[3] === 'rename' && req.method === 'POST') {
        const b = await readBody(req);
        const r = core.renameProject(id, b.name);
        return send(res, 200, { filesChanged: r.filesChanged });
      }
      if (parts[3] === 'update' && req.method === 'POST') {
        const b = await readBody(req);
        const fields = {};
        for (const k of ['orchestrator', 'reasoning', 'folder', 'folders', 'status', 'summary', 'workingOn', 'handsOff']) if (b[k] !== undefined) fields[k] = b[k];
        core.updateProject(id, fields, 'me');
        return send(res, 200, { ok: true });
      }
      if (parts[3] === 'launch' && parts.length === 4 && req.method === 'POST') {
        const b = await readBody(req);
        return send(res, 200, core.launchProject(id, b.prompt));
      }
      if (parts[3] === 'reset' && parts.length === 4 && req.method === 'POST') {
        const b = await readBody(req);
        return send(res, 200, await core.resetChat(id, { handoff: !!b.handoff, prompt: b.prompt }));
      }
      if (parts[3] === 'workers' && parts.length === 4 && req.method === 'POST') {
        return send(res, 200, core.createWorker(id, await readBody(req), 'me'));
      }
      if (parts[3] === 'pause' && parts.length === 4 && req.method === 'POST') {
        return send(res, 200, core.pauseChat(id));
      }
      if (parts[3] === 'remove' && parts.length === 4 && req.method === 'POST') {
        return send(res, 200, await core.removeProject(id));
      }
      if (parts[3] === 'continue' && parts.length === 4 && req.method === 'POST') {
        return send(res, 200, core.startChat(id, 'resume'));
      }
      if (parts[3] === 'message' && parts.length === 4 && req.method === 'POST') {
        const b = await readBody(req);
        return send(res, 200, core.sendHandoff({ from: 'you', to: id, message: b.message }, 'me'));
      }
      if (parts[3] === 'handoff' && parts.length === 4 && req.method === 'POST') {
        const b = await readBody(req);
        return send(res, 200, core.sendHandoff({ from: id, to: b.to, message: b.message }, 'me'));
      }
      if (parts[3] === 'attach' && parts.length === 4 && req.method === 'POST') {
        const bytes = await readRaw(req, core.MAX_ATTACH_BYTES);
        const saved = core.attachFile(id, url.searchParams.get('name'), bytes);
        return send(res, 200, { name: saved });
      }
      if (parts[3] === 'files' && parts.length === 5 && req.method === 'GET') {
        return sendFile(res, parts[4], core.readFileBytes(id, parts[4]));
      }
      if (parts[3] === 'docs' && parts.length === 4 && req.method === 'GET') {
        const details = core.listDocsDetailed(id);
        return send(res, 200, { docs: details.map(d => d.name), details });
      }
      if (parts[3] === 'links' && parts.length === 4 && req.method === 'POST') {
        const b = await readBody(req);
        if (b.replace) return send(res, 200, core.convertToLink(id, b.replace, b.path));
        return send(res, 200, core.addLink(id, b.path, 'me'));
      }
      if (parts[3] === 'links' && parts.length === 5 && req.method === 'DELETE') {
        return send(res, 200, core.removeLink(id, parts[4]));
      }
      if (parts[3] === 'docs' && parts.length === 5) {
        if (req.method === 'GET') return send(res, 200, { content: core.readDoc(id, parts[4]) });
        if (req.method === 'PUT') {
          const b = await readBody(req);
          core.saveDoc(id, parts[4], b.content, 'me');
          return send(res, 200, { ok: true });
        }
      }
    }

    if (parts[1] === 'requests' && parts[2] && parts[3] === 'decide' && req.method === 'POST') {
      const b = await readBody(req);
      return send(res, 200, core.decideRequest(parts[2], b.decision));
    }

    send(res, 404, { error: 'Not found' });
  } catch (e) {
    send(res, 400, { error: e.message });
  }
});

// ---------- read-only view for other people on your home network ----------
// Off unless turned on in Settings. It needs the passcode once (from the link),
// then remembers it in a cookie. It can only read the board: no commands, file
// paths, documents or changes.

const crypto = require('crypto');
let shareServer = null;

function codeMatches(given) {
  const want = core.getSettings().shareCode;
  if (!want || !given) return false;
  const a = Buffer.from(String(given)), b = Buffer.from(want);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function cookieCode(req) {
  const m = String(req.headers.cookie || '').match(/(?:^|;\s*)hubview=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}

function shareHandler(req, res) {
  try {
    if (!core.getSettings().shareEnabled) { res.writeHead(404); return res.end('Not found'); }
    const url = new URL(req.url, 'http://localhost');
    const fromLink = url.searchParams.get('code');
    const ok = codeMatches(fromLink) || codeMatches(cookieCode(req));
    if (req.method !== 'GET') { res.writeHead(405); return res.end('Read only'); }
    if (!ok) {
      res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!DOCTYPE html><meta name="viewport" content="width=device-width"><title>Harness hub</title><p style="font-family:system-ui;padding:24px">This board needs its link. Ask for the read-only link from the hub\'s Settings.</p>');
    }
    const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
    if (fromLink) headers['Set-Cookie'] = `hubview=${encodeURIComponent(fromLink)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`;
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(HTML));
    }
    if (url.pathname === '/api/state') {
      res.writeHead(200, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify(core.publicState()));
    }
    res.writeHead(404); res.end('Not found');
  } catch (e) { res.writeHead(500); res.end('Error'); }
}

function syncShare() {
  const on = core.getSettings().shareEnabled;
  if (on && !shareServer) {
    shareServer = http.createServer(shareHandler);
    shareServer.on('error', e => { console.error(`The read-only view could not start: ${e.message}`); shareServer = null; });
    shareServer.listen(core.SHARE_PORT, '0.0.0.0', () => console.log(`Read-only view is on, port ${core.SHARE_PORT}. Links are in the hub's Settings.`));
  } else if (!on && shareServer) {
    shareServer.close();
    shareServer = null;
    console.log('Read-only view is off.');
  }
}

// ---------- background checks ----------

function background() {
  core.refreshGit().catch(() => {});
  try { core.alertQuietProjects(); } catch (e) { /* ignore */ }
  try { core.nudgeFullChats(); } catch (e) { /* ignore */ }
  try { core.clearStaleBusy(false); } catch (e) { /* ignore */ }
  try { core.checkDailySummary(); } catch (e) { /* ignore */ }
}

server.on('error', e => {
  if (e.code === 'EADDRINUSE') console.error(`Port ${PORT} is already in use. The hub may already be running: open http://localhost:${PORT}`);
  else console.error(e.message);
  process.exit(1);
});

// Nothing the hub was doing in the background survives a restart.
try { core.clearStaleBusy(true); } catch (e) { /* ignore */ }

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://localhost:${PORT}`;
  console.log(`Harness hub running at ${url}`);
  console.log(`Reading files from ${core.ROOT}`);
  console.log('Close this window to stop the hub.');
  syncShare();
  background();
  setInterval(background, 20 * 1000).unref();
  if (process.argv.includes('--open')) {
    const { exec } = require('child_process');
    const cmd = process.platform === 'win32' ? `start "" "${url}"` : process.platform === 'darwin' ? `open "${url}"` : `xdg-open "${url}"`;
    exec(cmd);
  }
});
