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
// Classification calls: generous because the FIRST request after the daemon
// has been idle includes a model warm-up (~5–10s for 1.5B on CPU/GPU, much
// longer for 7B+). The actual inference time also scales with prompt size —
// 100+ unique tabs classified in a single prompt against a 7B model can run
// ~30–90s even when warm. 180s covers cold-load + large workspaces with
// headroom; sub-second once warm on small workloads, so this only kicks in
// as an upper bound.
const GENERATE_TIMEOUT_MS = 180000;
const WARMUP_TIMEOUT_MS = 30000;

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
 * Combine a timeout timer with an optional caller AbortSignal using explicit
 * event listeners so cancellation works identically in Gecko and Node 20.
 * Always call `cleanup()` in a `finally` block to clear the timer and listener.
 */
const createTimeoutAbort = (timeoutMs, externalSignal) => {
  const controller = new AbortController();
  let timer = null;

  const onExternalAbort = () => controller.abort();

  if (externalSignal?.aborted) {
    controller.abort();
  } else {
    externalSignal?.addEventListener?.("abort", onExternalAbort, { once: true });
    timer = setTimeout(() => controller.abort(), timeoutMs);
  }

  return {
    signal: controller.signal,
    cleanup() {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      externalSignal?.removeEventListener?.("abort", onExternalAbort);
    },
  };
};

/**
 * Run an async fetch+body operation under one combined timeout and caller
 * AbortSignal so body-stream stalls abort cleanly alongside HTTP headers.
 * Cleans up the timer and abort listener once `fn` settles.
 */
const withTimeoutAbort = async (timeoutMs, externalSignal, fn) => {
  if (externalSignal?.aborted) {
    const err = new Error("Cancelled by user");
    err.name = "AbortError";
    throw err;
  }
  const combined = createTimeoutAbort(timeoutMs, externalSignal);
  try {
    return await fn(combined.signal);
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
 * POST /api/generate with format=json and parse the response into a JS object.
 *
 * This wraps the 5-step boilerplate (fetch with timeout -> HTTP status check ->
 * read body -> JSON parse -> empty/shape sanity) into one call. Caller-driven
 * aborts via `signal` return `{ ok: false, aborted: true, errorType: "aborted",
 * error: "Cancelled by user" }` so callers never confuse Stop with a timeout.
 *
 * Result shape:
 *   { ok: true,  parsed }
 *   { ok: false, error, errorType: "aborted"|"network"|"http"|"empty"|"parse", aborted? }
 *
 * The caller decides whether `parsed` is the right shape (object vs array).
 */
export const ollamaGenerateJson = async (host, model, prompt, signal) => {
  if (signal?.aborted) return abortedResult();
  const base = normalizeOllamaHost(host);
  try {
    return await withTimeoutAbort(GENERATE_TIMEOUT_MS, signal, async (fetchSignal) => {
      const res = await fetch(`${base}/api/generate`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          model,
          prompt,
          stream: false,
          format: "json",
          options: { temperature: 0, seed: 42 },
          ...withKeepAlive(),
        }),
        signal: fetchSignal,
      });
      if (signal?.aborted) return abortedResult();
      if (!res.ok) {
        const body = await res.text().catch(() => "");
        if (signal?.aborted) return abortedResult();
        return { ok: false, errorType: "http", error: `HTTP ${res.status}: ${body.slice(0, 200)}` };
      }
      const data = await res.json();
      if (signal?.aborted) return abortedResult();
      const text = (data?.response || "").trim();
      if (!text) {
        return { ok: false, errorType: "empty", error: "Ollama returned empty response" };
      }
      try {
        return { ok: true, parsed: JSON.parse(text) };
      } catch {
        return { ok: false, errorType: "parse", error: `Invalid JSON: ${text.slice(0, 200)}` };
      }
    });
  } catch (e) {
    if (signal?.aborted) return abortedResult();
    if (e instanceof SyntaxError) {
      return { ok: false, errorType: "parse", error: `Invalid response JSON: ${e.message}` };
    }
    return {
      ok: false,
      errorType: "network",
      error: e?.name === "AbortError" ? `timeout after ${GENERATE_TIMEOUT_MS}ms` : (e?.message || String(e)),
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
