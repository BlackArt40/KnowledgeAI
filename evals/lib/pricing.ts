/**
 * Reference pricing for estimation ONLY.
 *
 * The `.env.local` gateway is SenseNova Token Plan (credit/quota billing during
 * public beta; chat model `sensenova-6.9-flash` has no verified per-token USD
 * invoice rate in this repo). To report a budget-order-of-magnitude cost figure
 * without inventing vendor invoices, we apply this explicit reference rate card
 * assumption (USD per 1M tokens) and label every cost field `estimatedCostUsd*`.
 */
export const REFERENCE_PRICING = {
  label: "reference pricing for estimation (not a vendor invoice quote)",
  inputPerMillionUsd: 0.15,
  outputPerMillionUsd: 0.6,
  currencyNote:
    "Assumed reference USD rates of $0.15/1M input and $0.60/1M output tokens; actual Token Plan usage is metered in platform credits.",
} as const;

export function estimateCostUsd(
  inputTokens: number,
  outputTokens: number,
  pricing: { inputPerMillionUsd: number; outputPerMillionUsd: number } = REFERENCE_PRICING
): { inputCostUsd: number; outputCostUsd: number; totalCostUsd: number } {
  const inputCostUsd = (inputTokens / 1_000_000) * pricing.inputPerMillionUsd;
  const outputCostUsd = (outputTokens / 1_000_000) * pricing.outputPerMillionUsd;
  return {
    inputCostUsd: Number(inputCostUsd.toFixed(8)),
    outputCostUsd: Number(outputCostUsd.toFixed(8)),
    totalCostUsd: Number((inputCostUsd + outputCostUsd).toFixed(8)),
  };
}
