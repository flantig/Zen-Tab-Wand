// Brainstorm keyword evidence, shared by the product and the offline benchmark.
const MAX_WORDS = 6;
const MAX_WORD = 30;
const MAX_JSON_BYTES = 84;
const STOP = new Set(("about after all also an and are at as be best between by can could does for from get guide " +
  "had has have how in into is it its may more new of on or other our over review should so than that the " +
  "their them then there these this through tips to top tutorial use using vs was way what when where which " +
  "who will with would you your").split(" "));
const byText = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const encoder = new TextEncoder();

/** Distinct usable terms of one tab, from its title and any description it already carries. */
const tabTerms = ({ title, description }) => new Set((String(title || "").slice(0, 180) + " " +
  String(description || "").slice(0, 240)).toLowerCase()
  .match(/[\p{L}\p{N}][\p{L}\p{N}+#]*(?:[.-][\p{L}\p{N}]+)*/gu)
  ?.filter((token) => token.length <= MAX_WORD && /\p{L}/u.test(token) && !STOP.has(token) &&
    (token.length >= 2 || token === "c" || token === "r")));

/**
 * Rank within-proposal tab support times inverse proposal frequency.
 * Pass every proposal at once: the frequency is global, not per window.
 * Each result holds at most six terms and 84 bytes of JSON.
 */
export const proposalKeywords = (proposals) => {
  const frequency = new Map();
  const countsByProposal = proposals.map(({ tabs }) => {
    const counts = new Map();
    for (const tab of tabs) {
      for (const token of tabTerms(tab)) counts.set(token, (counts.get(token) || 0) + 1);
    }
    for (const token of counts.keys()) frequency.set(token, (frequency.get(token) || 0) + 1);
    return counts;
  });
  const weight = (token, count) => count * Math.log((proposals.length + 1) / (frequency.get(token) + 1));
  return countsByProposal.map((counts) => {
    const ranked = [...counts.entries()]
      .sort(([a, countA], [b, countB]) => weight(b, countB) - weight(a, countA) || countB - countA || byText(a, b));
    const words = [];
    for (const [token] of ranked) {
      if (words.length === MAX_WORDS) break;
      if (encoder.encode(JSON.stringify([...words, token])).length <= MAX_JSON_BYTES) words.push(token);
    }
    return words;
  });
};
