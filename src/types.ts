import type { CostBands, CostTier } from "./cost-tier.js";
import type { Effort, EffortPolicy } from "./effort.js";
import type { OrcaModelsReport } from "./orca-models.js";
import type { BufferRow, HeldWindow, Reservation } from "./reservations.js";

export type BuiltinProviderId =
  | "claude"
  | "codex"
  | "agy"
  | "zai"
  | "kimi"
  | "opencode-go"
  | "deepseek"
  | "grok"
  | "minimax"
  | "mimo"
  | "openrouter";

/**
 * Built-in provider IDs plus any user-defined provider ID loaded from a JSON
 * manifest in `providers/` or `~/.config/model-runway/providers/`.
 */
export type ProviderId = BuiltinProviderId | (string & {});

export const BUILTIN_PROVIDER_IDS = [
  "claude",
  "codex",
  "agy",
  "zai",
  "kimi",
  "opencode-go",
  "deepseek",
  "grok",
  "minimax",
  "mimo",
  "openrouter",
] as const satisfies readonly BuiltinProviderId[];

export const PROVIDER_IDS: readonly ProviderId[] = BUILTIN_PROVIDER_IDS;

export type ProviderSource =
  | "oauth"
  | "pi:openai-codex"
  | `pi:openai-codex-${string}`
  | "cli-rpc"
  | "cli"
  | "api"
  | "web"
  | "cache"
  | "unavailable";

export type ProviderStatus =
  | "fresh"
  | "stale"
  | "unavailable"
  | "auth_required"
  | "rate_limited"
  | "error";

/**
 * Machine-readable local auth usability, distinct from quota freshness.
 * Callers must not infer logout from provider status alone when this is set.
 */
export type ProviderAuthStatus = "usable" | "expired_refreshable" | "unusable";

export type ProviderStateReason =
  | "keychain_access_required"
  | "credentials_expired"
  | "inference_opt_in_required";

export type QuotaPaceStatus = "ahead" | "on_pace" | "behind" | "unknown";

export type QuotaPaceReason =
  | "stale"
  | "missing_usage"
  | "missing_cycle"
  | "invalid_cycle"
  | "future_cycle_start"
  | "expired_reset"
  | "unsupported_period";

export type QuotaPace = {
  status: QuotaPaceStatus;
  /** Present only when status is unknown. */
  reason?: QuotaPaceReason;
  /** 100 * (resetsAt - generatedAt) / cycleDuration. */
  timeRemainingPercent?: number;
  /** 100 * (generatedAt - cycleStart) / cycleDuration. */
  elapsedPercent?: number;
  /**
   * percentRemaining - timeRemainingPercent.
   * Negative means usage is ahead of the reset clock (burning faster than linear).
   * Positive means usage is behind the reset clock.
   */
  reservePercentPoints?: number;
  /** percentUsed / elapsedPercent when elapsedPercent > 0. */
  burnMultiple?: number;
  /** Linear cycle-average exhaustion timestamp when defined. */
  projectedExhaustedAt?: string;
  projectionConfidence?: "early" | "established";
  cycleBasis?: "starts_at_resets_at" | "window_seconds";
  cycleSeconds?: number;
};

export type EffectiveRunway = {
  /**
   * `through_reset` means every authoritative bounding window's current-cycle
   * observation reaches its own reset before exhaustion. It is not a finite
   * exhaustion deadline. `unknown` preserves uncertainty rather than deriving
   * a synthetic scope reset from windows with different cycles.
   */
  status:
    | "exhausted_now"
    | "projected_exhaustion"
    | "through_reset"
    | "unknown";
  /** Present for `exhausted_now` and `projected_exhaustion`, never negative. */
  usableRunwaySeconds?: number;
  /** Present for a finite exhaustion result when the snapshot clock is valid. */
  projectedExhaustedAt?: string;
  /** The authoritative bound responsible for a finite effective result. */
  limitingWindowId?: string;
  /** Present for cycle-average projected results, including `through_reset`. */
  projectionConfidence?: "early" | "established";
  /** Bounds that prevent a sound aggregate conclusion when status is `unknown`. */
  unmeasurableWindowIds?: string[];
};

export type EffectivePaceSummary = {
  /**
   * Aggregate across every bounding window for this scope.
   * `worstReservePercentPoints` is the most negative (most ahead) signed reserve
   * among windows with known pace; it is not a routing score.
   */
  status: "ahead" | "on_pace" | "behind" | "mixed" | "unknown";
  aheadWindowIds?: string[];
  behindWindowIds?: string[];
  onPaceWindowIds?: string[];
  unknownWindowIds?: string[];
  worstReservePercentPoints?: number;
  worstReserveWindowId?: string;
};

/**
 * Published field name of the per-scope selection scalar. Declared once so the
 * scalar can be renamed in a single line without touching call sites.
 */
export const SELECTION_SCALAR_KEY = "spendPriority";

/**
 * Advisory per-scope selection data derived only from already-reported windows.
 *
 * When `status` is `known`, the scalar keyed by `SELECTION_SCALAR_KEY` is the
 * cycle-weighted mean, across the scope's bounding windows, of
 * `percentRemaining / timeRemainingPercent - burnMultiple`, clamped to
 * [-100, 100]. Each term is the percentage points of paid allowance projected
 * to reach reset unused, expressed per point of remaining cycle time. Positive
 * means the scope is on track to forfeit allowance, `0` is exact utilization,
 * and negative means it is overdrawn against the reset clock. At
 * `burnMultiple` 1 each term reduces to the window's `reservePercentPoints`
 * over the same denominator.
 *
 * It is comparative data, not a ranking, an ordering, or a recommendation, and
 * it never supersedes `runway` as the completion-risk gate.
 */
export type EffectiveSelection = Partial<
  Record<typeof SELECTION_SCALAR_KEY, number>
> & {
  status: "known" | "unknown";
  /**
   * Bounding windows that blocked the scalar. Any named window makes the whole
   * scope unmeasurable. Omitted when `status` is `unknown` only because every
   * bound is untriggered (no cycle to weight).
   */
  unmeasurableWindowIds?: string[];
};

/**
 * A contradiction between what a scope's own meter reports and what a bound it
 * only inherits from a broader scope reports: the inherited window reports
 * nothing left while every window metered for this scope alone still reports
 * allowance.
 *
 * Publishing the inherited zero as the scope's effective remaining would assert
 * an exhaustion the readings themselves dispute, so the conflict is published
 * as data instead and the scope's `status` stays `unknown`. It is a disclosure
 * of uncertainty, not a claim that the scope is available.
 */
export type BoundConflict = {
  /** Inherited bounds reporting zero remaining. */
  exhaustedWindowIds: string[];
  /** Windows metered for this scope alone, all still reporting allowance. */
  liveWindowIds: string[];
};

export type QuotaWindow = {
  id: string;
  label: string;
  kind: "session" | "weekly" | "monthly" | "model" | "credits" | "unknown";
  percentUsed?: number;
  percentRemaining?: number;
  /**
   * Parent window this used-share belongs to. Present only when the window is
   * not an independent allowance: `percentUsed` is the share of that parent,
   * and `percentRemaining` is omitted rather than derived.
   */
  shareOf?: string;
  startsAt?: string;
  resetsAt?: string;
  resetText?: string;
  windowSeconds?: number;
  spentUsd?: number;
  limitUsd?: number;
  /** Credit-unit amounts for non-USD credit caps (e.g. workspace spend controls). */
  limitCredits?: number;
  usedCredits?: number;
  remainingCredits?: number;
  creditUnit?: string;
  /** Cycle-average pace relative to generatedAt. Not cached. */
  pace?: QuotaPace;
};

export type EffectiveAvailability = {
  scope: string;
  status: "known" | "unknown";
  effectivePercentRemaining?: number;
  boundedBy: string[];
  limitingWindowIds?: string[];
  /**
   * Present only when this scope's own windows contradict an inherited bound
   * that reads zero. `status` is then `unknown` and no effective percentage,
   * runway, or selection scalar is asserted: the conflict itself is the
   * reported fact.
   */
  boundConflict?: BoundConflict;
  /** Compact pace over every bounding window, not only the current limiter. */
  pace?: EffectivePaceSummary;
  /**
   * Effective usable runway across every authoritative bounding window, derived
   * from this report's single generatedAt clock. Not cached.
   */
  runway?: EffectiveRunway;
  /**
   * Advisory comparative selection data for this scope. Published as data for a
   * consumer to compare scopes and accounts itself; model-runway never ranks or
   * routes. Not cached.
   */
  selection?: EffectiveSelection;
};

export type QuotaSemantics = {
  status: "known" | "partial" | "unknown";
  /** Fixed per-provider prose. Omitted from default `--json`; see `--full`. */
  description?: string;
  effectiveAvailability: EffectiveAvailability[];
  unresolvedWindowIds?: string[];
};

export type SourceAttempt = {
  source: string;
  status: "success" | "failed" | "skipped";
  error?: string;
  credentialPresent?: boolean;
  /**
   * Whether this credential source was not genuinely absent and failed to
   * yield a reading. Left unset it is derived by `isDegradedSourceAttempt`; set it explicitly
   * only to correct that derivation for an attempt that is not a credential
   * problem.
   */
  degraded?: boolean;
};

/** A non-absent credential source that did not yield the reported reading. */
export type DegradedSource = {
  source: string;
  error?: string;
};

/**
 * The local selector a discovered account lane reads, so a consumer can map
 * the lane back to the configuration that names it. Never a credential or a
 * verified user identity. Published only by `--full`.
 */
export type AccountLocator = {
  /** Which kind of selector `path` is, such as `config-dir`. */
  kind: string;
  path: string;
  /** The exact secure-store service the lane reads, where one applies. */
  keychainService?: string;
  /**
   * True only for the lane the process-selected credential owns, which alone
   * may run delegated refresh; false for a read-only sibling lane.
   */
  delegateEligible?: boolean;
};

export type ProviderAccount = {
  /** Opaque local lane identity, stable across refresh and discovery order. */
  accountKey: string;
  /** Exact local selector evidence, published on the lane's row by `--full`. */
  locator?: AccountLocator;
  /**
   * Resolves undefined when the lane establishes no distinct account. A
   * reading that covers credential keys folded into this lane names them in
   * its `accountKeys`; the collector puts the lane's own key first.
   */
  fetchQuota(options: ProviderOptions): Promise<ProviderQuota | undefined>;
  inspectAuth(options: ProviderOptions): Promise<AuthProviderReport>;
};

export type ProviderQuota = {
  provider: ProviderId;
  /** Present in account-expanded reports; absent for the legacy single lane. */
  accountKey?: string;
  /**
   * Every credential key this row covers, own `accountKey` first. Present on
   * every model-runway output quota row; optional here so package consumers can
   * construct ProviderQuota without it. A row covering one credential lists
   * just its own key, and a provider without account discovery lists `default`.
   */
  accountKeys?: string[];
  /**
   * The local selector an expanded lane reads. Present only when the adapter
   * names one and the report expanded; omitted from default `--json`, see
   * `--full`.
   */
  accountLocator?: AccountLocator;
  /** Display name. Omitted from default `--json`; see `--full`. */
  label?: string;
  /** Report provenance. Omitted from default `--json`; see `--full`. */
  source?: ProviderSource;
  plan?: string;
  account?: {
    email?: string;
    organization?: string;
    accountId?: string;
    identityStatus?: "verified" | "unverified";
  };
  windows: QuotaWindow[];
  quotaSemantics?: QuotaSemantics;
  credits?: {
    remaining?: number;
    unlimited?: boolean;
    unit?: "usd" | "cny" | "credits";
  };
  /**
   * PHI-safe job-outcome sample from a vendor list command. Counts only;
   * never prompts, URLs, ids, or account identity. Restored on cache reuse
   * the same way `credits` is; absent when the snapshot carried none.
   */
  jobs?: {
    sampled: number;
    completed: number;
    failed: number;
    other: number;
  };
  state: {
    status: ProviderStatus;
    stale: boolean;
    refreshedAt?: string;
    error?: string;
    retryAfter?: string;
    /**
     * Local credential usability independent of quota windows.
     * `expired_refreshable` is soft expiry (not sign-out); `usable` may still
     * have unknown consumer quota (for example Pi xAI model auth only).
     */
    authStatus?: ProviderAuthStatus;
    reason?: ProviderStateReason;
    remedyCommand?: string;
    untrustedWindowIds?: string[];
    /**
     * Sources that were superseded: a working source answered for this
     * provider while these were broken or could not be read. Present only on a
     * fresh reading, so the breakage behind a healthy row stays visible.
     */
    degradedSources?: DegradedSource[];
    /** Omitted from default `--json`; see `--full`. */
    sourcesTried?: string[];
    /**
     * Sparse marker: this fresh reading is the last successful one, served
     * from the cache instead of asking the vendor again, and `refreshedAt`
     * (kept in default `--json` when this is set) says when it was taken.
     */
    reused?: true;
  };
  attempts?: SourceAttempt[];
  /**
   * Sparse JSON marker, present only when this lane has positive evidence it
   * is not set up. Default TOON omits those providers; `--json` keeps the lane.
   * Applied at serialization from `providerPresence`, never by an adapter.
   */
  notSetUp?: true;
};

export type QuotaResponse = {
  generatedAt: string;
  schemaVersion: 5 | 6;
  providers: ProviderQuota[];
  help?: string[];
};

export type ProviderOptions = {
  allowKeychainPrompt: boolean;
  /**
   * Explicitly permit one bounded Claude Code inference to read quota response
   * headers when an env bearer cannot use the zero-spend usage endpoint.
   */
  allowClaudeInference?: boolean;
  /** Restrict discovery to the provider's selected native profile file. */
  credentialMode?: "profile-only";
  /**
   * Permit the quota path to run a vendor CLI's own non-interactive refresh
   * command when the same stored access token is expired, refreshable, and
   * definitively rejected, then re-read the refreshed token from the vendor's
   * store. `--no-credential-refresh` turns it off. Consulted only by
   * `fetchQuota`; `inspectAuth` always reports the credential state it finds on
   * disk.
   */
  refreshCredentials: boolean;
};

export type ProviderAdapter = {
  id: ProviderId;
  label: string;
  /**
   * Credential sources that can hold a credential without showing the user
   * has this provider, such as Copilot's GitHub CLI fallback. A skip there,
   * or a request through it that was definitively refused, is not evidence
   * of use when the human report folds providers that are not set up; a
   * request through it that failed transiently still is.
   */
  incidentalSources?: readonly string[];
  /**
   * Whether a skipped attempt this adapter recorded left presence unknown
   * rather than showing the source genuinely absent, such as a configuration
   * naming no confirmable account or an installed tool that failed. The
   * adapter that owns the source is the only thing that can read its own
   * skips, so it decides here instead of the human report guessing from
   * error wording. A provider with such a skip is never folded as not set up.
   */
  isUncertainSkip?(attempt: SourceAttempt): boolean;
  discoverAccounts?(
    options?: ProviderOptions,
    operation?: "quota" | "auth",
  ): Promise<ProviderAccount[] | undefined>;
  fetchQuota(options: ProviderOptions): Promise<ProviderQuota>;
  inspectAuth(options: ProviderOptions): Promise<AuthProviderReport>;
};

export type AuthSourceReport = {
  source: string;
  path?: string;
  status: "available" | "missing" | "invalid" | "expired" | "skipped" | "error";
  error?: string;
  credentialPresent?: boolean;
};

export type AuthProviderReport = {
  provider: ProviderId;
  accountKey?: string;
  sources: AuthSourceReport[];
};

export type ProviderStateSummary = Pick<
  ProviderQuota["state"],
  "status" | "stale" | "authStatus" | "reason" | "remedyCommand"
>;

export type ModelReference = {
  provider: ProviderId;
  accountKey?: string;
  id: string;
};

/** Capability tier from Prime Radiant `capabilities.md` (`S` highest .. `C` lowest). */
export type CapabilityTier = "S" | "A" | "B" | "C";

/**
 * Effective tier on a `models`/`select` output row. `F` is output-only (below
 * `C`) for superseded model versions and is never a valid input tier.
 */
export type EffectiveCapabilityTier = CapabilityTier | "F";

/** A model's rating on one capability axis from `capabilities.md`. */
export type CapabilityRating = {
  tier: CapabilityTier;
  /** True when marked with `*` (thin/provisional evidence) in `capabilities.md`. */
  provisional: boolean;
  /** Exact Beta-IRT score when reported for this axis (Section 1, or overall index for `global`). */
  score?: number;
};

export type CapabilityAxisInfo = {
  id: string;
  title: string;
  description?: string;
  /** Optional short code supplied by an overlay's `axes` metadata. */
  shortCode?: string;
};

/** One active model parsed from Prime Radiant `capabilities.md`. */
export type CapabilityModel = {
  /** Canonical `lab/model` slug, e.g. `anthropic/claude-fable-5-2`. */
  slug: string;
  /** Lowercased lab prefix before `/`, e.g. `anthropic`. */
  lab: string;
  /** Model identifier after `/`, e.g. `claude-fable-5-2`. */
  model: string;
  /** 3:1 blended paid API price in USD per 1M tokens. */
  blendedPrice?: number;
  /** Reasoning effort at which the model was evaluated (`none`..`max` or `default`). */
  evaluatedEffort?: Effort | "default";
  /** Recommended default effort from Section 3 `(rec def=...)`. */
  recommendedDefaultEffort?: Effort;
  /** Per-axis recommended efforts from Section 3 `(rec arch=high,...)`, keyed by canonical axis. */
  recommendedEfforts?: Record<string, Effort>;
  /** Optional prose note on reasoning effort behavior from Section 3. */
  effortNote?: string;
  /** Whether the model has open weights. Absent for overlay-only models. */
  openWeights?: boolean;
  /** Optional open-weights parameter / RAM note (e.g. `35B <=64GB`). */
  openWeightsNote?: string;
  /** Overall Beta-IRT rating from `overall:T(N)`. Absent for overlay-only models. */
  overall?: CapabilityRating & { score: number };
  /** Ratings keyed by canonical axis name (always includes `global` = `overall`). */
  ratings: Record<string, CapabilityRating>;
  /**
   * Overlay-measured ratings per effort, then canonical axis ID. Kept separate
   * from published `ratings`, which overlay measurements never overwrite.
   */
  effortRatings?: Partial<Record<Effort, Record<string, CapabilityRating>>>;
  /**
   * Overlay-measured average task cost (USD/task) per effort, then canonical
   * axis ID. Applies only to the axis it was measured on.
   */
  effortAxisTaskCosts?: Partial<Record<Effort, Record<string, number>>>;
};

export type CapabilitiesCatalog = {
  /** Taxonomy version from header, e.g. `2026-12`. */
  taxonomy: string;
  /** Last-updated calendar date from header, e.g. `2026-12-09`. */
  updated: string;
  /** Source URL or local file path that supplied this catalog. */
  source: string;
  /** True when a cached copy was returned after a failed remote refresh. */
  stale?: boolean;
  /** Axis metadata parsed from Section 1. */
  axes: Record<string, CapabilityAxisInfo>;
  /** Active models in document order (highest overall index first). */
  models: CapabilityModel[];
  /** Currently uncalibrated axes listed in Section 4. */
  uncalibratedAxes?: string[];
};

export type CapabilitiesSourceSummary = Pick<
  CapabilitiesCatalog,
  "taxonomy" | "updated" | "source" | "stale"
>;

/**
 * Coarse quota headroom band for a capability model row. Shared by capability
 * discovery (`models`) and selection (`select`) pipelines.
 */
export type QuotaBand =
  | "surplus"
  | "on_pace"
  | "tight"
  | "unmeasured_quota"
  | "exhausted"
  | "stale"
  | "unavailable";

export type SelectionConfig = {
  minRunwaySeconds: number;
  minPercentRemaining: number;
  spendPriorityBands: {
    surplus: number;
    tight: number;
  };
  spendPriorityBorderMargin: number;
  costRelativeTolerance: number;
  /**
   * Absolute cost floor for the Stage 5 draw pool ceiling:
   * `max(cheapest * (1 + costRelativeTolerance), costAbsoluteTolerance)`.
   * Defaults to `0`, so a free cheapest model pools only free models.
   */
  costAbsoluteTolerance?: number;
  /** Blended-price cut points for the four cost tiers; default `[1, 5, 12]`. */
  costBands?: CostBands;
  /** How tier maps to reasoning effort; default `balanced`. */
  effortPolicy?: EffortPolicy;
  /** How long a `select --reserve` hold lasts at most; default 7200. */
  reservationTtlSeconds?: number;
  /** Per-cell overrides of the reservation buffer table, in percentage points. */
  reservationBuffers?: Partial<Record<CostTier, Partial<BufferRow>>>;
};

export type CapabilitySortKey = "tier" | "score" | "runway";

export type CapabilitySortResult = {
  key: CapabilitySortKey;
  /** Groups with equal comparator evidence, never hidden behind array order. */
  tieGroups: ModelReference[][];
};

export type CapabilityModelRecord = {
  accountKey?: string;
  provider: ProviderId;
  id: string;
  /** Canonical `lab/model` slug from `capabilities.md`. */
  slug: string;
  label: string;
  capability: string;
  /**
   * Effective capability tier on `capability` (`S`, `A`, `B`, `C`, or `F` for a
   * superseded model version).
   */
  tier: EffectiveCapabilityTier;
  /** True when the rating carries a `*` provisional marker in `capabilities.md`. */
  provisional: boolean;
  /** Present only on superseded rows: the slug of the newest version superseding it. */
  supersededBy?: string;
  /** Present only on superseded rows: the source tier before demotion to `F`. */
  publishedTier?: CapabilityTier;
  /** Exact Beta-IRT score on `capability` when reported (Section 1, or overall index for `global`). */
  score?: number;
  /** Overall Beta-IRT index (`overall:T(N)` from Section 3); absent on overlay-only models. */
  overallScore?: number;
  /** Overall tier (`overall:T(N)` from Section 3, `F` when superseded); absent on overlay-only models. */
  overallTier?: EffectiveCapabilityTier;
  /** Open-weights indicator from `capabilities.md`; absent on overlay-only models. */
  openWeights?: boolean;
  averageTaskCost?: number;
  /** From config override `costTier`, else `blendedPrice` banded by `selection.costBands`. */
  costTier?: CostTier;
  /** 3:1 blended paid API `$/1M` tokens from `capabilities.md`. */
  blendedPrice?: number;
  /**
   * `select`: resolved reasoning effort snapped to what this model accepts
   * (`null` when it accepts none), absent when efforts are unknown and no
   * recommendation applies. `models`: the measured overlay effort of a
   * per-measured-effort row.
   */
  effort?: Effort | null;
  band: QuotaBand;
  /** The effective availability scope used as evidence for this row. */
  quotaScopes: string[];
  /** Omitted when quota relationships are unavailable or unknown. */
  effective?: EffectiveAvailability;
  state: ProviderStateSummary;
};

/** Source metadata of one loaded overlay file, reported by `models` and `select`. */
export type OverlaySourceSummary = {
  name: string;
  source: string;
  updated?: string;
};

/** An overlay entry (slug, effort) that reached no launchable model. */
export type UnmatchedOverlayEntry = {
  slug: string;
  effort: Effort;
  reason?: string;
};

export type CapabilityModelsResponse = {
  generatedAt: string;
  schemaVersion: 1 | 2;
  capabilities: CapabilitiesSourceSummary;
  capability: string;
  minTier?: CapabilityTier;
  models: CapabilityModelRecord[];
  /** Provider/model window scopes with no matching mapped capability model. */
  unmatchedWindowIds?: string[];
  /** Loaded overlay sources; present only when overlays were loaded. */
  overlays?: OverlaySourceSummary[];
  /** Overlay entries that reached no launchable model; `--full` only. */
  unmatchedOverlays?: UnmatchedOverlayEntry[];
  /** Present only when an explicit comparator was requested. */
  sort?: CapabilitySortResult;
  /** Full provider diagnostics, present only when `--full` is requested. */
  providers?: ProviderQuota[];
};

export type SelectReason =
  | "through_reset_surplus"
  | "through_reset_on_pace"
  | "through_reset_tight"
  | "projected_exhaustion_surplus"
  | "projected_exhaustion_on_pace"
  | "projected_exhaustion_tight"
  | "unmeasured_quota"
  | "stale_quota"
  | "no_eligible_model";

/**
 * Why a candidate was excluded. The tier requirement takes precedence,
 * followed by launch checks, provider state, exhaustion, runway, reserve,
 * and finally shared-scope deduplication.
 */
export type SelectExcludedCause =
  | "below_tier"
  | "auth_required"
  | "rate_limited"
  | "error"
  | "unavailable"
  | "stale"
  | "exhausted"
  | "below_runway"
  | "below_reserve"
  | "rejected"
  | "not_offered"
  | "not_listed"
  | "not_measured"
  | "shared_scope";

export type SelectExcludedCandidate = {
  provider: ProviderId;
  /** Present on expanded lanes (`schemaVersion: 2`). */
  accountKey?: string;
  id: string;
  cause: SelectExcludedCause;
  /** Effort this candidate would launch at, when a model has several effort rows. */
  effort?: Effort | null;
  /** Details for `not_listed` and `shared_scope` exclusions. */
  reason?: string;
};

export type SelectQuery = {
  capability: string;
  minTier: CapabilityTier;
  minRunwaySeconds: number;
  minPercentRemaining: number;
  allowDowngrade: boolean;
  allowStale: boolean;
  seed?: number;
  effortPolicy: EffortPolicy;
  /** Policy target (or `--effort`) before per-model recommendations and snapping. */
  targetEffort: Effort;
  /** False when `--no-discovery` turned off the CLI model-list check. */
  discovery: boolean;
  /** False when the Orca launch-agent model-list check was turned off. */
  orcaModels: boolean;
};

export type SelectResponse = {
  generatedAt: string;
  schemaVersion: 1 | 2;
  capabilities: CapabilitiesSourceSummary;
  query: SelectQuery;
  selected: CapabilityModelRecord | null;
  reason: SelectReason;
  band: QuotaBand | null;
  downgraded?: boolean;
  pool: CapabilityModelRecord[];
  fallbacks: CapabilityModelRecord[];
  /**
   * Candidates removed by gating or deduplication, one row each with its first
   * cause. Present when `selected` is `null` or `--full` is requested.
   */
  excluded?: SelectExcludedCandidate[];
  /** Points earlier `--reserve` calls still hold, already applied to the windows. */
  held?: HeldWindow[];
  /** The hold this call recorded (`--reserve` with a selection). */
  reservation?: Reservation;
  /** Full provider diagnostics, present only when `--full` is requested. */
  providers?: ProviderQuota[];
  /**
   * The Orca launch-agent model-list check: which agents answered, which
   * models it skipped, and every fail-open note. Present when the check ran.
   */
  orcaModels?: OrcaModelsReport;
  /** Loaded overlay sources; present only when overlays were loaded. */
  overlays?: OverlaySourceSummary[];
};
