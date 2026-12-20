// Zen Tab Wand - monotonic tab-sorted progress state machine.
// Pure, DOM-free module owning PROGRESS_PHASE, emitProgress, timing controls,
// and the single-climb progress tracker shared by click-handler and modal runs.

export const PROGRESS_PHASE = {
  METADATA: "metadata",
  OLLAMA: "ollama",
  MODEL_LOAD: "model-load",
  EMBEDDING: "embedding",
  NAMING: "naming",
};

export const PROGRESS_STAGE = {
  UNMATCHED: "unmatched",
  EXISTING_GROUPS: "existing-groups",
  CLASSIFY: "classify",
  MERGE: "merge",
  TITLE_LEARNING: "title-learning",
};

const BANDS = Object.freeze({
  prepStart: 0,
  prepEnd: 0.08,
  mainStart: 0.08,
  mainEnd: 0.92,
  tailStart: 0.92,
  tailEnd: 0.99,
  mergeEnd: 0.96,
  titleMetaEnd: 0.94,
  indeterminateFloor: 0.02,
});

const DEFAULT_PASS1_RAPID_FILL_MS = 32;
const DEFAULT_COMPLETION_DWELL_MS = 320;
const MIN_PAINT_FRAME_FALLBACK_MS = 50;

let pass1RapidFillMs = DEFAULT_PASS1_RAPID_FILL_MS;
let completionDwellMs = DEFAULT_COMPLETION_DWELL_MS;

const clamp01 = (n) => Math.min(1, Math.max(0, n));
const tabWord = (count) => (count === 1 ? "tab" : "tabs");

/**
 * Override Pass 1 rapid-fill and completion-dwell delays for deterministic tests.
 * Passing 0 skips animation waits synchronously without macrotask jitter.
 */
export const setProgressTimingsForTests = (timings = {}) => {
  if (Number.isFinite(timings.pass1RapidFillMs) && timings.pass1RapidFillMs >= 0) {
    pass1RapidFillMs = timings.pass1RapidFillMs;
  }
  if (Number.isFinite(timings.completionDwellMs) && timings.completionDwellMs >= 0) {
    completionDwellMs = timings.completionDwellMs;
  }
};

/**
 * Restore Pass 1 rapid-fill and completion-dwell delays to production defaults.
 */
export const resetProgressTimingsForTests = () => {
  pass1RapidFillMs = DEFAULT_PASS1_RAPID_FILL_MS;
  completionDwellMs = DEFAULT_COMPLETION_DWELL_MS;
};

/**
 * Safely invoke an optional progress callback so listener errors never abort
 * tab classification or mask real pipeline failures.
 */
export const emitProgress = (onProgress, payload) => {
  try {
    onProgress?.(payload);
  } catch {
    // Ignore progress callback failures so sorting continues cleanly.
  }
};

// Resolve after `ms` milliseconds, on `signal` abort, or when an optional
// `attach(finish)` callback settles earlier; always cleans up timer and listener.
const awaitWithTimeout = (ms, signal, attach) =>
  new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let cleanup = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (cleanup) {
        const fn = cleanup;
        cleanup = null;
        fn();
      }
      signal?.removeEventListener?.("abort", finish);
      resolve();
    };
    signal?.addEventListener?.("abort", finish, { once: true });
    timer = setTimeout(finish, ms);
    if (attach) {
      cleanup = attach(finish) || null;
    }
  });

/**
 * Sleep for `ms` milliseconds, resolving immediately if `ms <= 0` or if
 * `signal` aborts. Always cleans up both timer and abort listener on settle.
 */
export const waitAbortable = (ms, signal) => {
  if (!Number.isFinite(ms) || ms <= 0 || signal?.aborted) {
    return Promise.resolve();
  }
  return awaitWithTimeout(ms, signal);
};

// Wait one animation frame when running inside a browser window so Gecko paints
// the 0% initial state before applying the target Pass 1 ratio transition.
// Races against a fallback timeout so a hidden/minimized window with paused rAF
// can never stall Pass 2.
const waitPaintFrame = (signal) => {
  const raf = globalThis.requestAnimationFrame;
  if (signal?.aborted || !raf) {
    return Promise.resolve();
  }
  const fallbackMs = Math.max(pass1RapidFillMs, MIN_PAINT_FRAME_FALLBACK_MS);
  return awaitWithTimeout(fallbackMs, signal, (finish) => {
    let rafId = null;
    rafId = raf(() => {
      rafId = null;
      finish();
    });
    return () => {
      if (rafId !== null) {
        globalThis.cancelAnimationFrame?.(rafId);
        rafId = null;
      }
    };
  });
};

const formatCancelTooltip = (rawMessage, fallback) => {
  const msg = (typeof rawMessage === "string" ? rawMessage.trim() : "") || fallback;
  if (/click to cancel/i.test(msg)) return msg;
  const cleaned = msg.replace(/(?:\.{3}|…)+\s*$/, "").trim() || msg;
  return `${cleaned} - click to cancel`;
};

const readUnitRatio = (event) => {
  if (event?.indeterminate) return null;
  const completed = Number(event?.completed);
  const total = Number(event?.total);
  if (!Number.isFinite(completed) || !Number.isFinite(total) || total <= 0) return null;
  return clamp01(completed / total);
};

/**
 * Create a progress tracker for a single organize or modal re-assign run.
 * When `determinate` is true (default), enforces a monotonic high-water ratio
 * mapped across Pass 1 and AI prep/main/tail bands. When `determinate` is false,
 * emits continuous indeterminate states while still updating tab-count and
 * phase tooltips and coalescing identical DOM writes.
 */
export const createProgressTracker = ({
  totalTabs,
  pass1Sorted = 0,
  isPreview = false,
  determinate = true,
  emit,
} = {}) => {
  const isDeterminate = determinate !== false;
  const safeTotal = Math.max(1, Math.floor(Number(totalTabs) || 0));
  const safePass1 = Math.max(0, Math.min(safeTotal, Math.floor(Number(pass1Sorted) || 0)));
  const baseRatio = safePass1 / safeTotal;
  const aiSpan = Math.max(0, 1 - baseRatio);
  const aiTotalTabs = Math.max(0, safeTotal - safePass1);
  const activeVerb = isPreview ? "Classifying" : "Sorting";
  const doneVerb = isPreview ? "Classified" : "Sorted";

  let highWaterRatio = 0;
  let aiCompletedTabs = 0;
  let lastEmitted = null;

  const mapAiBand = (start, end, unitFraction) =>
    baseRatio + (start + (end - start) * clamp01(unitFraction)) * aiSpan;

  const formatTabTooltip = (completedTabs, { forceZeroCount = false } = {}) => {
    const done = Math.min(safeTotal, Math.max(0, Math.floor(completedTabs)));
    const noun = tabWord(safeTotal);
    if (done === 0 && !forceZeroCount) {
      return `${activeVerb} ${safeTotal} ${noun} - click to cancel`;
    }
    return `${activeVerb} ${done} / ${safeTotal} ${noun} - click to cancel`;
  };

  const emitState = (ratio, tooltip) => {
    if (!isDeterminate) {
      if (lastEmitted && lastEmitted.indeterminate === true && lastEmitted.tooltip === tooltip) {
        return;
      }
      lastEmitted = { indeterminate: true, tooltip };
      emitProgress(emit, {
        active: true,
        indeterminate: true,
        tooltip,
      });
      return;
    }

    const nextRatio = clamp01(Math.max(highWaterRatio, ratio));
    highWaterRatio = nextRatio;
    const ratioPct = Math.round(nextRatio * 100);
    if (
      lastEmitted &&
      lastEmitted.indeterminate === false &&
      lastEmitted.ratioPct === ratioPct &&
      lastEmitted.tooltip === tooltip
    ) {
      return;
    }
    lastEmitted = { indeterminate: false, ratioPct, tooltip };
    emitProgress(emit, {
      active: true,
      indeterminate: false,
      ratio: nextRatio,
      tooltip,
    });
  };

  const advanceAiTabs = (count) => {
    if (!Number.isFinite(count)) return;
    aiCompletedTabs = Math.max(aiCompletedTabs, Math.min(aiTotalTabs, Math.floor(count)));
  };

  const handleMetadata = (event, frac) => {
    if (event?.stage === PROGRESS_STAGE.TITLE_LEARNING) {
      const ratio = mapAiBand(BANDS.tailStart, BANDS.titleMetaEnd, frac ?? 0);
      emitState(ratio, formatCancelTooltip(event?.message, "Reading tab metadata for title rules..."));
      return;
    }
    const ratio = mapAiBand(BANDS.prepStart, BANDS.prepEnd, frac ?? 0);
    emitState(ratio, formatTabTooltip(safePass1 + aiCompletedTabs));
  };

  const handleEmbedding = (event, frac) => {
    if (Number.isFinite(Number(event?.tabsCompleted))) {
      advanceAiTabs(Number(event.tabsCompleted));
    } else if (event?.stage !== PROGRESS_STAGE.EXISTING_GROUPS && frac !== null) {
      advanceAiTabs(Math.round(frac * aiTotalTabs));
    }
    const ratio = frac !== null
      ? mapAiBand(BANDS.mainStart, BANDS.mainEnd, frac)
      : Math.max(highWaterRatio, mapAiBand(BANDS.mainStart, BANDS.mainEnd, 0));
    emitState(ratio, formatTabTooltip(safePass1 + aiCompletedTabs));
  };

  const handleOllama = (event, frac) => {
    const stage = event?.stage || "";
    if (stage === PROGRESS_STAGE.MERGE) {
      const ratio = mapAiBand(BANDS.tailStart, BANDS.mergeEnd, frac ?? 0);
      emitState(ratio, formatCancelTooltip(event?.message, "Merging similar categories..."));
      return;
    }
    if (stage === PROGRESS_STAGE.TITLE_LEARNING) {
      const ratio = mapAiBand(BANDS.titleMetaEnd, BANDS.tailEnd, frac ?? 0);
      emitState(ratio, formatCancelTooltip(event?.message, "Proposing title rules"));
      return;
    }
    if (frac !== null) {
      const completed = Number(event.completed);
      const total = Number(event.total);
      const tabDone = total === aiTotalTabs ? completed : Math.round(frac * aiTotalTabs);
      advanceAiTabs(tabDone);
      const ratio = mapAiBand(BANDS.mainStart, BANDS.mainEnd, frac);
      emitState(ratio, formatTabTooltip(safePass1 + aiCompletedTabs));
      return;
    }
    const holdRatio = Math.max(highWaterRatio, BANDS.indeterminateFloor);
    emitState(holdRatio, formatCancelTooltip(event?.message, "Classifying tabs with Ollama..."));
  };

  return {
    /**
     * Emit the initial progress state (determinate baseRatio or indeterminate)
     * so the indicator enters smoothly before async AI work starts.
     */
    start() {
      emitState(baseRatio, formatTabTooltip(safePass1));
    },

    /**
     * Animate Pass 1's sorted share from 0% to baseRatio over one paint frame
     * plus pass1RapidFillMs so CSS visibly glides instead of snapping.
     * No-op when `determinate` is false.
     */
    async animatePass1Fill(signal) {
      if (!isDeterminate || safePass1 <= 0 || signal?.aborted) return;
      emitState(0, formatTabTooltip(0, { forceZeroCount: true }));
      if (pass1RapidFillMs > 0) {
        await waitPaintFrame(signal);
        await waitAbortable(pass1RapidFillMs, signal);
      }
      if (signal?.aborted) return;
      emitState(baseRatio, formatTabTooltip(safePass1));
    },

    /**
     * Consume a pipeline progress event and emit a monotonic determinate update.
     */
    update(event) {
      const phase = event?.phase || "";
      const frac = readUnitRatio(event);
      switch (phase) {
        case PROGRESS_PHASE.METADATA:
          handleMetadata(event, frac);
          return;
        case PROGRESS_PHASE.EMBEDDING:
          handleEmbedding(event, frac);
          return;
        case PROGRESS_PHASE.OLLAMA:
          handleOllama(event, frac);
          return;
        case PROGRESS_PHASE.NAMING:
          emitState(
            mapAiBand(BANDS.tailStart, BANDS.tailEnd, frac ?? 0),
            formatCancelTooltip(event?.message, "Finalizing groups..."),
          );
          return;
        case PROGRESS_PHASE.MODEL_LOAD:
          emitState(
            Math.max(highWaterRatio, BANDS.indeterminateFloor),
            formatCancelTooltip(event?.message, "Loading local AI model..."),
          );
          return;
        default:
          emitState(
            Math.max(highWaterRatio, BANDS.indeterminateFloor),
            formatCancelTooltip(event?.message, "Finalizing groups..."),
          );
      }
    },

    /**
     * Advance to 100% with the final completed tab count tooltip.
     * Pass `{ applied: true }` after an accepted Preview Modal so the tooltip
     * reads "Sorted" rather than "Classified". No-op when `determinate` is false.
     */
    complete({ applied = false } = {}) {
      if (!isDeterminate) return;
      const noun = tabWord(safeTotal);
      const verb = applied ? "Sorted" : doneVerb;
      emitState(1, `${verb} ${safeTotal} / ${safeTotal} ${noun}`);
    },

    /**
     * Hold the 100% completed bar for completionDwellMs so the 180ms CSS fill
     * visibly lands before the wand returns to idle. No-op when `determinate` is false.
     */
    dwellCompletion(signal) {
      if (!isDeterminate) return Promise.resolve();
      return waitAbortable(completionDwellMs, signal);
    },

    getHighWaterRatio: () => highWaterRatio,
  };
};
