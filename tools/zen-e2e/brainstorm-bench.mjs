// Opt-in fixture experiment. Keeps all model calls sequential and on loopback.
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rmdir, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { brainstormSampling, classifyBrainstormChunk, reconcileBrainstorm } from "../../modules/ollama-brainstorm.mjs";
import { checkOllamaThinking, ollamaGenerateJson } from "../../modules/ollama-transport.mjs";

const HOST = "http://127.0.0.1:11434";
const BATCH_SIZE = 50;
const RECONCILE_STAGE = "reconcile";
const QWEN = "qwen3.5:4b";
const DEEPSEEK = "deepseek-r1:7b";
const CONFIGS = [
  { id: "qwen-title", model: QWEN },
  { id: "qwen-keywords", model: QWEN, keywords: true },
  { id: "qwen-broad", model: QWEN, keywords: true, broad: true },
  { id: "deepseek-broad", model: DEEPSEEK, keywords: true, broad: true },
];
const digest = (data) => createHash("sha256").update(data).digest("hex");
const normalize = (value) => value.trim().toLowerCase();

/** Fisher-Yates with a reproducible nonzero seed shared by every configuration. */
export function permute(tabs, seed) {
  let state = seed;
  const shuffled = [...tabs];
  for (let index = shuffled.length - 1; index > 0; index--) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const other = (state >>> 0) % (index + 1);
    [shuffled[index], shuffled[other]] = [shuffled[other], shuffled[index]];
  }
  return shuffled;
}

const pairCount = (n) => n * (n - 1) / 2;
const increment = (map, key) => map.set(key, (map.get(key) || 0) + 1);

/** Score same-topic pairs using the fixture labels. Unassigned pairs reduce recall. */
export function score(tabs, assignments) {
  const topics = new Map();
  const groups = new Map();
  const intersections = new Map();
  for (const { hostname, family } of tabs) {
    increment(topics, family);
    const group = assignments[hostname];
    if (!group) continue;
    increment(groups, group);
    increment(intersections, JSON.stringify([group, family]));
  }
  const pairs = (map) => [...map.values()].reduce((sum, count) => sum + pairCount(count), 0);
  const truePositive = pairs(intersections);
  const predicted = pairs(groups);
  const expected = pairs(topics);
  return {
    precision: predicted ? truePositive / predicted : null,
    recall: expected ? truePositive / expected : null,
    truePositive, predicted, expected, groups: groups.size,
    ungrouped: tabs.filter(({ hostname }) => !assignments[hostname]).length,
  };
}

const assignmentsFor = (groups) => Object.fromEntries(groups.flatMap(({ name, tabs }) =>
  tabs.map(({ hostname }) => [hostname, normalize(name)])));

const abortWithLimit = (signal, milliseconds) => AbortSignal.any([signal, AbortSignal.timeout(milliseconds)]);

/**
 * Run a request while reading a clone of its Ollama response, to record token
 * counts, finish reason and Thinking size. Aborted streams keep partial counts.
 */
export async function withResponseStats(info, request) {
  const realFetch = globalThis.fetch;
  let reading;
  const read = async (response) => {
    const decoder = new TextDecoder();
    let buffer = "";
    const take = (line) => {
      if (!line.trim()) return;
      const part = JSON.parse(line);
      info.thinkingChars = (info.thinkingChars || 0) + (part.thinking?.length || 0);
      info.responseChars = (info.responseChars || 0) + (part.response?.length || 0);
      if (part.done) Object.assign(info, { doneReason: part.done_reason, promptTokens: part.prompt_eval_count,
        outputTokens: part.eval_count });
    };
    try {
      for await (const chunk of response.body) {
        const lines = (buffer + decoder.decode(chunk, { stream: true })).split("\n");
        buffer = lines.pop();
        lines.forEach(take);
      }
      take(buffer);
    } catch { /* The request records its own failure. */ }
  };
  globalThis.fetch = async (...args) => {
    const response = await realFetch(...args);
    if (response.body) reading = read(response.clone());
    return response;
  };
  try { return await request(); }
  finally {
    globalThis.fetch = realFetch;
    await reading;
  }
}

/**
 * Execute one classification/reconciliation pair. Preserve the first phase
 * when the Thinking stage fails so matched-success reporting can be audited.
 */
export async function runTrial({ tabs, config, think, signal, requestMs, trialMs, generate = ollamaGenerateJson }) {
  const start = performance.now();
  const requests = [];
  const trialSignal = abortWithLimit(signal, trialMs);
  let pre;
  let reply;
  const call = async (stage, prompt, attempt) => {
    trialSignal.throwIfAborted();
    const info = { stage, think: stage === RECONCILE_STAGE ? think : false, promptBytes: Buffer.byteLength(prompt) };
    requests.push(info);
    const sent = performance.now();
    try {
      reply = undefined;
      const result = await withResponseStats(info, () =>
        generate(HOST, config.model, prompt, abortWithLimit(trialSignal, requestMs), {
          think: info.think, sampling: brainstormSampling(info.think, attempt),
          hardCapTimeoutMs: requestMs, firstByteTimeoutMs: requestMs,
        }));
      reply = result.parsed;
      if (!result.ok) throw new Error(trialSignal.aborted ? "Trial timed out or was interrupted"
        : result.aborted ? "Request timed out" : result.error || "Invalid response");
      if (!result.parsed || typeof result.parsed !== "object" || Array.isArray(result.parsed)) {
        throw new Error("Expected a JSON object");
      }
      if (stage === RECONCILE_STAGE) {
        const expected = new Set([...prompt.matchAll(/^\["(p\d+)"/gm)].map((match) => match[1]));
        const valid = Object.entries(result.parsed).filter(([id, value]) => expected.has(id) &&
          typeof value === "string" && value.trim().length > 0 && value.trim().length <= 48 &&
          !/^(?:skipped|none|s\d+)$/i.test(value.trim()) && !/[\u0000-\u001f\u007f]/.test(value.trim()));
        if (!valid.length) {
          throw new Error("Reconciliation returned no valid proposal destinations");
        }
        info.mappedProposals = valid.length;
        info.proposals = expected.size;
      }
      return result.parsed;
    } finally {
      info.durationMs = Math.round(performance.now() - sent);
    }
  };

  try {
    const batches = [];
    for (let offset = 0; offset < tabs.length; offset += BATCH_SIZE) {
      const chunk = tabs.slice(offset, offset + BATCH_SIZE);
      batches.push(await classifyBrainstormChunk(chunk, chunk, chunk.map((_, index) => index), [],
        (prompt, attempt) => call("classify", prompt, attempt), { signal: trialSignal }));
    }
    const proposals = batches.flatMap((batch) => batch.proposals);
    const assignments = assignmentsFor(proposals);
    pre = { assignments, digest: digest(JSON.stringify(assignments)), metrics: score(tabs, assignments) };
    if (!proposals.length) throw new Error("Classification produced no candidate groups");
    const final = await reconcileBrainstorm(batches, [], (prompt) => call(RECONCILE_STAGE, prompt), config);
    const after = assignmentsFor(final.newGroups);
    // Tabs that exhausted their retries make the trial degraded, never a clean "ok".
    return { status: final.unsorted.length ? "degraded" : "ok", unsorted: final.unsorted.length, mergeFailed: false,
      pre, post: { assignments: after, metrics: score(tabs, after) }, requests,
      durationMs: Math.round(performance.now() - start) };
  } catch (error) {
    const last = requests.at(-1);
    return { status: "failed", error: String(error.message || error), pre, requests,
      mergeFailed: last?.stage === RECONCILE_STAGE,
      failedAt: last && { stage: last.stage, request: requests.length, reply },
      durationMs: Math.round(performance.now() - start) };
  }
}

const writeJSON = async (path, data) => {
  await writeFile(path + ".tmp", JSON.stringify(data, null, 2) + "\n");
  await rename(path + ".tmp", path);
};
const readJSON = async (path) => {
  try { return JSON.parse(await readFile(path, "utf8")); }
  catch (error) { if (error.code !== "ENOENT") throw error; return null; }
};

/** Bind resume to exact inputs so changed methods cannot silently mix cohorts. */
export async function verifyManifest(path, manifest) {
  const previous = await readJSON(path);
  if (previous && JSON.stringify(previous) !== JSON.stringify(manifest)) {
    throw new Error("Manifest mismatch. Choose a new output directory for changed inputs.");
  }
  if (!previous) await writeJSON(path, manifest);
}

/** Keep matched successes and failures visible for each configuration. */
export function summarize(results) {
  const distributions = (rows, stage) => Object.fromEntries(["precision", "recall"].map((key) =>
    [key, rows.map((row) => row[stage].metrics[key]).filter((value) => value !== null).sort((a, b) => a - b)]));
  const configurations = CONFIGS.map(({ id, model }) => {
    const attempts = results.filter((result) => result.config === id);
    const paired = attempts.filter((result) => result.status === "ok");
    return { id, model, attempts: attempts.length, succeeded: paired.length, failed: attempts.length - paired.length,
      before: distributions(paired, "pre"), after: distributions(paired, "post"),
      recallDelta: paired.map(({ pre, post }) => post.metrics.recall - pre.metrics.recall),
      elapsedSeconds: attempts.map(({ durationMs }) => durationMs / 1000) };
  });
  const qwenIds = CONFIGS.filter(({ model }) => model === QWEN).map(({ id }) => id);
  const completed = new Map(qwenIds.map((id) => [id, new Map(results
    .filter((result) => result.config === id && result.status === "ok")
    .map((result) => [result.seed, result]))]));
  const matched = [];
  const classificationMismatch = [];
  for (const seed of completed.get(qwenIds[0]).keys()) {
    const cohort = qwenIds.map((id) => completed.get(id).get(seed));
    if (cohort.some((result) => !result)) continue;
    if (new Set(cohort.map((result) => result.pre.digest)).size !== 1) {
      classificationMismatch.push(seed);
      continue;
    }
    matched.push({ seed, post: Object.fromEntries(cohort.map(({ config, post }) => [config, post.metrics])) });
  }
  return { configurations, qwenMatched: { count: matched.length, classificationMismatch, trials: matched } };
}

const usage = "Usage: node tools/zen-e2e/brainstorm-bench.mjs --fixture INPUT.json --out DIR [--trials 10] [--request-ms 150000] [--trial-ms 480000]";
const positiveInteger = (value) => {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0 || number > 2 ** 31 - 1) throw new Error("Expected a positive integer option");
  return number;
};

async function main() {
  const { values } = parseArgs({ options: {
    fixture: { type: "string" }, out: { type: "string" }, help: { type: "boolean" },
    trials: { type: "string", default: "10" }, "request-ms": { type: "string", default: "150000" },
    "trial-ms": { type: "string", default: "480000" },
  } });
  if (values.help) { console.log(usage); return; }
  if (!values.fixture || !values.out) throw new Error(usage);
  const input = await readFile(values.fixture);
  const fixture = JSON.parse(input).fixture;
  const tabs = fixture?.map(({ Host, Title, Family, Description }) =>
    ({ hostname: Host, title: Title, family: Family, description: Description }));
  if (!tabs || tabs.length !== 120 || new Set(tabs.map(({ hostname }) => hostname)).size !== tabs.length ||
    tabs.some(({ hostname, title, family, description }) => !hostname?.endsWith(".localhost") || typeof title !== "string" ||
      typeof family !== "string" || (description !== undefined && typeof description !== "string"))) {
    throw new Error("Expected a 120-tab synthetic fixture with distinct .localhost hostnames");
  }
  const out = resolve(values.out);
  const trials = positiveInteger(values.trials);
  if (trials > 100) throw new Error("Use at most 100 trials per configuration");
  const requestMs = positiveInteger(values["request-ms"]);
  const trialMs = positiveInteger(values["trial-ms"]);
  const seeds = Array.from({ length: trials }, (_, index) => 0x719cd3 ^ (index * 0x9747b28));
  const stop = new AbortController();
  const interrupt = () => stop.abort();
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", interrupt);
  await mkdir(out, { recursive: true });
  // A headless experiment does not use the browser startup warm-up preference.
  globalThis.Services = { prefs: { getBoolPref: () => false } };
  const lock = join(out, ".running");
  await mkdir(lock);
  try {
    await writeFile(join(lock, "pid"), String(process.pid));
    const launcher = new URL(import.meta.url);
    const methods = await Promise.all([launcher, ...["ollama-prompts", "ollama-brainstorm", "ollama-transport", "brainstorm-keywords"].map((name) =>
      new URL(`../../modules/${name}.mjs`, launcher))].map(async (url) => digest(await readFile(url))));
    const tags = await fetch(HOST + "/api/tags", { signal: abortWithLimit(stop.signal, 5000) });
    if (!tags.ok) throw new Error("Ollama model inventory unavailable");
    const inventory = new Map((await tags.json()).models.map(({ name, digest: hash }) => [name, hash]));
    const modelProfiles = {};
    for (const model of new Set(CONFIGS.map((config) => config.model))) {
      const hash = inventory.get(model);
      if (!hash) throw new Error(`Ollama model is missing: ${model}`);
      const { think } = await checkOllamaThinking(HOST, model, stop.signal);
      if (!think) throw new Error(`Could not verify Thinking support for ${model}`);
      modelProfiles[model] = { digest: hash, think };
    }
    await verifyManifest(join(out, "manifest.json"), {
      fixture: digest(input), methods, configs: CONFIGS, modelProfiles, requestMs, trialMs, seeds,
    });
    const results = [];
    for (const [round, seed] of seeds.entries()) {
      for (let position = 0; position < CONFIGS.length && !stop.signal.aborted; position++) {
        const config = CONFIGS[(round + position) % CONFIGS.length];
        const file = join(out, `${String(round + 1).padStart(2, "0")}-${config.id}.json`);
        const cached = await readJSON(file);
        if (cached) { results.push(cached); continue; }
        console.log(`Starting ${config.id} trial ${round + 1}/${trials}`);
        const result = await runTrial({ tabs: permute(tabs, seed), config, think: modelProfiles[config.model].think,
          requestMs, trialMs, signal: stop.signal });
        if (stop.signal.aborted) break;
        const record = { config: config.id, seed, ...result };
        await writeJSON(file, record);
        results.push(record);
        await writeJSON(join(out, "summary.json"), summarize(results));
        console.log(`Finished ${config.id} trial ${round + 1}: ${result.status}${result.error ? " (" + result.error + ")" : ""}`);
      }
      if (stop.signal.aborted) break;
    }
    await writeJSON(join(out, "summary.json"), summarize(results));
    if (stop.signal.aborted) process.exitCode = 130;
  } finally {
    await unlink(join(lock, "pid")).catch(() => {});
    await rmdir(lock);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => { console.error(error.message); process.exitCode = 1; });
}
