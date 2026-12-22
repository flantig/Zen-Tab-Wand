// Zen Tab Wand — Ollama HTTP transport layer.
//
// Everything that talks to the Ollama daemon over HTTP lives here: timeouts,
// AbortController-backed fetch, ping/health-check, warmup, the JSON
// generate-call wrapper, and the user-facing error toast helpers. The
// classifier orchestrators (in ollama.mjs) call `ollamaGenerateJson` and
// `checkOllamaReady` — they don't need to know anything about how the bytes
// flow.

import { CONFIG, LOG } from "./config.mjs";
import { isOllamaWarmupEnabled } from "./rules.mjs";
import { showToast } from "./ui-toast.mjs";

const PING_TIMEOUT_MS = 3000;
const ABORT_ERROR_NAME = "AbortError";
const isCallable = (value) => typeof value === "function"; // dupe:allow JS typeof operator tag
// Classification calls: generous because the FIRST request after the daemon
// has been idle includes a model warm-up (~5–10s for 1.5B on CPU/GPU, much
// longer for 7B+). The actual inference time also scales with prompt size —
// 100+ unique tabs classified in a single prompt against a 7B model can run
// ~30–90s even when warm. 180s covers cold-load + large workspaces with
// headroom; sub-second once warm on small workloads, so this only kicks in
// as an upper bound.
const GENERATE_TIMEOUT_MS = 180000;
const STREAM_IDLE_TIMEOUT_MS = 45000;
const STREAM_HARD_CAP_MS = 600000;
const WARMUP_TIMEOUT_MS = 30000;
const THINKING_CAPABILITY = "thinking";

// Returns the keep_alive fragment to spread into a generate-call body —
// `{ keep_alive: "30m" }` when warmup is on, `{}` otherwise. Single source
// of truth for the keep-alive policy.
const withKeepAlive = () =>
  isOllamaWarmupEnabled() ? { keep_alive: "30m" } : {};

// Normalize a user-entered host. Tolerates trailing slashes and missing scheme
// so settings like "localhost:11434" or "http://192.168.1.5:11434/" both work.
export const normalizeOllamaHost = (host) => {
  let h = (host || "").trim();
  if (!h) h = CONFIG.AI_OLLAMA_HOST_DEFAULT;
  if (!/^https?:\/\//i.test(h)) h = "http://" + h;
  return h.replace(/\/+$/, "");
};

const abortedResult = () => ({
  ok: false,
  aborted: true,
  errorType: "aborted",
  error: "Cancelled by user",
});

/**
 * Combine an optional caller AbortSignal with an initial first-byte deadline
 * plus optional streaming idle and hard-cap timers so stalled headers, silent
 * mid-stream drops, and runaway responses all abort cleanly in Gecko and Node.
 * Call `onActivity()` as chunks arrive and `cleanup()` in a `finally` block.
 */
const createTimeoutAbort = (
  firstByteTimeoutMs,
  externalSignal,
  { idleTimeoutMs = null, hardCapTimeoutMs = null } = {},
) => {
  const controller = new AbortController();
  let stageTimer = null;
  let hardTimer = null;
  let timedOutReason = null;

  const clearStageTimer = () => {
    if (stageTimer !== null) {
      clearTimeout(stageTimer);
      stageTimer = null;
    }
  };

  const triggerTimeout = (reason) => {
    if (controller.signal.aborted) return;
    timedOutReason = reason;
    controller.abort();
  };

  const onExternalAbort = () => controller.abort();

  if (externalSignal?.aborted) {
    controller.abort();
  } else {
    externalSignal?.addEventListener?.("abort", onExternalAbort, { once: true });
    if (Number.isFinite(firstByteTimeoutMs) && firstByteTimeoutMs > 0) {
      stageTimer = setTimeout(
        () => triggerTimeout(`timeout after ${firstByteTimeoutMs}ms`),
        firstByteTimeoutMs,
      );
    }
    if (Number.isFinite(hardCapTimeoutMs) && hardCapTimeoutMs > 0) {
      hardTimer = setTimeout(
        () => triggerTimeout(`stream hard cap timeout after ${hardCapTimeoutMs}ms`),
        hardCapTimeoutMs,
      );
    }
  }

  return {
    signal: controller.signal,
    getTimedOutReason: () => timedOutReason,
    onActivity() {
      if (controller.signal.aborted) return;
      if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return;
      clearStageTimer();
      stageTimer = setTimeout(
        () => triggerTimeout(`stream idle timeout after ${idleTimeoutMs}ms`),
        idleTimeoutMs,
      );
    },
    cleanup() {
      clearStageTimer();
      if (hardTimer !== null) {
        clearTimeout(hardTimer);
        hardTimer = null;
      }
      externalSignal?.removeEventListener?.("abort", onExternalAbort);
    },
  };
};

/**
 * Run an async fetch+body operation under one combined timeout and caller
 * AbortSignal so body-stream stalls abort cleanly alongside HTTP headers.
 * Cleans up all timers and abort listeners once `fn` settles.
 */
const withTimeoutAbort = async (timeoutMs, externalSignal, fn, streamTimers = {}) => {
  if (externalSignal?.aborted) {
    const err = new Error("Cancelled by user");
    err.name = ABORT_ERROR_NAME;
    throw err;
  }
  const combined = createTimeoutAbort(timeoutMs, externalSignal, streamTimers);
  try {
    return await fn(combined.signal, combined);
  } catch (e) {
    const reason = combined.getTimedOutReason();
    if (reason && !externalSignal?.aborted && e?.name === ABORT_ERROR_NAME) {
      const err = new Error(reason);
      err.name = ABORT_ERROR_NAME;
      throw err;
    }
    throw e;
  } finally {
    combined.cleanup();
  }
};

// AbortController-based timeout combined with an optional caller signal so a
// down daemon cannot hang the click handler and Stop cancels promptly.
const fetchWithTimeout = (url, opts = {}, timeoutMs = PING_TIMEOUT_MS, externalSignal) => {
  const callerSignal = externalSignal ?? opts.signal;
  return withTimeoutAbort(timeoutMs, callerSignal, (fetchSignal) =>
    fetch(url, { ...opts, signal: fetchSignal })
  );
};

// GET /api/tags - Ollama's "list models" endpoint. Cheap, no model load.
const pingOllama = async (host, signal) => {
  if (signal?.aborted) return abortedResult();
  const base = normalizeOllamaHost(host);
  try {
    return await withTimeoutAbort(PING_TIMEOUT_MS, signal, async (fetchSignal) => {
      const res = await fetch(`${base}/api/tags`, { cache: "no-store", signal: fetchSignal });
      if (signal?.aborted) return abortedResult();
      // dupe:allow standard HTTP status label
      if (!res.ok) return { ok: false, error: `HTTP ${res.status}` };
      const data = await res.json();
      if (signal?.aborted) return abortedResult();
      const models = Array.isArray(data?.models) ? data.models : [];
      return { ok: true, models };
    });
  } catch (e) {
    if (signal?.aborted) return abortedResult();
    return {
      ok: false,
      error: e?.name === "AbortError" ? `timeout after ${PING_TIMEOUT_MS}ms` : (e?.message || String(e)),
    };
  }
};

// Two-stage check: is the daemon reachable, AND is the chosen model pulled?
// We distinguish these because they need different remediation messages
// (install/start daemon vs. run `ollama pull <model>`).
//
// Match strategy: Ollama's `name` field is the full tag (e.g. "qwen2.5:1.5b").
// We accept either an exact match or a "family + any tag" match so users who
// configured "qwen2.5" still resolve to "qwen2.5:1.5b" being pulled.
export const checkOllamaReady = async (host, model, signal) => {
  if (signal?.aborted) {
    return { ok: false, reachable: false, modelAvailable: false, aborted: true, error: "Cancelled by user" };
  }
  const ping = await pingOllama(host, signal);
  if (ping.aborted || signal?.aborted) {
    return { ok: false, reachable: false, modelAvailable: false, aborted: true, error: "Cancelled by user" };
  }
  if (!ping.ok) {
    return { reachable: false, modelAvailable: false, error: ping.error };
  }
  const target = (model || "").trim().toLowerCase();
  const targetFamily = target.split(":")[0];
  const have = ping.models.map((m) => String(m?.name || "").toLowerCase());
  const found = have.some((n) => n === target || (targetFamily && n.startsWith(targetFamily + ":")));
  return { reachable: true, modelAvailable: found, availableModels: have };
};

/**
 * Verify the selected model using fresh /api/show metadata.
 * Older Ollama versions may advertise the capability without named controls.
 */
export const checkOllamaThinking = async (host, model, signal) => {
  try {
    const data = await withTimeoutAbort(PING_TIMEOUT_MS, signal, async (fetchSignal) => {
      const res = await fetch(normalizeOllamaHost(host) + "/api/show", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model }),
        signal: fetchSignal,
      });
      return res.ok ? res.json() : null;
    });
    if (signal?.aborted) return abortedResult();
    const { thinking, capabilities } = data || {};
    if (Array.isArray(thinking?.values)) {
      const enabled = thinking.values.filter((value) =>
        value === true || (typeof value === "string" && value.trim().length > 0 &&
          !/^(off|none|false|disabled)$/i.test(value.trim()))
      );
      const think = enabled.includes(thinking.default) ? thinking.default : enabled[0];
      return think ? { think } : { unsupported: true };
    }
    if (!thinking && Array.isArray(capabilities)) {
      return capabilities.includes(THINKING_CAPABILITY) ? { think: true } : { unsupported: true };
    }
  } catch {
    if (signal?.aborted) return abortedResult();
  }
  return {};
};

/** Give settings and the wand the same guidance for an unconfirmed model. */
export const describeThinkingRequirement = (status) => {
  if (status.unsupported) {
    return "This model does not support Thinking. Choose a Thinking-capable model under Connection & model.";
  }
  return "Could not verify Thinking. Check that Ollama is running and choose a Thinking-capable model under Connection & model.";
};

// Parse one trimmed NDJSON line (or single-line proxy JSON body) from Ollama's
// /api/generate response into a delta/done/error step for the stream reader.
const parseNdjsonLine = (line, lineIndex) => {
  const obj = JSON.parse(line);
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { delta: "", done: false, error: null };
  }
  if (obj.error) {
    return { delta: "", done: true, error: String(obj.error) };
  }
  const thinking = typeof obj.thinking === "string" && obj.thinking.length > 0;
  if (typeof obj.response === "string" || typeof obj.thinking === "string") {
    const delta = typeof obj.response === "string" ? obj.response : "";
    return { delta, done: Boolean(obj.done), error: null, thinking };
  }
  if (!("done" in obj) && lineIndex === 1) {
    return { delta: line, done: true, error: null };
  }
  return { delta: "", done: Boolean(obj.done), error: null };
};

/**
 * Drain an Ollama /api/generate ReadableStream line by line with streaming
 * UTF-8 decoding. Refreshes the idle timer on every chunk and cancels the
 * reader immediately on mid-stream Ollama errors or completion.
 */
const readNdjsonResponse = async (res, { signal, onResponseDelta, onActivity }) => {
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let lineBuf = "";
  let accumulated = "";
  let lineCount = 0;
  let sawThinking = false;

  const consumeLine = async (rawLine) => {
    const trimmed = rawLine.trim();
    if (!trimmed) return null;
    lineCount++;
    let step;
    try {
      step = parseNdjsonLine(trimmed, lineCount);
    } catch (err) {
      await reader.cancel().catch(() => {});
      throw err;
    }
    if (step.error) {
      await reader.cancel().catch(() => {});
      return { ok: false, errorType: "http", error: step.error };
    }
    sawThinking ||= Boolean(step.thinking);
    if (step.delta.length > 0) {
      accumulated += step.delta;
      try {
        onResponseDelta?.(step.delta);
      } catch {
        // Ignore progress callback failures so JSON accumulation finishes cleanly.
      }
    }
    return step.done ? { done: true } : null;
  };

  try {
    let streamDone = false;
    while (!streamDone) {
      if (signal?.aborted) return abortedResult();
      const { value, done } = await reader.read();
      if (signal?.aborted) return abortedResult();
      if (done) break;
      onActivity?.();
      lineBuf += typeof value === "string"
        ? value
        : decoder.decode(value, { stream: true });

      let newlineIdx = lineBuf.indexOf("\n");
      while (newlineIdx !== -1) {
        const line = lineBuf.slice(0, newlineIdx);
        lineBuf = lineBuf.slice(newlineIdx + 1);
        const outcome = await consumeLine(line);
        if (outcome?.ok === false) return outcome;
        if (outcome?.done) {
          streamDone = true;
          break;
        }
        newlineIdx = lineBuf.indexOf("\n");
      }
    }

    if (!streamDone) {
      lineBuf += decoder.decode();
      const outcome = await consumeLine(lineBuf);
      if (outcome?.ok === false) return outcome;
    } else {
      await reader.cancel().catch(() => {});
    }
  } finally {
    reader.releaseLock?.();
  }

  return { ok: true, text: accumulated, sawThinking };
};

/**
 * POST /api/generate with format=json and parse the response into a JS object.
 *
 * Streams NDJSON when `opts.onResponseDelta` is a function (falling back to
 * `res.json()` when `res.body.getReader` is absent, such as mock responses).
 * Uses structured JSON with Thinking off by default. Thinking requests use
 * free generation, require a Thinking event, and parse only the final answer. Caller
 * `opts.sampling` replaces the default temperature 0, seed 42 options. Caller
 * aborts via `signal` always return `{ ok: false, aborted: true, errorType:
 * "aborted", error: "Cancelled by user" }`.
 */
export const ollamaGenerateJson = async (host, model, prompt, signal, opts = {}) => {
  if (signal?.aborted) return abortedResult();
  const base = normalizeOllamaHost(host);
  const onResponseDelta = isCallable(opts?.onResponseDelta) ? opts.onResponseDelta : null;
  const think = opts.think ?? false;
  const useStream = Boolean(onResponseDelta || think);
  const firstByteTimeoutMs = Number.isFinite(opts?.firstByteTimeoutMs)
    ? opts.firstByteTimeoutMs
    : GENERATE_TIMEOUT_MS;
  const streamTimers = useStream
    ? {
        idleTimeoutMs: Number.isFinite(opts?.idleTimeoutMs)
          ? opts.idleTimeoutMs
          : STREAM_IDLE_TIMEOUT_MS,
        hardCapTimeoutMs: Number.isFinite(opts?.hardCapTimeoutMs)
          ? opts.hardCapTimeoutMs
          : STREAM_HARD_CAP_MS,
      }
    : {};

  // Set once an OK response arrives, so callers can tell a silent daemon from a slow model.
  let replied = false;
  try {
    return await withTimeoutAbort(firstByteTimeoutMs, signal, async (fetchSignal, timeoutCtrl) => {
      const res = await fetch(`${base}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          prompt,
          stream: useStream,
          think,
          ...(!think && { format: "json" }),
          options: opts.sampling ?? { temperature: 0, seed: 42 },
          ...withKeepAlive(),
        }),
        signal: fetchSignal,
      });
      if (signal?.aborted) return abortedResult();
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        if (signal?.aborted) return abortedResult();
        return { ok: false, errorType: "http", noReply: true, error: `HTTP ${res.status}: ${body.slice(0, 200)}` };
      }
      replied = true;

      let text = "";
      let sawThinking = false;
      if (useStream && res.body && isCallable(res.body.getReader)) {
        const streamed = await readNdjsonResponse(res, {
          signal,
          onResponseDelta,
          onActivity: () => timeoutCtrl.onActivity(),
        });
        if (!streamed.ok) return streamed;
        text = streamed.text.trim();
        sawThinking = streamed.sawThinking;
      } else {
        const data = await res.json();
        if (signal?.aborted) return abortedResult();
        text = (data?.response || "").trim();
        sawThinking = typeof data?.thinking === "string" && data.thinking.length > 0;
      }

      if (signal?.aborted) return abortedResult();
      if (think && !sawThinking) {
        return { ok: false, errorType: THINKING_CAPABILITY, error: "Ollama did not emit Thinking output" };
      }
      if (!text) {
        return { ok: false, errorType: "empty", error: "Ollama returned empty response" };
      }
      try {
        const fenced = think && text.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
        return { ok: true, parsed: JSON.parse(fenced ? fenced[1] : text) };
      } catch {
        return { ok: false, errorType: "parse", error: think ? "Invalid final JSON from Ollama" : `Invalid JSON: ${text.slice(0, 200)}` };
      }
    }, streamTimers);
  } catch (e) {
    if (signal?.aborted) return abortedResult();
    if (e instanceof SyntaxError) {
      return { ok: false, errorType: "parse", error: `Invalid response JSON: ${e.message}` };
    }
    const timeoutMessage = e?.message && /timeout/i.test(e.message)
      ? e.message
      : `timeout after ${firstByteTimeoutMs}ms`;
    return {
      ok: false,
      errorType: "network",
      noReply: !replied,
      error: e?.name === ABORT_ERROR_NAME ? timeoutMessage : (e?.message || String(e)),
    };
  }
};

// Preload a model into VRAM without generating any output. Fire-and-forget at
// browser startup so the first tidy click doesn't pay the cold-start cost.
// Silent on failure — daemon may not be running yet at startup, which is fine,
// the next tidy click will just see the normal cold-start latency.
export const warmupOllama = async (host, model) => {
  const base = normalizeOllamaHost(host);
  const t0 = performance.now();
  try {
    const res = await fetchWithTimeout(
      `${base}/api/generate`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          prompt: "",
          stream: false,
          ...withKeepAlive(),
        }),
      },
      WARMUP_TIMEOUT_MS
    );
    if (res.ok) {
      console.log(`${LOG} Ollama: warmed up "${model}" on ${base} in ${Math.round(performance.now() - t0)}ms`);
    } else {
      console.log(`${LOG} Ollama warmup non-OK (HTTP ${res.status}) — first click will cold-start`);
    }
  } catch (e) {
    // Daemon not running, network error, timeout — all expected at startup.
    console.log(`${LOG} Ollama warmup skipped (${e.name === "AbortError" ? "timeout" : "unreachable"})`);
  }
};

// User-facing error surfacing - toast + console.warn. Pass the result of
// checkOllamaReady or ollamaGenerateJson. No-op when healthy or user-aborted.
export const reportOllamaError = (host, model, status) => {
  if (!status || status.aborted || status.errorType === "aborted") return;
  const base = normalizeOllamaHost(host);
  if (!status.reachable) {
    const msg = `Ollama not reachable at ${base} (${status.error || "unknown error"})`;
    console.warn(`${LOG} ${msg}`);
    showToast(msg);
    return;
  }
  if (!status.modelAvailable) {
    const have = (status.availableModels || []).join(", ") || "(no models pulled)";
    const msg = `Ollama running at ${base}, but model "${model}" not found. Run: ollama pull ${model}`;
    console.warn(`${LOG} ${msg} — installed models: ${have}`);
    showToast(msg);
    return;
  }
};
