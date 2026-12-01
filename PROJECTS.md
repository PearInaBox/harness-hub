# Project cards

Each project is one file in the `projects/` folder, for example `projects/characters-and-ai.md`. The hub draws the board from these files. You normally edit them from the hub page, but they're plain Markdown you can open yourself.

## Card format

```markdown
---
name: Characters and AI
orchestrator: Claude Opus
reasoning: high
status: working        # working | idle | blocked
folder: D:\Games\MyGame
folders:
  - Content/Characters
  - Source/AI
prompt_doc: main-prompt.md
hands_off: yes
billing: subscription  # subscription | api
---

## Main prompt
Build enemy and companion behavior for the demo level.

## Working on
Tuning companion follow logic.

## Handoffs
- Needs: final HUD icons from UI and HUD
- Gives: companion state events to UI and HUD
```

## Fields

| Field | Meaning |
| --- | --- |
| `name` | The project's name on the board |
| `orchestrator` | The model leading the project. Swappable. |
| `reasoning` | The orchestrator's reasoning level, or `auto` to let the tool choose |
| `status` | working, idle or blocked |
| `folder` | Optional. The folder this project works in. Leave it out to use the main folder set at the top of the hub. |
| `folders` | The sub-folders this project works in, inside its folder. Its agents are told to change files only there. |
| `prompt_doc` | The full main prompt, a document in `docs/<project id>/` |
| `hands_off` | `yes` (the default): the orchestrator assigns work to workers and can't edit files. `no`: it may edit files itself. |
| `billing` | `subscription` (the default) or `api`: whether the orchestrator uses your plan or your API key |
| Main prompt | A one-sentence summary of the full main prompt |
| Working on | What's happening right now. Changes often. |
| Handoffs | What this project needs from or gives to other projects |

The project's workers are separate files, in `workers/<project id>/` (see `ARCHITECTURE.md`).

## Rules

- **Folders:** the hub warns when two projects claim the same folder. Moving a folder to another project is how you reassign it.
- **Who edits what:** agents update Status and Working on through `update_card`. You can too, along with everything else, from the hub.
- **Swapping the orchestrator:** the card stays; only `orchestrator` changes.
- **Ids:** the card's file name is the project's permanent id (for example `characters-and-ai`). Renaming a project changes its display name and every mention of it in its documents, but not the id, so links and folders never break.
- **Documents:** each project's documents live in `docs/<project id>/`. The full main prompt is one of them, and the handoff for its next chat is another (`handoff.md`).
