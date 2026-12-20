# Zen Tab Wand

A one-click tab tidier for [Zen Browser](https://zen-browser.app), installed via the [Sine](https://github.com/CosmoCreeper/Sine) mod loader. Click the wand in your toolbar, and your open tabs get sorted into groups.

![Before and after clicking the wand](docs/images/hero-before-after.png)

## Table of contents

- [How it works](#how-it-works)
- [Installing](#installing)
- [Quick start](#quick-start)
- [Growing rules from the tab right-click](#growing-rules-from-the-tab-right-click)
- [Undo](#undo)
- [AI engines](#ai-engines)
- [Setting up Ollama](#setting-up-ollama)
- [Choosing an AI model](#choosing-an-ai-model)
- [AI modes](#modes-when-ai-creates-a-new-group)
- [Other settings](#other-settings)
- [Backup & Restore](#backup--restore)
- [Privacy](#privacy)
- [Reporting bugs](#reporting-bugs)
- [Support](#support)
- [License](#license)

## How it works

Two passes:

1. **Rules first.** You define groups in settings — e.g. `Shopping` matches domains like `amazon.com`, or title keywords like `invoice`. Every open tab whose URL/title matches a rule moves into the corresponding group.
2. **AI fallback for the rest.** Tabs the rules don't cover can be sent to a local AI engine that figures out where they belong. The AI is **optional and off by default**; you choose whether to enable it.

There's no cloud component. The AI runs on your machine via [Ollama](https://ollama.com) (recommended) or Firefox's bundled ML engine (limited).

### How I reccomend using it

If I have no groups and a lot of tabs, I'll run the ai model to create a good approximation of groups. Once I have a solid foundation to work from, I can turn the ai off and add individual domains to rules manually. I find this method to be the most efficient use of ai while being most practical and precise.

## Installing

In Zen → Sine → Marketplace, search for "Zen Tab Wand" and install. Or sideload by dropping the source into your Sine mods folder.

After install, a wand icon appears in your toolbar's workspace separator. Left-click the icon to sort; click it again during an active AI run to cancel.

![Wand button in the toolbar](docs/images/wand-button.png)

## Quick start

1. Open **Settings → Zen Tab Wand**.
2. Edit the **Group Rules** table to your liking. Each group needs a name and one or more match chips: `@` chips for domains (e.g. `github.com`) and `T` chips for page-title keywords. Colors, gradients, and icons are optional.

![Choosing to filter by domain or title](docs/images/domain-title.png)

3. Click the **wand button** in the toolbar. Your matching tabs are sorted instantly.
4. (Optional) Pick an **AI engine** for tabs the rules don't cover — see below.

![Zen Tab Wand settings panel](docs/images/settings-panel.png)

Fresh installs start with a small set of editable default groups: Calendar, AI Tools, Dev, Shopping, Social, Music, and Search. Existing user rules are not overwritten when these defaults change.

## Growing rules from the tab right-click

Right-click any tab → **Add "host" to Rule…** — a submenu pops up listing every current rule. Pick one and the tab's hostname is appended to that rule's domain list. Rules already containing this hostname are listed with a ✓ and disabled. The bottom of the submenu also has a **Skip** entry that adds the hostname to the Skip Domains list.

The tab doesn't move — only the rule grows. Click the wand afterwards to actually sort tabs based on the new rule.

![Right-click "Add to Rule…" submenu](docs/images/right-click-submenu.png)

## Undo

Changed your mind after clicking the wand? Right-click the **wand button** (or any tab) and select **Undo last organize**, or press `Ctrl+Alt+Z` (`Cmd+Option+Z` on macOS) when focus is on the browser UI (outside web pages and text inputs).

Undo is tracked per workspace and reverts the most recent organize run in that workspace. It restores your previous tab order, groups, colors/gradients, icons, and collapsed states, and **never** modifies or deletes your saved Group Rules (or Skip Domains).

![Right-click "Undo last organize" menu](docs/images/undo-context-menu.png)

## AI engines

| Engine | What it does | Setup |
|---|---|---|
| **Off** | Rules only. Tabs without a matching rule stay where they are. | — |
| **Local** | Firefox's bundled tab-embedding model. Assigns tabs to existing groups and — as of v1.0.2 — can also invent new groups (Preview + Save Rule / Group Once / Fresh Rebuild). Names are derived from hostnames, intent labels, or extracted keywords. No setup. | None — built in. |
| **Ollama** | A local Ollama daemon. Assigns tabs into existing groups and invents new ones, with a merge pass and an optional interactive **Preview Only** mode where you review the plan before applying. | Install [Ollama](https://ollama.com), then `ollama pull qwen2.5:1.5b` (or a bigger model if you have the VRAM). |

The first time you pick **Local** or **Ollama** in settings, a one-shot warning modal explains the resource cost (CPU/RAM for Local, VRAM for Ollama) and asks you to acknowledge before the engine is allowed to run.

Both engines read local page metadata (`og:type`, `og:site_name`, `og:title`, and description) from open tabs and browser history with zero network requests, classifying on more than just the URL.

For Ollama, the default model is `qwen2.5:1.5b` (~1 GB, runs on most GPUs). For noticeably more accurate naming and JSON output, upgrade to `qwen3:4b-instruct-2507-q4_K_M` or `qwen3.5:4b` (4 to 8 GB VRAM) or `qwen3.5:9b` (8+ GB VRAM) in settings (see [Choosing an AI model](#choosing-an-ai-model) for more options).

## Setting up Ollama

Ollama runs entirely on your machine — no API keys, no cloud, no per-token costs. Once it's installed and a model is pulled, this mod talks to it over `http://localhost:11434`.

**macOS**

1. Download Ollama for Mac from [ollama.com](https://ollama.com).
2. Open the downloaded `.dmg`, drag **Ollama** into Applications, and launch it. You'll see a small Ollama icon in the menu bar — that means the server is running.
3. Open Terminal and pull the default model:
   ```sh
   ollama pull qwen2.5:1.5b
   ```

**Windows**

1. Download the Windows installer from [ollama.com](https://ollama.com).
2. Run `OllamaSetup.exe`. Ollama installs as a background service and starts automatically (look for the icon in the system tray).
3. Open PowerShell or Command Prompt and pull the default model:
   ```powershell
   ollama pull qwen2.5:1.5b
   ```

**Linux**

1. One-liner install (the script handles all major distros):
   ```sh
   curl -fsSL https://ollama.com/install.sh | sh
   ```
2. The installer registers a systemd service and starts it. Confirm it's running:
   ```sh
   systemctl status ollama
   ```
3. Pull the default model:
   ```sh
   ollama pull qwen2.5:1.5b
   ```

**Finishing up (all platforms)**

1. In Zen → Settings → Zen Tab Wand → **AI Sorting**, set **AI engine** to `Ollama`.
2. The default **Ollama host** (`http://localhost:11434`) and **Ollama model** (`qwen2.5:1.5b`) should already match — change the model name if you pulled something different.
3. Click the wand. The first click after browser launch takes a few seconds while the model loads into VRAM; subsequent clicks are fast.

If you have questions about Ollama itself (other models, GPU compatibility, remote hosts, etc.) head to the [Ollama project site](https://ollama.com) and its [GitHub README](https://github.com/ollama/ollama).

## Choosing an AI model

The mod ships with two engines and lets you pick any model your Ollama install can run.

| Engine / model | Size on disk | What it can do | System impact |
|---|---|---|---|
| **Local** (`Mozilla/smart-tab-embedding`, built in) | ~100 MB | Assigns tabs to existing groups and can create simple hostname/intent-based groups. | Light, CPU only |
| `qwen2.5:1.5b` (default) | ~1 GB | Decent clustering, simple names. | Small, ~1.5 GB VRAM |
| `qwen3:4b-instruct-2507-q4_K_M` | ~2.5 GB | Fast, accurate naming and JSON output. Recommended for 4 to 8 GB GPUs. | Medium, 4 to 8 GB VRAM |
| `qwen3.5:4b` | ~3.3 to 4 GB | Strong 4B general model with clean topic naming (requires Ollama 0.17+). | Medium, 4 to 6 GB VRAM |
| `qwen3:4b-instruct-2507-q8_0` | ~4.3 GB | Higher-precision 4B non-thinking model. Great for 8+ GB GPUs. | Mid, 8+ GB VRAM |
| `ministral-3:8b` | ~6.0 GB | Strong 8B non-thinking alternative (requires Ollama 0.13.1+). | Mid-high, ~8 to 10 GB VRAM |
| `qwen3.5:9b` | ~6.6 GB | High-accuracy 9B clustering and naming (requires Ollama 0.17+). | Mid-high, ~8 to 10 GB VRAM |
| `gemma3:12b` | ~8.1 GB | Strong semantic grouping on ambiguous titles. | High, ~12 GB VRAM |
| `qwen3:30b-a3b-instruct-2507-q4_K_M` | ~19 GB | Top quality; fast MoE with 3.3B active parameters. | Workstation, 24+ GB VRAM |

**Note:** Zen Tab Wand automatically sends `think: false` (supported in Ollama 0.9+) so thinking-capable models like `qwen3.5:*` respond quickly without chain-of-thought delays. On older Ollama versions, stick to natively non-thinking tags (`qwen2.5`, `qwen3:*-instruct-2507-*`, `ministral-3`, `gemma3`).

## Modes when AI creates a new group

Applies to both engines. The Local engine supports **Preview + Save Rule**, **Group Once**, and **Fresh Rebuild**; Ollama supports all five.

| Mode | What happens |
|---|---|
| **Preview + Save Rule** | AI shows a preview, then creates kept groups AND saves new rules with the tabs' hostnames. Rules grow over time. Local applies this directly without a preview. |
| **Group Once** | AI creates the group, no rule saved. Fast, no confirmation. |
| **Zen Edit Prompt** (Ollama only) | Opens Zen's edit modal for each new group so you can rename/recolor. |
| **Fresh Rebuild** | Re-tidies **all** tabs into fresh categories, ignoring your rules. Like Arc Browser's Tidy. Local Fresh names clusters from a shared hostname (e.g. `Github & Gitlab`), an intent label (e.g. `Reading`), or extracted keywords (e.g. `Yu-Gi-Oh`) depending on the strongest signal in the cluster. Ollama Fresh runs a third-phase fuzzy-name dedupe that catches near-duplicates like `Content Unavailable` + `Content Unavailability`. |
| **Preview Only** (Ollama only) | Shows the proposed plan in a modal first. You toggle each group keep/skip, optionally click "Re-assign" to redo the unkept tabs, then Apply. It applies groups but does not save new domain rules. |

## Modes when AI matches an existing group

| Mode | What happens |
|---|---|
| **Move + Save Domain** | Moves the tab into the matched group and adds its domain to that group's saved rule. |
| **Move Once** | Moves the tab now but does not update saved rules. The same tab may need AI again later. |

![Preview Only modal](docs/images/plan-mode-modal.png)

Ollama can also propose reviewed title chips (`T`) when **AI title learning** is set to **Review and Save (Simple)** or **Review and Save (Complex)**. Simple proposes chips from tab titles only; Complex also reads local page metadata from open tabs and browser history and proposes chips from that context. Proposed title chips appear in a separate title-rules section of the preview modal and are saved only when kept. Click a title chip to skip just that chip, or click the title-rule card to skip the whole proposal. Local Fresh Rebuild uses titles as transient clustering context but never saves title terms.

![Title chip plan mode](docs/images/title-chips.png)

### Stickiness in Preview + Save Rule / Move + Save Domain

In Ollama **Preview + Save Rule** (new group) and **Move + Save Domain** (existing group) modes, tabs already sitting in a group you organized by hand won't be pulled out into a brand-new AI-invented group. They can still move into another *existing* group if the AI is confident. This keeps your manual organization from getting churned every time you click the wand.

## Other settings

- **Skip Domains** — a list of hostnames the wand should never touch. Tabs matching any pattern get ejected from any group and parked at the top of the workspace on every click. Useful for tabs you want to always keep visible and ungrouped. Grow the list from a tab right-click → **Add "host" to Rule…** → **Skip**.
- **Rule matching priority** — choose URL only, Title only, URL then Title, or Title then URL. The rule list is still first-match-wins within whichever source is being checked.
- **Custom Icons** — upload local image icons and manage the custom-only picker list. Recommended 128x128; uploaded icons are resized if different, stored locally, and can be assigned from the rule icon picker.
![Custom Icon Upload](docs/images/custom-emoji.png)
- **Strict rule enforcement** — when on, tabs sitting inside a group without any currently matching rule get ejected to the top on every wand click. It uses the active Rule matching priority, so title-only mode enforces title matches instead of domain matches. Off by default.
- **Follow Group Rules order** — when on (default), clicking the wand arranges rule-matched groups top-to-bottom beneath ungrouped tabs to match your Group Rules table, and arranges tabs inside each group to match that rule's chips (ties keep relative order; unmatched tabs sit at the bottom). Turn off to keep manual group and tab positions while still grouping tabs.
- **Gradient style** — choose how two-color group gradients are drawn. Left to right is the default.
- **Progress indicator style:** choose how active runs animate on the workspace separator: **Accent Shimmer fill**, **Solid separator line fill**, or **Stop square with progress ring**. Accent Shimmer and Solid fill include an inline color picker swatch beside the dropdown; the ring style follows each workspace's foreground color automatically. Progress advances monotonically as rules and streamed Ollama or Local AI passes sort tabs, settles briefly at 100% on completion, and clicking the wand again during an active run cancels it (after a brief 400ms double-click guard).
- **Fill progress by tabs sorted:** on by default. Fills the progress indicator monotonically as rules and AI passes sort tabs; turn off for the classic continuous scrolling/spinning animation during AI runs without Pass 1 fill or completion dwell.
- **Minimal style** — strips the colored backgrounds and gradients from groups for a flatter look. Rule icons stay visible.
- **Keep Ollama model warm** — preloads the model at browser startup and keeps it in VRAM between clicks. Faster, but uses VRAM continuously.
- **AI title learning:** Ollama-only. Simple proposes chips from tab titles; Complex also proposes chips from local page metadata. Reviewed title chips can be added to existing or new title-only rules during modal-confirmed rule growth.
- **Local AI batch size** — only used when there are more than 75 unmatched tabs. The Local engine switches into a chunked pipeline that dedupes by hostname (one embedding per unique domain) and yields between batches so the browser stays responsive. Smaller batches = gentler on CPU, larger = faster. Above 500 unmatched tabs a confirmation modal appears before the AI pass runs.
- **Rule & chip reordering** — drag the `⋮⋮` handle on the left of any row in the Group Rules table to reorder rules (controls both match priority and sidebar group order), and drag `@`/`T` chips within a rule to control tab order inside that group when **Follow Group Rules order** is on.
- **Persistent collapsed groups** — collapsed/expanded state of every tab-group is saved and re-applied across browser restarts (Zen's own session save drops this).

## Right-click menus

- **On a tab** — `Add "host" to Rule…` opens a submenu listing every current rule plus a **Skip** entry. Rules already containing the hostname show a checkmark and are disabled.
- **On a tab-group header** — `Dissolve group` removes the group container and leaves its tabs in place at the top of the workspace. Useful when an AI-invented group missed the mark.
- **On a tab or the wand button:** `Undo last organize` reverts the active workspace's tab and group layout from the most recent wand run (also available via `Ctrl+Alt+Z` / `Cmd+Option+Z`).

## Backup & Restore

Inside the settings panel under **Backup & Restore**:

- **Export** saves your rules, skip domains, and uploaded custom icons as a JSON file in your default Downloads folder, named like `wand-backup-6groups-20260519-223045.json` (mod prefix + rule count + UTC timestamp). The file also appears in Firefox's downloads panel (`Ctrl+Shift+Y`).
- **Import…** replaces the included lists from a JSON file you pick. Accepts either the current `{ "rules": […], "skipDomains": […], "customIcons": […] }` shape or a legacy bare rules array. If an imported rule references a missing custom icon, that rule's icon is cleared.

## Privacy

- Rules, colors, gradients, icons, and uploaded custom icon data are saved in your Zen browser prefs. Local only.
- The Local AI runs on-device using Firefox's ML engine (it downloads the `Mozilla/smart-tab-embedding` and `Mozilla/smart-tab-topic` models from Hugging Face once on first use, then runs locally).
- The Ollama engine talks only to `localhost:11434` (or whatever Ollama host you configured).
- Page metadata (`og:type`, `og:site_name`, `og:title`, and description) is read locally from open tabs and Firefox's Places history cache with zero network requests. Unloaded tabs are never woken, and no cookies or page requests are sent to destination sites.

## Reporting bugs

Open an issue on the source repository. Helpful to include the **Browser Console** log (Ctrl+Shift+J) around the time of the bug — the mod logs detailed diagnostics with the prefix `[ZenTabWand]`.

## Support

If Zen Tab Wand saves you time, you can support development here: [♥ Support via PayPal](https://paypal.me/tangysalmon).

## License

MIT.
