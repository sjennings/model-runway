import {
  meetsTier,
  normalizeCapabilityAxis,
  resolveProviderCapabilityModels,
  tierRank,
  type ResolvedCapabilityModel,
} from "./capabilities.js";
import {
  DEFAULT_SELECTION_CONFIG,
  type UserCapabilitiesConfig,
} from "./config.js";
import {
  DEFAULT_COST_BANDS,
  resolveCostTier,
  type CostBands,
} from "./cost-tier.js";
import { EFFORT_LADDER, type Effort } from "./effort.js";
import {
  findUnmatchedOverlayEntries,
  isEffortSupported,
  type MergedOverlayEntry,
} from "./overlays.js";
import { computeSupersededBy } from "./supersession.js";
import {
  compareModelIdentity,
  compareModelsByRunway,
  normalizedModelScope,
  runwayTieKey,
  stateSummary,
  tieGroups,
} from "./models.js";
import {
  getActiveProviderManifests,
  type ProviderManifest,
} from "./providers/manifest.js";
import {
  SELECTION_SCALAR_KEY,
  type CapabilitiesCatalog,
  type CapabilitiesSourceSummary,
  type CapabilityModel,
  type CapabilityModelRecord,
  type CapabilityModelsResponse,
  type CapabilityRating,
  type CapabilitySortKey,
  type CapabilityTier,
  type EffectiveCapabilityTier,
  type EffectiveAvailability,
  type OverlaySourceSummary,
  type ProviderQuota,
  type QuotaBand,
  type QuotaResponse,
  type SelectionConfig,
} from "./types.js";

type CapabilityComparator = {
  compare: (
    left: CapabilityModelRecord,
    right: CapabilityModelRecord,
  ) => number;
  tieKey: (model: CapabilityModelRecord) => string;
};

/** Effective numeric score for sorting/ranking within a capability axis, if any. */
export function effectiveCapabilityScore(
  model: Pick<CapabilityModelRecord, "score" | "overallScore">,
): number | undefined {
  return model.score ?? model.overallScore;
}

function compareOptionalScoreDesc(
  left: number | undefined,
  right: number | undefined,
): number {
  if (left !== undefined && right !== undefined) return right - left;
  if (left !== undefined) return -1;
  if (right !== undefined) return 1;
  return 0;
}

/** Compare two records by capability strength (tier desc, non-provisional first, score desc). */
export function compareCapabilityDesc(
  left: Pick<
    CapabilityModelRecord,
    "tier" | "provisional" | "score" | "overallScore"
  >,
  right: Pick<
    CapabilityModelRecord,
    "tier" | "provisional" | "score" | "overallScore"
  >,
): number {
  return (
    tierRank(right.tier) - tierRank(left.tier) ||
    Number(left.provisional) - Number(right.provisional) ||
    compareOptionalScoreDesc(
      effectiveCapabilityScore(left),
      effectiveCapabilityScore(right),
    )
  );
}

const CAPABILITY_COMPARATORS: Readonly<
  Record<CapabilitySortKey, CapabilityComparator>
> = {
  tier: {
    compare: compareCapabilityDesc,
    tieKey: (model) =>
      `${model.tier}:${model.provisional ? "p" : "c"}:${effectiveCapabilityScore(model) ?? "none"}`,
  },
  score: {
    compare: (left, right) =>
      compareOptionalScoreDesc(
        effectiveCapabilityScore(left),
        effectiveCapabilityScore(right),
      ) ||
      tierRank(right.tier) - tierRank(left.tier) ||
      Number(left.provisional) - Number(right.provisional),
    tieKey: (model) =>
      `${effectiveCapabilityScore(model) ?? "none"}:${model.tier}:${model.provisional ? "p" : "c"}`,
  },
  runway: {
    compare: compareModelsByRunway,
    tieKey: runwayTieKey,
  },
};

type SpendPriorityBands = SelectionConfig["spendPriorityBands"];

export function capabilitiesSummary(
  catalog: CapabilitiesCatalog,
): CapabilitiesSourceSummary {
  return {
    taxonomy: catalog.taxonomy,
    updated: catalog.updated,
    source: catalog.source,
    ...(catalog.stale ? { stale: true } : {}),
  };
}

/**
 * The one definition of a stale lane, shared by capability discovery and
 * every `select` stage: status `stale`, or `fresh` carrying the `stale` flag.
 */
export function isStaleLane(
  state: Pick<ProviderQuota["state"], "status" | "stale">,
): boolean {
  return state.status === "stale" || (state.status === "fresh" && state.stale);
}

/** The finite `spendPriority` an effective scope reports, if known. */
export function spendPriorityOf(
  effective: EffectiveAvailability | undefined,
): number | undefined {
  const selection = effective?.selection;
  if (selection?.status !== "known") return undefined;
  const value = selection[SELECTION_SCALAR_KEY];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

/**
 * Band a measurable `spendPriority`: above `surplus` is surplus, below
 * `tight` is tight, and both cutoffs themselves are on pace.
 */
export function spendPriorityBand(
  sp: number,
  bands: SpendPriorityBands,
): "surplus" | "on_pace" | "tight" {
  return sp > bands.surplus
    ? "surplus"
    : sp < bands.tight
      ? "tight"
      : "on_pace";
}

/**
 * Classify a model row's live quota headroom into a coarse band.
 * Shared by capability discovery (`models`) and selection (`select`) pipelines.
 */
export function classifyQuotaBand(
  state: Pick<ProviderQuota["state"], "status" | "stale">,
  effective: EffectiveAvailability | undefined,
  bands: SpendPriorityBands = DEFAULT_SELECTION_CONFIG.spendPriorityBands,
): QuotaBand {
  if (isStaleLane(state)) return "stale";
  if (state.status !== "fresh") return "unavailable";
  if (effective?.runway?.status === "exhausted_now") return "exhausted";
  const sp = spendPriorityOf(effective);
  const measurable =
    effective?.runway?.status === "through_reset" ||
    effective?.runway?.status === "projected_exhaustion";
  if (!measurable || sp === undefined) return "unmeasured_quota";
  return spendPriorityBand(sp, bands);
}

/**
 * Join a resolved capability model entry to a provider lane's effective
 * availability in order:
 * explicit `scope` -> `windowIds` -> auto `model:<launch id>` match -> auto
 * `model:<base id>` match -> account scope (`all_models` or `all_products`).
 *
 * When `entry.explicitJoin` is true (a user override asserted a specific
 * `scope` or `windowIds`), an unmatched join returns `undefined` rather than
 * silently inheriting the account scope.
 */
export function resolveModelAvailability(
  entry: ResolvedCapabilityModel,
  provider: ProviderQuota,
  launchId?: string,
): EffectiveAvailability | undefined {
  const availability = provider.quotaSemantics?.effectiveAvailability ?? [];
  if (availability.length === 0) return undefined;

  if (entry.scope) {
    const found = matchScope(availability, entry.scope);
    if (found) return found;
  }

  for (const windowId of entry.windowIds ?? []) {
    const found = matchScope(availability, windowId);
    if (found) return found;
  }

  if (entry.explicitJoin) return undefined;

  const effectiveLaunchId = launchId ?? entry.id;
  const launchModelScope = matchScope(
    availability,
    `model:${effectiveLaunchId}`,
  );
  if (launchModelScope) return launchModelScope;

  if (effectiveLaunchId !== entry.id) {
    const baseModelScope = matchScope(availability, `model:${entry.id}`);
    if (baseModelScope) return baseModelScope;
  }

  return accountScope(provider);
}

/** The lane's account-wide scope (`all_models` or `all_products`), if reported. */
export function accountScope(
  provider: ProviderQuota,
): EffectiveAvailability | undefined {
  return (provider.quotaSemantics?.effectiveAvailability ?? []).find(
    (candidate) =>
      candidate.scope === "all_models" || candidate.scope === "all_products",
  );
}

function matchScope(
  availability: readonly EffectiveAvailability[],
  target: string,
): EffectiveAvailability | undefined {
  const exact = availability.find((candidate) => candidate.scope === target);
  if (exact) return exact;
  const normalized = normalizedModelScope(target);
  const normExact = availability.find(
    (candidate) => candidate.scope === normalized,
  );
  if (normExact) return normExact;
  const lower = normalized.toLowerCase();
  return availability.find(
    (candidate) => candidate.scope.toLowerCase() === lower,
  );
}

function unmatchedModelWindowIds(
  provider: ProviderQuota,
  resolvedModels: readonly ResolvedCapabilityModel[],
): string[] {
  const knownScopes = new Set<string>();
  for (const entry of resolvedModels) {
    if (entry.provider !== provider.provider) continue;
    knownScopes.add(normalizedModelScope(`model:${entry.id}`).toLowerCase());
    for (const launchId of Object.values(entry.effortIds ?? {})) {
      if (launchId !== undefined) {
        knownScopes.add(
          normalizedModelScope(`model:${launchId}`).toLowerCase(),
        );
      }
    }
    if (entry.scope)
      knownScopes.add(normalizedModelScope(entry.scope).toLowerCase());
    for (const windowId of entry.windowIds ?? []) {
      knownScopes.add(normalizedModelScope(windowId).toLowerCase());
    }
  }
  const unmatchedScopes = new Set<string>();
  return provider.windows
    .filter((window) => window.kind === "model")
    .map((window) => normalizedModelScope(window.id))
    .filter((scope) => !knownScopes.has(scope.toLowerCase()))
    .filter((scope) => {
      if (unmatchedScopes.has(scope)) return false;
      unmatchedScopes.add(scope);
      return true;
    })
    .map(
      (scope) =>
        `${provider.provider}/${provider.accountKey ? `${provider.accountKey}/` : ""}${scope}`,
    );
}

/** A specific measured effort's rating to render in a `models` row. */
export type CapabilityMeasurement = {
  effort: Effort;
  rating: CapabilityRating;
  averageTaskCost?: number;
};

function measuredEffortMeasurements(
  model: CapabilityModel,
  capability: string,
  supportedEfforts: readonly Effort[] | undefined,
  minTier: CapabilityTier | undefined,
  superseded = false,
): CapabilityMeasurement[] {
  const effortRatings = model.effortRatings;
  if (!effortRatings) return [];
  const efforts = (Object.keys(effortRatings) as Effort[]).filter(
    (effort) =>
      effortRatings[effort]?.[capability] !== undefined &&
      isEffortSupported(effort, supportedEfforts),
  );
  efforts.sort(
    (left, right) => EFFORT_LADDER.indexOf(left) - EFFORT_LADDER.indexOf(right),
  );
  const result: CapabilityMeasurement[] = [];
  for (const effort of efforts) {
    const rating = effortRatings[effort]![capability]!;
    if (
      minTier !== undefined &&
      (superseded || !meetsTier(rating.tier, minTier))
    ) {
      continue;
    }
    const taskCost = model.effortAxisTaskCosts?.[effort]?.[capability];
    result.push({
      effort,
      rating,
      ...(taskCost !== undefined ? { averageTaskCost: taskCost } : {}),
    });
  }
  return result;
}

function compareRowEffort(
  left: Effort | null | undefined,
  right: Effort | null | undefined,
): number {
  const rank = (effort: Effort | null | undefined): number =>
    effort ? EFFORT_LADDER.indexOf(effort) : -1;
  return rank(left) - rank(right);
}

export function createCapabilityModelsResponse(
  quota: QuotaResponse,
  catalog: CapabilitiesCatalog,
  options: {
    capability?: string;
    minTier?: CapabilityTier;
    sort?: CapabilitySortKey;
    full?: boolean;
    selection?: SelectionConfig;
    manifests?: readonly ProviderManifest[];
    capabilitiesConfig?: UserCapabilitiesConfig;
    resolvedModels?: readonly ResolvedCapabilityModel[];
    overlays?: readonly OverlaySourceSummary[];
    overlayEntries?: readonly MergedOverlayEntry[];
  } = {},
): CapabilityModelsResponse {
  const capability = normalizeCapabilityAxis(options.capability ?? "global");
  const selection = options.selection ?? DEFAULT_SELECTION_CONFIG;
  const bands = selection.spendPriorityBands;
  const manifests = options.manifests ?? getActiveProviderManifests();
  const resolvedModels =
    options.resolvedModels ??
    resolveProviderCapabilityModels(
      catalog,
      manifests,
      options.capabilitiesConfig,
    );
  const supersededByMap = computeSupersededBy(resolvedModels);

  const expanded = quota.providers.some((provider) => provider.accountKey);
  const providers = expanded
    ? quota.providers.map((provider) => ({
        ...provider,
        accountKey: provider.accountKey ?? "default",
      }))
    : quota.providers;

  const models = providers
    .flatMap((provider) =>
      resolvedModels
        .filter((entry) => entry.provider === provider.provider)
        .flatMap((entry) => {
          // Published row first (no `effort`), then one row per supported
          // measured effort; `--tier` applies to each row independently.
          const rows: Array<{
            baseId: string;
            row: CapabilityModelRecord;
          }> = [];
          const supersededBy = supersededByMap.get(entry);
          const rating = entry.model.ratings[capability];
          if (
            rating &&
            (options.minTier === undefined ||
              (supersededBy === undefined &&
                meetsTier(rating.tier, options.minTier)))
          ) {
            rows.push({
              baseId: entry.id,
              row: buildCapabilityModelRecord(
                entry,
                provider,
                capability,
                bands,
                selection.costBands,
                undefined,
                undefined,
                supersededBy,
              ),
            });
          }
          const supportedEfforts =
            entry.efforts ??
            (entry.effortIds
              ? (Object.keys(entry.effortIds) as Effort[])
              : undefined);
          const measured = measuredEffortMeasurements(
            entry.model,
            capability,
            supportedEfforts,
            options.minTier,
            supersededBy !== undefined,
          );
          for (const measurement of measured) {
            rows.push({
              baseId: entry.id,
              row: buildCapabilityModelRecord(
                entry,
                provider,
                capability,
                bands,
                selection.costBands,
                measurement,
                undefined,
                supersededBy,
              ),
            });
          }
          return rows;
        }),
    )
    .sort(
      (left, right) =>
        Number(left.row.supersededBy !== undefined) -
          Number(right.row.supersededBy !== undefined) ||
        left.row.provider.localeCompare(right.row.provider) ||
        (left.row.accountKey ?? "").localeCompare(right.row.accountKey ?? "") ||
        left.baseId.localeCompare(right.baseId) ||
        compareRowEffort(left.row.effort, right.row.effort) ||
        compareModelIdentity(left.row, right.row),
    )
    .map(({ row }) => row);

  const unmatchedWindowIds = providers.flatMap((provider) =>
    unmatchedModelWindowIds(provider, resolvedModels),
  );
  const unmatchedOverlays =
    options.full && options.overlayEntries
      ? findUnmatchedOverlayEntries(options.overlayEntries, resolvedModels)
      : [];

  const base = {
    generatedAt: quota.generatedAt,
    schemaVersion: (expanded ? 2 : 1) as 1 | 2,
    capabilities: capabilitiesSummary(catalog),
    capability,
    ...(options.minTier !== undefined ? { minTier: options.minTier } : {}),
    ...(unmatchedWindowIds.length > 0 ? { unmatchedWindowIds } : {}),
    ...(options.overlays && options.overlays.length > 0
      ? { overlays: options.overlays.map((item) => ({ ...item })) }
      : {}),
    ...(unmatchedOverlays.length > 0 ? { unmatchedOverlays } : {}),
  };

  if (!options.sort) {
    return {
      ...base,
      models,
      ...(options.full ? { providers } : {}),
    };
  }

  const comparator = CAPABILITY_COMPARATORS[options.sort];
  const sorted = [...models].sort(
    (left, right) =>
      comparator.compare(left, right) ||
      compareModelIdentity(left, right) ||
      compareRowEffort(left.effort, right.effort),
  );
  return {
    ...base,
    models: sorted,
    sort: {
      key: options.sort,
      tieGroups: tieGroups(sorted, comparator),
    },
    ...(options.full ? { providers } : {}),
  };
}

export function buildCapabilityModelRecord(
  entry: ResolvedCapabilityModel,
  provider: ProviderQuota,
  capability: string,
  bands: SpendPriorityBands,
  costBands: CostBands = DEFAULT_COST_BANDS,
  measurement?: CapabilityMeasurement,
  launchId?: string,
  supersededBy?: string,
): CapabilityModelRecord {
  const resolvedLaunchId =
    launchId ??
    (measurement !== undefined
      ? entry.effortIds?.[measurement.effort]
      : undefined) ??
    entry.id;
  const effective = resolveModelAvailability(entry, provider, resolvedLaunchId);
  const rating = measurement?.rating ?? entry.model.ratings[capability]!;
  const averageTaskCost = measurement
    ? (measurement.averageTaskCost ?? entry.averageTaskCost)
    : entry.averageTaskCost;
  // An unmatched explicit join reports no effective scope (never the account's
  // figures), but an exhausted account scope bounds every model on the lane,
  // so it is evidence the model cannot run: report `exhausted`.
  const accountExhausted =
    effective === undefined &&
    entry.explicitJoin === true &&
    provider.state.status === "fresh" &&
    !isStaleLane(provider.state) &&
    accountScope(provider)?.runway?.status === "exhausted_now";
  const band: QuotaBand = accountExhausted
    ? "exhausted"
    : classifyQuotaBand(provider.state, effective, bands);
  const tier: EffectiveCapabilityTier =
    supersededBy !== undefined ? "F" : rating.tier;
  return {
    provider: entry.provider,
    ...(provider.accountKey ? { accountKey: provider.accountKey } : {}),
    id: resolvedLaunchId,
    slug: entry.slug,
    label: entry.label,
    capability,
    tier,
    provisional: rating.provisional,
    ...(supersededBy !== undefined
      ? { supersededBy, publishedTier: rating.tier }
      : {}),
    ...(rating.score !== undefined ? { score: rating.score } : {}),
    ...(entry.model.overall !== undefined
      ? {
          overallScore: entry.model.overall.score,
          overallTier:
            supersededBy !== undefined ? "F" : entry.model.overall.tier,
        }
      : {}),
    ...(entry.model.openWeights !== undefined
      ? { openWeights: entry.model.openWeights }
      : {}),
    ...(measurement !== undefined ? { effort: measurement.effort } : {}),
    ...(averageTaskCost !== undefined ? { averageTaskCost } : {}),
    ...resolveCostTier(
      {
        ...(entry.costTier !== undefined ? { costTier: entry.costTier } : {}),
        ...(entry.model.blendedPrice !== undefined
          ? { blendedPrice: entry.model.blendedPrice }
          : {}),
      },
      costBands,
    ),
    band,
    quotaScopes: effective ? [effective.scope] : [],
    ...(effective ? { effective } : {}),
    state: stateSummary(provider),
  };
}
