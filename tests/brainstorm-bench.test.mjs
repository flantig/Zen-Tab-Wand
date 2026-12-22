import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { permute, runTrial, score, summarize, verifyManifest }
  from "../tools/zen-e2e/brainstorm-bench.mjs";

const tab = (index, title, family) => ({ hostname: `s${index}.localhost`, title, family });
const alpha = "Alpha";
const beta = "Beta";

test("score counts missed same-topic pairs and permutation is reproducible", () => {
  const tabs = [tab(1, "", alpha), tab(2, "", alpha), tab(3, "", beta)];
  const assignments = { [tabs[0].hostname]: "x", [tabs[2].hostname]: "x" };
  assert.deepEqual(score(tabs, assignments), {
    precision: 0, recall: 0, truePositive: 0, predicted: 1, expected: 1, groups: 1, ungrouped: 1,
  });
  assert.deepEqual(permute(tabs, 126), permute(tabs, 126));
  assert.deepEqual([...permute(tabs, 126)].sort((a, b) => a.hostname.localeCompare(b.hostname)), tabs);
});

const trialOpts = () => ({
  tabs: Array.from({ length: 120 }, (_, index) => tab(index, `Article ${index}`, alpha)),
  config: { keywords: true, broad: true, model: "fake" },
  think: true,
  signal: new AbortController().signal,
  requestMs: 50,
  trialMs: 1000,
});

test("fast classifications precede Thinking reconciliation and kept membership is scored", async () => {
  const requested = [];
  const generate = async (_host, _model, prompt, _signal, { think }) => {
    const rows = prompt.split("\n").filter((line) => /^\[(?:\d|"p)/.test(line)).map(JSON.parse);
    requested.push([think, rows.length]);
    return { ok: true, parsed: Object.fromEntries(rows.map(([id]) => [
      id, think ? (id === "p2" ? "skipped" : "Unified") : `Topic ${requested.length}`,
    ])) };
  };
  const result = await runTrial({ ...trialOpts(), generate });
  assert.deepEqual(requested, [[false, 50], [false, 50], [false, 20], [true, 3]]);
  assert.equal(result.status, "ok");
  assert.ok(result.pre.metrics.recall < result.post.metrics.recall);
  assert.equal(result.requests.at(-1).mappedProposals, 2);
  assert.equal(result.post.metrics.ungrouped, 0);
  assert.equal(result.pre.digest.length, 64);
});

test("Qwen prompt comparisons require complete cohorts with the same classifications", () => {
  const ids = ["qwen-title", "qwen-keywords", "qwen-broad"];
  const metrics = { precision: 0.8, recall: 0.6 };
  const completed = (seed, config, digest = "shared") =>
    ({ seed, config, status: "ok", pre: { digest, metrics }, post: { metrics }, durationMs: 10 });
  const { qwenMatched } = summarize([
    ...ids.map((id) => completed(1, id)),
    ...ids.map((id, index) => completed(2, id, index ? "shared" : "different")),
    ...ids.slice(1).map((id) => completed(3, id)),
  ]);
  assert.equal(qwenMatched.count, 1);
  assert.deepEqual(qwenMatched.classificationMismatch, [2]);
  assert.deepEqual(qwenMatched.trials.map(({ seed }) => seed), [1]);
});

test("a timed-out Thinking request preserves the pre-reconciliation score", async () => {
  const generate = async (_host, _model, prompt, signal, { think }) => {
    if (think) {
      const timeout = setTimeout(() => {}, 100);
      await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      clearTimeout(timeout);
      return { ok: false, aborted: true };
    }
    const rows = prompt.split("\n").filter((line) => /^\[\d/.test(line)).map(JSON.parse);
    return { ok: true, parsed: Object.fromEntries(rows.map(([id]) => [id, "Topic"])) };
  };
  const result = await runTrial({ ...trialOpts(), generate });
  assert.equal(result.status, "failed");
  assert.match(result.error, /timed out/);
  assert.equal(result.pre.metrics.recall, 1);
  assert.equal(result.post, undefined);
});

test("rows that exhaust their retries make a trial degraded, with fresh sampling per attempt", async () => {
  const sampling = [];
  const generate = async (_host, _model, prompt, _signal, opts) => {
    sampling.push(opts.sampling);
    const rows = prompt.split("\n").filter((line) => /^\[(?:\d|"p)/.test(line)).map(JSON.parse);
    return { ok: true, parsed: Object.fromEntries(rows.filter(([id]) => id !== 0).map(([id]) => [id, "Topic"])) };
  };
  const result = await runTrial({ ...trialOpts(), generate });
  assert.equal(result.status, "degraded");
  assert.equal(result.unsorted, 3);
  assert.equal(result.mergeFailed, false);
  assert.deepEqual(sampling.slice(0, 3), [undefined, { seed: 43 }, { seed: 44 }]);
  assert.deepEqual(sampling.at(-1), { seed: 42 });
});

test("resume accepts the same manifest and fails when inputs change", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "zao-brainstorm-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "manifest.json");
  const manifest = { fixture: "hash", seeds: [1, 2] };
  await verifyManifest(path, manifest);
  await verifyManifest(path, manifest);
  await assert.rejects(verifyManifest(path, { ...manifest, seeds: [3, 4] }), /Manifest mismatch/);
});
