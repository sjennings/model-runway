import type { BenchmarkImportResult } from "./benchmark-import.js";
import { quotaHelpLines } from "./advice.js";
import { formatTier } from "./capabilities.js";
import { accountColumns } from "./providers/accounts.js";
import { collapseHome } from "./lib/fs.js";
import { isUsageFetchFailure } from "./providers/usage-fetch-failure.js";
import { SELECTION_SCALAR_KEY } from "./types.js";

/** Compact plain-text/tabular formatter (zero-dependency replacement for TOON). */
function encode(record: Record<string, unknown>): string {
  const out: string[] = [];
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      if (value.length === 0) {
        out.push(`${key}: (none)`);
        continue;
      }
      if (
        value.every(
          (item) => item && typeof item === "object" && !Array.isArray(item),
        )
      ) {
        const rows = value as Record<string, unknown>[];
        const cols: string[] = [];
        for (const row of rows) {
          for (const col of Object.keys(row)) {
            if (!cols.includes(col)) cols.push(col);
          }
        }
        const widths = cols.map((col) =>
          Math.max(
            col.length,
            ...rows.map((row) => formatScalar(row[col]).length),
          ),
        );
        out.push(`${key}[${rows.length}]:`);
        out.push(
          `  ${cols
            .map((col, i) => col.padEnd(widths[i]!))
            .join("  ")
            .trimEnd()}`,
        );
        for (const row of rows) {
          out.push(
            `  ${cols
              .map((col, i) => formatScalar(row[col]).padEnd(widths[i]!))
              .join("  ")
              .trimEnd()}`,
          );
        }
      } else {
        out.push(`${key}: ${value.map(formatScalar).join(", ")}`);
      }
      continue;
    }
    if (value && typeof value === "object") {
      out.push(`${key}:`);
      for (const [subKey, subVal] of Object.entries(
        value as Record<string, unknown>,
      )) {
        if (subVal === undefined) continue;
        out.push(`  ${subKey}: ${formatScalar(subVal)}`);
      }
      continue;
    }
    out.push(`${key}: ${formatScalar(value)}`);
  }
  return out.join("\n");
}

function formatScalar(value: unknown): string {
  if (value === null || value === undefined) return "none";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean")
    return String(value);
  return JSON.stringify(value);
}
import type {
  AuthProviderReport,
  BoundConflict,
  CapabilityModelRecord,
  CapabilityModelsResponse,
  EffectiveAvailability,
  ProviderId,
  ProviderQuota,
  QuotaResponse,
  QuotaSemantics,
  QuotaWindow,
  SelectResponse,
  SourceAttempt,
} from "./types.js";

const UNKNOWN = "unknown";
const NONE = "none";
const ID_SEPARATOR = " + ";
/** Kept out of `,` so a detail never forces TOON string quoting on its own. */
const DETAIL_SEPARATOR = " · ";

export function renderHelp(lines: string[]): string {
  return `help[${lines.length}]:\n${lines.map((line) => `  ${line}`).join("\n")}`;
}

/**
 * One measurable scope. Every column is populated for every row, and rows stay
 * in provider-declaration and account-discovery order: a `spendPriority`
 * column must never read as a published ranking.
 */
type QuotaRow = {
  provider: ProviderId;
  accountKey?: string;
  scope: string;
  effectivePercentRemaining: number;
  [SELECTION_SCALAR_KEY]: number | string;
  runway: string;
  confidence: string;
  limitedBy: string;
  resetsAt: string;
};

/**
 * Sparse: a scope appears only when it has a finite exhaustion point, so it
 * joins back to exactly one `quota[]` row on `provider` + `scope`, plus
 * `accountKey` when the report is account-expanded.
 */
type ExhaustionRow = {
  provider: ProviderId;
  accountKey?: string;
  scope: string;
  usableRunwaySeconds: number | string;
  projectedExhaustedAt: string;
  limitingWindowId: string;
};

/** Sparse: every non-nominal fact, so uncertainty is named rather than padded. */
type AttentionRow = {
  provider: ProviderId;
  accountKey?: string;
  scope: string;
  kind: string;
  detail: string;
  remedy: string;
};

type ProviderBlocks = {
  quota: QuotaRow[];
  exhaustion: ExhaustionRow[];
  attention: AttentionRow[];
};

/**
 * Render the default decision-shaped report: one `quota[]` row per measurable
 * scope, plus the sparse `exhaustion[]` and `attention[]` blocks. Providers
 * named in `omitProviderIds` drop out of those blocks and are counted in one
 * help line. `--full` ignores that list (it adds the audit blocks and never
 * subtracts) and prints no omission line. Demotion happens here, never at
 * computation, so `--tui` and the normalized model keep every field.
 */
export function renderQuotaToon(
  response: QuotaResponse,
  binPath: string,
  full: boolean,
  omitProviderIds: readonly ProviderId[] = [],
): string {
  const omit = new Set(full ? [] : omitProviderIds);
  const shown =
    omit.size === 0
      ? response
      : {
          ...response,
          providers: response.providers.filter(
            (provider) => !omit.has(provider.provider),
          ),
        };
  const { quota, exhaustion, attention } = quotaBlocks(shown);
  const blocks = [
    encode({
      bin: collapseHome(binPath),
      description:
        "Report local agent-provider quota windows for routing-aware agents",
      generatedAt: response.generatedAt,
    }),
    encode({ quota }),
    encode({ exhaustion }),
    encode({ attention }),
  ];

  if (full) blocks.push(...auditBlocks(response));
  blocks.push(renderHelp(quotaHelpLines(response, omit.size)));
  return blocks.filter(Boolean).join("\n");
}

/**
 * Contract invariant: every provider this function is given appears at least
 * once, in `quota[]` or `attention[]`, and never in metric order. Default
 * TOON omission of not-set-up providers happens before this runs.
 */
function quotaBlocks(response: QuotaResponse): ProviderBlocks {
  const blocks: ProviderBlocks = { quota: [], exhaustion: [], attention: [] };
  for (const provider of response.providers) {
    const scopes = provider.quotaSemantics?.effectiveAvailability ?? [];
    const scopeAttention: AttentionRow[] = [];
    let measured = false;

    for (const scope of scopes) {
      if (scope.effectivePercentRemaining === undefined) {
        scopeAttention.push({
          ...providerColumns(provider),
          scope: scope.scope,
          kind: scope.boundConflict ? "bound_conflict" : "headroom_unknown",
          detail: scope.boundConflict
            ? boundConflictDetail(scope.boundConflict)
            : unknownHeadroomDetail(scope),
          remedy: NONE,
        });
      } else {
        measured = true;
        blocks.quota.push(quotaRow(provider, scope));
        const exhaustion = exhaustionRow(provider, scope);
        if (exhaustion) blocks.exhaustion.push(exhaustion);
        const blocked = blockedSignals(scope);
        if (blocked) {
          scopeAttention.push({
            ...providerColumns(provider),
            scope: scope.scope,
            kind: "unmeasurable",
            detail: blocked,
            remedy: NONE,
          });
        }
      }
    }

    blocks.attention.push(
      ...providerAttention(provider, measured, scopeAttention.length),
    );
    blocks.attention.push(...shareRows(provider));
    blocks.attention.push(...jobRows(provider));
    blocks.attention.push(...scopeAttention);
  }
  return blocks;
}

function quotaRow(
  provider: ProviderQuota,
  scope: EffectiveAvailability,
): QuotaRow {
  return {
    ...providerColumns(provider),
    scope: scope.scope,
    effectivePercentRemaining: scope.effectivePercentRemaining as number,
    // `unknown`, never `0`: `0` is exact utilization, a different claim.
    [SELECTION_SCALAR_KEY]: scope.selection?.[SELECTION_SCALAR_KEY] ?? UNKNOWN,
    runway: scope.runway?.status ?? UNKNOWN,
    confidence: scope.runway?.projectionConfidence ?? UNKNOWN,
    limitedBy: joinIds(scope.limitingWindowIds) ?? UNKNOWN,
    resetsAt: bindingReset(provider.windows, scope),
  };
}

function exhaustionRow(
  provider: ProviderQuota,
  scope: EffectiveAvailability,
): ExhaustionRow | undefined {
  const runway = scope.runway;
  if (
    runway?.status !== "exhausted_now" &&
    runway?.status !== "projected_exhaustion"
  ) {
    return undefined;
  }
  return {
    ...providerColumns(provider),
    scope: scope.scope,
    usableRunwaySeconds: runway.usableRunwaySeconds ?? UNKNOWN,
    projectedExhaustedAt: runway.projectedExhaustedAt ?? UNKNOWN,
    limitingWindowId: runway.limitingWindowId ?? UNKNOWN,
  };
}

/**
 * Provider-level facts. A provider with no `quota[]` row always ends up with at
 * least one row across this block and its scope rows, so it can never be
 * silently absent, and it always states its auth fact - positive included -
 * rather than only a degraded one.
 */
function providerAttention(
  provider: ProviderQuota,
  measured: boolean,
  scopeRows: number,
): AttentionRow[] {
  // Degraded sources are appended, never counted: they name the provider but
  // not why a scope is missing, so they must not suppress the `no_quota` row.
  return [
    ...providerStateRows(provider, measured, scopeRows),
    ...degradedSourceRows(provider),
  ];
}

function shareRows(provider: ProviderQuota): AttentionRow[] {
  return provider.windows
    .filter((window) => window.shareOf)
    .map((window) => ({
      ...providerColumns(provider),
      scope: "all",
      kind: "share",
      detail: shareDetail(window),
      remedy: NONE,
    }));
}

function jobRows(provider: ProviderQuota): AttentionRow[] {
  const jobs = provider.jobs;
  if (!jobs) return [];
  return [
    {
      ...providerColumns(provider),
      scope: "all",
      kind: "jobs",
      detail: `sampled ${jobs.sampled}${DETAIL_SEPARATOR}completed ${jobs.completed}${DETAIL_SEPARATOR}failed ${jobs.failed}${DETAIL_SEPARATOR}other ${jobs.other}`,
      remedy: NONE,
    },
  ];
}

function shareDetail(window: QuotaWindow): string {
  const relationship = `${window.id} of ${window.shareOf}`;
  return window.percentUsed === undefined
    ? relationship
    : `${relationship}${DETAIL_SEPARATOR}${window.percentUsed}`;
}

/**
 * A working sibling answered for this provider, so the rows above are healthy
 * and this is the only place the superseded breakage is still stated.
 */
function degradedSourceRows(provider: ProviderQuota): AttentionRow[] {
  return (provider.state.degradedSources ?? []).map((degraded) => ({
    ...providerColumns(provider),
    scope: "all",
    kind: "degraded_source",
    detail: degraded.error
      ? `${degraded.source}${DETAIL_SEPARATOR}${degraded.error}`
      : degraded.source,
    remedy: NONE,
  }));
}

function providerStateRows(
  provider: ProviderQuota,
  measured: boolean,
  scopeRows: number,
): AttentionRow[] {
  const rows: AttentionRow[] = [];
  const primary = primaryProviderRow(provider);
  if (primary) rows.push(primary);
  if (provider.state.reused) {
    rows.push({
      ...providerColumns(provider),
      scope: "all",
      kind: "reused",
      detail: `last refreshed ${provider.state.refreshedAt ?? UNKNOWN}`,
      remedy: NONE,
    });
  }
  const unresolved = joinIds(provider.quotaSemantics?.unresolvedWindowIds);
  if (unresolved) {
    rows.push({
      ...providerColumns(provider),
      scope: "all",
      kind: "unresolved_windows",
      detail: unresolved,
      remedy: NONE,
    });
  }
  const untrusted = joinIds(provider.state.untrustedWindowIds);
  if (untrusted) {
    rows.push({
      ...providerColumns(provider),
      scope: "all",
      kind: "untrusted_windows",
      detail: untrusted,
      remedy: NONE,
    });
  }
  if (measured) return rows;

  const authStatus = provider.state.authStatus;
  const suffix = authStatus ? ` (auth ${authStatus})` : "";
  if (primary) {
    primary.detail += suffix;
    return rows;
  }
  const credits = creditBalance(provider);
  if (credits) {
    rows.unshift({
      ...providerColumns(provider),
      scope: "all",
      kind: "credits",
      detail: `${credits}${suffix}`,
      remedy: provider.state.remedyCommand ?? NONE,
    });
    return rows;
  }
  // No status row to carry the auth fact. Emit one when there is an auth
  // status to state, or when nothing else would name this provider at all.
  if (suffix === "" && rows.length + scopeRows > 0) return rows;
  rows.unshift({
    ...providerColumns(provider),
    scope: "all",
    kind: "no_quota",
    detail: `${provider.state.error ?? "no measurable scope"}${suffix}`,
    remedy: provider.state.remedyCommand ?? NONE,
  });
  return rows;
}

/**
 * A provider that reports a raw credit balance but no measurable scope has a
 * real number to state. Naming it keeps the default report from contradicting
 * the same run's `credits` with a bare `no_quota`, without inventing a
 * percentage or a routing bound from a balance that has no cap.
 */
function creditBalance(provider: ProviderQuota): string | undefined {
  const credits = provider.credits;
  if (!credits) return undefined;
  if (credits.unlimited) return "credits unlimited";
  if (credits.remaining === undefined) return undefined;
  return `remaining ${credits.remaining} ${credits.unit ?? "credits"}`;
}

function primaryProviderRow(provider: ProviderQuota): AttentionRow | undefined {
  const state = provider.state;
  if (!state.stale && state.status === "fresh") return undefined;
  const kind = state.stale ? "stale" : state.status;
  const staleDetail = [
    `last refreshed ${state.refreshedAt ?? UNKNOWN}`,
    state.error
      ? `${isUsageFetchFailure(provider) ? "fetch failed " : ""}${state.error}`
      : undefined,
  ]
    .filter((part): part is string => Boolean(part))
    .join(DETAIL_SEPARATOR);
  const baseDetail = state.stale ? staleDetail : (state.error ?? kind);
  const detail = state.reason
    ? `${baseDetail}${DETAIL_SEPARATOR}reason ${state.reason}`
    : baseDetail;
  return {
    ...providerColumns(provider),
    scope: "all",
    kind,
    detail: state.retryAfter
      ? `${detail} retry after ${state.retryAfter}`
      : detail,
    remedy: state.remedyCommand ?? NONE,
  };
}

/**
 * State both sides of a bound conflict, so the reason the scope has no number
 * is the contradiction itself rather than a bare list of blocking windows.
 */
function boundConflictDetail(conflict: BoundConflict): string {
  return [
    `${joinIds(conflict.exhaustedWindowIds) ?? UNKNOWN} reads 0`,
    `${joinIds(conflict.liveWindowIds) ?? UNKNOWN} still report allowance`,
  ].join(DETAIL_SEPARATOR);
}

/** Which windows suppress the scope's headroom, so absence is explained. */
function headroomBlockers(scope: EffectiveAvailability): string {
  return joinIds(unmeasurableIds(scope)) ?? joinIds(scope.boundedBy) ?? UNKNOWN;
}

function unknownHeadroomDetail(scope: EffectiveAvailability): string {
  const blockers = headroomBlockers(scope);
  const runway = scope.runway;
  if (
    runway?.status !== "exhausted_now" &&
    runway?.status !== "projected_exhaustion"
  ) {
    return blockers;
  }
  return `${blockers}${DETAIL_SEPARATOR}${runway.status} limited by ${runway.limitingWindowId ?? UNKNOWN}`;
}

/** Which windows block a derived signal on a scope that does report headroom. */
function blockedSignals(scope: EffectiveAvailability): string | undefined {
  const runwayIds = scope.runway?.unmeasurableWindowIds ?? [];
  const selectionIds = scope.selection?.unmeasurableWindowIds ?? [];
  if (runwayIds.length === 0 && selectionIds.length === 0) return undefined;
  if (runwayIds.length > 0 && sameIds(runwayIds, selectionIds)) {
    return `${joinIds(runwayIds)} blocks runway + ${SELECTION_SCALAR_KEY}`;
  }
  const segments: string[] = [];
  if (runwayIds.length > 0)
    segments.push(`${joinIds(runwayIds)} blocks runway`);
  if (selectionIds.length > 0) {
    segments.push(`${joinIds(selectionIds)} blocks ${SELECTION_SCALAR_KEY}`);
  }
  return segments.join(DETAIL_SEPARATOR);
}

function unmeasurableIds(scope: EffectiveAvailability): string[] {
  return [
    ...new Set([
      ...(scope.runway?.unmeasurableWindowIds ?? []),
      ...(scope.selection?.unmeasurableWindowIds ?? []),
    ]),
  ];
}

function sameIds(left: string[], right: string[]): boolean {
  return (
    left.length === right.length &&
    left.every((id, index) => id === right[index])
  );
}

/** The binding window's own reset: the one fact that made `windows[]` load-bearing. */
function bindingReset(
  windows: QuotaWindow[],
  scope: EffectiveAvailability,
): string {
  for (const id of scope.limitingWindowIds ?? []) {
    const window = windows.find((candidate) => candidate.id === id);
    const reset = window?.resetsAt ?? window?.resetText;
    if (reset) return reset;
  }
  return UNKNOWN;
}

function joinIds(ids: string[] | undefined): string | undefined {
  return ids && ids.length > 0 ? ids.join(ID_SEPARATOR) : undefined;
}

/** `--full` audit tier: every derivation input the lean blocks summarize. */
function auditBlocks(response: QuotaResponse): string[] {
  const providers = response.providers.map((provider) => ({
    ...providerColumns(provider),
    plan: provider.plan ?? UNKNOWN,
    source: provider.source ?? UNKNOWN,
    status: provider.state.status,
    authStatus: provider.state.authStatus ?? UNKNOWN,
    relationships: provider.quotaSemantics?.status ?? UNKNOWN,
    refreshedAt: provider.state.refreshedAt ?? NONE,
  }));
  const windows = response.providers.flatMap((provider) =>
    provider.windows.map((window) => ({
      ...providerColumns(provider),
      id: window.id,
      label: window.label,
      percentRemaining: window.percentRemaining ?? UNKNOWN,
      resetsAt: window.resetsAt ?? window.resetText ?? UNKNOWN,
      pace: window.pace?.status ?? UNKNOWN,
      reserve: window.pace?.reservePercentPoints ?? UNKNOWN,
      burnMultiple: window.pace?.burnMultiple ?? UNKNOWN,
      timeRemainingPercent: window.pace?.timeRemainingPercent ?? UNKNOWN,
      elapsedPercent: window.pace?.elapsedPercent ?? UNKNOWN,
      cycleSeconds: window.pace?.cycleSeconds ?? UNKNOWN,
      projectedExhaustedAt: window.pace?.projectedExhaustedAt ?? UNKNOWN,
      confidence: window.pace?.projectionConfidence ?? UNKNOWN,
    })),
  );
  const scopeAudit = response.providers.flatMap((provider) =>
    (provider.quotaSemantics?.effectiveAvailability ?? []).map((scope) => ({
      ...providerColumns(provider),
      scope: scope.scope,
      boundedBy: joinIds(scope.boundedBy) ?? NONE,
      relationships: provider.quotaSemantics?.status ?? UNKNOWN,
      pace: scope.pace?.status ?? UNKNOWN,
      aheadWindowIds: joinIds(scope.pace?.aheadWindowIds) ?? NONE,
      behindWindowIds: joinIds(scope.pace?.behindWindowIds) ?? NONE,
      onPaceWindowIds: joinIds(scope.pace?.onPaceWindowIds) ?? NONE,
      unknownWindowIds: joinIds(scope.pace?.unknownWindowIds) ?? NONE,
      worstReserve: scope.pace?.worstReservePercentPoints ?? UNKNOWN,
      worstReserveWindowId: scope.pace?.worstReserveWindowId ?? UNKNOWN,
    })),
  );
  const locators = response.providers.some(
    (provider) => provider.accountLocator,
  );
  const accounts = response.providers.map((provider) => ({
    ...providerColumns(provider),
    email: provider.account?.email ?? "hidden",
    organization: provider.account?.organization ?? NONE,
    accountId: provider.account?.accountId ?? NONE,
    identityStatus: provider.account?.identityStatus ?? UNKNOWN,
    ...(locators
      ? {
          locatorKind: provider.accountLocator?.kind ?? NONE,
          locatorPath: provider.accountLocator
            ? collapseHome(provider.accountLocator.path)
            : NONE,
          keychainService: provider.accountLocator?.keychainService ?? NONE,
          delegateEligible:
            provider.accountLocator?.delegateEligible ?? UNKNOWN,
        }
      : {}),
  }));
  const attempts = response.providers.flatMap((provider) =>
    (provider.attempts ?? []).map((attempt) => attemptRow(provider, attempt)),
  );
  return [
    encode({ providers }),
    encode({ windows }),
    encode({ scopeAudit }),
    encode({ accounts }),
    encode({ attempts }),
  ];
}

export function renderAuthToon(
  reports: AuthProviderReport[],
  binPath: string,
): string {
  const sources = reports.flatMap((report) =>
    report.sources.map((source) => ({
      provider: report.provider,
      ...accountColumns(report),
      source: source.source,
      path: source.path ? collapseHome(source.path) : "none",
      status: source.status,
      error: source.error ?? "none",
    })),
  );
  return [
    encode({
      bin: collapseHome(binPath),
      description:
        "Inspect local quota auth sources without printing secret values",
    }),
    encode({ auth: sources }),
    renderHelp([
      "Run `model-runway --allow-keychain-prompt auth` to permit native secure-store access",
    ]),
  ].join("\n");
}

/**
 * One TOON row for a capability-rated model, shared by `models` (with the
 * `capability` column) and `select` (without it).
 */
function capabilityModelRow(
  model: CapabilityModelRecord,
  hasCost: boolean,
  hasPrice: boolean,
  withCapability: boolean,
) {
  return {
    provider: model.provider,
    ...accountColumns(model),
    id: model.id,
    label: model.label,
    ...(withCapability ? { capability: model.capability } : {}),
    tier: formatTier(model.tier, model.provisional),
    ...(model.supersededBy !== undefined
      ? { supersededBy: model.supersededBy }
      : {}),
    score: model.score ?? model.overallScore ?? UNKNOWN,
    ...(hasPrice
      ? {
          price:
            model.blendedPrice !== undefined
              ? `$${model.blendedPrice}`
              : UNKNOWN,
        }
      : {}),
    ...(hasCost ? { averageTaskCost: model.averageTaskCost ?? UNKNOWN } : {}),
    band: model.band,
    quotaScopes: model.quotaScopes.join(ID_SEPARATOR) || UNKNOWN,
    status: model.state.status,
    stale: model.state.stale,
    effectivePercentRemaining:
      model.effective?.effectivePercentRemaining ?? UNKNOWN,
    runway: model.effective?.runway?.status ?? UNKNOWN,
    usableRunwaySeconds:
      model.effective?.runway?.usableRunwaySeconds ?? UNKNOWN,
  };
}

/**
 * The `--full` evidence rows for benchmarked models. On an expanded
 * (schemaVersion 2) response each row carries its lane's account locator.
 */
function capabilityEvidenceRows(
  models: readonly CapabilityModelRecord[],
  providers: readonly ProviderQuota[] | undefined,
  expanded: boolean,
) {
  const locatorByLane = new Map<string, string>();
  for (const provider of providers ?? []) {
    if (!provider.accountLocator) continue;
    locatorByLane.set(
      `${provider.provider}\0${provider.accountKey ?? ""}`,
      `${provider.accountLocator.kind}:${collapseHome(provider.accountLocator.path)}`,
    );
  }
  return models.map((model) => ({
    provider: model.provider,
    ...accountColumns(model),
    id: model.id,
    boundedBy: model.effective?.boundedBy.join(ID_SEPARATOR) || UNKNOWN,
    limitingWindowIds:
      model.effective?.limitingWindowIds?.join(ID_SEPARATOR) ?? UNKNOWN,
    projectedExhaustedAt:
      model.effective?.runway?.projectedExhaustedAt ?? UNKNOWN,
    [SELECTION_SCALAR_KEY]:
      model.effective?.selection?.[SELECTION_SCALAR_KEY] ?? UNKNOWN,
    authStatus: model.state.authStatus ?? UNKNOWN,
    reason: model.state.reason ?? NONE,
    remedyCommand: model.state.remedyCommand ?? NONE,
    ...(expanded
      ? {
          accountLocator:
            locatorByLane.get(`${model.provider}\0${model.accountKey ?? ""}`) ??
            NONE,
        }
      : {}),
  }));
}

export function renderCapabilityModelsToon(
  response: CapabilityModelsResponse,
  binPath: string,
  full: boolean,
): string {
  const hasCost = response.models.some(
    (model) => model.averageTaskCost !== undefined,
  );
  const hasPrice = response.models.some(
    (model) => model.blendedPrice !== undefined,
  );
  const hasMeasuredEffort = response.models.some(
    (model) => model.effort !== undefined,
  );
  const models = response.models.map((model) => ({
    ...capabilityModelRow(model, hasCost, hasPrice, true),
    ...(hasMeasuredEffort ? { effort: model.effort ?? UNKNOWN } : {}),
  }));
  const blocks = [
    encode({
      bin: collapseHome(binPath),
      description:
        "Join capabilities.md model ratings with local provider quota evidence",
      generatedAt: response.generatedAt,
      capabilitiesTaxonomy: response.capabilities.taxonomy,
      capabilitiesUpdated: response.capabilities.updated,
      ...(response.capabilities.stale ? { capabilitiesStale: true } : {}),
      capability: response.capability,
      ...(response.minTier ? { minTier: response.minTier } : {}),
    }),
    encode({ models }),
  ];
  if (response.sort) blocks.push(encode({ sort: response.sort }));
  if (response.overlays?.length) {
    blocks.push(encode({ overlays: response.overlays }));
  }
  if (response.unmatchedWindowIds?.length) {
    blocks.push(encode({ unmatchedWindowIds: response.unmatchedWindowIds }));
  }
  if (response.unmatchedOverlays?.length) {
    blocks.push(
      encode({
        unmatchedOverlays: response.unmatchedOverlays.map((entry) => ({
          slug: entry.slug,
          effort: entry.effort,
          ...(entry.reason !== undefined ? { reason: entry.reason } : {}),
        })),
      }),
    );
  }
  if (full) {
    const evidence = capabilityEvidenceRows(
      response.models,
      response.providers,
      response.schemaVersion === 2,
    );
    blocks.push(encode({ evidence }));
  }
  blocks.push(
    renderHelp([
      response.schemaVersion === 2
        ? "Default model order is deterministic and non-preferential (provider, accountKey, then id)"
        : "Default model order is deterministic and non-preferential (provider, then id)",
      `Run \`model-runway models --capability ${response.capability} --sort tier\`, \`--sort score\`, or \`--sort runway\` for explicit ordering`,
      `Run \`model-runway models --capability ${response.capability} --json\` for structured capability and quota evidence`,
    ]),
  );
  return blocks.join("\n");
}

export function renderBenchmarkImportToon(
  response: BenchmarkImportResult,
  binPath: string,
): string {
  const models = response.models.map((model) => ({
    slug: model.slug,
    effort: model.effort,
    tier: model.tier,
    score: model.score,
    ...(model.taskCostUsd !== undefined
      ? { taskCostUsd: model.taskCostUsd }
      : {}),
    distinctTasks: model.distinctTasks,
    provisional: model.provisional,
  }));
  const blocks = [
    encode({
      bin: collapseHome(binPath),
      description: "Imported local benchmark results into an overlay",
      file: response.file,
      axis: response.axis,
      name: response.name,
      source: response.source,
      updated: response.updated,
    }),
    encode({ models }),
  ];
  if (response.note !== undefined) {
    blocks.push(encode({ note: response.note }));
  }
  blocks.push(
    renderHelp([
      `Overlay axis: ${response.axis}. Run \`model-runway models --capability ${response.axis}\` to inspect measured rows.`,
      response.note !== undefined
        ? response.note
        : "Loaded automatically from the overlay directory by models and select (unless --no-overlays is passed).",
    ]),
  );
  return blocks.join("\n");
}

export function renderSelectToon(
  response: SelectResponse,
  binPath: string,
  full: boolean,
): string {
  const allRows: CapabilityModelRecord[] = [
    ...(response.selected ? [response.selected] : []),
    ...response.pool,
    ...response.fallbacks,
  ];
  const hasCost = allRows.some((model) => model.averageTaskCost !== undefined);
  const hasPrice = allRows.some((model) => model.blendedPrice !== undefined);
  const hasCostTier = allRows.some((model) => model.costTier !== undefined);
  const hasEffort = allRows.some((model) => model.effort !== undefined);
  const selectRow = (model: CapabilityModelRecord) => ({
    ...capabilityModelRow(model, hasCost, hasPrice, false),
    ...(hasCostTier ? { costTier: model.costTier ?? UNKNOWN } : {}),
    // A model whose efforts are unknown is launched at the target effort.
    ...(hasEffort
      ? {
          effort:
            model.effort === undefined
              ? response.query.targetEffort
              : (model.effort ?? NONE),
        }
      : {}),
  });

  const blocks = [
    encode({
      bin: collapseHome(binPath),
      description:
        "Select a ready model by capability, tier, quota headroom, and cost",
      generatedAt: response.generatedAt,
      capabilitiesTaxonomy: response.capabilities.taxonomy,
      capabilitiesUpdated: response.capabilities.updated,
      ...(response.capabilities.stale ? { capabilitiesStale: true } : {}),
      capability: response.query.capability,
      minTier: response.query.minTier,
      reason: response.reason,
      band: response.band ?? NONE,
      targetEffort: response.query.targetEffort,
      effortPolicy: response.query.effortPolicy,
      ...(response.downgraded ? { downgraded: true } : {}),
      ...(response.query.seed !== undefined
        ? { seed: response.query.seed }
        : {}),
    }),
    encode({
      selected: response.selected ? selectRow(response.selected) : null,
    }),
    encode({ pool: response.pool.map(selectRow) }),
    encode({ fallbacks: response.fallbacks.map(selectRow) }),
  ];
  if (response.overlays?.length) {
    blocks.push(encode({ overlays: response.overlays }));
  }
  if (response.reservation) {
    const reservation = response.reservation;
    blocks.push(
      encode({
        reservation: {
          id: reservation.id,
          ...(reservation.dispatchId
            ? { dispatchId: reservation.dispatchId }
            : {}),
          points: reservation.points,
          windows:
            reservation.windows.map(({ id }) => id).join(ID_SEPARATOR) || NONE,
          expiresAt: reservation.expiresAt,
        },
      }),
    );
  }
  if (response.held && response.held.length > 0) {
    blocks.push(
      encode({
        held: response.held.map((row) => ({
          provider: row.provider,
          ...(row.accountKey !== undefined
            ? { accountKey: row.accountKey }
            : {}),
          windowId: row.windowId,
          heldPercentPoints: row.heldPercentPoints,
          reservations: row.reservationIds.length,
        })),
      }),
    );
  }
  if (response.excluded) {
    const withAccount = response.excluded.some(
      (row) => row.accountKey !== undefined,
    );
    const withEffort = response.excluded.some(
      (row) => row.effort !== undefined && row.effort !== null,
    );
    blocks.push(
      encode({
        excluded: response.excluded.map((row) => ({
          provider: row.provider,
          ...(withAccount ? { accountKey: row.accountKey ?? NONE } : {}),
          id: row.id,
          ...(withEffort ? { effort: row.effort ?? UNKNOWN } : {}),
          cause: row.cause,
          ...(row.reason !== undefined ? { reason: row.reason } : {}),
        })),
      }),
    );
  }

  if (response.orcaModels) {
    const report = response.orcaModels;
    blocks.push(
      encode({
        orcaAgents: report.agents.map((agent) => ({
          agent: agent.agent,
          listed: agent.listed ?? UNKNOWN,
          ...(agent.error !== undefined ? { error: agent.error } : {}),
        })),
        orcaSkipped: report.skipped.map((row) => ({
          provider: row.provider,
          id: row.id,
          reason: row.reason,
        })),
        orcaNotes: report.notes,
      }),
    );
  }

  if (full) {
    const seen = new Set<string>();
    const uniqueModels: CapabilityModelRecord[] = [];
    for (const model of allRows) {
      const key = `${model.provider}\0${model.accountKey ?? ""}\0${model.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      uniqueModels.push(model);
    }
    const evidence = capabilityEvidenceRows(
      uniqueModels,
      response.providers,
      response.schemaVersion === 2,
    );
    blocks.push(encode({ evidence }));
    if (response.providers && response.providers.length > 0) {
      const providers = response.providers.map((provider) => ({
        ...providerColumns(provider),
        status: provider.state.status,
        stale: provider.state.stale,
        authStatus: provider.state.authStatus ?? UNKNOWN,
        error: provider.state.error ?? NONE,
        reason: provider.state.reason ?? NONE,
      }));
      blocks.push(encode({ providers }));
    }
  }

  blocks.push(
    renderHelp([
      ...(response.selected === null
        ? [
            `No eligible model cleared ${response.query.capability} tier ${response.query.minTier}; see \`excluded\` for each candidate's cause`,
            ...selectRemedyHints(response),
          ]
        : [
            `Run \`model-runway select --capability ${response.query.capability} --tier ${response.query.minTier} --seed <n>\` for reproducible draws`,
          ]),
      `Run \`model-runway select --capability ${response.query.capability} --tier ${response.query.minTier} --json\` for structured selection output`,
    ]),
  );
  return blocks.join("\n");
}

/**
 * Remedies for an empty pick: one per reported cause that has a remedy, and
 * never a flag the caller already passed. `exhausted`, `below_reserve`, and
 * provider states other than `auth_required` and `stale` have none.
 */
function selectRemedyHints(response: SelectResponse): string[] {
  const causes = new Set((response.excluded ?? []).map((row) => row.cause));
  const hints: string[] = [];
  if (causes.has("auth_required")) {
    hints.push(
      "Run `model-runway auth` to see where each auth_required lane's credential is read, then sign in with that vendor's own CLI",
    );
  }
  if (causes.has("rejected")) {
    hints.push(
      "Run `model-runway rejections` to see each refusal; `model-runway reject --clear --provider <p> --model <id>` offers a model again",
    );
  }
  if (causes.has("not_offered")) {
    hints.push(
      "A not_offered model is missing from its agent CLI's cached model list; add a model override in config.json, or pass --no-discovery",
    );
  }
  if (causes.has("not_listed")) {
    hints.push(
      "A not_listed model is not listed by the Orca agent that would launch it; add an `orcaModels` mapping in config.json, or set `orcaModels.enabled` to false",
    );
  }
  if (causes.has("stale") && !response.query.allowStale) {
    hints.push("Pass --allow-stale to admit lanes with stale quota");
  }
  if (causes.has("below_tier") && !response.query.allowDowngrade) {
    hints.push(
      `Pass --allow-downgrade to accept the best healthy model below tier ${response.query.minTier}`,
    );
  }
  if (causes.has("below_runway")) {
    hints.push(
      `Pass a lower --min-runway (now ${response.query.minRunwaySeconds}s) to admit lanes with less usable runway`,
    );
  }
  return hints;
}

export function redactedResponse(
  response: QuotaResponse,
  full: boolean,
): QuotaResponse {
  if (full) return response;
  return {
    ...response,
    providers: response.providers.map((provider) => ({
      ...provider,
      account: undefined,
      accountLocator: undefined,
      attempts: undefined,
    })),
  };
}

/**
 * The `--json` payload: redaction plus derivation-input demotion. Structure and
 * field names are untouched - a demoted field is simply absent until `--full`.
 * Eligibility and uncertainty fields are never demoted, so an unknown can never
 * read as healthy.
 */
export function quotaJsonReport(
  response: QuotaResponse,
  full: boolean,
  laneAbsent: readonly boolean[] = [],
): QuotaResponse {
  const redacted = redactedResponse(markNotSetUp(response, laneAbsent), full);
  if (full) return redacted;
  return {
    ...redacted,
    providers: redacted.providers.map((provider) => ({
      ...provider,
      label: undefined,
      source: undefined,
      windows: provider.windows.map(demotedWindow),
      ...(provider.quotaSemantics
        ? { quotaSemantics: demotedSemantics(provider.quotaSemantics) }
        : {}),
      state: {
        ...provider.state,
        // A reused reading's age is load-bearing, so its fetch time stays.
        refreshedAt: provider.state.reused
          ? provider.state.refreshedAt
          : undefined,
        sourcesTried: undefined,
      },
    })),
  };
}

/**
 * Sparse `notSetUp: true` on lanes the caller already classified absent.
 * The flags are computed before redaction strips `attempts`. An empty list
 * leaves the model untouched, so a caller that has not classified adds nothing.
 */
function markNotSetUp(
  response: QuotaResponse,
  laneAbsent: readonly boolean[],
): QuotaResponse {
  if (!laneAbsent.some(Boolean)) return response;
  return {
    ...response,
    providers: response.providers.map((provider, index) =>
      laneAbsent[index] ? { ...provider, notSetUp: true } : provider,
    ),
  };
}

function demotedWindow(window: QuotaWindow): QuotaWindow {
  return {
    ...window,
    percentUsed: window.shareOf === undefined ? undefined : window.percentUsed,
    startsAt: undefined,
    windowSeconds: undefined,
    ...(window.pace
      ? {
          pace: {
            // Kept: `reason` is uncertainty, reserve and burn are tie-break
            // evidence. Dropped: the inputs those two are derived from.
            status: window.pace.status,
            ...(window.pace.reason ? { reason: window.pace.reason } : {}),
            reservePercentPoints: window.pace.reservePercentPoints,
            burnMultiple: window.pace.burnMultiple,
          },
        }
      : {}),
  };
}

function demotedSemantics(semantics: QuotaSemantics): QuotaSemantics {
  return {
    ...semantics,
    description: undefined,
    effectiveAvailability: semantics.effectiveAvailability.map(
      (availability) => ({
        ...availability,
        ...(availability.pace
          ? {
              pace: {
                ...availability.pace,
                behindWindowIds: undefined,
                onPaceWindowIds: undefined,
              },
            }
          : {}),
      }),
    ),
  };
}

function attemptRow(provider: ProviderQuota, attempt: SourceAttempt) {
  return {
    ...providerColumns(provider),
    source: attempt.source,
    status: attempt.status,
    error: attempt.error ?? "none",
  };
}

function providerColumns(provider: ProviderQuota) {
  return {
    provider: provider.provider,
    ...accountColumns(provider),
  };
}
