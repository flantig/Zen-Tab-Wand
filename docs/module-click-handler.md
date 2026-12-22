# `modules/click-handler.mjs` — Tidy-click orchestrator

The function the toolbar button invokes. Sequences all the passes.

## Export

| Name | Notes |
|---|---|
| `handleOrganizeClick()` | async. Idempotent: clicking with nothing to do is a no-op. |

## Sequence

```
1.  wiggleButton()                    — 600ms wand animation for feedback
2.  consolidateDuplicateGroups(ws)    - merge same-named groups (fresh-like
                                        modes: only right before they apply)
3.  loadRules() + readSkipDomainsPref()— pref → file → defaults; + skip-domain patterns
4.  dissolveStaleGroups(ws, rules)    - only if the break-up pref for this kind
                                        of sort is on (never in fresh/preview modes):
                                        move tabs out of non-rule groups to the top,
                                        skipping collapsed groups when kept
5.  getEligibleTabs()                 — fresh enumeration after #4
6.  skip-domain parking               — tabs matching the skip list are moved
                                        to the top via moveTabsToTop, excluded
                                        from the rest of the pipeline (fresh-like
                                        modes: moved only when they apply)
7.  runPass1(tabs, rules)             — plan moves for non-skipped tabs
8.  console.groupCollapsed(...)       — dry-run logging
9.  applyPass1(byGroup, ws, rules)    — execute moves (skipped in fresh-like AI modes)
10. strict-rule ejection              — if strict-rules pref is on, eject any
                                        tab unmatched by URL/title rules that is
                                        still in a rule-named group (never an
                                        unruled group)
                                        via moveTabsToTop
11. getAIEngine() === "off" ? skip Pass 2 : continue
12. setButtonThinking(true)           — start wand pulse animation
13. runPass2()                        — branches on engine:
       "local"  → ai.mjs runPass2()       (existing groups or simple new groups)
       "ollama" → ollama.mjs runPass2Ollama() OR runPass2OllamaFresh()
                  depending on ai-new-group-behavior
14. Preview gate (if applicable):
       Preview Only always opens showPreviewModal(plan). Ollama rule-mutating
       flows (Review & save site existing rules and/or Review & save rule new rules) also open it
       so the user can approve rule changes first. If AI title learning is
       enabled, reviewed T chips are attached here before the modal opens; this
       can also open an audit-only modal for tabs already sitting in rule-named
       groups. Modal returns the user-edited plan. Apply waits for confirmation.
15. applyPass2(plan, ws, rules)       — execute moves; create new groups;
                                        optionally grow rules array
16. (fresh-categories mode) move AI-skipped tabs out of their old groups
       (never in Preview Only or any other preview: skipped or excluded
       tabs stay exactly where they are; tabs the model never answered for,
       `plan.unsorted`, also stay); fresh-like modes then dissolve any group
       with zero tabs
    setButtonThinking(false)          — restore wand in Pass 2's finally block
17. moveUngroupedToTop(ws)            — ungrouped tabs + ungrouped split views go to top
    (steps 17 to 19 are skipped in a fresh-like run that applied nothing)
18. applyRuleOrdering(ws, rules)      — if !isFreshLike && isRuleOrderSortEnabled(),
                                        settles tab indices then orders rule-matched
                                        folders by rule row order and tabs inside each
                                        rule group by chip order
19. syncAllGroupColors(ws, rules)     — push colors onto ALL rule-matched groups
20. logNestingDiagnostic()            — warn if any tab-group ended up nested
                                        (a Zen DOM-API edge case)
21. gZenWorkspaces.updateTabsContainers() + read gBrowser.tabs.length
                                      — tab-list settle: rebuild Firefox's _tPos
                                        cache so the first drag attempt on a
                                        sorted tab works (avoids Windows
                                        "sticky-drag" symptom).
22. console.groupEnd()
```

## Why dissolve runs BEFORE Pass 1

If a rule named "Calendar" gets renamed to "Schedule":
- `Calendar` is no longer in the rules → dissolved → its tabs land at the top, ungrouped
- Pass 1 then sees these tabs as ungrouped (no `currentGroup`)
- If their hostname matches a rule (e.g. the new `Schedule`), they get moved into Schedule

Without dissolve, the tabs would still be inside `Calendar` and Pass 1 would have to also handle the rename. Dissolve is opt-in: with the defaults, `Calendar` stays and Pass 1 moves only the tabs that match a rule.

## Logging output

Every click produces a collapsed console group with:
- Per-tab assignment table (action column shows leave/stay/move/group)
- Pending moves by group
- Unmatched tabs (left in place)
- Apply result counts
- Color-sync count

Useful for debugging "why didn't my tab get grouped?" type questions — the assignment table shows exactly which rule matched (or didn't).
