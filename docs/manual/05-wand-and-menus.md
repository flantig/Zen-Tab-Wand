---
title: "Wand, undo and right-click menus"
group: "Using the wand"
order: 50
summary: "What a click does, how undo works, and the items added to Zen's menus."
---

## What a click does

With the AI off, a click:

1. Merges groups that share a name.
2. Removes groups that have no rule, only if you [turned that on](04-group-rules.md).
3. Moves [Skip Domains](13-backup-and-restore.md) tabs to the top of the workspace, above groups.
4. Moves matching tabs into their groups, creating groups as needed.
5. Puts ungrouped tabs at the top and, if **Follow Group Rules order** is on, sorts to match your table.

With an AI engine on, the same applies under its own setting, and the tabs that no rule
matched go to the AI. What happens next depends on the [AI mode](06-sort-modes.md).

Two exceptions:

- **Auto-Tidy** merges groups and moves Skip Domains tabs only when it applies. Cancel the preview, or let the AI
  step fail, and nothing moves.
- **Brainstorm** does not merge groups that share a name or move Skip Domains tabs. It only leaves those tabs out.

While a run is working, the sidebar shows progress and a second click cancels it. Tabs that your rules already moved
stay moved; use Undo if you want them back.

## Undo

Right-click the wand, a tab or a group name and choose **Undo last sort**, or press <kbd>Ctrl</kbd> +
<kbd>Alt</kbd> + <kbd>Z</kbd> (<kbd>Cmd</kbd> + <kbd>Option</kbd> + <kbd>Z</kbd> on macOS). The shortcut works when
the browser itself has focus, not a web page or a text field.

![Undo last sort in the right-click menu](images/undo-menu.png)

- Undo reverses the most recent run in that workspace: tab order, groups, colors, icons and collapsed state.
- It never changes your Group Rules or Skip Domains. If a run saved rules, remove them in settings.
- There is one level of undo, and it is not kept after Zen restarts.

## Add a site to a rule

Right-click a tab and choose **Add "site" to Rule...**, then pick a group. The site is added to that rule. Groups
that already list it are checked and greyed out. **Skip** at the bottom adds it to Skip Domains instead.

![The Add to Rule submenu](images/add-to-rule-menu.png "Add to Rule | The tab does not move until you click the wand.")

## Remove a group

Right-click a group name and choose **Remove group (keep tabs)**. Its tabs move to the top of the workspace and the group
disappears.

![Remove group in the right-click menu](images/dissolve-menu.png "Remove group | The rule stays, so the next click can create the group again.")
