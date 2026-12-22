---
title: "Brainstorm"
group: "AI sorting"
order: 65
summary: "A slow, thorough sort for a first or occasional cleanup, with a preview before anything moves."
---

Brainstorm is for a big cleanup: the first time you face a pile of tabs, or every so often when things have drifted.
It reads all your tabs and suggests groups for them. It can take several minutes, so it is not meant for everyday
tidying (see [Sort modes](06-sort-modes.md) for the quicker choices).

## What you need

- [Ollama](10-install-ollama.md), picked as your engine under **AI Sorting**.
- A model that can use **Thinking**, chosen under [Connection and model](11-llm-settings.md). If yours cannot, or the
  mod cannot check, it tells you and nothing moves.

Then choose **Brainstorm** under **How should AI help?** and click the wand.

## What happens

```flow
Gather your tabs | Every tab the wand can sort, including grouped ones. Skip Domains stay out.
Sort in batches | Up to 50 tabs at a time, without Thinking. The model sees each tab's title and site.
> More than 250 tabs? | Each batch is also told group names that earlier batches used (60 by default, set with Ollama: group names to reuse).
> A batch fails? | It gets up to 3 tries. Tabs with no answer stay where they are.
Combine same names | Groups with the same name become one. Capital letters do not matter.
Merge similar groups | A Thinking pass joins groups that are about the same thing.
> The merge fails? | The names stay unmerged and the preview warns you.
Read the preview | Rename groups, skip what you do not want, or save sites to Group Rules.
Click Apply | Only now do tabs move.
```

The merge looks at up to 48 group names at a time. With more than that it takes several Thinking requests, and two
similar groups in different requests may stay apart.

In the [preview](08-preview.md) nothing is saved to Group Rules unless you mark it. Closing the preview discards the
plan.

## When something goes wrong

- **A batch gets no usable answer.** The mod asks again, up to 3 tries in all. Tabs still unanswered stay where they
  are, and the line under the preview title counts them, for example "5 stay in place, 2 failed".
- **Some tabs fit nowhere.** The model can leave a tab out on purpose. It stays where it is and is not counted as
  failed.
- **The merge step fails.** You still get a preview, with the note "Final merge failed. Check for similar groups."
  The merge is not retried.
- **Ollama cannot be reached, or no batch gets a usable answer.** The run stops and nothing moves.

## Honest limits

Brainstorm makes suggestions, and they are not always right. In testing on messy sets of tabs, some groups still mixed
unrelated things and some topics were split across two groups. Read the preview before you click **Apply**.
