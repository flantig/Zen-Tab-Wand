---
title: "Sort modes"
group: "AI sorting"
order: 60
summary: "Review & Learn, Sort Once, Auto-Tidy, Brainstorm and Custom, including the Thinking options."
---

Pick an engine under **AI Sorting**: **Off**, **Built-in AI** or **Ollama**. With an engine on, choose an answer to
**How should AI help?**

![The AI Sorting tab with Ollama selected](images/ai-sorting-tab.png "AI Sorting | The box labelled When you click the wand always describes your current choice.")

| Mode | What happens | Saves rules |
|---|---|---|
| **Review & Learn** | Rules run first. The AI handles the rest and you review a preview. | Yes, for what you keep. |
| **Sort Once** | Rules run first. The AI groups the rest for this run only, with no preview. | No. |
| **Auto-Tidy** | Ignores your rules and regroups every tab. | No. |
| **Brainstorm** | Ollama only. A longer pass over all tabs with a Thinking model, then a preview. | Only sites you mark. |
| **Custom** | You choose each behavior yourself. | Depends on your choices. |

Tabs on your Skip Domains list are left out of every AI mode. Outside Auto-Tidy and Brainstorm, a tab that is already in
a group is not moved into a brand-new AI group, though it can move to another existing group.

## Review & Learn

With Ollama, a preview opens before AI changes are applied. With Built-in AI, if tabs only fit existing groups they
move right away (and their sites are added to those rules). A preview opens when new groups are proposed.

## Auto-Tidy

**Preview before rearranging tabs** is on by default. With it on, nothing moves until you click **Apply**, and tabs
you skip or the AI leaves out stay where they are. With it off, tabs are rearranged immediately: tabs the AI marks
as fitting nowhere are taken out of their old groups, and tabs it gives no answer for stay where they are. Either
way, groups left empty are removed.

![Auto-Tidy with its preview switch](images/ai-auto-tidy.png)

## Brainstorm

Brainstorm looks at all eligible tabs, including ones your rules match. It needs Ollama and a
[Thinking-capable model](11-llm-settings.md), and it can take a while. Nothing moves until you apply the
[preview](08-preview.md). With more than 250 tabs, later batches reuse the group names chosen so far.
See [Brainstorm](07-brainstorm.md) for the steps.

## Custom

![The Custom options](images/ai-custom.png)

| Setting | Choices |
|---|---|
| What AI organizes | **Only unmatched tabs**, or **Auto-Tidy all tabs**. |
| Existing matches (Ollama) | **Review & save site**, or **Move once**. |
| New groups | **Review & save rule**, **Group once**, or **Zen edit dialog** (Ollama). |
| Thinking (Ollama) | **Off**, **Per batch**, **Final pass**, or **Both**. |
| Group names (Ollama) | **Per batch**, or **Shared**. |

**Zen edit dialog** creates each new group and opens Zen's own group editor. No preview opens and no sites are
saved. With Built-in AI, one choice covers both existing matches and new groups.

### Thinking

- **Off:** the normal, quickest requests.
- **Per batch:** the model thinks on each request.
- **Final pass:** normal requests, then one Thinking request that combines related groups from different batches.
  It only runs when there is more than one batch.
- **Both:** per batch and final pass.

All options except Off need a Thinking-capable model. If the mod cannot confirm that yours is one, it tells you and
skips the AI step. Your rules still sort, except in Auto-Tidy, which skips rules, so nothing moves. If a final pass fails, groups stay unmerged and you are asked to check for similar ones. Read
[temperature](11-llm-settings.md) before using Thinking.

### Group names

Large sets are sorted in batches.

- **Per batch:** each batch names its groups on its own.
- **Shared:** later batches are told the names already chosen, giving fewer groups on large sets. A final pass, if
  one runs, merges only groups about the same subject.

## Suggest title keywords

Ollama can also suggest title words for your rules: **Titles only**, or **Titles + page descriptions**. Suggestions
appear in the preview, and only the ones you keep are saved. It is paused in modes that save no rules, in Zen edit
dialog mode and in Brainstorm.
