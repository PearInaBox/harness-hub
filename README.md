# Harness Hub

One page on your own computer for running a team of AI coding agents: Claude Code, Codex and Gemini CLI. You see every project, who is working on it and what they're doing, and you can talk to any agent from one place.

The hub draws your setup as a tree: **you** at the top, a **front desk** agent under you that keeps track of everything and passes your instructions on, then your **projects**. Each project has an **orchestrator** that plans the work and hands it to **workers** that do the hands-on part. When an orchestrator needs more help it sends a request: your rules file approves the routine ones, and the rest reach you.

It runs locally, uses the AI subscriptions you already pay for (or API keys, if you choose), and keeps everything as plain Markdown files you can read and edit yourself.

## What it does

- **The board.** Every project as a tile with its orchestrator, status, what it's working on, how full its chat's context window is, and the files it changed most recently. Projects that share a folder are grouped under it. You can zoom, pan and drag tiles into any order.
- **Talk to any agent.** Each agent has a chat box in the hub with a live timeline: its replies, the steps it takes, and every message to and from it, all with timestamps. A chat running in its own PowerShell window is shown live, and messages you type go to its inbox.
- **One chat per agent.** **Start** opens a chat that stays the same until you press **Reset**. **Reset + handoff** has the old chat write down where it got to, so the fresh one carries on from there. **Pause** asks it to finish its step and wait. **Continue** reopens a chat you closed.
- **Orchestrators and workers.** Orchestrators can be set **hands-off**: they plan and assign tasks with `assign_task` but can't edit files themselves. Workers do the work in the folders you give them and report back. If a worker's chat isn't open when it gets a task, the hub opens it.
- **Requests with rules.** An orchestrator that needs another worker asks for one. Your rules file decides what's approved at once and what waits for you. Urgent requests always reach you.
- **Needs you.** One panel lists what's waiting on you: requests, blocked projects, failed handoffs, chats about to run out of room, and agents that went quiet.
- **Documents.** Each project has a main prompt and a documents folder that agents can read. You can attach a copy of a file, or link a file so agents always read the latest version from where it lives.
- **Your models, your plans.** The hub finds the models your tools offer, checks which ones your plans actually include, and hides the rest. Reasoning level is set per agent, including from the chat box.
- **API keys, per agent.** Save keys for Anthropic, OpenAI or Google (or any other service), then choose for each agent whether it uses your subscription or a key.
- **A ChatGPT dot as your front desk** (optional). If you have an OpenAI dot, it can be your front desk, checking the hub on a schedule through the same tools.
- **Phone alerts and a daily summary** through the free [ntfy](https://ntfy.sh) app, a **read-only view** for someone else on your home network, and a pixel cat that shows what the front desk is doing.

## Requirements

- **Windows 10 or 11.** Starting agents opens PowerShell windows, so one-click Start is Windows-only. The rest of the hub runs anywhere Node.js does.
- **[Node.js](https://nodejs.org) 18 or newer.** There's nothing else to install: the hub has no dependencies.
- **At least one agent tool**, signed in: [Claude Code](https://docs.claude.com/en/docs/claude-code), [Codex CLI](https://developers.openai.com/codex) or [Gemini CLI](https://github.com/google-gemini/gemini-cli).

## Quick start

1. Download or clone this repository into a folder of its own, for example `D:\harness-hub`.
2. Double-click **`start-hub.cmd`**. The hub opens in your browser at `http://localhost:4317`.
3. The welcome panel walks you through setup:
   - **Set everything up** connects your installed tools to the hub (it backs up their settings first).
   - **Check which models I can use** hides models your plans don't include.
   - It also suggests folders you've already used with Claude Code or Codex, so you can pick your main folder.
4. Restart any Claude Code or Codex windows that were already open, so they see the hub.
5. Press **+** to add your first project, write its main prompt, and press **Start**.

The README's sections below explain each part; `ARCHITECTURE.md`, `PROJECTS.md` and `REQUESTS.md` go deeper.

## How it works

The hub is a small Node.js server and one web page. Agents reach it through **MCP**: setup registers the hub's tool server (`server/mcp.js`) with each tool. Agents call tools like `check_in`, `read_inbox`, `send_handoff`, `assign_task`, `report_done` and `write_handoff`, and the hub reads and writes Markdown files in its folder.

So the hub never calls a model itself, and it needs no account of its own. Your agents run in the tools you already use, on the plans you already have. The chat box runs the same tools in the background (`claude -p`, `codex exec`) so you can talk to an agent from the page.

## Where your data lives

Everything the hub knows is in plain files next to the code: `projects/`, `docs/`, `workers/`, `handoffs/`, `requests/`, `activity-log.md`, `settings.md` and so on. They're created as you use the hub.

`.gitignore` keeps all of them out of git, so you can pull updates to the code without touching your data and can't commit it by accident. The hub stays on your computer: the page only listens on `localhost`, and the read-only view (off by default) is only reachable on your home network, behind a passcode.

## API keys

**Settings → API keys** stores keys for Anthropic (Claude Code), OpenAI (Codex) and Google Gemini (Gemini CLI). It can also store any other key a tool or skill needs, given to agents as an environment variable you name.

- Agents use your subscriptions until you switch one to **Pays with: API key** in its Options or chat box.
- Keys are saved only in `api-keys.json` on your computer. The page never shows a saved key again, and keys never appear in commands, logs or the read-only view.
- Agents on a subscription never receive a key, not even one set in Windows. Claude Code always prefers `ANTHROPIC_API_KEY` when it's set, so this stops it billing a key without you knowing.
- In a PowerShell window, Claude Code asks once to approve a key.

## Good to know

- **Some parts are new and lightly tested on real setups**: Codex and Gemini CLI running on API keys, an agent opening another agent's window, and the read-only view through Windows Firewall. If something doesn't work, please open an issue with the error.
- Messages reach an agent at its next step, not mid-step: the hub can't type into a running terminal.
- A dot (or any agent outside your PC) can only reach the hub while your computer and the hub are running.
- Ordinary agent permission prompts still apply. The hub doesn't bypass them.

## Files

| Path | What it is |
| --- | --- |
| `start-hub.cmd` | Starts the hub and opens it in your browser |
| `server/web.js` | The hub's web server and page API |
| `server/mcp.js` | The tool server agents connect to |
| `server/core.js` | Projects, workers, chats, requests, handoffs, documents |
| `server/chat.js` | The chat box: runs an agent's turn and streams it to the page |
| `server/sessions.js` | Tracks each agent's chat, its window and its context window |
| `server/keys.js` | API keys |
| `server/discover.js`, `server/modelcheck.js` | Find your models and check which ones your plans include |
| `server/setup.js` | First-run setup and folder suggestions |
| `hub/index.html` | The page |
| `models.md` | Models to add by hand (usually not needed) |
| `front-desk-rules.md` | What gets approved automatically |
