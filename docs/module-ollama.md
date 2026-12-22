# `modules/ollama.mjs` (+ ollama-transport + ollama-prompts) — Pass 2 Ollama engine

The smarter Pass 2 backend. Talks to a local Ollama daemon (default `http://localhost:11434`), classifying unmatched tabs into existing groups AND inventing new groups for clusters of related tabs. Unlike the local-AI engine in `ai.mjs`, this path does the full classification — including cluster naming and an aggressive merge pass — so it's the engine to use when you want the AI to make real decisions, not just slam-dunk matches.

The implementation is split across three files for clarity:

| File | Responsibility |
|---|---|
| `modules/ollama-transport.mjs` | HTTP plumbing — fetch wrapper with timeout, host normalization, `/api/tags` readiness check, `/api/generate` JSON wrapper, warmup, error reporting. No prompt strings, no orchestration. |
| `modules/ollama-prompts.mjs` | Pure string-building. One function per prompt template: `buildClassifyPrompt`, `buildClusterPrompt`, `buildUnifiedPrompt`, `buildFreshPrompt`, `buildMergePrompt`. Plus shared formatting helpers. No DOM, no Services. |
| `modules/ollama.mjs` | Orchestrators that compose the two above. The exports the rest of the codebase imports. |

## Exports (from `ollama.mjs`)

| Name | Purpose |
|---|---|
| `runPass2Ollama(unmatched, rules, workspaceId, host, model)` | Unified classify + cluster + merge pass. Returns the standard Pass 2 plan shape `{ assignedToExisting, newGroups, skipped }`. |
| `runPass2OllamaFresh(allTabs, host, model)` | Fresh-categories mode — ignores rules entirely, lets the model invent groups from scratch. Used when `ai-new-group-behavior = "fresh-categories"`. |
| `classifyExistingGroupsBatch(tabs, rules, host, model)` | Single-pass "assign these tabs into one of these existing groups" call. Used by the preview modal's **Re-assign to existing** action. |
| `proposeTitleTermPatches(plan, rules, host, model)` | Extracts title keyword candidates from grouped tab titles, then asks Ollama which rule category each title keyword should teach. |
| `unifiedClassifyOllama` / `clusterUnmatchedNewGroups` / `mergeNewCategoriesPass` | Internal-but-exported building blocks. |
| `warmupOllama(host, model)`, `checkOllamaReady(host)`, `reportOllamaError(...)` | Re-exported from `ollama-transport.mjs` for callers that don't want to know about the split. |

## Why JSON-mode + temperature 0 + seed 42

Regular classification calls use `format: "json"`, `temperature: 0`, and a fixed `seed`. This pins outputs to be parseable JSON, deterministic (same inputs → same outputs across runs), and reproducible across model versions. The exceptions are every Thinking request (Brainstorm's final pass and the Custom Thinking options) and Brainstorm's classification retries, which leave temperature at the model default (see below). Without these, qwen2.5 frequently emits free-form text or wraps JSON in markdown fences that break the parser.

## Why a flat key-value schema for the merge prompt

Earlier merge-prompt iterations asked the model to return nested `[{name, from: [...]}, ...]` arrays. qwen2.5:1.5b consistently emitted malformed nested arrays — missing closing brackets, hallucinated extra fields. Switching to a flat `{ "OriginalGroup": "MergedTarget" }` map fixed it. Same semantic information, far higher success rate.

## Title learning

When `ai-title-learning` is `"review-save-simple"` or `"review-save-complex"`, Ollama rule-mutating flows can add reviewed `T` chips to rules. Simple mode proposes chips from title text only. Complex mode also reads local page metadata for a bounded set of tabs and can propose chips from that context. Candidate collection is intentionally small: it drops generic metadata/action words, caps metadata reads and model candidates, and asks the model to map each chip to an existing or newly named rule category. The helper can audit tabs already inside rule-named groups via `plan.titleAuditGroups`, so title proposals can appear even when Pass 2 has no unmatched tabs to move. The preview modal shows title proposals in their own section; users can skip individual chips or the whole title-rule card, and applying the modal saves only kept chips.

## Lifecycle: warmup + keep-alive

The Ollama API supports a `keep_alive` parameter on `/api/generate` that controls how long the model stays resident in VRAM after the call. We default to a long keep-alive when `ai-ollama-warmup` is enabled, so the next click doesn't pay the cold-start (~3-8s on a 7B model).

If the user enables the **Keep Ollama model warm** preference, `auto-organize.uc.mjs` calls `warmupOllama` at browser startup (only if the engine is `"ollama"`). That's a single `/api/generate` with `keep_alive` set — Ollama loads the model and holds it.

## Tunable model

The model name is user-configurable via the `ai-ollama-model` pref. Default is `qwen2.5:1.5b` for compatibility with low-end GPUs; `qwen2.5:7b` gives noticeably better grouping accuracy at the cost of ~5 GB more VRAM.

## Batching

Classification inputs larger than `ai-ollama-batch-size` (default 50, read once per operation via `getOllamaBatchSize`) run as consecutive one-at-a-time requests through `runInOllamaBatches`: 121 tabs become batches of 50, 50 and 21. This covers the unified (mixed) classifier, fresh classification (including the unified classifier's no-target fallback, which reuses the fresh worker without batching twice) and `classifyExistingGroupsBatch`, which backs the preview modal's **Re-assign to planned/existing** buttons; **Re-assign to new** uses the fresh path. Title-rule learning keeps its own candidate cap.

- Each batch runs the existing worker, including its merge pass and name-collision dedupe, so merge requests only ever list that batch's groups; there is no final merge over all batches.
- The result is one plan: assignments and skipped tabs keep input order, and new groups with the same trimmed, case-insensitive name coalesce in first-seen order across batches. Existing-group indices map back to original tab positions.
- Progress counts against the whole input (batch 2 of 3 continues from the first batch's count); non-final merge stages stay indeterminate.
- A failed or cancelled batch stops scheduling and discards every earlier Ollama result. Pass 1 rule moves already applied stay. In the preview modal a failed re-assign toasts, keeps the plan and the pending tabs, and can be retried.

## Brainstorm

Brainstorm classifies all eligible tabs, including those that match saved rules. It excludes skip-domain matches and uses the selected Ollama model. It checks `/api/show` for Thinking before generation. Brainstorm requests Thinking without structured output so Ollama can emit its separate Thinking stream. The code reads only the final answer as grouping JSON. See [Ollama Thinking controls](https://docs.ollama.com/capabilities/thinking).

Classification is sequential and caps each batch at 50 tabs, even if the configured limit is higher. It runs with Thinking off, and each row is answered with a destination or `"none"` (belongs to no group, `"skipped"` is also accepted). Each prompt includes abbreviated titles and hostnames plus up to 12 saved destinations, prioritizing rules that match the batch. With no saved rules, the prompt omits saved-destination wording and example IDs. A final pass uses the verified Thinking value to reconcile the batches. It sends each proposal ID, name, tab count and up to six keywords (84 JSON bytes), with guidance favoring broad, coherent topics. Keywords come from titles and any descriptions already on the tab data, ranked across all proposals (`modules/brainstorm-keywords.mjs`). Custom reconciliation still sends one sample title per group.

This configuration comes from one successful benchmark trial on a synthetic 120-tab fixture (`tools/zen-e2e/brainstorm-bench.mjs`), so treat its quality as indicative. Production sorts rows within each batch, unlike the benchmark order. Plans with more than 48 proposals use consecutive reconciliation windows. Groups from different windows combine when their final names match. Ollama compares proposals only within each window, so it can miss synonyms across windows.

With more than 250 eligible tabs, Brainstorm shares group names: every batch after the first is told the names earlier batches chose (cleaned with `cleanGroupName`, first seen, up to `ollama-shared-names-limit`, default 60, 10 to 500, read once per operation), and the final pass swaps the broad-topic guidance for stricter wording that merges only same-subject groups. With 250 tabs or fewer, batches name groups independently. Ollama Custom offers the same behavior as **Group names: Shared** (default **Per batch**). It covers every Custom classification batch, including preview re-assigns, and Custom's final pass. In-batch merge passes are unchanged.

Each batch gets up to three attempts. Attempts 2 and 3 send only the rows still missing or invalid, plus the names already chosen in that batch (saved picks as their `sN` IDs) and the first attempt's destination list. A timeout, empty reply or bad JSON uses an attempt. Rows never answered are unsorted: they stay in place (`skipped`, with `unsorted` as the failed subset) and the run continues. The run fails only if no row anywhere got a valid answer, or at once if all three attempts of the first batch got no HTTP reply. If a final-pass request fails, that window keeps its original names (identical names still combine) and the preview notes that the final merge failed. Attempt 1 uses temperature 0 and seed 42. Retries and the Thinking pass send no temperature, because temperature 0 with Thinking can loop until the context is full (seen on qwen3.5:4b); retries use seeds 43 and 44. Custom Thinking requests send no temperature either (seed 42). Custom has no retries, but its final pass uses the same keep-the-names fallback.

Brainstorm opens one preview after inference. The subtitle counts tabs that stay in place and failed tabs separately. Cancellation or a failed run discards the plan before tabs move.

In the preview, each proposed rule and each new hostname proposed for an existing rule starts unsaved: site chips cycle move, skip, save, and "+ Save all" marks a whole group. Applying moves the kept tabs and saves marked rule changes only for tabs that still qualify. Tabs marked skipped stay in place. A Group Rules change while the preview is open expires the approvals. Brainstorm pauses keyword learning.

In every preview mode a new group's name can be renamed in place (`modules/preview-rename.mjs`, `renameNewGroup` in `modules/preview-plan.mjs`). A case-insensitive match merges it into the other new group, or moves its tabs into the existing group (in the plan, a saved rule or a live group). Keep flags, save marks and title proposals follow the group.

Ollama Custom can use Thinking for ordinary classification and merge requests (Per batch), only for the pass that reconciles new groups across batches (Final pass), or both (Both, stored as `reconcile`). A failed final pass keeps the unmerged groups and says "Final merge failed. Check for similar groups." in the preview, or in a toast when Custom applies without one. The wand confirms Thinking once before rearranging tabs and pins the host, model, and Thinking level for the run. The extra pass reuses the bounded Brainstorm summaries, preserves direct assignments, and follows the selected Custom scope.

## Failure modes

- **Daemon not running** — `checkOllamaReady` returns `{ ok: false, errorType: "network" }`. A toast directs the user to `ollama serve` / install.
- **Model not pulled** — `/api/generate` returns an error string mentioning the model name. Surfaced as a toast.
- **Timeout** — `fetchWithTimeout` aborts via `AbortController`. Each prompt's call site decides whether to retry (we generally don't — the user can click again).
- **Bad JSON from model** — the orchestrators catch `JSON.parse` failures and treat them as "no assignments from this call", continuing with what they have. The unrecovered tabs go into `skipped` for the user to see.

## Answers and names from the model

`cleanGroupName` bounds every model-chosen name (48 characters, no control characters, not a skip word); existing group names are matched first and kept as they are. An index the model omits, or answers with an unusable name, is listed in both `skipped` and `unsorted`, so Auto-Tidy leaves it where it is. Untrusted titles, sites and snippets are compacted and JSON-quoted in prompts. The reconcile pass first combines proposals with the same name (ignoring case). Toasts show a plain message (`describeOllamaFailure`); raw errors stay in the console. Only http and https hosts are ever saved to rules.

## Local Thinking test notes

Small local tests with `qwen3.5:4b` on synthetic tabs, on one computer, with a 32k context. They are warnings, not measurements.

- With temperature 0 the final Thinking pass of Brainstorm often looped until the context filled and returned nothing.
- With the model's default sampling every run tried finished, in about 1.5 to 3 minutes on 120 tabs.
- The Thinking pass added a few points of recall (tabs that belong together ending up together) over no final pass.
- The Custom Thinking options were not tested this way.
