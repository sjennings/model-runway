import {
  DEFAULT_SELECTION_CONFIG,
  resolveDifficultyThreshold,
} from "./benchmarks.js";
import {
  DEFAULT_COST_BANDS,
  resolveCostTier,
  type CostBands,
} from "./cost-tier.js";
import { MODEL_CATALOG } from "./model-kb.js";
import {
  compareModelIdentity,
  compareModelsByRunway,
  normalizedModelScope,
  runwayTieKey,
  stateSummary,
  tieGroups,
} from "./models.js";
import { getActiveProviderManifests } from "./providers/manifest.js";
import {
  SELECTION_SCALAR_KEY,
  type BenchmarkModelEntry,
  type BenchmarkSelectionConfig,
  type BenchmarksConfig,
  type CapabilityModelRecord,
  type CapabilityModelsResponse,
  type CapabilitySortKey,
  type DifficultyTier,
  type EffectiveAvailability,
  type ModelCatalog,
  type ModelCatalogEntry,
  type ProviderId,
  type ProviderQuota,
  type QuotaResponse,
  type QuotaBand,
} from "./types.js";

type CapabilityComparator = {
  compare: (
    left: CapabilityModelRecord,
    right: CapabilityModelRecord,
  ) => number;
  tieKey: (model: CapabilityModelRecord) => string;
};

const CAPABILITY_COMPARATORS: Readonly<
  Record<CapabilitySortKey, CapabilityComparator>
> = {
  score: {
    compare: (left, right) => right.score - left.score,
    tieKey: (model) => (model.score === 0 ? "0" : String(model.score)),
  },
  runway: {
    compare: compareModelsByRunway,
    tieKey: runwayTieKey,
  },
};

type SpendPriorityBands = BenchmarkSelectionConfig["spendPriorityBands"];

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
 * Shared by capability discovery (`models --capability`) and selection pipelines.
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
 * Join a benchmark entry to a provider lane's effective availability in order:
 * explicit `scope` -> explicit `windowIds` -> `MODEL_CATALOG` match (`provider + id`)
 * -> provider account scope (`all_models` or `all_products`).
 *
 * An explicit `scope` or `windowIds` is the user asserting which bound governs
 * the model, so when it matches nothing the join returns `undefined` (no
 * effective scope) instead of inheriting the catalog or account scope. Only
 * entries without an explicit join fall back to the account scope.
 */
export function resolveBenchmarkAvailability(
  entry: BenchmarkModelEntry,
  provider: ProviderQuota,
  catalog: ModelCatalog = MODEL_CATALOG,
): EffectiveAvailability | undefined {
  const availability = provider.quotaSemantics?.effectiveAvailability ?? [];
  if (availability.length === 0) return undefined;

  const explicit = hasExplicitJoin(entry);

  if (entry.scope) {
    const found = matchScope(availability, entry.scope);
    if (found) return found;
  }

  for (const windowId of entry.windowIds ?? []) {
    const found = matchScope(availability, windowId);
    if (found) return found;
  }

  if (explicit) return undefined;

  const catalogEntry = findCatalogEntry(entry, catalog);
  for (const windowId of catalogEntry?.windowIds ?? []) {
    const found = matchScope(availability, windowId);
    if (found) return found;
  }

  return accountScope(provider);
}

function hasExplicitJoin(entry: BenchmarkModelEntry): boolean {
  return entry.scope !== undefined || (entry.windowIds?.length ?? 0) > 0;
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
  return availability.find((candidate) => candidate.scope === normalized);
}

/**
 * Providers that have at least one benchmarked model scoring `capability`
 * (optionally clearing `minScore`), returned in canonical `PROVIDER_IDS` order.
 */
export function benchmarkedProvidersFor(
  benchmarks: BenchmarksConfig,
  capability: string,
  minScore?: number,
): ProviderId[] {
  const present = new Set<ProviderId>();
  for (const entry of benchmarks.models) {
    if (!Object.hasOwn(entry.scores, capability)) continue;
    const score = entry.scores[capability]!;
    if (minScore !== undefined && score < minScore) continue;
    present.add(entry.provider);
  }
  const ordered = getActiveProviderManifests()
    .map((manifest) => manifest.id)
    .filter((provider) => present.has(provider));
  for (const provider of present) {
    if (!ordered.includes(provider)) ordered.push(provider);
  }
  return ordered;
}

/** Sorted list of all distinct capability names present in `benchmarks.models`. */
export function benchmarkedCapabilities(
  benchmarks: BenchmarksConfig,
): string[] {
  const capabilities = new Set<string>();
  for (const entry of benchmarks.models) {
    for (const key of Object.keys(entry.scores)) {
      capabilities.add(key);
    }
  }
  return [...capabilities].sort();
}

export function createCapabilityModelsResponse(
  quota: QuotaResponse,
  benchmarks: BenchmarksConfig,
  options: {
    capability: string;
    difficulty?: DifficultyTier;
    minScore?: number;
    sort?: CapabilitySortKey;
    catalog?: ModelCatalog;
    full?: boolean;
    benchmarksPath?: string;
  },
): CapabilityModelsResponse {
  const catalog = options.catalog ?? MODEL_CATALOG;
  const threshold =
    options.difficulty !== undefined
      ? resolveDifficultyThreshold(
          benchmarks.thresholds,
          options.capability,
          options.difficulty,
          options.benchmarksPath,
        )
      : undefined;
  const bands =
    benchmarks.selection?.spendPriorityBands ??
    DEFAULT_SELECTION_CONFIG.spendPriorityBands;

  const expanded = quota.providers.some((provider) => provider.accountKey);
  const providers = expanded
    ? quota.providers.map((provider) => ({
        ...provider,
        accountKey: provider.accountKey ?? "default",
      }))
    : quota.providers;
  const models = providers
    .flatMap((provider) =>
      benchmarks.models
        .filter((entry) => {
          if (entry.provider !== provider.provider) return false;
          if (!Object.hasOwn(entry.scores, options.capability)) return false;
          const score = entry.scores[options.capability]!;
          if (threshold !== undefined && score < threshold) return false;
          if (options.minScore !== undefined && score < options.minScore)
            return false;
          return true;
        })
        .map((entry) =>
          buildCapabilityModelRecord(
            entry,
            provider,
            options.capability,
            bands,
            catalog,
            benchmarks.selection?.costBands,
          ),
        ),
    )
    .sort(compareModelIdentity);

  const base = {
    generatedAt: quota.generatedAt,
    schemaVersion: (expanded ? 2 : 1) as 1 | 2,
    capability: options.capability,
    ...(options.difficulty !== undefined
      ? { difficulty: options.difficulty }
      : {}),
    ...(threshold !== undefined ? { threshold } : {}),
    ...(options.minScore !== undefined ? { minScore: options.minScore } : {}),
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
      comparator.compare(left, right) || compareModelIdentity(left, right),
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
  entry: BenchmarkModelEntry,
  provider: ProviderQuota,
  capability: string,
  bands: SpendPriorityBands,
  catalog: ModelCatalog = MODEL_CATALOG,
  costBands: CostBands = DEFAULT_COST_BANDS,
): CapabilityModelRecord {
  const effective = resolveBenchmarkAvailability(entry, provider, catalog);
  const catalogEntry = findCatalogEntry(entry, catalog);
  const label = entry.label ?? catalogEntry?.label ?? entry.id;
  // An unmatched explicit join reports no effective scope (never the account's
  // figures), but an exhausted account scope bounds every model on the lane,
  // so it is evidence the model cannot run: report `exhausted`. Stale and
  // unavailable providers keep precedence, as in `classifyQuotaBand`.
  const accountExhausted =
    effective === undefined &&
    hasExplicitJoin(entry) &&
    provider.state.status === "fresh" &&
    !isStaleLane(provider.state) &&
    accountScope(provider)?.runway?.status === "exhausted_now";
  const band: QuotaBand = accountExhausted
    ? "exhausted"
    : classifyQuotaBand(provider.state, effective, bands);
  return {
    provider: entry.provider,
    ...(provider.accountKey ? { accountKey: provider.accountKey } : {}),
    id: entry.id,
    label,
    capability,
    score: entry.scores[capability]!,
    ...(entry.averageTaskCost !== undefined
      ? { averageTaskCost: entry.averageTaskCost }
      : {}),
    ...resolveCostTier(entry, costBands),
    band,
    quotaScopes: effective ? [effective.scope] : [],
    ...(effective ? { effective } : {}),
    state: stateSummary(provider),
  };
}

function findCatalogEntry(
  entry: BenchmarkModelEntry,
  catalog: ModelCatalog,
): ModelCatalogEntry | undefined {
  return catalog.entries.find(
    (candidate) =>
      candidate.provider === entry.provider && candidate.id === entry.id,
  );
}
