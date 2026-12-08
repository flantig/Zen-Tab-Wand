# `modules/ordering.mjs` — pure rule-order scoring & sorting

Zero-dependency, zero-I/O leaf module (same pattern as [module-dedupe.md](module-dedupe.md)) holding the deterministic matching and sorting primitives shared by `rules.mjs`, `pass1.mjs`, and `groups.mjs`.

## Design constraint: pure, synchronous, zero-I/O

No `Services`/`ChromeUtils`/DOM/`console` calls. Relocating `matchesDomain`, `matchesTitle`, and `getOrderedMatches` here (and re-exporting them from `pass1.mjs` and `rules.mjs`) keeps a single source of truth without pulling Firefox globals into plain-Node unit tests.

## Exports

| Name | Purpose |
|---|---|
| `matchesDomain(hostname, pattern)` | Pattern matcher (`host.com` matches bare + subdomains; `*.host.com` matches subdomains only). Re-exported by `pass1.mjs`. |
| `matchesTitle(title, term)` | Case-insensitive substring matcher for page titles. Re-exported by `pass1.mjs`. |
| `getOrderedMatches(rule)` | Returns `{ type: "domain" \| "title", value: string }[]` following `rule.matchOrder` when present (appending any domains/titleTerms not listed in it), or `[...domains, ...titleTerms]` when absent. Re-exported by `rules.mjs`. |
| `isPillActiveForMode(pillType, matchMode)` | Gates pill types by `matchMode`: `"url-only"` allows `"domain"`, `"title-only"` allows `"title"`, dual modes allow both. |
| `pillMatchesTab(pill, tabInfo)` | Evaluates one `{ type, value }` pill against `{ hostname, title }`. |
| `scoreTabForPills(tabInfo, orderedPills, matchMode)` | Returns the index (`0 .. n-1`) of the first active pill matching `tabInfo`, or `Infinity` if none match. |
| `scoreTabForRule(tabInfo, rule, matchMode)` | Convenience wrapper over `scoreTabForPills(tabInfo, getOrderedMatches(rule), matchMode)`. |
| `sortTabsForRule(items, ruleOrRules, opts?)` | Stable sort of tab items against one rule (or an array of same-named rules). `getTabInfo(item)` may return a single `{ hostname, title }` or an array (e.g., split-view wrapper scored by its minimum matching pill index). |
| `partitionGroupsForRules(groups, rules, opts?)` | Splits workspace groups into `orderedRuleGroups` (sorted by first matching row index in `rules[]`, stable on ties), `nonRuleGroups` (original relative order), and `orderedAll`. |
| `sortGroupsForRules(groups, rules, opts?)` | Returns `partitionGroupsForRules(...).orderedAll`. |

## Scoring semantics & edge cases

- **Interleaved `@` and `T` pills**: In dual-source modes (`"url-then-title"` and `"title-then-url"`), the earliest matching pill index wins regardless of source type. Dragging `T PR` ahead of `@ github.com` therefore sorts GitHub PR tabs above other GitHub tabs instead of letting source-type priority override pill position. Single-source modes (`"url-only"` / `"title-only"`) still ignore the inactive pill type.
- **Stability & `Infinity` safety**: Comparators compare `a.rank !== b.rank ? (a.rank < b.rank ? -1 : 1) : a.idx - b.idx` rather than `a.rank - b.rank` so multiple unmatched tabs (`Infinity - Infinity === NaN`) keep their exact original order at the bottom of the group.
- **Duplicate rule names**: Passing an array of same-named rules to `sortTabsForRule` concatenates their `getOrderedMatches` lists; `partitionGroupsForRules` uses the first row's index in `rules[]`.
