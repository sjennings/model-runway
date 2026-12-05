import type { DifficultyTier } from "./types.js";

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
 * Target effort per difficulty. A starting heuristic, not a measured optimum:
 * `balanced` gives each difficulty its own effort, `efficient` saves effort
 * on medium and high work, and `quality` spends more on high work. Nothing
 * maps to `max`; that takes an explicit `--effort max`.
 *
 * Adapted from OrcaCompass (Apache-2.0), `src/routing/effort.ts`.
 */
export const DIFFICULTY_EFFORT: Readonly<
  Record<EffortPolicy, Readonly<Record<DifficultyTier, Effort>>>
> = {
  efficient: { low: "low", medium: "low", high: "medium" },
  balanced: { low: "low", medium: "medium", high: "high" },
  quality: { low: "low", medium: "medium", high: "xhigh" },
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
  difficulty: DifficultyTier,
  policy: EffortPolicy,
): Effort {
  return DIFFICULTY_EFFORT[policy][difficulty];
}
