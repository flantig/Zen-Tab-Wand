# Zen Tab Wand

A one-click tab tidier for [Zen Browser](https://zen-browser.app), installed with the [Sine](https://github.com/CosmoCreeper/Sine) mod loader. Click the wand and your open tabs get sorted into groups.

**[Read the user manual](https://pelicanhouse.cc/zen-tab-wand/manual)** (sources in [docs/manual](docs/manual/01-overview.md)).

![Sidebar before and after clicking the wand](docs/images/hero-before-after.png)

## Table of contents

- [How it works](#how-it-works)
- [Installing](#installing)
- [Quick start](#quick-start)
- [Adding rules from a tab](#adding-rules-from-a-tab)
- [Undo](#undo)
- [AI sorting](#ai-sorting)
- [AI modes](#ai-modes)
- [Setting up Ollama](#setting-up-ollama)
- [LLM settings](#llm-settings)
- [Other settings](#other-settings)
- [Backup and restore](#backup-and-restore)
- [Privacy](#privacy)
- [Reporting bugs](#reporting-bugs)
- [Support](#support)
- [License](#license)

## How it works

1. **Rules first.** You define groups in settings. For example, `Shopping` can match domains like `amazon.com` or title keywords like `invoice`. Every open tab that matches a rule moves into that group.
2. **AI for the rest (optional).** Tabs the rules do not cover can be sent to a local AI engine. It is off until you turn it on.

There is no cloud component. The AI runs on your machine, through [Ollama](https://ollama.com) (recommended) or Firefox's built-in ML engine (limited).

### How I recommend using it

If I have no groups and a lot of tabs, I run the AI to create a good approximation of groups. Once I have a solid foundation to work from, I turn the AI off and add individual domains to rules by hand. I find this to be the most efficient use of AI while staying practical and precise.

## Installing

In Zen, open Sine's Marketplace, search for "Zen Tab Wand" and install it. You can also sideload it by dropping the source into your Sine mods folder, then turning on **Enable installing JS from unofficial sources** in Sine's settings and restarting Zen.

A wand appears on the workspace separator when you hover the sidebar. Click it to sort. Click it again during a run to cancel.

![The wand button in the sidebar](docs/images/wand-button.png)

## Quick start

1. Open the Zen Tab Wand settings from Sine's mods page in Zen's settings.
2. Edit the **Group Rules** table. Each group needs a name and at least one match chip: `@` chips match sites (`github.com`), `T` chips match words in the page title. Colors, gradients and icons are optional.

   ![Site and title chips](docs/images/domain-title.png)

3. Click the wand. Matching tabs are sorted.
4. Optional: pick an [AI engine](#ai-sorting) for the tabs your rules do not cover.

![Zen Tab Wand settings](docs/images/settings-panel.png)

New installs start with editable groups: Calendar, AI Tools, Dev, Shopping, Social, Music and Search. Your own rules are never overwritten when these defaults change.

## Adding rules from a tab

Right-click a tab and choose **Add "site" to Rule…**, then pick a rule. The tab's site is added to it. Rules that already have the site show a check mark and are disabled. **Skip** at the bottom adds the site to Skip Domains instead.

The tab does not move until you click the wand.

![The Add to Rule submenu](docs/images/right-click-submenu.png)

## Undo

Right-click the wand or any tab and choose **Undo last sort**, or press `Ctrl+Alt+Z` (`Cmd+Option+Z` on macOS) while the browser UI has focus (not a web page or a text field).

Undo works per workspace and reverts that workspace's most recent run: tab order, groups, colors, icons and collapsed state. It never changes your saved Group Rules or Skip Domains.

![The Undo last sort menu item](docs/images/undo-context-menu.png)

## AI sorting

Choose the engine under **AI Sorting** in settings.

| Engine | What it does | Setup |
|---|---|---|
| **Off** | Rules only. | None. |
| **Built-in AI** | Firefox's on-device tab model. Adds tabs to existing groups and creates simple new ones, named from hostnames or keywords. | None. |
| **Ollama** | A local LLM. Adds tabs to existing groups, creates and merges new ones, and unlocks Brainstorm. | [Set up Ollama](#setting-up-ollama). |

The first time you pick Built-in AI or Ollama, a short warning explains what it uses on your machine (CPU and RAM, or VRAM).

Both engines can use page details (`og:type`, `og:site_name`, `og:title` and description) already stored by your browser, without making any web requests.

## AI modes

Pick the AI mode, which is what the wand does under **How should AI help?**

| Mode | What happens |
|---|---|
| **Review & Learn** | Shows a preview. Kept groups and sites are saved as rules. With Built-in AI, existing matches move right away and the preview opens only for new groups. |
| **Sort Once** | Groups unmatched tabs for this run only. Saves nothing. |
| **Auto-Tidy** | Like Arc's Tidy: ignores your rules and re-sorts every tab into fresh groups. **Preview before rearranging tabs** is on by default, and nothing moves until you apply it. |
| **Brainstorm** (Ollama only) | A slower, more thorough pass over all eligible tabs using a Thinking-capable model. |
| **Custom** | Mix your own choices (below). |

Tabs on your Skip Domains list are left out of every mode. Outside Auto-Tidy and Brainstorm, a tab you already grouped is not pulled into a brand-new AI group, though it can still move to another existing group.

![The preview before applying](docs/images/plan-mode-modal.png)

In the preview, click a group or site to skip it, or click a new group's name to rename it. For tabs that stay in place you can ask Ollama to try again with planned, existing or new groups.

### Brainstorm

Brainstorm looks at all eligible tabs, including ones your rules already match, and takes your saved rules into account. It sorts in batches of up to 50 with Thinking off, then runs a final Thinking pass to merge related groups. With more than 250 tabs, each batch also reuses the group names chosen so far, and the final pass merges only groups about the same subject. Nothing moves until you apply the preview.

Saving rules is opt-in. Click a site chip to cycle it through move, skip, and move and save to Group Rules (marked with a `+`), or use **+ Save all** to mark every site in a group that can be saved. Unmarked sites are never saved. If a request fails, the preview tells you, and the affected tabs or groups are left for you to check.

![A Brainstorm preview with site chips marked to save and one skipped](docs/images/brainstorm-preview.png)

### Custom

| Setting | Choices |
|---|---|
| What AI organizes | Only unmatched tabs, or Auto-Tidy all tabs |
| Existing matches (Ollama) | Review & save site, or Move once |
| New groups | Review & save rule, Group once, or Zen edit dialog (Ollama) |
| Thinking (Ollama) | Off, Per batch, Final pass, or Both |
| Group names (Ollama) | Per batch, or Shared |

**Per batch** adds Thinking to the usual requests. **Final pass** leaves those requests without Thinking and adds one Thinking pass that combines related groups from different batches. **Both** does both. A final pass only runs when there is more than one batch. If it fails, the groups stay unmerged and you are told to check for similar ones. All three need a Thinking-capable model. Read [temperature](#temperature) before using them.

**Shared** group names tell each batch which names earlier batches chose, giving fewer groups on large sets. A final pass then merges only groups about the same subject.

### Learning title keywords

With Ollama, **Suggest title keywords** can suggest `T` chips: **Titles only**, or **Titles + page descriptions**. You review them in the preview and only kept chips are saved. It pauses in modes that save no rules.

![Suggested title keywords](docs/images/title-chips.png)

## Setting up Ollama

Ollama runs on your machine: no API keys, no cloud, no per-token costs. The mod talks to it at `http://localhost:11434` by default.

1. Install it:
   - **macOS:** download from [ollama.com](https://ollama.com), drag it into Applications and launch it.
   - **Windows:** download and run `OllamaSetup.exe` from [ollama.com](https://ollama.com).
   - **Linux:** run the install script, then check the service:
     ```sh
     curl -fsSL https://ollama.com/install.sh | sh
     systemctl status ollama
     ```
2. Pull the default model:
   ```sh
   ollama pull qwen2.5:1.5b
   ```
3. In Zen Tab Wand settings, open **AI Sorting** and choose **Ollama**. If you pulled a different model, change its name under **Connection & model**.
4. Click the wand. The first run takes longer while the model loads.

For other questions about Ollama, see [its README](https://github.com/ollama/ollama).

## LLM settings

This section applies to the Ollama engine.

### Model choice and Thinking

The default is `qwen2.5:1.5b` (about 1 GB). It is small, but it cannot do Thinking, so **Brainstorm and the Custom Thinking options will not run with it**. `qwen3.5:4b` supports Thinking. Larger models need more memory. Pick one that fits your hardware.

The wand checks Thinking support before a run that needs it and tells you if it cannot confirm it. Ordinary sorting sends Thinking off.

### Speed and tab count

More tabs take longer. Tabs are sent in batches, one request at a time (default 50 per batch, adjustable). Brainstorm caps its batches at 50. A single Thinking request is stopped after 10 minutes.

### Temperature

The mod has no temperature setting. Thinking requests use your Ollama model's own temperature. **Do not set a Thinking model's temperature to 0:** the model can loop without ever answering. See [LLM settings](docs/manual/10-llm-settings.md#temperature) for how to check and change it.

### Context

The mod does not set a context length, so Ollama's setting applies. Ollama's default [depends on your GPU memory](https://docs.ollama.com/context-length): 4k under 24 GiB, 32k from 24 to 48 GiB, and 256k above that. You can raise it in the Ollama app or with `OLLAMA_CONTEXT_LENGTH`, at the cost of more memory. Qwen's model card advises at least 128K for its Thinking ability.

## Other settings

- **Skip Domains:** sites the wand never groups. Matching tabs are moved to the top, above groups, on each click. Brainstorm only leaves them out.
- **Rule matching priority:** URL only, Title only, URL then Title (default), or Title then URL. Within each, the first matching rule wins.
- **Strict rules** (off by default): tabs that a group's rule does not match are moved out of that group on each click.
- **Remove groups that have no rule:** separate switches for sorting with AI off and with AI on (both off by default), plus **Keep collapsed groups** (on by default).
- **Follow Group Rules order** (on by default): arranges groups, and the tabs inside them, to match your table. Turn it off to keep your own order.
- **Reordering:** drag the handle on a rule row to change priority and group order. Drag chips within a rule to change tab order.
- **Custom Icons:** upload your own images for group badges. 128x128 is recommended.

  ![Custom Icons](docs/images/custom-emoji.png)

  Rules can also use emoji:

  ![Emoji picker](docs/images/emoji-picker.png)

- **Gradient style:** click a rule's color swatch to pick up to three stops, then choose a direction. The default is solid colors.
- **Minimal style:** removes group colors and gradients. Icons stay.
- **Progress indicator:** Shimmer, Solid line, or Ring. **Progress follows tabs sorted** (on by default) makes the fill follow real progress.
- **Keep the model loaded** (on by default): loads the model at browser start and keeps it in memory for 30 minutes after each use.
- **Ollama: tabs at a time:** tabs per request (default 50).
- **Ollama: group names to reuse:** earlier group names each batch is told about, for large Brainstorm runs and Custom Shared (default 60, 10 to 500).
- **Built-in AI: tabs at a time:** used above 75 tabs. Lower is gentler on your computer. Above 500 tabs you are asked to confirm first.
- **Collapsed groups** stay collapsed after a browser restart.

Right-click a group header and choose **Remove group (keep tabs)**.

## Backup and restore

Under **Data & Skip**:

- **Export** saves rules, skipped sites and custom icons to a JSON file in your Downloads folder, named like `wand-backup-6groups-20260519-223045.json`.
- **Import** replaces those lists from a file you pick. It also accepts an older bare rules array. A rule that points to a missing custom icon loses its icon.

## Privacy

- Rules, colors, icons and uploaded icon data are stored in your Zen preferences, on your computer.
- Built-in AI runs on your device with Firefox's ML engine. It downloads the `Mozilla/smart-tab-embedding` and `Mozilla/smart-tab-topic` models from Hugging Face on first use.
- Ollama requests go only to `localhost:11434`, or the Ollama host you set.
- Page details are read from open tabs and your history cache with no web requests. Unloaded tabs are not woken, and nothing is sent to the sites.

## Reporting bugs

Open an issue on [GitHub](https://github.com/flantig/Zen-Tab-Wand/issues). Please include the Browser Console log (`Ctrl+Shift+J`) from around the time of the bug. The mod's messages start with `[ZenTabWand]`.

## Support

If Zen Tab Wand saves you time, you can support development here: [♥ Support via PayPal](https://paypal.me/tangysalmon).

## License

MIT.
