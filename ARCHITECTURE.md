# Architecture

## The tree

```
You
 └── Front desk          (a model the hub starts, or your ChatGPT dot)
      ├── Project: Build and packaging     orchestrator: a Codex model
      ├── Project: Characters and AI       orchestrator: a Claude model
      │     ├── Worker: Behavior coder     (does hands-on work in its folders)
      │     └── Worker: Animation hookup
      └── Project: UI and HUD              orchestrator: a Claude model
```

Names are examples. The shape is what matters.

## Roles

| Role | What it is | Who creates it |
| --- | --- | --- |
| **You** | The only final authority. You approve what the rules don't, and only you change projects, folders and settings. | n/a |
| **Front desk** | Keeps track of every project, passes your instructions to orchestrators, answers their questions and tells you what needs you. A role, not a model: it can be any model the hub starts, or a ChatGPT dot. | You |
| **Orchestrator** | Leads one project. When the project is *hands-off* (the default), it plans and assigns work but can't edit files itself. | You (one per project) |
| **Worker** | Does a project's hands-on work in the folders you give it, takes tasks from its orchestrator and reports back. | You, or the hub when you (or the rules) approve an orchestrator's request |
| **Helper agents** | Short-lived helpers a tool starts inside one chat (for example Claude Code's subagents). The hub doesn't track them. | The agent itself |

## Who controls what

- **Projects belong to you.** An orchestrator can be swapped without changing the project.
- **Settings are yours.** Only you, from the hub page, can rename projects, change orchestrators or workers' models, edit the main prompt, change folders, decide requests and change settings. Agents can only update their own status and "working on" line, and keep their own handoff.
- **Folders are instructions, not a lock.** Each agent's starting instructions name the folders it may change, and the hub warns when two projects claim the same folder. Nothing stops an agent from writing elsewhere except those instructions (and, for hands-off orchestrators, the missing file-editing tools).
- **Hands-off orchestrators** start without Claude Code's file-editing tools, or with Codex in read-only mode. They can still read files and run commands.

## How requests work

An orchestrator that needs another worker sends a request with `submit_request` (see `REQUESTS.md`). Nothing decides it except the hub's rules and you:

- **Within the rules file:** the hub approves it at once, records it as `decided_by: front desk` (meaning the front desk's rules approved it), adds the worker to the project, and tells the orchestrator.
- **Outside the rules file:** it waits for you under **Needs you**, and reaches your phone if alerts are on.
- **Urgent:** never approved automatically. It always waits for you and alerts you straight away.

The front desk agent can see requests and remind you about them, but it can't approve or deny them. The rules approve, or you do.

Urgent has a high bar: a blocked build, or a spend limit about to be hit. If everything can be urgent, nothing is.

## How agents reach the hub (MCP)

The hub runs a small MCP server (`server/mcp.js`). Setup registers it with Claude Code, Codex and Gemini CLI, so agents call the hub as a tool. The hub never calls a model's API itself: agents run in their own tools, on your subscriptions or the API keys you choose.

| Tool | What it does |
| --- | --- |
| `check_in` | Start of every chat: which project, worker or "front desk" this is, and which exact model. Returns the card, any unread messages and, for orchestrators, their workers. |
| `desk_check` | The front desk's routine check in one call: unread messages, requests waiting on you, blocked projects, every project's status |
| `list_projects` | Every project with its orchestrator and status |
| `list_models` | The models agents can ask for, and which the rules approve automatically |
| `read_card` | A project's summary, folders, handoffs and workers |
| `read_main_prompt` | The project's full main prompt |
| `list_docs`, `read_doc` | The project's documents, including linked files (read only) |
| `update_card` | An orchestrator's own status and "working on" line |
| `submit_request`, `check_request` | Ask for another worker; see whether it was approved |
| `list_requests` | For the front desk: requests waiting on you, and recent decisions |
| `send_handoff`, `read_inbox` | Send a message to another agent; read your own messages |
| `read_handoff`, `write_handoff` | Read the handoff the last chat left; keep your own up to date |
| `list_workers`, `assign_task` | Orchestrators: see your workers; give one a task |
| `read_worker`, `update_worker`, `report_done` | Workers: your role and folders; your status; tell your orchestrator a task is done or you're stuck |
| `log` | Add a line to the activity log |

## What the hub can start, and what it can't

MCP works one way: agents call the hub; the hub can't call into a chat that's already running.

- **The hub can open a new chat.** Your **Start**, **Reset** and **Continue** buttons open one in a PowerShell window, and the chat box runs one in the background. When an orchestrator calls `assign_task` and the worker has no chat open, the hub opens one, and the worker reads the task first.
- **The hub can't interrupt a running chat.** A message for an agent whose chat is already open (from you, the front desk or another agent) goes to its inbox, and the agent reads it at its next step. Its instructions tell it to check after every step.
- **The hub can't start a ChatGPT dot.** A dot checks the hub on its own schedule, so messages to it wait for its next check.

## The front desk

When the front desk is a model the hub starts, it runs in the hub's own folder like any other chat. It checks in as "front desk", reads every card, its inbox and the requests, and sends instructions to orchestrators with `send_handoff` from "front desk". When it's a ChatGPT dot, it does the same through `desk_check` on a schedule, using rules you paste into it from the hub.

Either way it can't approve requests or change settings: those stay with you in the hub.

## Workers

A worker is a file in `workers/<project id>/<worker id>.md` with its name, role, model, reasoning, folders and status. Its chat, inbox and handoff use the key `<project id>~<worker id>`, and agents name it as `Project/Worker`. Tasks and reports are ordinary messages, so they show in the activity log and in the chat box timelines.

`sessions.json` records each agent's chat. It's written by both the hub and the agents' MCP server (which opens a worker's chat when it gets a task), so each re-reads it when the other has changed it.

## Principles

1. **Files are the source of truth.** The page reads them. Nothing important lives only on a screen.
2. **One log for everything.** Every request, decision and change gets a line, including urgent ones.
3. **Fixed shapes.** Cards, requests and log lines use the same fields every time, so they're quick to read and easy to search.
4. **Least access.** Each agent gets only the folders and models it needs.
5. **Keep a way around the front desk.** The front desk is a choke point, so its rules sit in a plain file you can read, and urgent requests go straight to you.
