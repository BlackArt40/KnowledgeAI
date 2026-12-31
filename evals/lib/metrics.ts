// Pure retrieval & abstention metric implementations (offline, deterministic).

export function recallAtK(rankedIds: readonly string[], groundTruthIds: readonly string[], k = 10): number {
  const gt = new Set(groundTruthIds);
  if (gt.size === 0) return 0;
  const hits = new Set(rankedIds.slice(0, k).filter((id) => gt.has(id)));
  return hits.size / gt.size;
}

export function reciprocalRank(rankedIds: readonly string[], groundTruthIds: readonly string[], k = 10): number {
  const gt = new Set(groundTruthIds);
  const limit = Math.min(k, rankedIds.length);
  for (let i = 0; i < limit; i++) {
    if (gt.has(rankedIds[i])) return 1 / (i + 1);
  }
  return 0;
}

/**
 * Binary-relevance nDCG@k.
 * DCG@k = sum_{r=1..k} rel_r / log2(r + 1), IDCG@k = sum_{r=1..min(|GT|,k)} 1/log2(r+1).
 */
export function ndcgAtK(rankedIds: readonly string[], groundTruthIds: readonly string[], k = 10): number {
  const gt = new Set(groundTruthIds);
  if (gt.size === 0) return 0;
  let dcg = 0;
  const limit = Math.min(k, rankedIds.length);
  const seen = new Set<string>();
  for (let i = 0; i < limit; i++) {
    const id = rankedIds[i];
    if (gt.has(id) && !seen.has(id)) {
      seen.add(id);
      dcg += 1 / Math.log2(i + 2);
    }
  }
  let idcg = 0;
  for (let r = 1; r <= Math.min(gt.size, k); r++) {
    idcg += 1 / Math.log2(r + 1);
  }
  return idcg > 0 ? dcg / idcg : 0;
}

/** Linear-interpolation percentile (type 7, like numpy.percentile default). p in [0, 100]. */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 1) return sorted[0];
  const pos = ((sorted.length - 1) * p) / 100;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function mean(values: readonly number[]): number {
  if (values.length === 0) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

/**
 * Offline abstention rule: abstain iff there are no retrieved chunks or the
 * cosine similarity between query embedding and top-1 returned chunk embedding
 * is strictly below `threshold`.
 */
export function isAbstaining(topScoreCosine: number, resultCount: number, threshold: number): boolean {
  return resultCount === 0 || topScoreCosine < threshold;
}

export function abstentionAccuracy(pairs: readonly { expectedAbstain: boolean; abstained: boolean }[]): number {
  if (pairs.length === 0) return 0;
  return pairs.filter((p) => p.expectedAbstain === p.abstained).length / pairs.length;
}

/**
 * Citation support precision at k (NOT NLI faithfulness): among the top-k
 * retrieved chunks used as context, fraction that belong to the item's
 * annotated ground-truth support set. Denominator is min(k, rankedIds.length);
 * returns null for items with empty ground truth (caller excludes them).
 */
export function citationSupportAtK(
  rankedIds: readonly string[],
  groundTruthIds: readonly string[],
  k = 5
): number | null {
  if (groundTruthIds.length === 0) return null;
  const top = rankedIds.slice(0, k);
  if (top.length === 0) return 0;
  const gt = new Set(groundTruthIds);
  const uniqueTop = new Set(top);
  const hits = [...uniqueTop].filter((id) => gt.has(id)).length;
  return hits / top.length;
}

export interface AbstentionDevSample {
  expectedAbstain: boolean;
  topScoreCosine: number;
  resultCount: number;
}

/**
 * Choose abstention cosine threshold on a DEV split only (never test split).
 * Evaluates all midpoints of distinct dev top-1 cosines plus below-min / above-max
 * bounds; maximizes dev abstention accuracy, breaks ties by fewest false-abstains
 * on answerable dev items, then by smaller threshold (less refusal).
 */
export function chooseAbstentionThreshold(dev: readonly AbstentionDevSample[]): number {
  if (dev.length === 0) return 0;
  const sortedCos = [...new Set(dev.map((d) => d.topScoreCosine))].sort((a, b) => a - b);
  const candidates: number[] = [sortedCos[0] - 0.01];
  for (let i = 0; i < sortedCos.length - 1; i++) {
    candidates.push((sortedCos[i] + sortedCos[i + 1]) / 2);
  }
  candidates.push(sortedCos[sortedCos.length - 1] + 0.01);

  let best = candidates[0];
  let bestAcc = -1;
  let bestFalseAbstain = Infinity;
  for (const t of candidates) {
    const pairs = dev.map((d) => ({
      expectedAbstain: d.expectedAbstain,
      abstained: isAbstaining(d.topScoreCosine, d.resultCount, t),
    }));
    const acc = abstentionAccuracy(pairs);
    const falseAbstain = pairs.filter((p) => !p.expectedAbstain && p.abstained).length;
    if (
      acc > bestAcc + 1e-12 ||
      (Math.abs(acc - bestAcc) <= 1e-12 && falseAbstain < bestFalseAbstain) ||
      (Math.abs(acc - bestAcc) <= 1e-12 && falseAbstain === bestFalseAbstain && t < best)
    ) {
      best = t;
      bestAcc = acc;
      bestFalseAbstain = falseAbstain;
    }
  }
  return Number(best.toFixed(6));
}
