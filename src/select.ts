import { CliError } from "./errors.js";
import {
  DEFAULT_SELECTION_CONFIG,
  resolveDifficultyThreshold,
} from "./benchmarks.js";
import {
  accountScope,
  buildCapabilityModelRecord,
  isStaleLane,
  spendPriorityBand,
  spendPriorityOf,
} from "./capability-models.js";
import type { Discovery } from "./discovery.js";
import {
  DEFAULT_EFFORT_POLICY,
  snapEffort,
  targetEffortFor,
  type Effort,
  type EffortPolicy,
} from "./effort.js";
import { MODEL_CATALOG } from "./model-kb.js";
import type { Rejection } from "./rejections.js";
import {
  type BenchmarkSelectionConfig,
  type EffectiveAvailability,
  type BenchmarksConfig,
  type CapabilityModelRecord,
  type DifficultyTier,
  type ModelCatalog,
  type ProviderId,
  type QuotaResponse,
  type QuotaBand,
  type SelectQuery,
  type SelectExcludedCandidate,
  type SelectExcludedCause,
  type SelectReason,
  type SelectResponse,
} from "./types.js";

const FLOAT_EPSILON = 1e-12;

/** 0 through_reset, 1 projected_exhaustion, 2 unmeasured, 3 stale. */
type RunwayTier = 0 | 1 | 2 | 3;
type MeasurableBand = "surplus" | "on_pace" | "tight";

export type SelectModelOptions = {
  capability: string;
  difficulty: DifficultyTier;
  allowDowngrade?: boolean;
  allowStale?: boolean;
  minRunwaySeconds?: number;
  /**
   * Seed for a reproducible draw, an integer from 0 to 4294967295 (the CLI
   * rejects larger values). The draw keeps only the low 32 bits.
   */
  seed?: number;
  catalog?: ModelCatalog;
  full?: boolean;
  benchmarksPath?: string;
  /** Optional custom RNG returning [0, 1); ignored when `seed` is provided. */
  random?: () => number;
  /**
   * Providers in the requested benchmark scope. Any of them absent from
   * `quota.providers` was never probed; each of its benchmarked models for
   * the capability that falls below the threshold is reported in `excluded[]`
   * as `below_threshold`, without an `accountKey`.
   */
  unprobedBenchmarkScope?: readonly ProviderId[];
  /** Difficulty-to-effort policy; defaults to `selection.effortPolicy`, then `balanced`. */
  effortPolicy?: EffortPolicy;
  /** Explicit target effort; overrides the policy. */
  effort?: Effort;
  /** Active launch refusals: a matching candidate is excluded as `rejected`. */
  rejections?: readonly Rejection[];
  /**
   * Models each agent CLI offers. A candidate whose provider was discovered
   * but does not list it is excluded as `not_offered`; discovered efforts
   * stand in when the benchmark entry lists none. Omit to skip the check.
   */
  discovery?: Discovery;
};

/**
 * Execute the 5-stage model selection pipeline:
 * 1. Capability & difficulty candidate set
 * 2. Health & completion-risk gate (with optional `--allow-downgrade`)
 * 3. Shared-scope lowest-cost deduplication
 * 4. Runway tier & `spendPriority` banding with border margin `δ`
 * 5. Relative cost sub-banding `ε`, uniform random draw, and ordered `fallbacks[]`
 */
export function selectModel(
  quota: QuotaResponse,
  benchmarks: BenchmarksConfig,
  options: SelectModelOptions,
): SelectResponse {
  const catalog = options.catalog ?? MODEL_CATALOG;
  const threshold = resolveDifficultyThreshold(
    benchmarks.thresholds,
    options.capability,
    options.difficulty,
    options.benchmarksPath,
  );
  const selection = benchmarks.selection ?? DEFAULT_SELECTION_CONFIG;
  if (
    options.minRunwaySeconds !== undefined &&
    (typeof options.minRunwaySeconds !== "number" ||
      !Number.isFinite(options.minRunwaySeconds) ||
      options.minRunwaySeconds < 0)
  ) {
    throw new CliError(
      `selectModel option \`minRunwaySeconds\` must be a finite non-negative number (got ${String(options.minRunwaySeconds)})`,
      "VALIDATION_ERROR",
      ["Pass a non-negative number of seconds, or omit it to use the config"],
    );
  }
  const minRunwaySeconds =
    options.minRunwaySeconds ?? selection.minRunwaySeconds;
  const minPercentRemaining = selection.minPercentRemaining;
  const bands = selection.spendPriorityBands;
  const borderMargin = selection.spendPriorityBorderMargin;
  const costRelativeTolerance = selection.costRelativeTolerance;
  const costAbsoluteTolerance = selection.costAbsoluteTolerance ?? 0;
  const allowDowngrade = options.allowDowngrade ?? false;
  const allowStale = options.allowStale ?? false;
  const effortPolicy =
    options.effortPolicy ?? selection.effortPolicy ?? DEFAULT_EFFORT_POLICY;
  const targetEffort =
    options.effort ?? targetEffortFor(options.difficulty, effortPolicy);
  const rejected = new Set(
    (options.rejections ?? []).map(
      (rejection) => `${rejection.provider}\0${rejection.model}`,
    ),
  );
  const discovery = options.discovery;

  const expanded = quota.providers.some((provider) => provider.accountKey);
  const providers = expanded
    ? quota.providers.map((provider) => ({
        ...provider,
        accountKey: provider.accountKey ?? "default",
      }))
    : quota.providers;
  const schemaVersion = (expanded ? 2 : 1) as 1 | 2;

  const query: SelectQuery = {
    capability: options.capability,
    difficulty: options.difficulty,
    threshold,
    minRunwaySeconds,
    minPercentRemaining,
    allowDowngrade,
    allowStale,
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    effortPolicy,
    targetEffort,
    discovery: discovery !== undefined,
  };

  // Stage 1: Capability & difficulty candidate set expanded across provider lanes.
  // Each candidate carries the availability its Stage 2 gate checks: its own
  // joined scope, or, for an unjoined candidate, the lane's account scope,
  // which bounds every model on the lane. The account scope is gate evidence
  // only; the reported record keeps no `effective` and `quotaScopes: []`.
  const gated: {
    candidate: CapabilityModelRecord;
    gateScope?: EffectiveAvailability;
    launchCause?: SelectExcludedCause;
  }[] = providers.flatMap((provider) =>
    benchmarks.models
      .filter((entry) => {
        if (entry.provider !== provider.provider) return false;
        if (!Object.hasOwn(entry.scores, options.capability)) return false;
        const score = entry.scores[options.capability];
        return typeof score === "number" && Number.isFinite(score);
      })
      .map((entry) => {
        const candidate = buildCapabilityModelRecord(
          entry,
          provider,
          options.capability,
          bands,
          catalog,
          selection.costBands,
        );
        const offered = discovery?.get(entry.provider)?.models;
        const efforts = entry.efforts ?? offered?.get(entry.id)?.efforts;
        if (efforts !== undefined) {
          candidate.effort = snapEffort(targetEffort, efforts);
        }
        const launchCause: SelectExcludedCause | undefined = rejected.has(
          `${entry.provider}\0${entry.id}`,
        )
          ? "rejected"
          : offered !== undefined && !offered.has(entry.id)
            ? "not_offered"
            : undefined;
        const gateScope = candidate.effective ?? accountScope(provider);
        return {
          candidate,
          ...(gateScope ? { gateScope } : {}),
          ...(launchCause ? { launchCause } : {}),
        };
      }),
  );

  // Stage 2: Health & completion-risk gate. One cause function feeds both
  // the filter (no cause) and `excluded[]` (the first cause that applies).
  // An agent that cannot launch the model rules it out before any quota check.
  const withCause = gated.map(({ candidate, gateScope, launchCause }) => ({
    candidate,
    healthCause:
      launchCause ??
      completionRiskCause(
        candidate.state,
        gateScope,
        minRunwaySeconds,
        minPercentRemaining,
        allowStale,
      ),
  }));
  const stage2Survivors = withCause
    .filter(({ healthCause }) => healthCause === undefined)
    .map(({ candidate }) => candidate);

  const primarySurvivors = stage2Survivors.filter(
    (candidate) => candidate.score >= threshold,
  );

  let survivors: CapabilityModelRecord[];
  let downgradedRest: CapabilityModelRecord[] = [];
  let downgraded = false;

  if (primarySurvivors.length > 0) {
    survivors = primarySurvivors;
  } else if (allowDowngrade && stage2Survivors.length > 0) {
    // Stale lanes rank below fresh ones: draw the downgraded pick from the
    // top score among fresh survivors, using stale survivors only when no
    // fresh one exists.
    const fresh = stage2Survivors.filter(
      (candidate) => !isStaleLane(candidate.state),
    );
    const pickFrom = fresh.length > 0 ? fresh : stage2Survivors;
    const maxScore = Math.max(...pickFrom.map((candidate) => candidate.score));
    survivors = pickFrom.filter((candidate) => candidate.score === maxScore);
    const picked = new Set(survivors);
    downgradedRest = stage2Survivors.filter(
      (candidate) => !picked.has(candidate),
    );
    downgraded = true;
  } else {
    survivors = [];
  }

  // Every Stage 1 candidate that does not reach Stage 3, with its first cause:
  // the threshold, then the provider state, exhaustion, runway, and reserve.
  // Under a downgrade every healthy sub-threshold candidate reaches Stage 3.
  // When the threshold is relaxed (downgrade with no threshold-clearing
  // survivor), a sub-threshold candidate reports its health cause instead; a
  // healthy one is used, so it is not excluded.
  const thresholdRelaxed = allowDowngrade && primarySurvivors.length === 0;
  const excluded: SelectExcludedCandidate[] = [];
  for (const { candidate, healthCause } of withCause) {
    const cause: SelectExcludedCause | undefined =
      candidate.score < threshold && !thresholdRelaxed
        ? "below_threshold"
        : healthCause;
    if (cause === undefined) continue;
    excluded.push({
      provider: candidate.provider,
      ...(candidate.accountKey !== undefined
        ? { accountKey: candidate.accountKey }
        : {}),
      id: candidate.id,
      cause,
    });
  }
  if (options.unprobedBenchmarkScope) {
    const probed = new Set(
      quota.providers.map((provider) => provider.provider),
    );
    const scope = new Set(options.unprobedBenchmarkScope);
    for (const entry of benchmarks.models) {
      if (!scope.has(entry.provider) || probed.has(entry.provider)) continue;
      if (!Object.hasOwn(entry.scores, options.capability)) continue;
      const score = entry.scores[options.capability];
      if (typeof score !== "number" || !Number.isFinite(score)) continue;
      if (score >= threshold) continue;
      excluded.push({
        provider: entry.provider,
        id: entry.id,
        cause: "below_threshold",
      });
    }
  }
  excluded.sort(compareOrdinalIdentity);

  if (survivors.length === 0) {
    return {
      generatedAt: quota.generatedAt,
      schemaVersion,
      query,
      selected: null,
      reason: "no_eligible_model",
      band: null,
      pool: [],
      fallbacks: [],
      excluded,
      ...(options.full ? { providers } : {}),
    };
  }

  // Stage 3: Shared-scope deduplication by (provider, accountKey, effective.scope).
  const deduped = dedupeSharedScopes(survivors);

  // Stage 4: Runway tier & spendPriority banding with border pull-in.
  const { winningQuotaPool, winningBand, reason } = bandCandidates(
    deduped,
    bands,
    borderMargin,
  );

  // Stage 5: Relative cost sub-banding & uniform random draw + ordered fallbacks.
  const drawPool = buildCostDrawPool(
    winningQuotaPool,
    costRelativeTolerance,
    costAbsoluteTolerance,
  );
  // Ordinal, not locale-aware: the seeded pick must not depend on the
  // machine's locale.
  drawPool.sort(compareOrdinalIdentity);

  const rng =
    options.seed !== undefined
      ? mulberry32(options.seed)
      : (options.random ?? Math.random);
  const draw = rng();
  if (
    typeof draw !== "number" ||
    !Number.isFinite(draw) ||
    draw < 0 ||
    draw >= 1
  ) {
    throw new CliError(
      `selectModel option \`random\` must return a finite number in [0, 1) (got ${String(draw)})`,
      "VALIDATION_ERROR",
      ["Pass a random source such as Math.random, or a `seed`"],
    );
  }
  const selected = drawPool[Math.floor(draw * drawPool.length)]!;

  const drawPoolSet = new Set(drawPool);
  const remainingPool = drawPool.filter((candidate) => candidate !== selected);
  const remainingEligible = deduped
    .filter((candidate) => !drawPoolSet.has(candidate))
    .sort(compareFallbackOrder);
  // Downgrade: every other healthy sub-threshold candidate follows, by score.
  // One sharing a scope with an already-kept candidate is deduplicated away.
  const keptScopes = new Set(deduped.map(sharedScopeKey));
  const downgradedFallbacks = dedupeSharedScopes(downgradedRest)
    .filter((candidate) => !keptScopes.has(sharedScopeKey(candidate)))
    .sort(compareDowngradeFallbackOrder);
  const fallbacks = [
    ...remainingPool,
    ...remainingEligible,
    ...downgradedFallbacks,
  ];

  return {
    generatedAt: quota.generatedAt,
    schemaVersion,
    query,
    selected,
    reason,
    band: winningBand,
    ...(downgraded ? { downgraded: true } : {}),
    pool: drawPool,
    fallbacks,
    ...(options.full ? { excluded, providers } : {}),
  };
}

/**
 * Gate one candidate on its lane state and on `gateScope`: the candidate's
 * joined scope, or its lane's account scope when it is unjoined. Joined and
 * unjoined candidates share this one check so they cannot diverge. Returns the
 * first cause that excludes the candidate (provider state, then exhaustion,
 * runway, and reserve), or `undefined` when it passes. With no `gateScope`, a
 * fresh candidate passes (as `unmeasured_quota`).
 */
function completionRiskCause(
  state: CapabilityModelRecord["state"],
  gateScope: EffectiveAvailability | undefined,
  minRunwaySeconds: number,
  minPercentRemaining: number,
  allowStale: boolean,
): SelectExcludedCause | undefined {
  const { status } = state;
  if (isStaleLane(state)) {
    if (!allowStale) return "stale";
  } else if (status !== "fresh") {
    return status;
  }

  const effective = gateScope;
  if (effective?.runway?.status === "exhausted_now") {
    return "exhausted";
  }
  const usableRunway = effective?.runway?.usableRunwaySeconds;
  if (
    usableRunway !== undefined &&
    Number.isFinite(usableRunway) &&
    usableRunway < minRunwaySeconds
  ) {
    return "below_runway";
  }
  const percentRemaining = effective?.effectivePercentRemaining;
  if (
    percentRemaining !== undefined &&
    Number.isFinite(percentRemaining) &&
    percentRemaining < minPercentRemaining
  ) {
    return "below_reserve";
  }

  return undefined;
}

function dedupeSharedScopes(
  candidates: readonly CapabilityModelRecord[],
): CapabilityModelRecord[] {
  const bestByScope = new Map<string, CapabilityModelRecord>();
  for (const candidate of candidates) {
    const scopeKey = sharedScopeKey(candidate);
    const existing = bestByScope.get(scopeKey);
    if (!existing || compareScopeRepresentative(candidate, existing) < 0) {
      bestByScope.set(scopeKey, candidate);
    }
  }
  return [...bestByScope.values()];
}

function sharedScopeKey(candidate: CapabilityModelRecord): string {
  // An unjoined candidate has no evidence of sharing quota with any other
  // model, so it keys by its own id and never collapses with another.
  const scope = candidate.effective?.scope ?? `unjoined:${candidate.id}`;
  return `${candidate.provider}\0${candidate.accountKey ?? ""}\0${scope}`;
}

function bandCandidates(
  candidates: readonly CapabilityModelRecord[],
  bands: BenchmarkSelectionConfig["spendPriorityBands"],
  borderMargin: number,
): {
  winningQuotaPool: CapabilityModelRecord[];
  winningBand: QuotaBand;
  reason: SelectReason;
} {
  let winningTier: RunwayTier = 3;
  for (const candidate of candidates) {
    const tier = runwayTierOf(candidate);
    if (tier < winningTier) winningTier = tier;
  }

  const tierCandidates = candidates.filter(
    (candidate) => runwayTierOf(candidate) === winningTier,
  );

  if (winningTier === 3) {
    return {
      winningQuotaPool: tierCandidates,
      winningBand: "stale",
      reason: "stale_quota",
    };
  }

  if (winningTier === 2) {
    return {
      winningQuotaPool: tierCandidates,
      winningBand: "unmeasured_quota",
      reason: "unmeasured_quota",
    };
  }

  let winningBand: MeasurableBand = "tight";
  for (const candidate of tierCandidates) {
    const band = spendPriorityBand(
      spendPriorityOf(candidate.effective)!,
      bands,
    );
    if (band === "surplus") {
      winningBand = "surplus";
      break;
    }
    if (band === "on_pace") winningBand = "on_pace";
  }

  const lowerCutoff =
    winningBand === "surplus"
      ? bands.surplus
      : winningBand === "on_pace"
        ? bands.tight
        : Number.NEGATIVE_INFINITY;

  const winningQuotaPool = Number.isFinite(lowerCutoff)
    ? tierCandidates.filter(
        (candidate) =>
          spendPriorityOf(candidate.effective)! >=
          lowerCutoff - borderMargin - FLOAT_EPSILON,
      )
    : tierCandidates;

  const tierPrefix =
    winningTier === 0 ? "through_reset" : "projected_exhaustion";
  const reason = `${tierPrefix}_${winningBand}` as SelectReason;

  return { winningQuotaPool, winningBand, reason };
}

/**
 * The cost a pool is compared on: `averageTaskCost` when any candidate has
 * one, else the blended list price when any has one. The two are never mixed
 * in one comparison, since one is per task and the other per million tokens.
 */
type CostKey = "averageTaskCost" | "blendedPrice";

function costKeyFor(
  candidates: readonly CapabilityModelRecord[],
): CostKey | undefined {
  if (candidates.some((candidate) => candidate.averageTaskCost !== undefined))
    return "averageTaskCost";
  if (candidates.some((candidate) => candidate.blendedPrice !== undefined))
    return "blendedPrice";
  return undefined;
}

function buildCostDrawPool(
  winningQuotaPool: readonly CapabilityModelRecord[],
  costRelativeTolerance: number,
  costAbsoluteTolerance: number,
): CapabilityModelRecord[] {
  const key = costKeyFor(winningQuotaPool);
  if (key === undefined) return [...winningQuotaPool];
  let cheapest = Number.POSITIVE_INFINITY;
  for (const candidate of winningQuotaPool) {
    const cost = candidate[key];
    if (cost !== undefined && cost < cheapest) cheapest = cost;
  }

  const ceiling =
    Math.max(cheapest * (1 + costRelativeTolerance), costAbsoluteTolerance) +
    FLOAT_EPSILON;
  return winningQuotaPool.filter((candidate) => {
    const cost = candidate[key];
    return cost !== undefined && cost <= ceiling;
  });
}

function runwayTierOf(candidate: CapabilityModelRecord): RunwayTier {
  if (isStaleLane(candidate.state)) return 3;
  if (spendPriorityOf(candidate.effective) === undefined) return 2;
  const status = candidate.effective?.runway?.status;
  if (status === "through_reset") return 0;
  if (status === "projected_exhaustion") return 1;
  return 2;
}

function quotaBandRank(band: QuotaBand): number {
  switch (band) {
    case "surplus":
      return 0;
    case "on_pace":
      return 1;
    case "tight":
      return 2;
    case "unmeasured_quota":
      return 3;
    case "stale":
      return 4;
    case "exhausted":
      return 5;
    case "unavailable":
      return 6;
  }
}

function compareCostAsc(
  left: CapabilityModelRecord,
  right: CapabilityModelRecord,
): number {
  const leftCost = left.averageTaskCost;
  const rightCost = right.averageTaskCost;
  if (leftCost !== undefined && rightCost !== undefined) {
    return leftCost - rightCost;
  }
  if (leftCost !== undefined) return -1;
  if (rightCost !== undefined) return 1;
  // Neither has a task cost: fall back to the blended list price.
  const leftPrice = left.blendedPrice;
  const rightPrice = right.blendedPrice;
  if (leftPrice !== undefined && rightPrice !== undefined) {
    return leftPrice - rightPrice;
  }
  if (leftPrice !== undefined) return -1;
  if (rightPrice !== undefined) return 1;
  return 0;
}

function compareScopeRepresentative(
  left: CapabilityModelRecord,
  right: CapabilityModelRecord,
): number {
  return (
    compareCostAsc(left, right) ||
    right.score - left.score ||
    compareOrdinal(left.id, right.id)
  );
}

function compareFallbackOrder(
  left: CapabilityModelRecord,
  right: CapabilityModelRecord,
): number {
  return (
    runwayTierOf(left) - runwayTierOf(right) ||
    quotaBandRank(left.band) - quotaBandRank(right.band) ||
    compareCostAsc(left, right) ||
    right.score - left.score ||
    compareOrdinalIdentity(left, right)
  );
}

/** Downgraded fallbacks: score first, then runway tier, band, cost, identity. */
function compareDowngradeFallbackOrder(
  left: CapabilityModelRecord,
  right: CapabilityModelRecord,
): number {
  return (
    right.score - left.score ||
    runwayTierOf(left) - runwayTierOf(right) ||
    quotaBandRank(left.band) - quotaBandRank(right.band) ||
    compareCostAsc(left, right) ||
    compareOrdinalIdentity(left, right)
  );
}

/**
 * Every select ordering (draw pool, scope representative, fallbacks,
 * excluded rows) breaks ties by plain ordinal comparison of
 * `(provider, accountKey, id)`, so a seeded pick and its output are the same
 * under every locale.
 */
function compareOrdinalIdentity(
  left: { provider: string; accountKey?: string; id: string },
  right: { provider: string; accountKey?: string; id: string },
): number {
  return (
    compareOrdinal(left.provider, right.provider) ||
    compareOrdinal(left.accountKey ?? "", right.accountKey ?? "") ||
    compareOrdinal(left.id, right.id)
  );
}

function compareOrdinal(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Deterministic 32-bit PRNG (Mulberry32) returning floats in [0, 1). */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
