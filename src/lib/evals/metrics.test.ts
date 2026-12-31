import { describe, expect, it } from "vitest";
import {
  abstentionAccuracy,
  chooseAbstentionThreshold,
  citationSupportAtK,
  isAbstaining,
  mean,
  ndcgAtK,
  percentile,
  recallAtK,
  reciprocalRank,
} from "../../../evals/lib/metrics";

describe("offline metric math (hand-computed exact values)", () => {
  it("recallAtK computes |topK ∩ GT| / |GT|", () => {
    expect(recallAtK(["a", "b", "c"], ["b", "d"], 10)).toBe(0.5);
    expect(recallAtK(["b", "x", "d"], ["b", "d"], 2)).toBe(0.5); // d is outside top-2
    expect(recallAtK(["d"], ["d"], 10)).toBe(1);
    expect(recallAtK(["a"], ["z"], 10)).toBe(0);
    expect(recallAtK(["a"], [], 10)).toBe(0);
  });

  it("reciprocalRank returns 1/(rank of first GT) within k, 0 otherwise", () => {
    expect(reciprocalRank(["b", "a", "d"], ["d"], 10)).toBe(1 / 3);
    expect(reciprocalRank(["d"], ["d"], 10)).toBe(1);
    expect(reciprocalRank(["a", "b", "c", "d"], ["d"], 3)).toBe(0); // rank 4 > k=3
    expect(reciprocalRank(["a"], ["missing"], 10)).toBe(0);
  });

  it("ndcgAtK uses binary relevance with log2 discount and dedup", () => {
    const singleSecond = 1 / Math.log2(3); // DCG = 1/log2(3), IDCG = 1/log2(2) = 1
    expect(ndcgAtK(["x", "b"], ["b"], 10)).toBeCloseTo(singleSecond, 12);
    expect(ndcgAtK(["b", "d"], ["b", "d"], 10)).toBeCloseTo(1, 12);

    // GT = {b, d}; ranked = [b, x, d]: DCG = 1 + 1/log2(4) = 1.5; IDCG = 1 + 1/log2(3)
    const expected = (1 + 1 / Math.log2(4)) / (1 + 1 / Math.log2(3));
    expect(ndcgAtK(["b", "x", "d"], ["b", "d"], 10)).toBeCloseTo(expected, 12);

    // Duplicate GT hit in ranking must not double-count DCG
    expect(ndcgAtK(["b", "b"], ["b"], 10)).toBeCloseTo(1, 12);
    expect(ndcgAtK(["x"], [], 10)).toBe(0);
  });

  it("percentile (type 7 linear interpolation) and mean", () => {
    expect(percentile([1, 2, 3, 4], 50)).toBe(2.5);
    expect(percentile([1, 2, 3, 4], 0)).toBe(1);
    expect(percentile([1, 2, 3, 4], 100)).toBe(4);
    expect(percentile([10], 95)).toBe(10);
    expect(percentile([], 50)).toBe(0);
    expect(mean([0, 0.5, 1, 0.5])).toBe(0.5);
  });

  it("abstention rule, abstention accuracy, and dev-only threshold calibration", () => {
    expect(isAbstaining(0.9, 0, 0.5)).toBe(true); // no results always abstains
    expect(isAbstaining(0.4, 5, 0.5)).toBe(true);
    expect(isAbstaining(0.5, 5, 0.5)).toBe(false); // strict < threshold
    expect(isAbstaining(0.8, 5, 0.5)).toBe(false);

    expect(
      abstentionAccuracy([
        { expectedAbstain: true, abstained: true },
        { expectedAbstain: false, abstained: true },
        { expectedAbstain: false, abstained: false },
        { expectedAbstain: true, abstained: false },
      ])
    ).toBe(0.5);

    const threshold = chooseAbstentionThreshold([
      { expectedAbstain: true, topScoreCosine: 0.2, resultCount: 10 },
      { expectedAbstain: true, topScoreCosine: 0.3, resultCount: 10 },
      { expectedAbstain: false, topScoreCosine: 0.7, resultCount: 10 },
      { expectedAbstain: false, topScoreCosine: 0.8, resultCount: 10 },
    ]);
    expect(threshold).toBeCloseTo(0.5, 5);
  });

  it("citationSupportAtK handles empty GT, empty rankings, and partial support", () => {
    expect(citationSupportAtK(["a"], [], 5)).toBeNull();
    expect(citationSupportAtK([], ["a"], 5)).toBe(0);
    expect(citationSupportAtK(["a", "x", "y", "z", "w", "b"], ["a", "b"], 5)).toBeCloseTo(1 / 5, 12); // b at pos 6 excluded
    expect(citationSupportAtK(["a", "x"], ["a"], 5)).toBeCloseTo(1 / 2, 12); // short result list denominator
  });
});
