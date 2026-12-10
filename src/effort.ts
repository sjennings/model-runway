import type { CapabilityTier } from "./types.js";

/**
 * Reasoning effort, lowest to highest. Providers spell and support these
 * differently; {@link parseEffort} reads their spellings and
 * {@link snapEffort} fits a target to what one model supports.
 */
export const EFFORT_LADDER = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type Effort = (typeof EFFORT_LADDER)[number];

export const EFFORT_POLICIES = ["efficient", "balanced", "quality"] as const;
export type EffortPolicy = (typeof EFFORT_POLICIES)[number];

export const DEFAULT_EFFORT_POLICY: EffortPolicy = "balanced";

/**
 * Target effort per capability tier. A starting heuristic when neither an
 * explicit `--effort` nor a per-model recommendation from `capabilities.md`
 * applies: `balanced` scales up on `A` and `S` work, `efficient` caps at
 * `medium`, and `quality` pushes `S` work to `xhigh`. Nothing maps to `max`;
 * that takes an explicit `--effort max` (or a `capabilities.md` recommendation).
 *
 * Adapted from OrcaCompass (Apache-2.0), `src/routing/effort.ts`.
 */
export const TIER_EFFORT: Readonly<
  Record<EffortPolicy, Readonly<Record<CapabilityTier, Effort>>>
> = {
  efficient: { C: "low", B: "low", A: "medium", S: "medium" },
  balanced: { C: "low", B: "low", A: "medium", S: "high" },
  quality: { C: "low", B: "medium", A: "high", S: "xhigh" },
};

const rank = (effort: Effort): number => EFFORT_LADDER.indexOf(effort);

export function isEffort(value: unknown): value is Effort {
  return (
    typeof value === "string" &&
    (EFFORT_LADDER as readonly string[]).includes(value)
  );
}

export function isEffortPolicy(value: unknown): value is EffortPolicy {
  return (
    typeof value === "string" &&
    (EFFORT_POLICIES as readonly string[]).includes(value)
  );
}

/**
 * Read a provider's spelling of an effort (`extra-high`, `XHigh`). Codex's
 * `ultra` adds automatic task delegation, so it is not an effort level.
 */
export function parseEffort(value: string): Effort | undefined {
  const normalized = value.trim().toLowerCase();
  if (
    normalized === "extra-high" ||
    normalized === "extra_high" ||
    normalized === "extrahigh"
  ) {
    return "xhigh";
  }
  return isEffort(normalized) ? normalized : undefined;
}

/** Sort and deduplicate efforts along the ladder. */
export function orderEfforts(efforts: Iterable<Effort>): Effort[] {
  return [...new Set(efforts)].sort((left, right) => rank(left) - rank(right));
}

/**
 * The target when supported, else the nearest lower supported effort, else
 * the lowest higher one. `null` when the model supports no effort setting.
 */
export function snapEffort(
  target: Effort,
  supported: readonly Effort[],
): Effort | null {
  if (supported.length === 0) return null;
  if (supported.includes(target)) return target;
  const sorted = orderEfforts(supported);
  const lower = sorted.filter((effort) => rank(effort) < rank(target));
  return lower.length > 0 ? lower[lower.length - 1]! : sorted[0]!;
}

export function targetEffortFor(
  tier: CapabilityTier,
  policy: EffortPolicy,
): Effort {
  return TIER_EFFORT[policy][tier];
}
