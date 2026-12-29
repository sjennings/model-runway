import {
  meetsTier,
  normalizeCapabilityAxis,
  resolveProviderCapabilityModels,
  tierRank,
  type ResolvedCapabilityModel,
} from "./capabilities.js";
import {
  accountScope,
  buildCapabilityModelRecord,
  capabilitiesSummary,
  compareCapabilityDesc,
  effectiveCapabilityScore,
  isStaleLane,
  spendPriorityBand,
  spendPriorityOf,
} from "./capability-models.js";
import {
  DEFAULT_SELECTION_CONFIG,
  type UserCapabilitiesConfig,
} from "./config.js";
import type { Discovery } from "./discovery.js";
import {
  DEFAULT_EFFORT_POLICY,
  EFFORT_LADDER,
  orderEfforts,
  snapEffort,
  targetEffortFor,
  type Effort,
  type EffortPolicy,
} from "./effort.js";
import { CliError } from "./errors.js";
import { isEffortSupported } from "./overlays.js";
import { computeSupersededBy } from "./supersession.js";
import {
  getActiveProviderManifests,
  type ProviderManifest,
} from "./providers/manifest.js";
import type { Rejection } from "./rejections.js";
import {
  type CapabilitiesCatalog,
  type CapabilityModel,
  type CapabilityModelRecord,
  type CapabilityTier,
  type EffectiveAvailability,
  type OverlaySourceSummary,
  type ProviderId,
  type QuotaBand,
  type QuotaResponse,
  type SelectExcludedCandidate,
  type SelectExcludedCause,
  type SelectQuery,
  type SelectReason,
  type SelectResponse,
  type SelectionConfig,
} from "./types.js";

const FLOAT_EPSILON = 1e-12;

/** 0 through_reset, 1 projected_exhaustion, 2 unmeasured, 3 stale. */
type RunwayTier = 0 | 1 | 2 | 3;
type MeasurableBand = "surplus" | "on_pace" | "tight";

export type SelectModelOptions = {
  capability: string;
  minTier: CapabilityTier;
  allowDowngrade?: boolean;
  allowStale?: boolean;
  minRunwaySeconds?: number;
  /**
   * Seed for a reproducible draw, an integer from 0 to 4294967295 (the CLI
   * rejects larger values). The draw keeps only the low 32 bits.
   */
  seed?: number;
  full?: boolean;
  /** Selection policy configuration; defaults to {@link DEFAULT_SELECTION_CONFIG}. */
  selection?: SelectionConfig;
  /** Provider manifests used to map `capabilities.md` labs to providers. */
  manifests?: readonly ProviderManifest[];
  /** Optional `config.json` capabilities overrides. */
  capabilitiesConfig?: UserCapabilitiesConfig;
  /** Pre-resolved provider capability models (skips manifest resolution when supplied). */
  resolvedModels?: readonly ResolvedCapabilityModel[];
  /** Optional custom RNG returning [0, 1); ignored when `seed` is provided. */
  random?: () => number;
  /**
   * Providers in the requested scope. Any of them absent from `quota.providers`
   * was never probed; each of its models rated for `capability` below `minTier`
   * is reported in `excluded[]` as `below_tier`, without an `accountKey`.
   */
  unprobedScope?: readonly ProviderId[];
  /** Tier-to-effort policy; defaults to `selection.effortPolicy`, then `balanced`. */
  effortPolicy?: EffortPolicy;
  /** Explicit target effort; overrides the policy and `capabilities.md` recommendations. */
  effort?: Effort;
  /** Active launch refusals: a matching candidate is excluded as `rejected`. */
  rejections?: readonly Rejection[];
  /**
   * Models each agent CLI offers. A candidate whose provider was discovered
   * but does not list it is excluded as `not_offered`; discovered efforts
   * stand in when the model config lists none. Omit to skip the check.
   */
  discovery?: Discovery;
  /**
   * Reasons the Orca agent that would launch a model does not list it, keyed
   * `provider\0id` ({@link orcaModelKey}). A candidate with a reason is
   * excluded as `not_listed` with that reason. Omit to skip the check.
   */
  orcaUnlisted?: ReadonlyMap<string, string>;
  /** Loaded overlay sources to report in the response. */
  overlays?: readonly OverlaySourceSummary[];
};

/**
 * Execute the 5-stage model selection pipeline against `capabilities.md`:
 * 1. Capability & tier candidate set
 * 2. Health & completion-risk gate (with optional `--allow-downgrade`)
 * 3. Shared-scope lowest-cost deduplication
 * 4. Runway tier & `spendPriority` banding with border margin `δ`
 * 5. Relative cost sub-banding `ε`, uniform random draw, and ordered `fallbacks[]`
 */
export function selectModel(
  quota: QuotaResponse,
  catalog: CapabilitiesCatalog,
  options: SelectModelOptions,
): SelectResponse {
  const capability = normalizeCapabilityAxis(options.capability);
  const selection = options.selection ?? DEFAULT_SELECTION_CONFIG;
  const manifests = options.manifests ?? getActiveProviderManifests();
  const resolvedModels =
    options.resolvedModels ??
    resolveProviderCapabilityModels(
      catalog,
      manifests,
      options.capabilitiesConfig,
    );
  const supersededByMap = computeSupersededBy(resolvedModels);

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
  const hasExplicitEffortPolicy =
    options.effortPolicy !== undefined || selection.effortPolicy !== undefined;
  const effortPolicy =
    options.effortPolicy ?? selection.effortPolicy ?? DEFAULT_EFFORT_POLICY;
  const targetEffort =
    options.effort ?? targetEffortFor(options.minTier, effortPolicy);
  const rejected = new Set(
    (options.rejections ?? []).map(
      (rejection) => `${rejection.provider}\0${rejection.model}`,
    ),
  );
  const discovery = options.discovery;
  const orcaUnlisted = options.orcaUnlisted;

  const expanded = quota.providers.some((provider) => provider.accountKey);
  const providers = expanded
    ? quota.providers.map((provider) => ({
        ...provider,
        accountKey: provider.accountKey ?? "default",
      }))
    : quota.providers;
  const schemaVersion = (expanded ? 2 : 1) as 1 | 2;
  const capabilities = capabilitiesSummary(catalog);

  const query: SelectQuery = {
    capability,
    minTier: options.minTier,
    minRunwaySeconds,
    minPercentRemaining,
    allowDowngrade,
    allowStale,
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    effortPolicy,
    targetEffort,
    discovery: discovery !== undefined,
    orcaModels: orcaUnlisted !== undefined,
  };

  // Stage 1: Capability candidate set expanded across provider lanes.
  // Entries are processed in slug/id order so results never depend on input order.
  const gated: {
    candidate: CapabilityModelRecord;
    gateScope?: EffectiveAvailability;
    launchCause?: SelectExcludedCause;
    launchReason?: string;
    reportEffort: boolean;
  }[] = [];
  const notMeasuredExcluded: SelectExcludedCandidate[] = [];

  for (const provider of providers) {
    const laneEntries = resolvedModels
      .filter((entry) => {
        if (entry.provider !== provider.provider) return false;
        return (
          entry.model.ratings[capability] !== undefined ||
          hasMeasuredRating(entry.model, capability)
        );
      })
      .slice()
      .sort(
        (left, right) =>
          compareOrdinal(left.slug, right.slug) ||
          compareOrdinal(left.id, right.id),
      );

    for (const entry of laneEntries) {
      const offered = discovery?.get(entry.provider)?.models;
      const effortIds = entry.effortIds;
      const effortIdsEfforts = effortIds
        ? orderEfforts(
            (Object.keys(effortIds) as Effort[]).filter(
              (effort) => effortIds[effort] !== undefined,
            ),
          )
        : undefined;
      const configuredEfforts =
        entry.efforts ??
        (effortIdsEfforts !== undefined ? effortIdsEfforts : undefined);
      const supportedEfforts =
        configuredEfforts ?? offered?.get(entry.id)?.efforts;
      const measuredEffortsOnAxis = (
        Object.keys(entry.model.effortRatings ?? {}) as Effort[]
      ).filter(
        (effort) =>
          entry.model.effortRatings?.[effort]?.[capability] !== undefined,
      );
      const hasMeasuredOnAxis = measuredEffortsOnAxis.length > 0;
      const modelRecommended =
        entry.model.recommendedEfforts?.[capability] ??
        entry.model.recommendedDefaultEffort;
      const desiredEffort =
        options.effort ??
        (hasExplicitEffortPolicy
          ? targetEffort
          : (modelRecommended ?? targetEffort));

      const buildPublishedCandidate = (): CapabilityModelRecord => {
        let publishedEffort: Effort | null | undefined;
        if (supportedEfforts !== undefined) {
          publishedEffort = snapEffort(desiredEffort, supportedEfforts);
        } else if (
          options.effort === undefined &&
          !hasExplicitEffortPolicy &&
          modelRecommended !== undefined
        ) {
          publishedEffort = modelRecommended;
        }
        let launchId = entry.id;
        if (effortIds && effortIdsEfforts && effortIdsEfforts.length > 0) {
          const key =
            publishedEffort != null && effortIds[publishedEffort] !== undefined
              ? publishedEffort
              : (snapEffort(desiredEffort, effortIdsEfforts) ??
                effortIdsEfforts[0]!);
          publishedEffort = key;
          launchId = effortIds[key]!;
        }
        const candidate = buildCapabilityModelRecord(
          entry,
          provider,
          capability,
          bands,
          selection.costBands,
          undefined,
          launchId,
          supersededByMap.get(entry),
        );
        if (publishedEffort !== undefined) candidate.effort = publishedEffort;
        return candidate;
      };

      const buildMeasuredCandidate = (
        effort: Effort,
      ): CapabilityModelRecord => {
        const rating = entry.model.effortRatings![effort]![capability]!;
        const taskCost =
          entry.model.effortAxisTaskCosts?.[effort]?.[capability];
        return buildCapabilityModelRecord(
          entry,
          provider,
          capability,
          bands,
          selection.costBands,
          {
            effort,
            rating,
            ...(taskCost !== undefined ? { averageTaskCost: taskCost } : {}),
          },
          undefined,
          supersededByMap.get(entry),
        );
      };

      const launchEffortFor = (target: Effort): Effort => {
        const snapped =
          supportedEfforts !== undefined
            ? snapEffort(target, supportedEfforts)
            : target;
        return snapped ?? target;
      };

      const built: Array<{
        candidate: CapabilityModelRecord;
        measured: boolean;
      }> = [];
      let notMeasured = false;

      if (options.effort !== undefined) {
        // REQ-13: measured rating at the launch effort, else published rating.
        const launchEffort = launchEffortFor(options.effort);
        if (
          isEffortSupported(launchEffort, supportedEfforts) &&
          entry.model.effortRatings?.[launchEffort]?.[capability] !== undefined
        ) {
          built.push({
            candidate: buildMeasuredCandidate(launchEffort),
            measured: true,
          });
        } else if (entry.model.ratings[capability] !== undefined) {
          built.push({
            candidate: buildPublishedCandidate(),
            measured: false,
          });
        } else if (hasMeasuredOnAxis) {
          notMeasured = true;
        }
      } else if (hasExplicitEffortPolicy) {
        // REQ-14: like REQ-13; without a published rating on the axis, fall back
        // to the measured effort nearest the policy target by snapEffort.
        const launchEffort = launchEffortFor(targetEffort);
        if (
          isEffortSupported(launchEffort, supportedEfforts) &&
          entry.model.effortRatings?.[launchEffort]?.[capability] !== undefined
        ) {
          built.push({
            candidate: buildMeasuredCandidate(launchEffort),
            measured: true,
          });
        } else if (entry.model.ratings[capability] !== undefined) {
          built.push({
            candidate: buildPublishedCandidate(),
            measured: false,
          });
        } else {
          const supportedMeasured = orderEfforts(
            measuredEffortsOnAxis.filter((effort) =>
              isEffortSupported(effort, supportedEfforts),
            ),
          );
          const nearest = snapEffort(targetEffort, supportedMeasured);
          if (nearest !== null) {
            built.push({
              candidate: buildMeasuredCandidate(nearest),
              measured: true,
            });
          } else if (hasMeasuredOnAxis) {
            notMeasured = true;
          }
        }
      } else {
        // REQ-11: each supported measured effort is its own candidate, plus the
        // published candidate unless its launch effort was measured (Ruling 2).
        const measuredEfforts = orderEfforts(
          measuredEffortsOnAxis.filter((effort) =>
            isEffortSupported(effort, supportedEfforts),
          ),
        );
        for (const effort of measuredEfforts) {
          built.push({
            candidate: buildMeasuredCandidate(effort),
            measured: true,
          });
        }
        if (entry.model.ratings[capability] !== undefined) {
          const published = buildPublishedCandidate();
          const publishedLaunchEffort = published.effort ?? targetEffort;
          const replaced =
            publishedLaunchEffort !== null &&
            measuredEfforts.includes(publishedLaunchEffort);
          if (!replaced) {
            built.push({ candidate: published, measured: false });
          }
        } else if (built.length === 0 && hasMeasuredOnAxis) {
          // Ruling 4: measurements on axis but none usable and no published.
          notMeasured = true;
        }
      }

      if (notMeasured) {
        notMeasuredExcluded.push({
          provider: entry.provider,
          ...(provider.accountKey ? { accountKey: provider.accountKey } : {}),
          id: entry.id,
          cause: "not_measured",
        });
      }

      const reportEffort =
        built.length > 1 || built.some((item) => item.measured);
      for (const { candidate } of built) {
        const orcaReason = orcaUnlisted?.get(
          `${entry.provider}\0${candidate.id}`,
        );
        const launchCause: SelectExcludedCause | undefined = rejected.has(
          `${entry.provider}\0${candidate.id}`,
        )
          ? "rejected"
          : orcaReason !== undefined
            ? "not_listed"
            : offered !== undefined && !offered.has(candidate.id)
              ? "not_offered"
              : undefined;
        const gateScope = candidate.effective ?? accountScope(provider);
        gated.push({
          candidate,
          ...(gateScope ? { gateScope } : {}),
          ...(launchCause ? { launchCause } : {}),
          ...(launchCause === "not_listed" && orcaReason !== undefined
            ? { launchReason: orcaReason }
            : {}),
          reportEffort,
        });
      }
    }
  }

  // Stage 2: Health & completion-risk gate.
  const withCause = gated.map(
    ({ candidate, gateScope, launchCause, launchReason, reportEffort }) => ({
      candidate,
      launchReason,
      reportEffort,
      healthCause:
        launchCause ??
        completionRiskCause(
          candidate.state,
          gateScope,
          minRunwaySeconds,
          minPercentRemaining,
          allowStale,
        ),
    }),
  );
  const effortReportedRecords = new Set(
    withCause.filter((item) => item.reportEffort).map((item) => item.candidate),
  );
  const stage2Survivors = withCause
    .filter(({ healthCause }) => healthCause === undefined)
    .map(({ candidate }) => candidate);

  const primarySurvivors = stage2Survivors.filter((candidate) =>
    meetsTier(candidate.tier, options.minTier),
  );

  let survivors: CapabilityModelRecord[];
  let downgradedRest: CapabilityModelRecord[] = [];
  let downgraded = false;

  if (primarySurvivors.length > 0) {
    survivors = primarySurvivors;
  } else if (allowDowngrade && stage2Survivors.length > 0) {
    // Superseded F models come after every S-C model, stale or fresh: choose
    // among S-C survivors first (falling back to F only when no S-C model
    // exists), then keep the existing fresh-before-stale preference within
    // that pool for highest tier and highest score.
    const current = stage2Survivors.filter(
      (candidate) => candidate.tier !== "F",
    );
    const tierPool = current.length > 0 ? current : stage2Survivors;
    const fresh = tierPool.filter((candidate) => !isStaleLane(candidate.state));
    const pickFrom = fresh.length > 0 ? fresh : tierPool;
    const maxTier = Math.max(
      ...pickFrom.map((candidate) => tierRank(candidate.tier)),
    );
    const topTier = pickFrom.filter(
      (candidate) => tierRank(candidate.tier) === maxTier,
    );
    const scoreOf = (candidate: CapabilityModelRecord): number =>
      effectiveCapabilityScore(candidate) ?? Number.NEGATIVE_INFINITY;
    const maxScore = Math.max(...topTier.map(scoreOf));
    survivors = topTier.filter((candidate) => scoreOf(candidate) === maxScore);
    const picked = new Set(survivors);
    downgradedRest = stage2Survivors.filter(
      (candidate) => !picked.has(candidate),
    );
    downgraded = true;
  } else {
    survivors = [];
  }

  const tierRelaxed = allowDowngrade && primarySurvivors.length === 0;
  const excluded: SelectExcludedCandidate[] = [];
  for (const {
    candidate,
    healthCause,
    launchReason,
    reportEffort,
  } of withCause) {
    const cause: SelectExcludedCause | undefined =
      !meetsTier(candidate.tier, options.minTier) && !tierRelaxed
        ? "below_tier"
        : healthCause;
    if (cause === undefined) continue;
    excluded.push({
      provider: candidate.provider,
      ...(candidate.accountKey !== undefined
        ? { accountKey: candidate.accountKey }
        : {}),
      id: candidate.id,
      ...(reportEffort ? { effort: candidate.effort ?? targetEffort } : {}),
      cause,
      ...(cause === "not_listed" && launchReason !== undefined
        ? { reason: launchReason }
        : {}),
    });
  }
  for (const row of notMeasuredExcluded) excluded.push(row);
  if (options.unprobedScope) {
    const probed = new Set(
      quota.providers.map((provider) => provider.provider),
    );
    const scope = new Set(options.unprobedScope);
    for (const entry of resolvedModels) {
      if (!scope.has(entry.provider) || probed.has(entry.provider)) continue;
      const tiers: CapabilityTier[] = [];
      const published = entry.model.ratings[capability];
      if (published) tiers.push(published.tier);
      for (const byAxis of Object.values(entry.model.effortRatings ?? {})) {
        const measured = byAxis?.[capability];
        if (measured) tiers.push(measured.tier);
      }
      if (tiers.length === 0) continue;
      if (
        supersededByMap.has(entry) ||
        !tiers.some((tier) => meetsTier(tier, options.minTier))
      ) {
        excluded.push({
          provider: entry.provider,
          id: entry.id,
          cause: "below_tier",
        });
      }
    }
  }
  if (survivors.length === 0) {
    return {
      generatedAt: quota.generatedAt,
      schemaVersion,
      capabilities,
      query,
      selected: null,
      reason: "no_eligible_model",
      band: null,
      pool: [],
      fallbacks: [],
      excluded: excluded.sort(compareOrdinalIdentity),
      ...(options.overlays && options.overlays.length > 0
        ? { overlays: options.overlays.map((item) => ({ ...item })) }
        : {}),
      ...(options.full ? { providers } : {}),
    };
  }

  // Stage 3: Shared-scope deduplication by (provider, accountKey, effective.scope).
  const primaryByScope = dedupeSharedScopes(survivors);
  const deduped = [...primaryByScope.values()];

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
  const remainingEligible = deduped.filter(
    (candidate) => !drawPoolSet.has(candidate),
  );
  const remainingCostKey = costKeyFor(remainingEligible);
  remainingEligible.sort((left, right) =>
    compareFallbackOrder(remainingCostKey, left, right),
  );
  const downgradedByScope = dedupeSharedScopes(
    downgradedRest,
    compareDowngradeScopeRepresentative,
  );
  const downgradedFallbacks = [...downgradedByScope.values()].filter(
    (candidate) => !primaryByScope.has(sharedScopeKey(candidate)),
  );
  const downgradedCostKey = costKeyFor(downgradedFallbacks);
  downgradedFallbacks.sort((left, right) =>
    compareDowngradeFallbackOrder(downgradedCostKey, left, right),
  );
  const fallbacks = [
    ...remainingPool,
    ...remainingEligible,
    ...downgradedFallbacks,
  ];

  if (options.full) {
    for (const candidate of [...survivors, ...downgradedRest]) {
      const key = sharedScopeKey(candidate);
      const representative =
        primaryByScope.get(key) ?? downgradedByScope.get(key)!;
      if (candidate === representative) continue;
      const rowHasEffort = effortReportedRecords.has(candidate);
      const reasonHasEffort =
        rowHasEffort || effortReportedRecords.has(representative);
      excluded.push({
        provider: candidate.provider,
        ...(candidate.accountKey !== undefined
          ? { accountKey: candidate.accountKey }
          : {}),
        id: candidate.id,
        ...(rowHasEffort ? { effort: candidate.effort ?? targetEffort } : {}),
        cause: "shared_scope",
        reason: reasonHasEffort
          ? `Quota scope represented by ${representative.id} at effort ${representative.effort ?? targetEffort}`
          : `Quota scope represented by ${representative.id}`,
      });
    }
    excluded.sort(compareOrdinalIdentity);
  }

  return {
    generatedAt: quota.generatedAt,
    schemaVersion,
    capabilities,
    query,
    selected,
    reason,
    band: winningBand,
    ...(downgraded ? { downgraded: true } : {}),
    pool: drawPool,
    fallbacks,
    ...(options.overlays && options.overlays.length > 0
      ? { overlays: options.overlays.map((item) => ({ ...item })) }
      : {}),
    ...(options.full ? { excluded, providers } : {}),
  };
}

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

function pickBestCandidate(
  group: readonly CapabilityModelRecord[],
  compare: (
    key: CostKey | undefined,
    left: CapabilityModelRecord,
    right: CapabilityModelRecord,
  ) => number,
): CapabilityModelRecord {
  // Cost measure is chosen from this group only (slice 1 cost-measure rule).
  const key = costKeyFor(group);
  let best = group[0]!;
  for (let index = 1; index < group.length; index += 1) {
    const candidate = group[index]!;
    if (compare(key, candidate, best) < 0) best = candidate;
  }
  return best;
}

function dedupeSharedScopes(
  candidates: readonly CapabilityModelRecord[],
  compare: (
    key: CostKey | undefined,
    left: CapabilityModelRecord,
    right: CapabilityModelRecord,
  ) => number = compareScopeRepresentative,
): Map<string, CapabilityModelRecord> {
  // First reduce each model's efforts within a quota scope using a cost measure
  // chosen from that model's efforts alone (REQ-12, Ruling 5). Then compare the
  // surviving per-model representatives across models in each quota scope.
  const byModelInScope = new Map<string, CapabilityModelRecord[]>();
  for (const candidate of candidates) {
    const modelKey = `${sharedScopeKey(candidate)}\0${candidate.slug}`;
    const group = byModelInScope.get(modelKey);
    if (group) group.push(candidate);
    else byModelInScope.set(modelKey, [candidate]);
  }

  const byScope = new Map<string, CapabilityModelRecord[]>();
  for (const group of byModelInScope.values()) {
    const modelWinner = pickBestCandidate(group, compare);
    const scopeKey = sharedScopeKey(modelWinner);
    const scopeGroup = byScope.get(scopeKey);
    if (scopeGroup) scopeGroup.push(modelWinner);
    else byScope.set(scopeKey, [modelWinner]);
  }

  const bestByScope = new Map<string, CapabilityModelRecord>();
  for (const [scopeKey, group] of byScope) {
    bestByScope.set(scopeKey, pickBestCandidate(group, compare));
  }
  return bestByScope;
}

function hasMeasuredRating(
  model: CapabilityModel,
  capability: string,
): boolean {
  for (const byAxis of Object.values(model.effortRatings ?? {})) {
    if (byAxis?.[capability] !== undefined) return true;
  }
  return false;
}

function sharedScopeKey(candidate: CapabilityModelRecord): string {
  // Unjoined efforts of one model share one scope even when effortIds gives each
  // effort a distinct launch ID (Ruling 7).
  const scope = candidate.effective?.scope ?? `unjoined:${candidate.slug}`;
  return `${candidate.provider}\0${candidate.accountKey ?? ""}\0${scope}`;
}

function bandCandidates(
  candidates: readonly CapabilityModelRecord[],
  bands: SelectionConfig["spendPriorityBands"],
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

type CostKey = "averageTaskCost" | "blendedPrice";

function costKeyFor(
  candidates: readonly CapabilityModelRecord[],
): CostKey | undefined {
  if (
    candidates.length > 0 &&
    candidates.every((candidate) => candidate.averageTaskCost !== undefined)
  ) {
    return "averageTaskCost";
  }
  if (candidates.some((candidate) => candidate.blendedPrice !== undefined)) {
    return "blendedPrice";
  }
  if (candidates.some((candidate) => candidate.averageTaskCost !== undefined)) {
    return "averageTaskCost";
  }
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
  key: CostKey | undefined,
  left: CapabilityModelRecord,
  right: CapabilityModelRecord,
): number {
  if (key === undefined) return 0;
  const leftCost = left[key];
  const rightCost = right[key];
  if (leftCost !== undefined && rightCost !== undefined) {
    return leftCost - rightCost;
  }
  if (leftCost !== undefined) return -1;
  if (rightCost !== undefined) return 1;
  return 0;
}

function compareEffortAsc(
  left: Effort | null | undefined,
  right: Effort | null | undefined,
): number {
  const rank = (effort: Effort | null | undefined): number =>
    effort == null ? -1 : EFFORT_LADDER.indexOf(effort);
  return rank(left) - rank(right);
}

function compareScopeRepresentative(
  key: CostKey | undefined,
  left: CapabilityModelRecord,
  right: CapabilityModelRecord,
): number {
  return (
    compareCostAsc(key, left, right) ||
    compareCapabilityDesc(left, right) ||
    compareEffortAsc(left.effort, right.effort) ||
    compareOrdinal(left.id, right.id)
  );
}

/** Under downgrade, represent each shared scope by its strongest capability first, then lowest cost. */
function compareDowngradeScopeRepresentative(
  key: CostKey | undefined,
  left: CapabilityModelRecord,
  right: CapabilityModelRecord,
): number {
  return (
    compareCapabilityDesc(left, right) ||
    compareCostAsc(key, left, right) ||
    compareEffortAsc(left.effort, right.effort) ||
    compareOrdinal(left.id, right.id)
  );
}

function compareFallbackOrder(
  key: CostKey | undefined,
  left: CapabilityModelRecord,
  right: CapabilityModelRecord,
): number {
  return (
    runwayTierOf(left) - runwayTierOf(right) ||
    quotaBandRank(left.band) - quotaBandRank(right.band) ||
    compareCostAsc(key, left, right) ||
    compareCapabilityDesc(left, right) ||
    compareEffortAsc(left.effort, right.effort) ||
    compareOrdinalIdentity(left, right)
  );
}

function compareDowngradeFallbackOrder(
  key: CostKey | undefined,
  left: CapabilityModelRecord,
  right: CapabilityModelRecord,
): number {
  return (
    compareCapabilityDesc(left, right) ||
    runwayTierOf(left) - runwayTierOf(right) ||
    quotaBandRank(left.band) - quotaBandRank(right.band) ||
    compareCostAsc(key, left, right) ||
    compareEffortAsc(left.effort, right.effort) ||
    compareOrdinalIdentity(left, right)
  );
}

function compareOrdinalIdentity(
  left: {
    provider: string;
    accountKey?: string;
    id: string;
    effort?: Effort | null;
  },
  right: {
    provider: string;
    accountKey?: string;
    id: string;
    effort?: Effort | null;
  },
): number {
  return (
    compareOrdinal(left.provider, right.provider) ||
    compareOrdinal(left.accountKey ?? "", right.accountKey ?? "") ||
    compareOrdinal(left.id, right.id) ||
    compareEffortAsc(left.effort, right.effort)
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
