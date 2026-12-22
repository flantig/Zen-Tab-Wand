---
title: "The preview"
group: "AI sorting"
order: 70
summary: "Keep or skip groups, sites and tabs before anything moves."
---

The preview, titled **Review tab plan**, lists what the AI proposes.
**Cancel**, the **x** button, <kbd>Esc</kbd> or a click outside the window discards the plan. Outside
Auto-Tidy and Brainstorm, moves made by your own rules have already happened by the time it opens.

![A preview with new groups, existing groups and title keywords](images/preview-review.png "Review tab plan | Nothing from the AI moves until you click Apply.")

## Keep or skip

- Click a **group row** to skip or restore the whole group.
- Click the dashed-underlined **name of a new group** to rename it. <kbd>Enter</kbd> or clicking away saves,
  <kbd>Esc</kbd> cancels, and an empty name keeps the old one. A name that matches another new group merges the two.
  A name that matches an existing group moves the tabs into that group. Case does not matter for matching.
- Click a **site chip** to skip or restore that site.
- Click **Show titles** to see each tab and skip single tabs.
- Under **Suggested title keywords**, click a keyword to drop or restore it. A keyword marked **!** has a warning,
  shown below the keywords.

![Suggested title keywords](images/title-terms.png)

In Review & Learn, what you keep is also saved to Group Rules, as the line under the title and the footer tell you.
Auto-Tidy saves nothing.

Tabs you skip, and tabs the AI leaves out, stay where they are when you click **Apply**.

## Try again for leftover tabs

When some tabs are set to stay in place, the preview offers to sort them into **Planned groups**, **Existing groups** or
**New groups**. The first two need Ollama.

## Brainstorm preview

In Brainstorm, saving rules is opt-in. Each site chip cycles through three states as you click it:

1. **Move** (the starting state).
2. **Skip.**
3. **Move and save** to Group Rules, marked with **+**.

Another click returns it to Move. **+ Save all** marks every site in a group that can be saved; click it again to
unmark them. A chip only has Move and Skip if there is nothing to save, for example when the rule already covers the
site. Tabs listed under **Stays in place** are not moved.

![Brainstorm site chips marked to save, and one skipped](images/preview-chips.png "Saving sites | Unmarked sites are never saved.")

If Group Rules change while the preview is being prepared or is open, run Brainstorm again to save rules.
