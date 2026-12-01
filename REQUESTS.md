# Requests, rules and the activity log

## The request form

When an orchestrator needs help, it asks for another worker with the `submit_request` tool. Every request uses the same fields:

```markdown
from: Claude Opus
wants: Claude Sonnet             # the model, as the hub names it
role: Animation hookup           # becomes the worker's name if approved
why: Wire the new run cycle into the character blueprint
cost: low                        # low | medium | high
needed_by: Friday
urgent: no                       # yes only for a blocked build or a spend limit about to be hit
```

A fixed form lets the hub check a request against the rules mechanically, and lets you read one on your phone in a few seconds. Models your plans don't include can't be requested.

## The rules file

`front-desk-rules.md` says what the hub may approve without asking you:

```markdown
---
auto_approve_models:
  - Claude Sonnet
max_auto_cost: low
max_assistants_per_project: 3
---
```

A request is approved at once only if **all** of these are true:

- The model it wants is on `auto_approve_models` (an empty list approves nothing).
- Its cost is at or below `max_auto_cost`.
- The project has fewer workers than `max_assistants_per_project`.
- It isn't marked urgent.

Anything else waits for you under **Needs you** in the hub. Urgent requests also alert your phone straight away.

You own this file. Agents can read the rules through the hub; they can't edit them, and no agent (including the front desk) can approve a request. When a request is approved, the hub adds the worker to the project and tells the orchestrator.

## The activity log

`activity-log.md` is one file with one line per event: every request and decision, plus changes to projects, workers, chats and settings. Request lines use the same form:

```markdown
2026-11-26 14:05 | Characters and AI | request r-20261126-140502-k7q2 | from: Claude Opus | wants: Claude Sonnet | why: run cycle hookup | cost: low | urgent: no | decision: approved | decided_by: front desk
```

- `decision`: approved, denied or pending
- `decided_by`: `front desk` when the rules approved it automatically, `me` when you decided it

This is what makes "who decided what" answerable later.
