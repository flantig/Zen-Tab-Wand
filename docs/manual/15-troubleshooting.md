---
title: "Troubleshooting"
group: "Help"
order: 140
summary: "Missing wand, unexpected groups, Ollama errors and how to report a bug."
---

## There is no wand

- Point at the sidebar: the wand only appears on hover.
- Restart Zen after installing.
- If you installed from source, turn on **Enable installing JS from unofficial sources** in Sine's settings. See
  [Install the mod](02-install.md).

## A click does less than expected

- Pinned, Essential, split view and glance tabs are never sorted.
- Check Skip Domains.
- With the AI off, tabs that no rule matches stay where they are.
- A tab already in a group is not moved into a brand-new AI group (except by Auto-Tidy and Brainstorm).

## A group disappeared

Groups without a rule are removed only if **Remove groups that have no rule** is on for that kind of sort (see
[Rule settings](04-group-rules.md)). Choose **Undo last sort**, then turn it off or add a rule with
the group's name.

## Error notifications

Errors appear as system notifications titled **Zen Tab Wand**. If your system hides notifications, look in the
browser console.

| Message | What to do |
|---|---|
| Ollama not reachable | Start Ollama and check the **Ollama host**. |
| Model not found | Run `ollama pull` with the model name, or correct the name in settings. |
| Model does not support Thinking | Choose a [Thinking-capable model](11-llm-settings.md). |
| Could not verify Thinking | Check that Ollama is running and the model name is right. |
| Ollama gave an unreadable answer, or could not finish | Try a smaller batch size or a different model, and check `ollama ps`. |

## Slow, stuck or out of memory

Click the wand to cancel. Then try a smaller model, a smaller batch size, or a shorter context. If a Thinking run
never produces an answer, check the [temperature](11-llm-settings.md). `ollama ps` shows whether the model is running
partly on the CPU, which is slower.

## Report a bug

Open an issue on [GitHub](https://github.com/flantig/Zen-Tab-Wand/issues). Include your Zen and Zen Tab Wand versions
and the browser console lines starting with `[ZenTabWand]` (open the console with <kbd>Ctrl</kbd> + <kbd>Shift</kbd> +
<kbd>J</kbd>). Remove private tab titles and addresses first.
