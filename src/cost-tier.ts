/**
 * Price-derived cost tiers. A model's blended price is
 * `(3 × inputPerM + outputPerM) / 4` USD per million tokens, rounded to
 * cents; `costBands` (ascending, three cut points) bands it into four tiers.
 * The tier sizes reservation buffers and stands in for `averageTaskCost` in
 * cost comparisons when no task cost is configured. It never changes scores.
 *
 * Adapted from OrcaCompass (Apache-2.0), `docs/tiers-and-routing.md`.
 */

export const COST_TIERS = [
  "economy",
  "standard",
  "premium",
  "xpremium",
] as const;
export type CostTier = (typeof COST_TIERS)[number];

export type CostBands = readonly [number, number, number];
export const DEFAULT_COST_BANDS: CostBands = [1, 5, 12];

export type ModelPricing = {
  /** USD per million input tokens. */
  inputPerM: number;
  /** USD per million output tokens. */
  outputPerM: number;
};

export function isCostTier(value: unknown): value is CostTier {
  return (
    typeof value === "string" &&
    (COST_TIERS as readonly string[]).includes(value)
  );
}

export function blendedPrice(pricing: ModelPricing): number {
  return (
    Math.round(((3 * pricing.inputPerM + pricing.outputPerM) / 4) * 100) / 100
  );
}

export function costTierForPrice(price: number, bands: CostBands): CostTier {
  if (price < bands[0]) return "economy";
  if (price < bands[1]) return "standard";
  if (price < bands[2]) return "premium";
  return "xpremium";
}

/**
 * The model's cost tier: an explicit `costTier` wins, then its blended price
 * (direct from `capabilities.md` or computed from `pricing`) banded by
 * `costBands`; `undefined` when it has neither.
 */
export function resolveCostTier(
  entry: {
    costTier?: CostTier;
    blendedPrice?: number;
    pricing?: ModelPricing;
  },
  bands: CostBands,
): { costTier?: CostTier; blendedPrice?: number } {
  const price =
    entry.blendedPrice !== undefined
      ? entry.blendedPrice
      : entry.pricing
        ? blendedPrice(entry.pricing)
        : undefined;
  const costTier =
    entry.costTier ??
    (price !== undefined ? costTierForPrice(price, bands) : undefined);
  return {
    ...(costTier !== undefined ? { costTier } : {}),
    ...(price !== undefined ? { blendedPrice: price } : {}),
  };
}
