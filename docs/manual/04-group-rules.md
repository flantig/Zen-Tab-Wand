---
title: "Group Rules"
group: "Using the wand"
order: 40
summary: "Create groups, add site and title matches, and control which rule wins."
---

Group Rules is the table at the top of the settings window. Each row is one group.

## Add a group

1. Click **+ Add group** and type a name.
2. Click **+@** to add a site, such as `example.com`, or **+T** to add words from a page title.
3. Press <kbd>Enter</kbd> to add it, or <kbd>Esc</kbd> to cancel.

![Site chips (@) and a title chip (T)](images/match-chips.png "Match chips | A group needs a name and at least one match before it does anything.")

## How matching works

| Chip | Matches |
|---|---|
| `@ example.com` | `example.com` and its subdomains, such as `docs.example.com`. |
| `@ *.example.com` | Subdomains only, not `example.com` itself. |
| `T invoice` | Any page title containing "invoice", ignoring case. |

Under **Rule Behavior**, **Rule matching priority** chooses what is checked: **URL only**, **Title only**,
**URL then Title** (the default) or **Title then URL**. If two rules match, the one higher in the table wins.

## Reorder, edit and remove

- Drag the handle at the left of a row to change its priority and the order of the groups in the sidebar.
- Drag chips within a row to change the order of tabs inside that group.
- Click the **x** on a chip to remove it.
- Click the **x** at the end of a row to remove the group. If it has chips, click **Remove?** to confirm.

## Colors and icons

To use a gradient, choose a **Gradient style** under
[Appearance](12-appearance.md) and add up to three colors.

![The color picker for a group](images/color-popover.png "Pick a color | Click the color circle to pick a preset or type a hex value.")
![The emoji picker](images/emoji-picker.png "Pick an icon | Click the icon next to the color to choose an emoji or one of your custom icons.")

## Rule settings

Under the **Rule Behavior** tab:

![Rule Behavior settings](images/rule-behavior.png)

- **Follow Group Rules order** (on by default): arranges groups, and the tabs inside them, to match the table.
- **Strict rules** (off by default): on each click, tabs that a group's rule does not match are moved out
  of that group. Groups with no saved rule are not touched. Auto-Tidy does its own regrouping instead.

**Remove groups that have no rule** moves the tabs of a group that is not in Group Rules to the top of the
workspace and removes the group. **Undo last sort** brings it back.

- **When sorting with AI off** (off by default).
- **When sorting with AI on** (off by default): does not apply during Auto-Tidy sorts.
- **Keep collapsed groups** (on by default): a collapsed group is never removed.
