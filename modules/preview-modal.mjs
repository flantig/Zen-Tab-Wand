// Zen Tab Wand - AI grouping preview modal (v4b/v5b).
//
// Interactive <dialog> that lets the user review and refine proposed groupings
// before applying them. Imports only config.mjs and preview-plan.mjs so the
// module graph stays acyclic; saved-rule badge lookups come from the passed-in
// `rules` argument rather than importing rules.mjs.

import {
  ARIA_LABEL_ATTR,
  ARIA_PRESSED_ATTR,
  CONFIG,
  DEFAULT_GRADIENT_STYLE,
  LOG,
  MINIMAL_CLASS,
  buildGradientCss,
  getRuleStops,
  h,
  resolveStopColor,
} from "./config.mjs";
import {
  LOCAL_PAGE_LABEL,
  applyReassignResult,
  buildFilteredPlan,
  computePlanStats,
  createPlanState,
  getKeptBuckets,
  getPendingTabs,
  groupTabsByDomain,
  shortenHost,
  toggleDomainInGroup,
  toggleGroupRow,
  toggleTabInGroup,
} from "./preview-plan.mjs";

const REASSIGN_MODE_PLANNED = "planned";
const REASSIGN_MODE_EXISTING = "existing";
const REASSIGN_MODE_NEW = "new";
const PILL_KIND_CLASS = "zao-pill-kind";
const TOOLTIP_MARGIN_PX = 8;

const isFn = (value) => typeof value === "function";

const plural = (count, singular, pluralWord = `${singular}s`) =>
  `${count} ${count === 1 ? singular : pluralWord}`;

const readPrefSafe = (getter, prefName, fallback) => {
  try {
    const prefs = globalThis.Services?.prefs;
    if (prefs && isFn(prefs[getter])) {
      return prefs[getter](prefName, fallback);
    }
  } catch {}
  return fallback;
};

const makeButton = ({ className, text, ariaLabel, ariaPressed, dataAttrs = {} }) => {
  const btn = h("button", { class: className });
  btn.setAttribute("type", "button");
  if (text != null) btn.textContent = text;
  if (ariaLabel) btn.setAttribute(ARIA_LABEL_ATTR, ariaLabel);
  if (ariaPressed !== undefined) btn.setAttribute(ARIA_PRESSED_ATTR, ariaPressed ? "true" : "false");
  for (const [key, value] of Object.entries(dataAttrs)) {
    btn.setAttribute(key, String(value));
  }
  return btn;
};

const appendPillKind = (el, kindText) => {
  el.appendChild(h("span", { class: PILL_KIND_CLASS, text: kindText }));
};

/**
 * Paints `el` with the rule's gradient (or first stop) as an inline background.
 * Minimal style always uses MINIMAL_CLASS; a rule with no resolvable stops falls
 * back to `fallbackClass` so the swatch is never an empty transparent box.
 */
const paintRuleSurface = (el, rule, { gradientStyle, minimalStyle }, fallbackClass) => {
  if (minimalStyle) {
    el.classList.add(MINIMAL_CLASS);
    return;
  }
  const stops = getRuleStops(rule).map(resolveStopColor).filter(Boolean);
  const fill = buildGradientCss(stops, gradientStyle) || stops[0];
  if (fill) el.style.setProperty("background", fill);
  else el.classList.add(fallbackClass);
};

const createRuleDot = (rule, styleOpts) => {
  const dot = h("span", { class: "pm-rule-dot" });
  dot.setAttribute("aria-hidden", "true");
  if (rule) paintRuleSurface(dot, rule, styleOpts, "is-neutral");
  else dot.classList.add("is-neutral");
  return dot;
};

const createExistingGroupBadge = (rule, styleOpts) => {
  if (!rule) return createRuleDot(null, styleOpts);
  const badge = h("span", { class: "pm-rule-badge-mini" });
  badge.setAttribute("aria-hidden", "true");
  paintRuleSurface(badge, rule, styleOpts, MINIMAL_CLASS);
  const icon = typeof rule.icon === "string" ? rule.icon.trim() : "";
  if (icon && !icon.startsWith("custom:")) {
    badge.textContent = icon;
  } else {
    badge.textContent = "\u25a3";
  }
  return badge;
};

const formatSelectionCount = (keptCount, totalCount, singular) => {
  if (keptCount === 0) return `No ${singular}s selected`;
  if (keptCount === totalCount) return plural(totalCount, singular);
  return `${keptCount}/${totalCount} ${singular}s`;
};

const buildStatusBadge = (isSkipped) => {
  const status = h("span", { class: "pm-row-status" });
  status.setAttribute("aria-hidden", "true");
  status.appendChild(h("span", { class: "pm-status-rest", text: isSkipped ? "Skipped" : "" }));
  status.appendChild(
    h("span", { class: "pm-status-hover", text: isSkipped ? "Click to restore" : "Click to skip" }),
  );
  return status;
};

const buildSectionHeader = (titleText, hintText = "") => {
  const head = h("div", { class: "pm-section-head" });
  head.appendChild(h("h3", { class: "zao-preview-section-title pm-section-title", text: titleText }));
  if (hintText) head.appendChild(h("span", { class: "pm-section-hint", text: hintText }));
  return head;
};

const normalizeTabTitle = (tabInfo) =>
  String(tabInfo?.title || "").replace(/\s+/g, " ").trim() || "(untitled)";

const normalizeWarningText = (warning) => {
  const cleaned = String(warning || "").trim().replace(/\.+$/, "");
  return cleaned ? `${cleaned}.` : "";
};

const clearChildren = (el) => {
  while (el.firstChild) el.firstChild.remove();
};

/**
 * Show the AI grouping plan as an interactive modal dialog.
 *
 * Accepts optional `rules`, `existingBehavior`, `newGroupBehavior`,
 * `gradientStyle`, and `minimalStyle` without importing rules.mjs.
 * Returns the filtered `{ newGroups, assignedToExisting, rulePatches, skipped }`
 * plan on Apply, or `null` on Cancel, close, backdrop click, or AbortSignal.
 */
export const showPreviewModal = ({
  plan = {},
  rules = [],
  existingBehavior,
  newGroupBehavior,
  gradientStyle,
  minimalStyle,
  onReassignToNew,
  onAssignToPlanned,
  onAssignToExisting,
  signal,
} = {}) =>
  new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(null);
      return;
    }

    const state = createPlanState(plan);
    const ruleByName = new Map((rules || []).filter((r) => r?.name).map((r) => [r.name, r]));
    const ruleNameSet = new Set(ruleByName.keys());
    const savesNewRules = newGroupBehavior === "auto-add";
    const savesExistingDomains =
      existingBehavior === "always-add" && newGroupBehavior !== "prompt";
    const effectiveGradientStyle =
      gradientStyle !== undefined
        ? gradientStyle
        : readPrefSafe("getStringPref", CONFIG.GRADIENT_STYLE_PREF, DEFAULT_GRADIENT_STYLE);
    const effectiveMinimalStyle =
      minimalStyle !== undefined
        ? Boolean(minimalStyle)
        : Boolean(readPrefSafe("getBoolPref", CONFIG.MINIMAL_STYLE_PREF, false));

    let showTitles = false;
    let isBusy = false;
    let done = false;
    let activeTooltipAnchor = null;
    let tooltipSeq = 0;
    const tooltipPayloads = new Map();

    const dialog = h("dialog", { class: "zao-preview-dialog" });

    // --- Header ---
    const header = h("div", { class: "zao-preview-header pm-header" });
    const headerText = h("div", { class: "pm-header-text" });
    headerText.appendChild(h("h2", { class: "zao-preview-title pm-title", text: "Review tab plan" }));
    const subtitleEl = h("p", { class: "pm-subtitle" });
    headerText.appendChild(subtitleEl);
    header.appendChild(headerText);

    const headerActions = h("div", { class: "pm-header-actions" });
    const showTitlesBtn = makeButton({
      className: "pm-titles-toggle",
      text: "Show titles",
      ariaPressed: false,
    });
    showTitlesBtn.id = "pmShowTitlesBtn";
    showTitlesBtn.addEventListener("click", () => {
      hideTooltip();
      showTitles = !showTitles;
      showTitlesBtn.textContent = showTitles ? "Hide titles" : "Show titles";
      showTitlesBtn.setAttribute(ARIA_PRESSED_ATTR, showTitles ? "true" : "false");
      render();
    });
    headerActions.appendChild(showTitlesBtn);

    const closeBtn = makeButton({
      className: "zao-preview-close",
      text: "×",
      ariaLabel: "Close preview",
    });
    closeBtn.addEventListener("click", () => cleanup(null));
    headerActions.appendChild(closeBtn);
    header.appendChild(headerActions);
    dialog.appendChild(header);

    // --- Scrollable body ---
    const body = h("div", { class: "zao-preview-body pm-body" });
    dialog.appendChild(body);

    // --- Contextual Re-assign bar ---
    const reassignBar = h("div", { class: "pm-reassign-bar" });
    const reassignTop = h("div", { class: "pm-reassign-row" });
    const reassignLabel = h("span", { class: "pm-reassign-label" });
    reassignTop.appendChild(reassignLabel);

    const reassignActions = h("div", { class: "pm-reassign-actions" });
    const reassignToPlannedBtn = makeButton({
      className: "zao-preview-btn zao-preview-btn-reassign pm-reassign-btn",
      text: "Planned groups",
      dataAttrs: { "data-pm-reassign": REASSIGN_MODE_PLANNED },
    });
    const reassignToExistingBtn = makeButton({
      className: "zao-preview-btn zao-preview-btn-reassign pm-reassign-btn",
      text: "Existing groups",
      dataAttrs: { "data-pm-reassign": REASSIGN_MODE_EXISTING },
    });
    const reassignToNewBtn = makeButton({
      className: "zao-preview-btn zao-preview-btn-reassign pm-reassign-btn",
      text: "New groups",
      dataAttrs: { "data-pm-reassign": REASSIGN_MODE_NEW },
    });
    reassignToPlannedBtn.addEventListener("click", () => handleReassign(REASSIGN_MODE_PLANNED));
    reassignToExistingBtn.addEventListener("click", () => handleReassign(REASSIGN_MODE_EXISTING));
    reassignToNewBtn.addEventListener("click", () => handleReassign(REASSIGN_MODE_NEW));
    reassignActions.appendChild(reassignToPlannedBtn);
    reassignActions.appendChild(reassignToExistingBtn);
    reassignActions.appendChild(reassignToNewBtn);
    reassignTop.appendChild(reassignActions);
    reassignBar.appendChild(reassignTop);

    const reassignNote = h("p", {
      class: "pm-reassign-note",
      text: "Re-assigning clears pending title proposals.",
    });
    reassignBar.appendChild(reassignNote);

    // --- Live status announcer ---
    const liveStatus = h("p", { class: "pm-live-status" });
    liveStatus.setAttribute("role", "status");
    liveStatus.setAttribute("aria-live", "polite");
    reassignBar.appendChild(liveStatus);

    // --- Footer ---
    const footer = h("div", { class: "zao-preview-footer pm-footer" });
    const footerMeta = h("span", { class: "pm-footer-meta" });
    footer.appendChild(footerMeta);

    const footerRight = h("div", { class: "zao-preview-footer-right" });
    const cancelBtn = makeButton({
      className: "zao-preview-btn zao-preview-btn-cancel",
      text: "Cancel",
    });
    cancelBtn.addEventListener("click", () => cleanup(null));
    footerRight.appendChild(cancelBtn);

    const applyBtn = makeButton({
      className: "zao-preview-btn zao-preview-btn-apply",
      text: "Apply",
    });
    applyBtn.addEventListener("click", () => {
      if (applyBtn.disabled || done) return;
      cleanup(buildFilteredPlan(state));
    });
    footerRight.appendChild(applyBtn);
    footer.appendChild(footerRight);
    dialog.appendChild(footer);

    // --- Fixed viewport-clamped tooltip mounted inside <dialog> ---
    const tooltip = h("div", { class: "pm-tooltip" });
    tooltip.setAttribute("role", "tooltip");
    tooltip.setAttribute("aria-hidden", "true");
    dialog.appendChild(tooltip);

    function isTooltipVisible() {
      return tooltip.classList.contains("is-visible");
    }

    function hideTooltip() {
      if (!isTooltipVisible() && !activeTooltipAnchor) return;
      tooltip.classList.remove("is-visible");
      tooltip.setAttribute("aria-hidden", "true");
      activeTooltipAnchor = null;
    }

    function positionTooltip(anchorEl) {
      if (!isFn(anchorEl?.getBoundingClientRect)) return;
      if (!isFn(tooltip.getBoundingClientRect)) return;
      const aRect = anchorEl.getBoundingClientRect();
      const tRect = tooltip.getBoundingClientRect();
      if (!aRect || !tRect) return;
      const win = globalThis.window;
      const vw = win && Number.isFinite(win.innerWidth) ? win.innerWidth : 1280;
      const left = Math.max(
        TOOLTIP_MARGIN_PX,
        Math.min(aRect.left, vw - tRect.width - TOOLTIP_MARGIN_PX),
      );
      const headerRect = isFn(header.getBoundingClientRect) ? header.getBoundingClientRect() : null;
      const minTop =
        headerRect && headerRect.bottom > 0 && headerRect.bottom <= aRect.top
          ? Math.max(TOOLTIP_MARGIN_PX, headerRect.bottom + TOOLTIP_MARGIN_PX)
          : TOOLTIP_MARGIN_PX;
      let top = aRect.top - tRect.height - TOOLTIP_MARGIN_PX;
      if (top < minTop) top = aRect.bottom + TOOLTIP_MARGIN_PX;
      tooltip.style.setProperty("left", `${Math.round(left)}px`);
      tooltip.style.setProperty("top", `${Math.round(top)}px`);
    }

    function showTooltipFor(anchorEl) {
      const key = anchorEl?.getAttribute?.("data-pm-tooltip-key");
      const data = key ? tooltipPayloads.get(key) : null;
      if (!data) {
        hideTooltip();
        return;
      }

      clearChildren(tooltip);
      tooltip.appendChild(h("div", { class: "pm-tooltip-host", text: data.host }));
      const list = h("ul", { class: "pm-tooltip-list" });
      for (const item of data.tabs) {
        const li = h("li", {
          class: `pm-tooltip-item${item.excluded ? " is-excluded" : ""}`,
          text: item.title,
        });
        list.appendChild(li);
      }
      tooltip.appendChild(list);
      tooltip.appendChild(h("div", { class: "pm-tooltip-hint", text: data.hint }));

      activeTooltipAnchor = anchorEl;
      tooltip.classList.add("is-visible");
      tooltip.setAttribute("aria-hidden", "false");
      positionTooltip(anchorEl);
    }

    function attachTooltipTriggers(el, key, payload) {
      tooltipPayloads.set(key, payload);
      el.setAttribute("data-pm-tooltip-key", key);
      el.addEventListener("pointerenter", () => showTooltipFor(el));
      el.addEventListener("pointerleave", () => hideTooltip());
      el.addEventListener("focus", () => showTooltipFor(el));
      el.addEventListener("blur", () => hideTooltip());
    }

    // --- Row renderers ---
    function buildDomainPill(cluster, { interactive, isExcluded, isPartial, isSkipped, hint }) {
      const classes = ["zao-pill", "zao-domain-pill", "zao-preview-domain-chip"];
      if (!interactive) classes.push("is-ungrouped");
      if (isExcluded) classes.push("is-excluded");
      if (isPartial) classes.push("is-partial");

      const pill = interactive
        ? makeButton({
            className: classes.join(" "),
            ariaPressed: !isExcluded,
            dataAttrs: { "data-pm-toggle-domain": cluster.exactHost },
          })
        : h("span", { class: classes.join(" ") });
      if (!interactive) pill.tabIndex = 0;

      appendPillKind(pill, "@");
      pill.appendChild(h("span", { class: "pm-pill-label", text: cluster.shortHost }));

      if (cluster.totalCount > 1) {
        const mult = h("span", {
          class: "chip-mult",
          text: isPartial ? `${cluster.keptCount}/${cluster.totalCount}` : `×${cluster.totalCount}`,
        });
        if (isPartial) mult.setAttribute("data-partial", "true");
        pill.appendChild(mult);
      }

      const tooltipKey = `pm-tip-${++tooltipSeq}`;
      attachTooltipTriggers(pill, tooltipKey, {
        host: cluster.exactHost || LOCAL_PAGE_LABEL,
        tabs: cluster.tabs.map((t) => ({
          title: normalizeTabTitle(t.tabInfo),
          excluded: Boolean(isSkipped) || (interactive && t.kept === false),
        })),
        hint,
      });
      return pill;
    }

    function renderDomainStrip(group, isSkipped) {
      const strip = h("div", { class: "pm-pill-strip" });
      for (const cluster of groupTabsByDomain(group.tabs)) {
        const isExcluded = isSkipped || cluster.keptCount === 0;
        const isPartial =
          !isSkipped && cluster.keptCount > 0 && cluster.keptCount < cluster.totalCount;
        const pill = buildDomainPill(cluster, {
          interactive: true,
          isExcluded,
          isPartial,
          isSkipped,
          hint: isExcluded
            ? "Click pill to restore to group"
            : "Click pill to exclude from group",
        });

        pill.addEventListener("click", (e) => {
          e.stopPropagation();
          hideTooltip();
          toggleDomainInGroup(group, cluster.exactHost);
          render();
        });
        strip.appendChild(pill);
      }
      return strip;
    }

    function renderGroupTabList(group, isSkipped) {
      const ul = h("ul", { class: "pm-tab-list" });
      for (let idx = 0; idx < group.tabs.length; idx++) {
        const entry = group.tabs[idx];
        const tabExcluded = isSkipped || entry.kept === false;
        const exactHost =
          typeof entry.tabInfo?.hostname === "string" ? entry.tabInfo.hostname : "";
        const li = h("li", { class: "pm-tab-item" });
        const btn = makeButton({
          className: `preview-tab-btn${tabExcluded ? " is-excluded" : ""}`,
          ariaPressed: !tabExcluded,
          dataAttrs: { "data-pm-toggle-tab": idx },
        });
        btn.appendChild(
          h("span", { class: "pm-tab-check", text: tabExcluded ? "" : "\u2713" }),
        );
        btn.appendChild(
          h("span", { class: "pm-tab-host", text: shortenHost(exactHost) }),
        );
        const title = String(entry.tabInfo?.title || "").replace(/\s+/g, " ").trim();
        if (title) {
          btn.appendChild(h("span", { class: "pm-tab-title", text: title }));
        }
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          toggleTabInGroup(group, idx);
          render();
        });
        li.appendChild(btn);
        ul.appendChild(li);
      }
      return ul;
    }

    function renderGroupRow(group, kind) {
      const keptCount = group.kept === false ? 0 : group.tabs.filter((t) => t.kept !== false).length;
      const isSkipped = group.kept === false || keptCount === 0;
      const row = h("div", {
        class: `pm-group-row${isSkipped ? " is-skipped" : ""}${kind === "existing" ? " is-existing" : ""}`,
      });

      const head = h("div", { class: "pm-card-head" });
      const toggle = makeButton({
        className: "pm-row-toggle",
        ariaPressed: !isSkipped,
        dataAttrs: {
          "data-pm-toggle-group": group.name,
          "data-pm-kind": kind,
        },
      });
      if (kind === "existing") {
        toggle.appendChild(
          createExistingGroupBadge(ruleByName.get(group.name), {
            gradientStyle: effectiveGradientStyle,
            minimalStyle: effectiveMinimalStyle,
          }),
        );
      }
      toggle.appendChild(h("span", { class: "pm-group-name", text: group.name }));
      toggle.appendChild(
        h("span", {
          class: "pm-group-count",
          text: formatSelectionCount(keptCount, group.tabs.length, "tab"),
        }),
      );
      toggle.appendChild(buildStatusBadge(isSkipped));
      toggle.addEventListener("click", () => {
        hideTooltip();
        toggleGroupRow(group);
        render();
      });
      head.appendChild(toggle);
      row.appendChild(head);

      row.appendChild(renderDomainStrip(group, isSkipped));
      if (showTitles) {
        row.appendChild(renderGroupTabList(group, isSkipped));
      }
      return row;
    }

    function renderTitleRow(patch) {
      const terms = patch.titleTerms || [];
      const activeCount = patch.kept === false ? 0 : terms.filter((t) => !t.skipped).length;
      const isSkipped = patch.kept === false || activeCount === 0;
      const row = h("div", { class: `pm-title-row${isSkipped ? " is-skipped" : ""}` });

      const head = h("div", { class: "pm-card-head" });
      const toggle = makeButton({
        className: "pm-row-toggle",
        ariaPressed: !isSkipped,
        dataAttrs: { "data-pm-toggle-title": patch.groupName },
      });
      toggle.appendChild(
        createRuleDot(ruleByName.get(patch.groupName), {
          gradientStyle: effectiveGradientStyle,
          minimalStyle: effectiveMinimalStyle,
        }),
      );
      toggle.appendChild(h("span", { class: "pm-group-name", text: patch.groupName }));
      toggle.appendChild(
        h("span", {
          class: "pm-group-count",
          text: formatSelectionCount(activeCount, terms.length, "term"),
        }),
      );
      toggle.appendChild(buildStatusBadge(isSkipped));
      toggle.addEventListener("click", () => {
        if (isSkipped) {
          patch.kept = true;
          if (terms.every((t) => t.skipped)) {
            for (const t of terms) t.skipped = false;
          }
        } else {
          patch.kept = false;
        }
        render();
      });
      head.appendChild(toggle);
      row.appendChild(head);

      const chipRow = h("div", { class: "pm-chip-row" });
      const warningMessages = [];
      const seenWarnings = new Set();

      for (const item of terms) {
        const termExcluded = isSkipped || Boolean(item.skipped);
        const classes = ["zao-pill", "zao-title-pill", "zao-preview-title-chip"];
        if (item.warning) classes.push("is-warn");
        if (termExcluded) classes.push("is-excluded");

        const chip = makeButton({
          className: classes.join(" "),
          ariaPressed: !termExcluded,
        });
        appendPillKind(chip, "T");
        chip.appendChild(h("span", { class: "pm-pill-label", text: item.term }));
        if (item.warning) {
          const warnMark = h("span", { class: "chip-warn-mark", text: "!" });
          warnMark.setAttribute(ARIA_LABEL_ATTR, "Warning");
          chip.appendChild(warnMark);
          if (!termExcluded) {
            const formatted = normalizeWarningText(item.warning);
            if (formatted && !seenWarnings.has(formatted)) {
              seenWarnings.add(formatted);
              warningMessages.push(formatted);
            }
          }
        }

        chip.addEventListener("click", (e) => {
          e.stopPropagation();
          if (patch.kept === false) {
            patch.kept = true;
            for (const other of terms) other.skipped = other !== item;
          } else {
            item.skipped = !item.skipped;
            patch.kept = terms.some((t) => !t.skipped);
          }
          render();
        });
        chipRow.appendChild(chip);
      }
      row.appendChild(chipRow);

      for (const msg of warningMessages) {
        row.appendChild(h("p", { class: "pm-warn-helper", text: msg }));
      }
      return row;
    }

    function renderUngroupedSection() {
      const sec = h("section", { class: "zao-preview-section zao-preview-skipped pm-section" });
      sec.appendChild(buildSectionHeader(`Ungrouped (${state.skipped.length})`));

      const strip = h("div", { class: "pm-pill-strip pm-pill-strip-static" });
      for (const cluster of groupTabsByDomain(state.skipped)) {
        const pill = buildDomainPill(cluster, {
          interactive: false,
          isExcluded: false,
          isPartial: false,
          isSkipped: false,
          hint: "Currently ungrouped",
        });
        strip.appendChild(pill);
      }
      sec.appendChild(strip);

      if (showTitles) {
        const ul = h("ul", { class: "pm-tab-list pm-tab-list-static" });
        for (const tabInfo of state.skipped) {
          const exactHost = typeof tabInfo?.hostname === "string" ? tabInfo.hostname : "";
          const li = h("li", { class: "pm-tab-item pm-tab-static" });
          li.appendChild(h("span", { class: "pm-tab-host", text: shortenHost(exactHost) }));
          const title = String(tabInfo?.title || "").replace(/\s+/g, " ").trim();
          if (title) li.appendChild(h("span", { class: "pm-tab-title", text: title }));
          ul.appendChild(li);
        }
        sec.appendChild(ul);
      }
      return sec;
    }

    // --- Full modal render ---
    function render() {
      hideTooltip();
      tooltipPayloads.clear();
      clearChildren(body);

      const stats = computePlanStats(state, {
        savesNewRules,
        savesExistingDomains,
        rules,
        ruleNameSet,
      });

      subtitleEl.textContent = stats.subtitle;
      footerMeta.textContent = stats.footerMeta;
      applyBtn.textContent = stats.applyLabel;
      applyBtn.disabled = isBusy || !stats.canApply;

      const isEmpty =
        state.newGroups.length === 0 &&
        state.existingGroups.length === 0 &&
        state.rulePatches.length === 0 &&
        state.skipped.length === 0;

      if (isEmpty) {
        const empty = h("div", { class: "pm-empty" });
        empty.appendChild(h("p", { class: "pm-empty-title", text: "The AI found nothing to group." }));
        empty.appendChild(
          h("p", {
            class: "pm-empty-desc",
            text: "All eligible tabs already match your saved rules or did not form a clear group.",
          }),
        );
        body.appendChild(empty);
      } else {
        if (state.newGroups.length > 0) {
          const sec = h("section", { class: "zao-preview-section pm-section" });
          sec.appendChild(
            buildSectionHeader(`New groups (${state.newGroups.length})`, "Click a row or site to skip"),
          );
          for (const group of state.newGroups) sec.appendChild(renderGroupRow(group, "new"));
          body.appendChild(sec);
        }

        if (state.existingGroups.length > 0) {
          const sec = h("section", { class: "zao-preview-section pm-section" });
          sec.appendChild(buildSectionHeader(`Into existing groups (${state.existingGroups.length})`));
          for (const group of state.existingGroups) sec.appendChild(renderGroupRow(group, "existing"));
          body.appendChild(sec);
        }

        if (state.rulePatches.length > 0) {
          const sec = h("section", { class: "zao-preview-section pm-section" });
          sec.appendChild(buildSectionHeader(`Learned title terms (${state.rulePatches.length})`));
          for (const patch of state.rulePatches) sec.appendChild(renderTitleRow(patch));
          body.appendChild(sec);
        }
      }

      const pendingCount = stats.pendingForReassign;
      const keptBucketCount = getKeptBuckets(state).length;
      reassignBar.hidden = pendingCount === 0;
      reassignLabel.textContent = `Try sorting ${plural(pendingCount, "ungrouped tab")} into:`;
      reassignNote.hidden = state.rulePatches.length === 0;

      if (!isEmpty && state.skipped.length > 0) {
        const ungroupedSec = renderUngroupedSection();
        reassignBar.classList.remove("is-standalone");
        ungroupedSec.appendChild(reassignBar);
        if (pendingCount === 0 && liveStatus.textContent) {
          ungroupedSec.appendChild(liveStatus);
        } else {
          reassignBar.appendChild(liveStatus);
        }
        body.appendChild(ungroupedSec);
      } else if (!isEmpty && pendingCount > 0) {
        const reassignSec = h("section", { class: "zao-preview-section pm-section" });
        reassignBar.classList.add("is-standalone");
        reassignBar.appendChild(liveStatus);
        reassignSec.appendChild(reassignBar);
        body.appendChild(reassignSec);
      } else {
        reassignBar.classList.add("is-standalone");
        body.appendChild(reassignBar);
        if (liveStatus.textContent) {
          body.appendChild(liveStatus);
        } else {
          reassignBar.appendChild(liveStatus);
        }
      }

      reassignToPlannedBtn.disabled =
        isBusy || pendingCount === 0 || keptBucketCount === 0 || !isFn(onAssignToPlanned);
      reassignToExistingBtn.disabled =
        isBusy || pendingCount === 0 || !isFn(onAssignToExisting);
      reassignToNewBtn.disabled =
        isBusy || pendingCount === 0 || !isFn(onReassignToNew);
    }

    // --- Re-assign runner ---
    async function runWithSpinner(activeBtn, fn) {
      if (done || signal?.aborted) return;
      isBusy = true;
      hideTooltip();
      const reassignButtons = [reassignToPlannedBtn, reassignToExistingBtn, reassignToNewBtn];
      const allBtns = [...reassignButtons, cancelBtn, applyBtn, showTitlesBtn];
      const wasDisabled = allBtns.map((b) => b.disabled);
      const originalText = activeBtn.textContent;
      const rect = isFn(activeBtn.getBoundingClientRect) ? activeBtn.getBoundingClientRect() : null;
      const prevMinWidth = activeBtn.style?.getPropertyValue?.("min-width") || "";
      if (rect && rect.width > 0) {
        activeBtn.style?.setProperty?.("min-width", `${Math.ceil(rect.width)}px`);
      }

      for (const b of allBtns) b.disabled = true;
      activeBtn.classList.add("is-busy");
      activeBtn.textContent = "";
      const spinner = h("span", { class: "zao-spinner" });
      spinner.setAttribute(ARIA_LABEL_ATTR, "Working");
      activeBtn.appendChild(spinner);
      activeBtn.appendChild(h("span", { text: "Sorting..." }));

      try {
        await fn();
      } catch (e) {
        if (!done && !signal?.aborted) {
          console.error(`${LOG} preview modal: action failed:`, e);
        }
      } finally {
        isBusy = false;
        activeBtn.classList.remove("is-busy");
        if (prevMinWidth) activeBtn.style?.setProperty?.("min-width", prevMinWidth);
        else activeBtn.style?.removeProperty?.("min-width");
        activeBtn.textContent = originalText;
        for (let i = 0; i < allBtns.length; i++) allBtns[i].disabled = wasDisabled[i];
        if (!done) render();
      }
    }

    async function handleReassign(mode) {
      if (done || isBusy || signal?.aborted) return;
      const pending = getPendingTabs(state);
      if (pending.length === 0) return;

      const callbackByMode = {
        [REASSIGN_MODE_PLANNED]: {
          btn: reassignToPlannedBtn,
          cb: onAssignToPlanned,
          invoke: () => {
            const buckets = getKeptBuckets(state);
            if (buckets.length === 0) return null;
            return onAssignToPlanned(pending, buckets);
          },
        },
        [REASSIGN_MODE_EXISTING]: {
          btn: reassignToExistingBtn,
          cb: onAssignToExisting,
          invoke: () => onAssignToExisting(pending),
        },
        [REASSIGN_MODE_NEW]: {
          btn: reassignToNewBtn,
          cb: onReassignToNew,
          invoke: () => onReassignToNew(pending),
        },
      };

      const entry = callbackByMode[mode];
      if (!entry || entry.btn.disabled || !isFn(entry.cb)) return;
      const hadTitleProposals = state.rulePatches.length > 0;

      await runWithSpinner(entry.btn, async () => {
        const result = await entry.invoke();
        if (result == null || done || signal?.aborted) return;
        const outcome = applyReassignResult(state, result, mode);
        const clearedNote =
          hadTitleProposals || outcome.hadTitleProposals
            ? " Cleared pending title proposals."
            : "";
        const skipTail = outcome.skipped > 0 ? `, ${outcome.skipped} left ungrouped` : "";
        liveStatus.textContent = `Sorted ${plural(outcome.placed, "tab")}${skipTail}.${clearedNote}`;
        console.log(
          `${LOG} preview modal: re-assigned ${pending.length} tab(s) (${mode}) -> ${outcome.placed} placed, ${outcome.skipped} skipped`,
        );
      });
    }

    // --- Dismiss & lifecycle ---
    const onEscapeKeydown = (e) => {
      if (e.key !== "Escape") return;
      if (isTooltipVisible()) {
        e.preventDefault();
        e.stopPropagation();
        hideTooltip();
      }
    };
    const onScrollDismiss = () => hideTooltip();
    const onResizeDismiss = () => hideTooltip();
    const onAbort = () => cleanup(null);

    dialog.addEventListener("keydown", onEscapeKeydown);
    dialog.addEventListener("scroll", onScrollDismiss, true);
    dialog.addEventListener("cancel", (e) => {
      e.preventDefault();
      if (isTooltipVisible()) {
        hideTooltip();
        return;
      }
      cleanup(null);
    });
    dialog.addEventListener("click", (e) => {
      if (e.target === dialog) cleanup(null);
    });

    const win = globalThis.window;
    if (win && isFn(win.addEventListener)) {
      win.addEventListener("resize", onResizeDismiss);
    }

    function cleanup(result) {
      if (done) return;
      done = true;
      hideTooltip();
      signal?.removeEventListener?.("abort", onAbort);
      if (win && isFn(win.removeEventListener)) {
        win.removeEventListener("resize", onResizeDismiss);
      }
      dialog.removeEventListener("scroll", onScrollDismiss, true);
      dialog.removeEventListener("keydown", onEscapeKeydown);
      try {
        dialog.close();
      } catch {}
      dialog.remove();
      console.log(`${LOG} preview modal closed (apply=${result !== null})`);
      resolve(result);
    }

    signal?.addEventListener?.("abort", onAbort, { once: true });
    render();
    document.body.appendChild(dialog);
    dialog.showModal();
    applyBtn.focus();
    console.log(`${LOG} preview modal opened`);
  });
