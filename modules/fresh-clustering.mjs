import { cosineSimilarity } from "./dedupe.mjs";

const PAIR_SCORE = 0.42;
const GROUP_SCORE = 0.21;
const DIRECT_SUPPORT = 0.22;
const SUPPORT_SHARE = 0.5;
const ATTACH_MARGIN = 0.035;

/**
 * Cache each undirected score once. The diagonal is unused because groups and
 * their prospective members always have disjoint hostnames.
 */
const pairScores = (size, Row = Float32Array) => {
  const rows = Array.from({ length: size }, (_, i) => new Row(i));
  return {
    get: (a, b) => rows[Math.max(a, b)][Math.min(a, b)],
    set: (a, b, score) => { rows[Math.max(a, b)][Math.min(a, b)] = score; },
  };
};

/**
 * Average linkage over direct host scores. Merge only peer cores (two singles
 * or two groups); the separate attachment pass handles mixed-size candidates.
 * Cache each row's best merge until a change can invalidate its choice.
 */
const mergeGroups = async (groups, scores, support, checkpoint) => {
  const nearest = new Array(groups.length);
  const eligibleScore = (i, j) => {
    const a = groups[i];
    const b = groups[j];
    if (!b || (a.length === 1) !== (b.length === 1)) return -Infinity;
    const score = scores.get(i, j);
    const minScore = a.length === 1 ? PAIR_SCORE : GROUP_SCORE;
    return score >= minScore && support.get(i, j) >= a.length * b.length * SUPPORT_SHARE
      ? score
      : -Infinity;
  };

  while (true) {
    let best = { score: -Infinity };
    for (let i = 0; i < groups.length; i++) {
      if (i % 32 === 0 && !(await checkpoint())) return false;
      if (!groups[i]) continue;
      if (!nearest[i]) {
        const rowBest = { i, j: -1, score: -Infinity };
        // Prefer nearby indices on exact ties so removing the first pair
        // does not invalidate every singleton row with identical scores.
        for (let j = i - 1; j >= 0; j--) {
          const score = eligibleScore(i, j);
          if (score <= rowBest.score) continue;
          rowBest.j = j;
          rowBest.score = score;
        }
        nearest[i] = rowBest;
      }
      if (nearest[i].score > best.score) best = nearest[i];
    }
    if (best.score === -Infinity) return true;

    const { i, j } = best;
    const sizeI = groups[i].length;
    const sizeJ = groups[j].length;
    groups[j] = groups[j].concat(groups[i]);
    groups[i] = null;
    nearest[j] = null;
    for (let k = 0; k < groups.length; k++) {
      if (k === j || !groups[k]) continue;
      const sum = sizeI * scores.get(i, k) + sizeJ * scores.get(j, k);
      scores.set(j, k, sum / (sizeI + sizeJ));
      support.set(j, k, support.get(i, k) + support.get(j, k));

      // Only rows above j store a candidate for j. Rescan any row whose
      // old winner changed, or compare the new j to its untouched winner.
      if (k < j || !nearest[k]) continue;
      const current = nearest[k];
      if (current.j === i || current.j === j) {
        nearest[k] = null;
      } else {
        const score = eligibleScore(k, j);
        if (score > -Infinity && (score > current.score || (score === current.score && j > current.j))) {
          nearest[k] = { i: k, j, score };
        }
      }
    }
  }
};

/**
 * Score each remaining host against frozen groups. Compare the best mean to
 * all alternatives, then require direct support from at least two members.
 */
const attachSingletons = async (groups, scores, support, checkpoint) => {
  const attachments = groups.map(() => []);
  const singletons = [];
  for (let i = 0; i < groups.length; i++) {
    if (groups[i]?.length !== 1) continue;
    if (!(await checkpoint())) return null;
    let best = { score: -Infinity };
    let runnerUp = -Infinity;
    groups.forEach((members, index) => {
      if (!members || members.length < 2) return;
      const score = scores.get(i, index);
      if (score > best.score) {
        runnerUp = best.score;
        const required = Math.max(2, Math.ceil(members.length * SUPPORT_SHARE));
        best = { score, index, supported: support.get(i, index) >= required };
      } else {
        runnerUp = Math.max(runnerUp, score);
      }
    });
    if (best.supported && best.score >= GROUP_SCORE && best.score - runnerUp >= ATTACH_MARGIN) {
      attachments[best.index].push(i);
    } else {
      singletons.push([i]);
    }
  }
  return groups.flatMap((members, i) => members?.length > 1 ? [members.concat(attachments[i])] : [])
    .concat(singletons);
};

/**
 * Group one embedding per hostname and retain isolated hosts for the caller.
 * Yield during quadratic scoring and return null when the run is cancelled.
 */
export const clusterFreshHostnames = async (embeddings, signal) => {
  let pauseAt = performance.now();
  const checkpoint = async () => {
    if (signal?.aborted) return false;
    if (performance.now() >= pauseAt) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      pauseAt = performance.now() + 12;
    }
    return !signal?.aborted;
  };

  const hosts = [...embeddings.keys()].sort();
  const vectors = hosts.map((host) => embeddings.get(host));
  if (!(await checkpoint())) return null;
  const scores = pairScores(hosts.length);
  const support = pairScores(hosts.length, Uint32Array);
  for (let i = 0; i < hosts.length; i++) {
    if (!(await checkpoint())) return null;
    for (let j = 0; j < i; j++) {
      const score = cosineSimilarity(vectors[i], vectors[j]);
      scores.set(i, j, score);
      if (score >= DIRECT_SUPPORT) support.set(i, j, 1);
    }
  }

  const groups = hosts.map((_, i) => [i]);
  if (!(await mergeGroups(groups, scores, support, checkpoint))) return null;
  const memberships = await attachSingletons(groups, scores, support, checkpoint);
  return memberships?.map((members) => members.map((i) => hosts[i])) ?? null;
};
