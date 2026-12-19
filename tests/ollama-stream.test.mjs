import { describe, it } from "node:test";
import assert from "node:assert/strict";

import { createJsonEntryProgressScanner } from "../modules/ollama-stream.mjs";
import { ollamaGenerateJson } from "../modules/ollama-transport.mjs";

const encoder = new TextEncoder();

const makeAbortError = (msg = "Aborted") => {
  const err = new Error(msg);
  err.name = "AbortError";
  return err;
};

// Build a ReadableStream from raw Uint8Array chunks, optionally tracking cancel().
const makeByteStream = (chunks, { onCancel, signal, delayMs = 0 } = {}) => {
  let index = 0;
  return new ReadableStream({
    async pull(controller) {
      if (signal?.aborted) {
        controller.error(makeAbortError());
        return;
      }
      if (delayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
      if (signal?.aborted) {
        controller.error(makeAbortError());
        return;
      }
      if (index >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[index++]);
    },
    cancel(reason) {
      onCancel?.(reason);
    },
  });
};

const makeHangingStreamFetch = (firstLine) => async (_url, opts) => ({
  ok: true,
  body: new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(`${JSON.stringify(firstLine)}\n`));
      opts.signal?.addEventListener("abort", () => controller.error(makeAbortError()), { once: true });
    },
  }),
});

describe("createJsonEntryProgressScanner", () => {
  it("handles single-char streaming, escapes, nested values, and pretty-printed newlines", () => {
    const payload = [
      "{",
      '  "0": "Dev \\"Tools\\" { } , [ ] \\\\",',
      '  "1": { "nested": [1, 2, { "k": "v" }] },',
      '  "2": ["a", "b"],',
      '  "3": true',
      "}",
    ].join("\n");

    const scanner = createJsonEntryProgressScanner({ weights: [1, 2, 1, 3], totalWeight: 7 });
    const history = [];
    for (let i = 0; i < payload.length; i++) {
      const step = scanner.feed(payload[i]);
      if (step.changed) history.push(step.completed);
    }

    assert.deepEqual(history, [1, 3, 4, 7]);
    assert.equal(scanner.getCompleted(), 7);
  });

  it("ignores empty, whitespace, out-of-range, non-numeric, and duplicate keys with multiplicity weights", () => {
    const scanner = createJsonEntryProgressScanner({ weights: [3, 2], totalWeight: 5 });
    const chunks = [
      '{"": "junk", "   ": "blank", "99": "oob", "abc": "bad", ',
      '"0": "Work", "0": "Dup", ',
      '"1": "Social"}',
    ];

    const updates = [];
    for (const chunk of chunks) {
      const res = scanner.feed(chunk);
      if (res.changed) updates.push(res.completed);
    }

    assert.deepEqual(updates, [3, 5]);
    assert.equal(scanner.getCompleted(), 5);
  });

  it("counts distinct non-empty keys in flat-key mode for merge and title-learning responses", () => {
    const scanner = createJsonEntryProgressScanner({ totalWeight: 3 });
    const r1 = scanner.feed('{"": "skip", "Calendar": "Productivity", "calendar": "Dup", ');
    const r2 = scanner.feed('"Docs": {"category": "Work"}, "News": "Reading", "Extra": "Overflow"}');

    assert.equal(r1.completed, 1);
    assert.equal(r1.changed, true);
    assert.equal(r2.completed, 3);
    assert.equal(r2.changed, true);
    assert.equal(scanner.getCompleted(), 3);
  });
});

describe("ollamaGenerateJson streaming transport", () => {
  it("sends think: false and switches stream flag based on onResponseDelta", async (t) => {
    const prevFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = prevFetch;
    });

    const bodies = [];
    globalThis.fetch = async (_url, opts) => {
      const parsedBody = JSON.parse(opts.body);
      bodies.push(parsedBody);
      if (parsedBody.stream) {
        const ndjson =
          `${JSON.stringify({ response: '{"0":"Dev",', done: false })}\n` +
          `${JSON.stringify({ response: '"1":"News"}', done: true })}\n`;
        return { ok: true, body: makeByteStream([encoder.encode(ndjson)]) };
      }
      return { ok: true, json: async () => ({ response: '{"0":"Dev"}' }) };
    };

    const nonStream = await ollamaGenerateJson("http://127.0.0.1:11434", "qwen2.5:1.5b", "p1");
    assert.equal(nonStream.ok, true);
    assert.deepEqual(nonStream.parsed, { 0: "Dev" });
    assert.equal(bodies[0].stream, false);
    assert.equal(bodies[0].think, false);

    const deltas = [];
    const streamed = await ollamaGenerateJson("http://127.0.0.1:11434", "qwen2.5:1.5b", "p2", undefined, {
      onResponseDelta: (delta) => deltas.push(delta),
    });
    assert.equal(streamed.ok, true);
    assert.deepEqual(streamed.parsed, { 0: "Dev", 1: "News" });
    assert.equal(bodies[1].stream, true);
    assert.equal(bodies[1].think, false);
    assert.deepEqual(deltas, ['{"0":"Dev",', '"1":"News"}']);
  });

  it("decodes multi-byte UTF-8 split across chunk boundaries and supports single-line proxy JSON", async (t) => {
    const prevFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = prevFetch;
    });

    // Split a 3-byte Japanese character and 4-byte emoji right across chunk boundaries.
    const fullNdjson = encoder.encode(
      `${JSON.stringify({ response: '{"0":"日本語 ', done: false })}\n` +
      `${JSON.stringify({ response: '🎨"}', done: true })}\n`,
    );
    const splitPoints = [];
    for (let i = 0; i < fullNdjson.length; i += 3) {
      splitPoints.push(fullNdjson.slice(i, i + 3));
    }

    globalThis.fetch = async () => ({
      ok: true,
      body: makeByteStream(splitPoints),
    });

    const deltas = [];
    const utf8Res = await ollamaGenerateJson("http://127.0.0.1:11434", "m", "p", undefined, {
      onResponseDelta: (d) => deltas.push(d),
    });
    assert.equal(utf8Res.ok, true);
    assert.deepEqual(utf8Res.parsed, { 0: "日本語 🎨" });
    assert.equal(deltas.join(""), '{"0":"日本語 🎨"}');

    // Proxy returning raw single-line JSON object without newline or response envelope.
    globalThis.fetch = async () => ({
      ok: true,
      body: makeByteStream([encoder.encode('{"0":"Music"}')]),
    });
    const proxyRes = await ollamaGenerateJson("http://127.0.0.1:11434", "m", "p", undefined, {
      onResponseDelta: () => {},
    });
    assert.equal(proxyRes.ok, true);
    assert.deepEqual(proxyRes.parsed, { 0: "Music" });
  });

  it("cancels reader on mid-stream Ollama error and handles caller abort and legacy res.json() mocks", async (t) => {
    const prevFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = prevFetch;
    });

    // Mid-stream {"error": ...} cancels reader immediately and returns errorType: "http".
    let cancelled = false;
    globalThis.fetch = async () => ({
      ok: true,
      body: makeByteStream(
        [
          encoder.encode(`${JSON.stringify({ response: '{"0":"Dev"', done: false })}\n`),
          encoder.encode(`${JSON.stringify({ error: "runner crashed" })}\n`),
          encoder.encode(`${JSON.stringify({ response: "}", done: true })}\n`),
        ],
        { onCancel: () => { cancelled = true; } },
      ),
    });
    const errRes = await ollamaGenerateJson("http://127.0.0.1:11434", "m", "p", undefined, {
      onResponseDelta: () => {},
    });
    assert.equal(errRes.ok, false);
    assert.equal(errRes.errorType, "http");
    assert.match(errRes.error, /runner crashed/);
    assert.equal(cancelled, true);

    // Caller abort mid-stream returns aborted: true.
    const abortCtrl = new AbortController();
    globalThis.fetch = makeHangingStreamFetch({ response: '{"0":"Dev"', done: false });
    const abortPromise = ollamaGenerateJson("http://127.0.0.1:11434", "m", "p", abortCtrl.signal, {
      onResponseDelta: () => abortCtrl.abort(),
    });
    const abortRes = await abortPromise;
    assert.equal(abortRes.ok, false);
    assert.equal(abortRes.aborted, true);
    assert.equal(abortRes.errorType, "aborted");

    // Legacy res.json() mock without res.body.getReader falls back cleanly without calling onResponseDelta.
    let deltaCalled = false;
    globalThis.fetch = async () => ({
      ok: true,
      json: async () => ({ response: '{"0":"Legacy"}' }),
    });
    const legacyRes = await ollamaGenerateJson("http://127.0.0.1:11434", "m", "p", undefined, {
      onResponseDelta: () => { deltaCalled = true; },
    });
    assert.equal(legacyRes.ok, true);
    assert.deepEqual(legacyRes.parsed, { 0: "Legacy" });
    assert.equal(deltaCalled, false);
  });

  it("enforces first-byte, idle chunk, and hard-cap timeouts as network errors", async (t) => {
    const prevFetch = globalThis.fetch;
    t.after(() => {
      globalThis.fetch = prevFetch;
    });

    // 1. First-byte timeout while waiting for HTTP headers.
    globalThis.fetch = (_url, opts) =>
      new Promise((_resolve, reject) => {
        opts.signal?.addEventListener("abort", () => reject(makeAbortError()), { once: true });
      });
    const firstByte = await ollamaGenerateJson("http://127.0.0.1:11434", "m", "p", undefined, {
      onResponseDelta: () => {},
      firstByteTimeoutMs: 25,
      idleTimeoutMs: 200,
      hardCapTimeoutMs: 500,
    });
    assert.equal(firstByte.ok, false);
    assert.equal(Boolean(firstByte.aborted), false);
    assert.equal(firstByte.errorType, "network");
    assert.match(firstByte.error, /timeout after 25ms/);

    // 2. Idle timeout after first chunk arrives and stream then goes silent.
    globalThis.fetch = makeHangingStreamFetch({ response: '{"0":"Dev"', done: false });
    const idle = await ollamaGenerateJson("http://127.0.0.1:11434", "m", "p", undefined, {
      onResponseDelta: () => {},
      firstByteTimeoutMs: 500,
      idleTimeoutMs: 30,
      hardCapTimeoutMs: 500,
    });
    assert.equal(idle.ok, false);
    assert.equal(Boolean(idle.aborted), false);
    assert.equal(idle.errorType, "network");
    assert.match(idle.error, /idle timeout after 30ms/);

    // 3. Hard-cap timeout while stream keeps trickling whitespace chunks faster than idle timeout.
    globalThis.fetch = async (_url, opts) => {
      let interval = null;
      return {
        ok: true,
        body: new ReadableStream({
          start(controller) {
            interval = setInterval(() => {
              controller.enqueue(encoder.encode(`${JSON.stringify({ response: " ", done: false })}\n`));
            }, 10);
            opts.signal?.addEventListener("abort", () => {
              clearInterval(interval);
              controller.error(makeAbortError());
            }, { once: true });
          },
          cancel() {
            clearInterval(interval);
          },
        }),
      };
    };
    const hardCap = await ollamaGenerateJson("http://127.0.0.1:11434", "m", "p", undefined, {
      onResponseDelta: () => {},
      firstByteTimeoutMs: 500,
      idleTimeoutMs: 200,
      hardCapTimeoutMs: 55,
    });
    assert.equal(hardCap.ok, false);
    assert.equal(Boolean(hardCap.aborted), false);
    assert.equal(hardCap.errorType, "network");
    assert.match(hardCap.error, /hard cap timeout after 55ms/);
  });
});
