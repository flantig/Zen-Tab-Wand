# `modules/groups.mjs` — Tab-group manipulation

Everything that pokes at `<tab-group>` elements: lookup, color application, dissolution, consolidation, the ungrouped-to-top sort.

## Exports

| Name | Notes |
|---|---|
| `findExistingGroup(name, workspaceId)` | Returns the group element or null. Tries the direct attribute selector first, falls back to label-only + child-tab verification. |
| `expandIfCollapsed(groupEl)` | If `[collapsed=true]`, flip to expanded. We rely on this before moving tabs in. |
| `applyGroupColor(groupEl, color)` | Two paths: named Zen color → `group.color = name` (Zen's setter wires up light/dark variants). Hex → override `--tab-group-color*` custom properties with derived `invert` and `pale` so collapsed state stays readable. |
| `applyGroupAppearance(groupEl, rule)` | Applies the rule's solid color, optional `color2` gradient, and optional icon custom property/class. |
| `clearGroupColor(groupEl)` | Strips our inline overrides. |
| `syncAllGroupColors(workspaceId, rules, root = document)` | Walks every rule-matched group in the workspace/root and either applies its rule appearance or toggles `.zao-minimal` (when minimal-style pref is on). |
| `moveUngroupedToTop(workspaceId)` | Pushes any remaining ungrouped tab to the top of the workspace's `tabsContainer`, preserving relative DOM order. |
| `dissolveStaleGroups(workspaceId, rules, { keepCollapsed })` | Moves tabs out of any group whose label isn't in the rules, then removes the empty group. `keepCollapsed` skips collapsed groups. Runs BEFORE Pass 1, only when a break-up pref asks for it. |
| `consolidateDuplicateGroups(workspaceId)` | Merges multiple groups sharing a label into the first; removes the empty duplicates. Runs FIRST so `findExistingGroup` sees a deduplicated state. |
| `sortRuleGroupsInSidebar(workspaceId, rules, opts?)` | Orders direct rule-matched `<tab-group>` folders in `tabsContainer` to match `rules[]` row order, directly below top ungrouped tabs and ahead of non-rule groups and `#tabbrowser-arrowscrollbox-periphery`. |
| `sortTabsInRuleGroups(workspaceId, rules, opts?)` | Orders tabs (and split-view wrappers) inside each rule-matched `<tab-group>`'s `.tab-group-container` by `getOrderedMatches(rule)`, preserving `.zen-tab-group-start`, label/overflow chrome, nested `zen-glance-tab`s, and collapse state. |
| `applyRuleOrdering(workspaceId, rules, opts?)` | Runs `sortRuleGroupsInSidebar` then `sortTabsInRuleGroups` and returns `{ groupsMoved, groupsSorted, tabsMoved }`. |

## Named vs hex color application

Zen's tab-group has a native `color` JS property setter that writes:
```css
--tab-group-color: var(--tab-group-color-blue);
--tab-group-color-invert: var(--tab-group-color-blue-invert);
--tab-group-color-pale: var(--tab-group-color-blue-pale);
```

So `group.color = "blue"` cascades correctly through Zen's light/dark variant system. We use this path for any color stored as a Zen palette name.

For hex, the setter would write `var(--tab-group-color-#abc)` which is undefined → no effect. We bypass the setter and override the three CSS custom properties directly with the hex (and lighter `color-mix` variants for `invert`/`pale`).

## Gradients and icons

`color2` is optional. When both `color` and `color2` are valid, `applyGroupAppearance` writes `--zao-tab-group-gradient` and `.zao-has-gradient`; CSS paints the group label with a two-color gradient. The global `gradient-style` pref chooses the direction/style and defaults to left-to-right. `color` remains the solid fallback for line/readability variables.

`icon` is optional. Emoji/text icons are stored as `--zao-tab-group-icon`; uploaded custom icons store a `custom:<id>` reference and render via `--zao-tab-group-icon-url`. Missing custom icon references render as no icon. Minimal style clears colors/gradients but keeps the icon.

`applyGroupAppearance` and minimal-style sync both route icon updates through one helper so emoji/custom/missing-icon behavior stays identical in normal and minimal modes.

## Stale group cleanup is destructive

`dissolveStaleGroups` removes any group whose label doesn't match a rule, including user-created ones, so it is off by default. With it on, a manual group is protected by keeping it collapsed (default) or by a same-named rule row.

## Why a "consolidate" pass exists

Before the find-existing-by-fallback fix, applying Pass 1 against a workspace where Zen's `tab-group[zen-workspace-id="..."]` attribute lookup failed would create new groups even though same-name ones existed. Users ended up with duplicate "Shopping" groups. Consolidation self-heals: every tidy click merges any same-name groups back into one.

## Zen DOM invariants for rule-order sorting

- **`tabsContainer` periphery & ungrouped split views**: Zen keeps `#tabbrowser-arrowscrollbox-periphery` (which holds `#tabs-newtab-button`) as the last child of `tabsContainer`. `moveUngroupedToTop` moves ungrouped `<tab>`s and top-level ungrouped split views (`<tab-group split-view-group="true">` / `<tab-split-view-wrapper>`) to the top, and `sortRuleGroupsInSidebar` anchors rule groups immediately after that top region and before non-rule groups or `#tabbrowser-arrowscrollbox-periphery` (never `appendChild`).
- **`.tab-group-container` & `.zen-tab-group-start`**: Zen renders tabs inside `.tab-group-container` after a leading `.zen-tab-group-start` sentinel, while `.tab-group-label-container` and `.tab-group-overflow-count-container` sit as siblings on `<tab-group>`. `sortTabsInRuleGroups` iterates only direct children of `.tab-group-container` so sentinels, chrome containers, and `<tab zen-glance-tab="true">` nodes nested inside `.tab-content` stay untouched. Reordering happens in place while collapsed — Zen's `#observeTabChanges` updates `aria-posinset`/`aria-hidden` automatically without expanding or transiently clearing `COLLAPSED_GROUPS_PREF`.
- **SessionStore / multi-window sync**: `click-handler.mjs` settles tab indices right after `moveUngroupedToTop` so `gBrowser.handleTabMove` snapshots accurate previous indices, and `performTabTreeMove` guards against empty `<tab-group>` / `<tab-split-view-wrapper>` containers (since `#handleTabMove` reads `previousTabStates[0]`).
