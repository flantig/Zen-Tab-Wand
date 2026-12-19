// Zen Tab Wand - streaming JSON entry progress scanner for Ollama responses.
// Counts completed top-level "key": value entries in O(delta.length) time
// without re-parsing the accumulated buffer on every token chunk.

const isWhitespace = (ch) =>
  ch === " " || ch === "\t" || ch === "\n" || ch === "\r";

const sumPositiveWeights = (weights) => {
  let sum = 0;
  for (const w of weights) {
    const n = Number(w);
    if (Number.isFinite(n) && n > 0) sum += n;
  }
  return sum;
};

/**
 * Create an O(delta.length) stateful JSON object scanner that counts completed
 * top-level `"key": value` entries as Ollama streams response chunks. Tolerates
 * arbitrary chunk splits, pretty-printed whitespace, escaped strings, nested
 * values, duplicate keys, and empty `""` keys; never throws on malformed chunks.
 *
 * When `weights` is provided, valid integer keys `0 <= idx < weights.length`
 * add `weights[idx]`; when omitted, each distinct non-empty key adds 1.
 */
export const createJsonEntryProgressScanner = ({ weights = null, totalWeight = null } = {}) => {
  const weighted = Array.isArray(weights);
  const weightCap = Number.isFinite(Number(totalWeight)) && Number(totalWeight) > 0
    ? Number(totalWeight)
    : (weighted ? sumPositiveWeights(weights) : Infinity);

  const seen = new Set();
  let completed = 0;

  let depth = 0;
  let rootFinished = false;
  let inString = false;
  let escaped = false;
  let capturingKey = false;
  let keyBuf = "";
  let expectKey = false;
  let inValue = false;
  let hasValueContent = false;
  let currentKey = null;

  const recordKey = (rawKey) => {
    if (typeof rawKey !== "string") return;
    const trimmed = rawKey.trim();
    if (!trimmed) return;

    if (weighted) {
      if (!/^\d+$/.test(trimmed)) return;
      const idx = Number(trimmed);
      if (idx < 0 || idx >= weights.length || seen.has(idx)) return;
      seen.add(idx);
      const w = Number(weights[idx]);
      if (Number.isFinite(w) && w > 0) {
        completed = Math.min(weightCap, completed + w);
      }
      return;
    }

    const norm = trimmed.toLowerCase();
    if (seen.has(norm)) return;
    seen.add(norm);
    completed = Math.min(weightCap, completed + 1);
  };

  const resetEntry = (nextExpectKey) => {
    currentKey = null;
    inValue = false;
    hasValueContent = false;
    expectKey = nextExpectKey;
  };

  return {
    /**
     * Feed the next UTF-8 text delta from Ollama's `response` field and report
     * the updated monotonic completed weight plus whether it increased.
     */
    feed(chunk) {
      const prev = completed;
      if (typeof chunk !== "string" || chunk.length === 0 || rootFinished) {
        return { completed, total: weightCap, changed: false };
      }

      for (let i = 0; i < chunk.length; i++) {
        const ch = chunk[i];

        if (inString) {
          if (escaped) {
            if (capturingKey) keyBuf += ch;
            escaped = false;
            continue;
          }
          if (ch === "\\") {
            escaped = true;
            continue;
          }
          if (ch === '"') {
            inString = false;
            if (capturingKey) {
              capturingKey = false;
              currentKey = keyBuf;
              keyBuf = "";
              expectKey = false;
            }
            continue;
          }
          if (capturingKey) keyBuf += ch;
          continue;
        }

        if (depth === 0) {
          if (ch === "{") {
            depth = 1;
            resetEntry(true);
          }
          continue;
        }

        if (depth === 1) {
          if (expectKey) {
            if (ch === '"') {
              inString = true;
              capturingKey = true;
              keyBuf = "";
            } else if (ch === "}") {
              depth = 0;
              rootFinished = true;
              break;
            }
            continue;
          }

          if (!inValue) {
            if (ch === ":") {
              inValue = true;
              hasValueContent = false;
            } else if (ch === "}") {
              depth = 0;
              rootFinished = true;
              break;
            }
            continue;
          }

          if (ch === ",") {
            if (hasValueContent) recordKey(currentKey);
            resetEntry(true);
          } else if (ch === "}") {
            if (hasValueContent) recordKey(currentKey);
            resetEntry(false);
            depth = 0;
            rootFinished = true;
            break;
          } else if (ch === '"') {
            hasValueContent = true;
            inString = true;
            capturingKey = false;
          } else if (ch === "{" || ch === "[") {
            hasValueContent = true;
            depth++;
          } else if (!isWhitespace(ch)) {
            hasValueContent = true;
          }
          continue;
        }

        // depth > 1: inside nested object or array value.
        if (ch === '"') {
          inString = true;
          capturingKey = false;
        } else if (ch === "{" || ch === "[") {
          depth++;
        } else if (ch === "}" || ch === "]") {
          depth--;
        }
      }

      return { completed, total: weightCap, changed: completed > prev };
    },

    getCompleted: () => completed,
  };
};
