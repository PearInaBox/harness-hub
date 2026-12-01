---
default_reasoning: medium
---

# Your models

You usually don't need to touch this file. The hub finds Claude Code, Codex and Gemini CLI on this computer and lists their models by itself, and it adds any model an agent reports when it checks in.

Add a model here only if you want one the hub doesn't list, or want to name one yourself. An entry here wins over a detected model with the same name. Each model gets its own heading:

- `launch:` the command that starts it. `{reasoning}` is replaced with the chosen level and `{prompt}` with the agent's starting instructions. Leave `{prompt}` out if the tool can't take a starting prompt.
- `reasoning:` the levels it accepts, separated by commas, or `none`. Every model with levels also gets `auto`, which lets the tool choose.

`default_reasoning` above is the level new agents start with, when the model accepts it.

An example. To use it, copy these three lines to the end of the file without the indent, and put the real model id in:

    ## My Claude model
    launch: claude --model YOUR-MODEL-ID --effort {reasoning} {prompt}
    reasoning: low, medium, high, xhigh, max
