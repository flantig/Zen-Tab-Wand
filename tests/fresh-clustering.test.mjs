import test from "node:test";
import assert from "node:assert/strict";
import { clusterFreshHostnames } from "../modules/fresh-clustering.mjs";

const vectorAt = (degrees) => {
  const radians = degrees * Math.PI / 180;
  return [Math.cos(radians), Math.sin(radians)];
};

const membership = async (angles) => {
  const embeddings = new Map(angles.map(([host, angle]) => [host, vectorAt(angle)]));
  const groups = await clusterFreshHostnames(embeddings);
  return groups.map((group) => group.sort().join(" ")).sort();
};

test("Fresh clustering merges mutually supported pairs while rejecting a bridge", async () => {
  assert.deepEqual(await membership([["a", 0], ["b", 2], ["c", 40], ["d", 42]]), ["a b c d"]);
  assert.deepEqual(await membership([["a", 0], ["b", 17.5], ["c", 77.5], ["d", 95]]), ["a b", "c d"]);
});

test("Fresh clustering rejects tied attachments and stays stable under reordering", async () => {
  const inputs = [["a", 0], ["b", 2], ["c", 100], ["d", 102], ["bridge", 51], ["confident", -35]];
  const expected = ["a b confident", "bridge", "c d"];
  assert.deepEqual(await membership(inputs), expected);
  assert.deepEqual(await membership([...inputs].reverse()), expected);
});

test("Fresh clustering requires direct support from both members of a pair", async () => {
  const pair = [["a", 0], ["b", 24]];
  assert.deepEqual(await membership([...pair, ["c", 77]]), ["a b c"]);
  assert.deepEqual(await membership([...pair, ["c", 78]]), ["a b", "c"]);
});

test("Fresh clustering does not propagate a singleton attachment through another singleton", async () => {
  const embeddings = new Map([
    ["a", [1, 0.15, 0, 0]],
    ["b", [1, -0.15, 0, 0]],
    ["confident", [0.7, 0.1, 0.25, 0.66]],
    ["tail", [0.2, 0.3, 0.93, 0]],
  ]);
  // Adding the confident host to the reference group would supply the tail
  // with a second supporting link and raise its mean above the score floor.
  const groups = await clusterFreshHostnames(embeddings);
  assert.deepEqual(groups.map((hosts) => hosts.sort().join(" ")).sort(), ["a b confident", "tail"]);
});
