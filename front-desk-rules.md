---
auto_approve_models:
max_auto_cost: low
max_assistants_per_project: 3
---

# Front desk rules

When an orchestrator asks for another worker, the hub approves it at once only if all of these are true:

- The model it wants is on the `auto_approve_models` list above (empty means nothing is approved automatically).
- Its cost is at or below `max_auto_cost` (low, medium or high).
- The project has fewer workers than `max_assistants_per_project`.
- It is not marked urgent.

Anything else waits in the hub under "Waiting on you". Urgent requests always come to you.

To auto-approve a model, list it by the name the hub shows, one per line:

```
auto_approve_models:
  - Claude Sonnet
```

You own this file. Agents read it through the hub; they never edit it.
