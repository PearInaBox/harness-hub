'use strict';
// MCP server for the hub. Claude Code, Codex and other MCP clients start this
// over stdio. It needs no packages beyond Node itself.
// Anything written to stdout must be protocol messages, so logs go to stderr.

const readline = require('readline');
const core = require('./core');

const SERVER_INFO = { name: 'harness-hub', version: '0.1.0' };
const projectArg = { type: 'string', description: 'Project id or name, for example "Characters and AI". The front desk uses "front desk". A worker uses "Project/Worker", for example "UI and HUD/Blueprint coder".' };
const workerArg = { type: 'string', description: 'The worker as "Project/Worker", for example "UI and HUD/Blueprint coder"' };

let clientName = '';

const isDesk = ref => /^(front[ -]?desk|dot)$/i.test(String(ref || '').trim());
function handoffKey(ref) { return isDesk(ref) ? 'front-desk' : core.isWorkerRef(ref) ? seenWorker(ref).key : seen(ref).id; }

const TOOLS = [
  {
    name: 'check_in',
    description: 'Call this first in every session, and again whenever you resume work. It tells the hub which project you are working on and which model you are (your exact model id, for example "claude-opus-5-5"), so the user can see who is running what. Returns your project card.',
    inputSchema: {
      type: 'object',
      properties: {
        project: projectArg,
        model: { type: 'string', description: 'Your exact model id, for example "claude-opus-5-5" or "gpt-6.2"' },
      },
      required: ['project', 'model'],
    },
  },
  {
    name: 'send_handoff',
    description: 'Send a message to another project\'s orchestrator, for example "Icons are ready in Content/UI/Icons" or "I need the companion state events before I can finish the HUD". It lands in that project\'s inbox. The front desk sends with from_project "front desk", and anyone can message the front desk with to_project "front desk".',
    inputSchema: {
      type: 'object',
      properties: {
        from_project: { ...projectArg, description: 'Your project' },
        to_project: { ...projectArg, description: 'The project the message is for' },
        message: { type: 'string', description: 'What they need to know or do. Be specific: files, folders, what is ready, what you need.' },
      },
      required: ['from_project', 'to_project', 'message'],
    },
  },
  {
    name: 'read_inbox',
    description: 'Read handoffs other projects sent to your project. Unread ones are returned and marked read. Check it when you start, and before handing work off.',
    inputSchema: { type: 'object', properties: { project: projectArg }, required: ['project'] },
  },
  {
    name: 'list_requests',
    description: 'For the front desk: requests from orchestrators, waiting ones first. Only the user can approve or deny the waiting ones, in the hub.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_projects',
    description: 'List every project in the hub with its orchestrator and status.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'list_models',
    description: 'List the models agents can ask for, and which ones the rules file approves automatically (anything else waits for the user).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'read_card',
    description: 'Read a project card: name, orchestrator and its reasoning level, status, the folder the project works in (folder) and the sub-folders it owns (folderPaths, with full paths), main prompt summary, current work, handoffs and agents. Only change files inside the folders listed there.',
    inputSchema: { type: 'object', properties: { project: projectArg }, required: ['project'] },
  },
  {
    name: 'read_main_prompt',
    description: 'Read the full main prompt document for a project. Read this before starting work on the project.',
    inputSchema: { type: 'object', properties: { project: projectArg }, required: ['project'] },
  },
  {
    name: 'list_docs',
    description: 'List a project\'s documents. kind "document" is a hub document (read it with read_doc). kind "linked" is a file the user linked from elsewhere on their computer; read_doc reads text files fresh from it, and path says where it is. kind "attachment" is a copy the user attached (images, PDFs and so on); path says where it is, so open it with your own tools if you can read that file type.',
    inputSchema: { type: 'object', properties: { project: projectArg }, required: ['project'] },
  },
  {
    name: 'read_doc',
    description: 'Read one document from a project\'s docs folder.',
    inputSchema: {
      type: 'object',
      properties: { project: projectArg, name: { type: 'string', description: 'Document file name, for example "main-prompt.md"' } },
      required: ['project', 'name'],
    },
  },
  {
    name: 'read_handoff',
    description: 'Read the handoff the previous chat left for this project (or for "front desk"): where things stand and what to do next. Call it at the start of a new chat and carry on from it.',
    inputSchema: { type: 'object', properties: { project: projectArg }, required: ['project'] },
  },
  {
    name: 'write_handoff',
    description: 'Replace your handoff with an up-to-date one, so a fresh chat can pick up where you are if the user resets this one. Use Markdown with these headings: Where things stand, What I was in the middle of, Next steps, Decisions and gotchas, Files I changed. Name files, commands and open questions. Under 700 words. Update it when you finish a piece of work or the user asks.',
    inputSchema: {
      type: 'object',
      properties: { project: projectArg, handoff: { type: 'string', description: 'The whole handoff, in Markdown' } },
      required: ['project', 'handoff'],
    },
  },
  {
    name: 'update_card',
    description: 'Update your project card\'s status and/or the "working on" line. Keep "working on" to one short sentence. Only the user can change the name, orchestrator, main prompt or folders.',
    inputSchema: {
      type: 'object',
      properties: {
        project: projectArg,
        status: { type: 'string', enum: ['working', 'idle', 'blocked'] },
        working_on: { type: 'string', description: 'One short sentence about what is happening now' },
      },
      required: ['project'],
    },
  },
  {
    name: 'submit_request',
    description: 'Ask for an assistant model you cannot spawn yourself. The front desk rules file decides: requests within the rules are approved at once and the assistant is added to the card; anything else waits for the user. Use check_request to follow up. Only mark urgent for a blocked build or a spend limit about to be hit.',
    inputSchema: {
      type: 'object',
      properties: {
        project: projectArg,
        from: { type: 'string', description: 'Who is asking, for example "Fable 5.2, orchestrator"' },
        wants: { type: 'string', description: 'The model you want, exactly as list_models shows it' },
        why: { type: 'string', description: 'What it is for, in one sentence' },
        role: { type: 'string', description: 'If approved this becomes a worker on your project: its name, for example "Blueprint coder"' },
        cost: { type: 'string', enum: ['low', 'medium', 'high'] },
        needed_by: { type: 'string', description: 'When you need it, for example "Friday"' },
        urgent: { type: 'boolean' },
      },
      required: ['project', 'wants', 'why', 'cost'],
    },
  },
  {
    name: 'desk_check',
    description: 'The front desk\'s whole routine check in one call: checks in, returns unread messages in the front desk inbox (and marks them read), requests waiting on the user, and every project\'s status. Use this for scheduled checks instead of check_in, read_inbox and list_requests separately.',
    inputSchema: { type: 'object', properties: { model: { type: 'string', description: 'Your exact model id, if you know it' } } },
  },
  {
    name: 'list_workers',
    description: 'List a project\'s workers: the agents that do its hands-on work, with their role, model, folders, status and what they are working on.',
    inputSchema: { type: 'object', properties: { project: projectArg }, required: ['project'] },
  },
  {
    name: 'assign_task',
    description: 'Orchestrators: hand one task to one of your workers. Be specific: what to build or change, which files or folders, and how you will know it is done. If the worker\'s chat is not open, the hub opens it. Its report comes back to your inbox.',
    inputSchema: {
      type: 'object',
      properties: { project: projectArg, worker: { type: 'string', description: 'The worker\'s name, as list_workers shows it' }, task: { type: 'string' } },
      required: ['project', 'worker', 'task'],
    },
  },
  {
    name: 'read_worker',
    description: 'Workers: read your role, model, folders and status.',
    inputSchema: { type: 'object', properties: { worker: workerArg }, required: ['worker'] },
  },
  {
    name: 'update_worker',
    description: 'Workers: keep your status (working, idle or blocked) and "working on" line current.',
    inputSchema: {
      type: 'object',
      properties: { worker: workerArg, status: { type: 'string', enum: ['working', 'idle', 'blocked'] }, working_on: { type: 'string' } },
      required: ['worker'],
    },
  },
  {
    name: 'report_done',
    description: 'Workers: tell your orchestrator a task is finished, or that you are stuck. Say what you changed (name the files) and anything it must know.',
    inputSchema: {
      type: 'object',
      properties: { worker: workerArg, summary: { type: 'string' }, stuck: { type: 'boolean', description: 'True if you could not finish and need help' } },
      required: ['worker', 'summary'],
    },
  },
  {
    name: 'check_request',
    description: 'Check whether a request you submitted was approved, denied or is still pending.',
    inputSchema: { type: 'object', properties: { request_id: { type: 'string' } }, required: ['request_id'] },
  },
  {
    name: 'log',
    description: 'Add a short note to the hub\'s activity log, for example a decision or a handoff you made.',
    inputSchema: {
      type: 'object',
      properties: { project: projectArg, message: { type: 'string' } },
      required: ['project', 'message'],
    },
  },
];

// Every tool call that names a project counts as that project's agent checking in.
function seen(project) { const p = core.getProject(project); core.touchCheckIn(p.id); return p; }
function seenWorker(ref) { const w = core.findWorker(ref); core.touchWorkerCheckIn(w.key); return w; }
const isWorker = ref => core.isWorkerRef(ref);

// The workers under a project, in the short form an orchestrator needs.
function teamOf(p) {
  const ws = core.listWorkers(p.id, p);
  if (!ws.length) return 'None yet. Ask the user for one with submit_request, giving a role.';
  return ws.map(w => ({ name: w.name, address: `${p.name}/${w.name}`, model: w.model, role: w.role, folders: w.folders, status: w.status, working_on: w.workingOn }));
}

const IMPL = {
  check_in: a => {
    if (/^(front[ -]?desk|dot)$/i.test(String(a.project || '').trim())) {
      const model = String(a.model || '').trim();
      const ok = model && core.recordReportedModel(model, clientName);
      core.touchFrontDesk('last_check_in');
      if (ok) core.touchFrontDesk('running_model', model);
      const unread = core.readInbox('front desk', true).length;
      const pending = core.listRequests().filter(r => r.decision === 'pending').length;
      return { checked_in: true, role: 'front desk', projects: core.listProjects().map(p => ({ name: p.name, orchestrator: p.orchestrator, status: p.status, working_on: p.workingOn })), requests_waiting_on_user: pending, unread_messages: unread };
    }
    if (isWorker(a.project)) {
      const w = core.findWorker(a.project);
      const model = String(a.model || '').trim();
      const ok = model && core.recordReportedModel(model, clientName);
      core.touchWorkerCheckIn(w.key, ok ? model : '');
      const unread = core.readInbox(w.key, true).length;
      const { lastCheckIn, runningModel, ...worker } = core.findWorker(a.project);
      return { checked_in: true, role: 'worker', unread_tasks_and_messages: unread, ...(unread ? { next: 'Read them with read_inbox.' } : {}), worker };
    }
    const p = core.getProject(a.project);
    const model = String(a.model || '').trim();
    const ok = model && core.recordReportedModel(model, clientName);
    core.touchCheckIn(p.id, ok ? model : '');
    const { lastCheckIn, runningModel, ...card } = core.getProject(p.id);
    const unread = core.readInbox(p.id, true).length;
    return { checked_in: true, unread_handoffs: unread, ...(unread ? { next: 'Read them with read_inbox.' } : {}),
      hands_off: p.handsOff, your_workers: teamOf(p), ...(model && !ok ? { note: 'That model id has characters the hub does not accept, so it was not recorded.' } : {}), card };
  },
  list_projects: () => core.listProjects().map(p => ({ id: p.id, name: p.name, orchestrator: p.orchestrator, status: p.status })),
  list_models: () => ({
    models: core.usableModels().map(name => ({ name, reasoning: core.levelsFor(name) })),
    auto_approve: core.loadRules().auto_approve_models,
  }),
  read_card: a => { const p = seen(a.project); const { lastCheckIn, runningModel, ...card } = p; return { ...card, workers: teamOf(p) }; },
  read_main_prompt: a => { const p = seen(a.project); return core.readDoc(p.id, p.promptDoc); },
  list_docs: a => core.listDocsDetailed(seen(a.project).id).map(d => ({ name: d.name, kind: d.kind, ...(d.kind !== 'document' ? { path: d.path } : {}), ...(d.found ? {} : { missing: true }) })),
  read_doc: a => core.readDoc(seen(a.project).id, a.name),
  read_handoff: a => core.readHandoffDoc(handoffKey(a.project)) || 'No handoff yet. This is the first chat, or the last one did not leave one.',
  write_handoff: a => {
    const key = handoffKey(a.project);
    const who = key === 'front-desk' ? 'the front desk (agent)' : key.includes('~') ? `${core.getWorkerByKey(key).name} (worker)` : `${core.getProject(key).orchestrator || 'agent'} (agent)`;
    core.saveHandoffDoc(key, a.handoff, '', who);
    return { saved: true, next: 'A new chat will read this first.' };
  },
  update_card: a => {
    const p = seen(a.project);
    const fields = {};
    if (a.status !== undefined) fields.status = a.status;
    if (a.working_on !== undefined) fields.workingOn = a.working_on;
    if (!Object.keys(fields).length) throw new Error('Give status, working_on, or both');
    return core.updateProject(p.id, fields, `${p.orchestrator || 'agent'} (agent)`);
  },
  submit_request: a => {
    seen(a.project);
    const r = core.submitRequest(a);
    return {
      ...r,
      next: r.decision === 'approved'
        ? 'Approved by the front desk rules. The new worker is on your project: see list_workers, then assign_task.'
        : 'Waiting for the user. Call check_request with this id later.',
    };
  },
  send_handoff: a => {
    if (/^(front[ -]?desk|dot)$/i.test(String(a.from_project || '').trim())) {
      core.touchFrontDesk('last_check_in');
      return { sent: true, ...core.sendHandoff({ from: 'front desk', to: a.to_project, message: a.message }, 'front desk (agent)') };
    }
    if (isWorker(a.from_project)) {
      const w = seenWorker(a.from_project);
      return { sent: true, ...core.sendHandoff({ from: w.key, to: a.to_project, message: a.message }, `${w.name} (worker)`) };
    }
    const p = seen(a.from_project);
    return { sent: true, ...core.sendHandoff({ from: p.id, to: a.to_project, message: a.message }, `${p.orchestrator || 'agent'} (agent)`) };
  },
  read_inbox: a => {
    if (/^(front[ -]?desk|dot)$/i.test(String(a.project || '').trim())) core.touchFrontDesk('last_check_in');
    else if (isWorker(a.project)) seenWorker(a.project);
    else seen(a.project);
    const items = core.readInbox(a.project, false);
    return items.length ? items : 'No unread messages.';
  },
  list_requests: () => {
    core.touchFrontDesk('last_check_in');
    const all = core.listRequests();
    return {
      waiting_on_user: all.filter(r => r.decision === 'pending'),
      recently_decided: all.filter(r => r.decision !== 'pending').slice(0, 10).map(r => ({ project: r.project_name, wants: r.wants, decision: r.decision, decided_by: r.decided_by })),
    };
  },
  desk_check: a => {
    const model = String(a.model || '').trim();
    const ok = model && core.recordReportedModel(model, clientName);
    core.touchFrontDesk('last_check_in');
    if (ok) core.touchFrontDesk('running_model', model);
    const messages = core.readInbox('front desk', false);
    const waiting = core.listRequests().filter(r => r.decision === 'pending')
      .map(r => ({ id: r.id, project: r.project_name, wants: r.wants, role: r.role || '', why: r.why, cost: r.cost, urgent: r.urgent === 'yes', needed_by: r.needed_by || '' }));
    const projects = core.listProjects().map(p => ({
      name: p.name, status: p.status, working_on: p.workingOn, orchestrator: p.orchestrator, last_check_in: p.lastCheckIn || 'never',
      workers: core.listWorkers(p.id, p).map(w => ({ name: w.name, status: w.status, working_on: w.workingOn })),
    }));
    const blocked = projects.filter(p => p.status === 'blocked').map(p => p.name);
    const tell = waiting.length || blocked.length || messages.some(m => /urgent/i.test(m.message));
    return {
      unread_messages: messages, waiting_on_user: waiting, blocked_projects: blocked, projects,
      next: tell ? 'Tell the user about the requests waiting on them and any blocked project, in one short message. Act on the messages.'
        : messages.length ? 'Act on the messages. Nothing needs the user.' : 'Nothing new. No need to message the user.',
    };
  },
  list_workers: a => {
    const p = seen(a.project);
    const list = core.listWorkers(p.id).map(w => ({ name: w.name, model: w.model, role: w.role, folders: w.folders, status: w.status, working_on: w.workingOn }));
    return list.length ? { hands_off: p.handsOff, workers: list } : { hands_off: p.handsOff, workers: [], next: 'No workers yet. Ask the user for one with submit_request (give a role).' };
  },
  assign_task: a => {
    const p = seen(a.project);
    if (!String(a.task || '').trim()) throw new Error('Describe the task');
    return core.assignTask(p.id, a.worker, a.task, `${p.orchestrator || 'orchestrator'} (agent)`);
  },
  read_worker: a => { const { lastCheckIn, runningModel, ...w } = seenWorker(a.worker); return w; },
  update_worker: a => {
    const w = seenWorker(a.worker);
    const fields = {};
    if (a.status !== undefined) fields.status = a.status;
    if (a.working_on !== undefined) fields.workingOn = a.working_on;
    if (!Object.keys(fields).length) throw new Error('Give status, working_on, or both');
    const { lastCheckIn, runningModel, ...after } = core.updateWorker(w.key, fields, `${w.name} (worker)`);
    return after;
  },
  report_done: a => { seenWorker(a.worker); return core.reportDone(a.worker, a.summary, !!a.stuck); },
  check_request: a => { const r = core.getRequest(a.request_id); core.touchCheckIn(r.project); return r; },
  log: a => {
    const p = seen(a.project);
    const msg = String(a.message || '').trim();
    if (!msg) throw new Error('Give a message');
    core.appendLog(`${p.name} | note: ${msg} | by: ${p.orchestrator || 'agent'} (agent)`);
    return 'Logged.';
  },
};

function send(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function result(id, value) { send({ jsonrpc: '2.0', id, result: value }); }
function error(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }

function handle(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  switch (method) {
    case 'initialize':
      try {
        const info = (params && params.clientInfo) || {};
        clientName = String(info.name || '').slice(0, 60);
        core.recordConnection(info);
      } catch (e) { process.stderr.write(`harness-hub: could not record connection: ${e.message}\n`); }
      return result(id, {
        protocolVersion: (params && params.protocolVersion) || '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
        instructions: 'Tools for the user\'s Harness hub. Start every session with check_in (your project and your exact model id). Read your project card, main prompt and read_handoff before working, keep your handoff current with write_handoff, keep your card\'s status and "working on" line current, and ask for extra models with submit_request.',
      });
    case 'ping':
      return result(id, {});
    case 'tools/list':
      return result(id, { tools: TOOLS });
    case 'tools/call': {
      const name = params && params.name;
      const fn = IMPL[name];
      if (!fn) return error(id, -32602, `Unknown tool: ${name}`);
      try {
        const out = fn((params && params.arguments) || {});
        const text = typeof out === 'string' ? out : JSON.stringify(out, null, 2);
        return result(id, { content: [{ type: 'text', text }] });
      } catch (e) {
        return result(id, { content: [{ type: 'text', text: e.message }], isError: true });
      }
    }
    default:
      if (method && method.startsWith('notifications/')) return; // nothing to answer
      if (isRequest) return error(id, -32601, `Method not found: ${method}`);
  }
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch (e) { return error(null, -32700, 'Parse error'); }
  const batch = Array.isArray(msg) ? msg : [msg];
  for (const m of batch) {
    try { handle(m); } catch (e) { process.stderr.write(`harness-hub: ${e.stack || e}\n`); if (m.id != null) error(m.id, -32603, 'Internal error'); }
  }
});
rl.on('close', () => { core.flushAlerts().then(() => process.exit(0)); });
process.stderr.write(`harness-hub MCP server reading ${core.ROOT}\n`);
