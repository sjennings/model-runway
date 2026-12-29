import { CliError } from "./errors.js";
import { annotateQuotaAdvice } from "./advice.js";
import {
  parseFlags,
  parseModelsFlags,
  parseSelectFlags,
  parseListFlags,
  parseImportBenchmarkFlags,
  parseRejectFlags,
  parseReleaseFlags,
  readMaxAgeEnv,
  parseThemeValue,
  type QuotaFlags,
} from "./args.js";
import { importBenchmark } from "./benchmark-import.js";
import {
  availableCapabilityAxes,
  capabilityProvidersFor,
  loadCapabilities,
  resolveProviderCapabilityModels,
  type ResolvedCapabilityModel,
} from "./capabilities.js";
import {
  accountScope,
  createCapabilityModelsResponse,
} from "./capability-models.js";
import { loadModelRunwayConfig, type ModelRunwayConfig } from "./config.js";
import type { Effort } from "./effort.js";
import {
  isEffortSupported,
  loadOverlays,
  mergeOverlaysIntoCatalog,
  resolveOverlayCapabilityAxis,
  type LoadedOverlays,
} from "./overlays.js";
import {
  fetchLockPathFor,
  isSnapshotFile,
  readReusableProviders,
  readSnapshotProviders,
  stampReadingInputs,
  writeCachedProviders,
} from "./cache.js";
import { takeFetchTurn } from "./lib/fetch-lock.js";
import { withInputTrace } from "./lib/input-trace.js";
import { withQuotaSemantics } from "./interpretation.js";
import { providerPresence } from "./lib/source-attempts.js";
import {
  readTuiAccountLabels,
  readTuiShowPreference,
} from "./lib/user-config.js";
import { resolveSystemTuiTheme } from "./lib/system-theme.js";
import { nowIso } from "./lib/time.js";
import {
  coalesceVerifiedSubscriptions,
  fetchAccountQuotas,
  inspectAccountAuth,
} from "./providers/accounts.js";
import { failedProvider } from "./providers/common.js";
import { PROVIDERS } from "./providers/index.js";
import {
  getActiveProviderManifests,
  type ProviderManifest,
} from "./providers/manifest.js";
import {
  quotaJsonReport,
  redactedResponse,
  renderAuthToon,
  renderBenchmarkImportToon,
  renderCapabilityModelsToon,
  renderQuotaToon,
  renderSelectToon,
} from "./render.js";
import { selectModel } from "./select.js";
import { discoverModels } from "./discovery.js";
import { checkOrcaLaunchable, orcaModelsReport } from "./orca-models.js";
import {
  activeRejections,
  clearRejections,
  findRejection,
  recordRejection,
} from "./rejections.js";
import {
  listReservations,
  mergeBuffers,
  readReservations,
  releaseReservations,
  reservationPoints,
  reservationWindows,
  withReservations,
  type HeldWindow,
  type NewReservation,
} from "./reservations.js";
import { readFileSync } from "node:fs";
import { formatInterval, runLiveTui, type LiveTuiIo } from "./tui-live.js";
import {
  detectTuiColorDepth,
  renderQuotaTui,
  renderTuiHintLine,
  type TuiColorDepth,
  type TuiTheme,
} from "./tui.js";
import { scrollHint } from "./tui-viewport.js";
import type {
  AuthProviderReport,
  CapabilitiesCatalog,
  ProviderId,
  ProviderOptions,
  ProviderQuota,
  QuotaResponse,
  SelectResponse,
} from "./types.js";

export type QuotaContext = {
  binPath: string;
};

const DEFAULT_REFRESH_SECONDS = 300;

export async function quotaCommand(
  args: string[],
  context: QuotaContext | undefined,
): Promise<string> {
  const binPath = context?.binPath ?? "model-runway";
  const flags = parseFlags(args);
  validateProfileOnly(flags);
  validateClaudeInference(flags);
  const options: ProviderOptions = {
    allowKeychainPrompt: flags.profileOnly ? false : flags.allowKeychainPrompt,
    refreshCredentials: flags.profileOnly ? false : !flags.noCredentialRefresh,
    ...(flags.allowClaudeInference ? { allowClaudeInference: true } : {}),
    ...(flags.profileOnly ? { credentialMode: "profile-only" as const } : {}),
  };

  const maxAgeSeconds = flags.profileOnly ? 0 : readMaxAge(flags);

  if (flags.tui) return quotaTuiReport(flags, options, maxAgeSeconds);

  const response = await loadQuota(
    flags.providers,
    options,
    false,
    maxAgeSeconds,
  );
  // Presence reads source attempts, which redaction removes, so both the JSON
  // marker and the TOON omission are classified on the complete model first.
  // The same rule as the human report: an explicit --provider never folds,
  // and --full adds the omitted rows back instead of counting them.
  const laneAbsent = response.providers.map(
    (provider) =>
      providerPresence(provider, PROVIDERS[provider.provider]) === "absent",
  );
  if (flags.json) {
    return JSON.stringify(
      quotaJsonReport(response, flags.full, laneAbsent),
      null,
      2,
    );
  }
  return renderQuotaToon(
    redactedResponse(response, flags.full),
    binPath,
    flags.full,
    flags.full || flags.explicitProviders
      ? []
      : omittedAbsentProviderIds(response.providers, laneAbsent),
  );
}

/**
 * Provider ids whose every lane is absent, in first-seen order. One live or
 * uncertain lane keeps the provider's rows; schema 6 folds a provider only
 * when all of its lanes are absent.
 */
function omittedAbsentProviderIds(
  providers: ProviderQuota[],
  laneAbsent: readonly boolean[],
): ProviderId[] {
  const everyLaneAbsent = new Map<ProviderId, boolean>();
  providers.forEach((provider, index) => {
    const absent = laneAbsent[index] === true;
    everyLaneAbsent.set(
      provider.provider,
      (everyLaneAbsent.get(provider.provider) ?? true) && absent,
    );
  });
  return [...everyLaneAbsent.entries()]
    .filter(([, absent]) => absent)
    .map(([id]) => id);
}

/**
 * Render the human report. On an interactive terminal it stays live until the
 * operator quits and then echoes the final frame onto the normal screen;
 * everywhere else (pipes, CI, `--once`) it renders a single frame.
 */
async function quotaTuiReport(
  flags: QuotaFlags,
  options: ProviderOptions,
  maxAgeSeconds: number,
): Promise<string> {
  // Human display preferences, so they are read only on this path: TOON and
  // JSON never see them.
  const show = readTuiShowPreference();
  const accountLabel = readTuiAccountLabels();
  // Precedence: --theme, then MODEL_RUNWAY_THEME, then dark.
  // A blank variable selects nothing, matching the project's env conventions.
  // Validated once here so a variable edited mid-session can never throw inside
  // the live loop.
  const envTheme = process.env.MODEL_RUNWAY_THEME?.trim();
  const themeSetting =
    flags.theme ??
    (envTheme === undefined || envTheme === ""
      ? "dark"
      : parseThemeValue(envTheme, "MODEL_RUNWAY_THEME"));
  let theme: TuiTheme = "dark";
  const resolveTheme = async (): Promise<void> => {
    theme =
      themeSetting === "system" ? await resolveSystemTuiTheme() : themeSetting;
  };
  const terminal = (): {
    columns?: number;
    colorDepth: TuiColorDepth;
    theme: TuiTheme;
  } => ({
    ...(process.stdout.columns === undefined
      ? {}
      : { columns: process.stdout.columns }),
    colorDepth: detectTuiColorDepth(process.env, process.stdout.isTTY === true),
    theme,
  });
  // A provider named with --provider is always drawn in full; otherwise the
  // providers that are not set up fold into one line until `a` or --all.
  let showNotSetUp = flags.all || flags.explicitProviders;
  let notSetUp = 0;
  const frame = (response: QuotaResponse): string => {
    // Presence reads the source attempts, which redaction removes, so it is
    // derived from the complete model before the renderer sees the report.
    const presence = response.providers.map((provider) =>
      providerPresence(provider, PROVIDERS[provider.provider]),
    );
    notSetUp = presence.filter((entry) => entry === "absent").length;
    // Redaction also removes the locator a lane label can be keyed by.
    const accountLabels = response.providers.map(accountLabel);
    return renderQuotaTui(redactedResponse(response, flags.full), {
      ...terminal(),
      full: flags.full,
      presence,
      showNotSetUp,
      show,
      accountLabels,
    });
  };

  if (flags.once || !isInteractiveTerminal()) {
    await resolveTheme();
    return frame(
      await loadQuota(flags.providers, options, false, maxAgeSeconds),
    );
  }

  const refreshSeconds = flags.refreshSeconds ?? DEFAULT_REFRESH_SECONDS;
  const refreshing = `refreshing every ${formatInterval(refreshSeconds)}`;
  const keyHints = (): string[] =>
    flags.explicitProviders || notSetUp === 0
      ? []
      : [`a ${showNotSetUp ? "hide" : "show"} not set up`];
  // A scheduled frame never reuses the loop's own previous frame, which is a
  // full interval old, unless --max-age explicitly allows it; a newer reading
  // from another process still answers.
  const tickMaxAgeSeconds =
    flags.maxAgeSeconds === undefined
      ? Math.min(maxAgeSeconds, refreshSeconds - 1)
      : maxAgeSeconds;
  const last = await runLiveTui<QuotaResponse>({
    // `r` is an operator asking for a new reading now, so it never reuses
    load: async (trigger) => {
      await resolveTheme();
      return loadQuota(
        flags.providers,
        options,
        true,
        trigger === "refresh"
          ? 0
          : trigger === "tick"
            ? tickMaxAgeSeconds
            : maxAgeSeconds,
      );
    },
    render: frame,
    status: (scroll) =>
      renderTuiHintLine(
        scrollHint(
          scroll,
          ["Press r to refresh", "q to quit", ...keyHints(), refreshing].join(
            " · ",
          ),
          keyHints(),
        ),
        terminal(),
      ),
    keys: flags.explicitProviders
      ? {}
      : {
          // Only while something is folded or expanded, so the state never
          // flips silently behind a hint that is not shown.
          a: () => {
            if (notSetUp > 0) showNotSetUp = !showNotSetUp;
          },
        },
    intervalMillis: refreshSeconds * 1000,
    io: processLiveTuiIo(),
  });
  return last === undefined ? "" : frame(last);
}

function isInteractiveTerminal(): boolean {
  return process.stdout.isTTY === true && process.stdin.isTTY === true;
}

function processLiveTuiIo(): LiveTuiIo {
  return {
    stdout: process.stdout,
    stdin: process.stdin,
    rows: () => process.stdout.rows,
    columns: () => process.stdout.columns,
    setTimer: (callback, milliseconds) => setTimeout(callback, milliseconds),
    clearTimer: (handle) => {
      clearTimeout(handle as ReturnType<typeof setTimeout>);
    },
    onResize: (listener) => {
      process.stdout.on("resize", listener);
      return () => {
        process.stdout.off("resize", listener);
      };
    },
    onSignal: (listener) => {
      const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
      for (const signal of signals) process.on(signal, listener);
      return () => {
        for (const signal of signals) process.off(signal, listener);
      };
    },
  };
}

/**
 * Fetch, apply the all-failed exit code, and refresh the cache unless the read
 * is profile-only, which never touches cached quota, or comes from a supplied
 * snapshot. A live report re-evaluates the exit code every cycle so quitting
 * reflects the last frame.
 */
async function loadQuota(
  providers: ProviderId[],
  options: ProviderOptions,
  live: boolean,
  maxAgeSeconds: number,
): Promise<QuotaResponse> {
  const response = await fetchQuota(providers, options, maxAgeSeconds);
  const allFailed = response.providers.every(isFailed);
  if (allFailed) process.exitCode = 1;
  else if (live) process.exitCode = undefined;
  return response;
}

/**
 * Load `capabilities.md`, user config, and manifest-resolved models for a
 * capability command (`models` and `select`), failing loudly when no mapped
 * model is rated on `capability` unless a loaded overlay rates `capability`.
 */
async function loadCapabilityContext(
  capabilitiesFlag: string | undefined,
  rawCapability: string,
  overlayFlags?: { overlays?: string[]; noOverlays?: boolean },
): Promise<{
  config: ModelRunwayConfig;
  catalog: CapabilitiesCatalog;
  manifests: readonly ProviderManifest[];
  resolvedModels: ResolvedCapabilityModel[];
  capability: string;
  allCapabilityProviders: ProviderId[];
  loadedOverlays: LoadedOverlays;
}> {
  const config = loadModelRunwayConfig();
  const baseCatalog = await loadCapabilities({
    ...(capabilitiesFlag !== undefined ? { source: capabilitiesFlag } : {}),
    ...(config.capabilities.source !== undefined
      ? { configSource: config.capabilities.source }
      : {}),
    ...(config.capabilities.ttlSeconds !== undefined
      ? { ttlSeconds: config.capabilities.ttlSeconds }
      : {}),
  });
  const loadedOverlays = loadOverlays({
    ...(config.capabilities.overlays !== undefined
      ? { configOverlays: config.capabilities.overlays }
      : {}),
    ...(overlayFlags?.overlays !== undefined
      ? { overlayFiles: overlayFlags.overlays }
      : {}),
    ...(overlayFlags?.noOverlays !== undefined
      ? { noOverlays: overlayFlags.noOverlays }
      : {}),
  });
  const catalog = mergeOverlaysIntoCatalog(baseCatalog, loadedOverlays);
  const capability = resolveOverlayCapabilityAxis(
    rawCapability,
    loadedOverlays.shortCodes,
  );
  const manifests = getActiveProviderManifests();
  const resolvedModels = resolveProviderCapabilityModels(
    catalog,
    manifests,
    config.capabilities,
  );
  const allCapabilityProviders = capabilityProvidersFor(
    resolvedModels,
    capability,
    manifests,
  );
  const overlayRatesAxis = loadedOverlays.entries.some((item) =>
    Object.hasOwn(item.ratings, capability),
  );
  if (allCapabilityProviders.length === 0 && !overlayRatesAxis) {
    const available = availableCapabilityAxes(catalog);
    for (const code of Object.keys(loadedOverlays.shortCodes).sort()) {
      if (!available.includes(code)) available.push(code);
    }
    const uncalibrated =
      catalog.uncalibratedAxes?.includes(capability) ?? false;
    const hints: string[] = [];
    if (uncalibrated) {
      hints.push(
        `"${capability}" is listed as currently uncalibrated in capabilities.md`,
      );
    }
    if (available.length > 0) {
      hints.push(`Available capabilities: ${available.join(", ")}`);
    } else {
      hints.push(
        `Check provider lab mappings in provider manifests or config.json`,
      );
    }
    throw new CliError(
      `Unknown or unmapped capability "${rawCapability}" in ${catalog.source}`,
      "VALIDATION_ERROR",
      hints,
    );
  }
  return {
    config,
    catalog,
    manifests,
    resolvedModels,
    capability,
    allCapabilityProviders,
    loadedOverlays,
  };
}

/** The requested providers that appear in `allowed`, in requested order. */
function intersectProviders(
  requested: readonly ProviderId[],
  allowed: readonly ProviderId[],
): ProviderId[] {
  const allowedSet = new Set(allowed);
  return requested.filter((provider) => allowedSet.has(provider));
}

/** The error for an explicit `--provider` with no mapped model for `capability`. */
function unmappedProviderError(
  capability: string,
  requested: readonly ProviderId[],
  allCapabilityProviders: readonly ProviderId[],
): CliError {
  return new CliError(
    `No mapped models for capability "${capability}" match --provider ${requested.join(",")}`,
    "VALIDATION_ERROR",
    [
      `Mapped providers for "${capability}": ${allCapabilityProviders.join(", ")}`,
    ],
  );
}

/** Fetch quota for a capability command's target providers. */
function fetchCapabilityQuota(
  flags: QuotaFlags,
  targetProviders: ProviderId[],
): Promise<QuotaResponse> {
  const options: ProviderOptions = {
    allowKeychainPrompt: flags.allowKeychainPrompt,
    refreshCredentials: !flags.noCredentialRefresh,
  };
  return fetchQuota(targetProviders, options, readMaxAge(flags));
}

export async function modelsCommand(
  args: string[],
  context: QuotaContext | undefined,
): Promise<string> {
  const binPath = context?.binPath ?? "model-runway";
  const flags = parseModelsFlags(args);
  const {
    config,
    catalog,
    manifests,
    resolvedModels,
    capability,
    allCapabilityProviders,
    loadedOverlays,
  } = await loadCapabilityContext(
    flags.capabilities,
    flags.capability ?? "global",
    flags,
  );

  let targetProviders: ProviderId[];
  if (allCapabilityProviders.length === 0) {
    targetProviders = [];
  } else if (flags.namedProviders) {
    targetProviders = intersectProviders(
      flags.providers,
      allCapabilityProviders,
    );
    if (targetProviders.length === 0) {
      throw unmappedProviderError(
        capability,
        flags.providers,
        allCapabilityProviders,
      );
    }
  } else {
    targetProviders = allCapabilityProviders;
  }

  const quota =
    targetProviders.length === 0
      ? { generatedAt: nowIso(), schemaVersion: 5 as const, providers: [] }
      : await fetchCapabilityQuota(flags, targetProviders);
  const response = createCapabilityModelsResponse(quota, catalog, {
    capability,
    ...(flags.minTier !== undefined ? { minTier: flags.minTier } : {}),
    ...(flags.sort !== undefined ? { sort: flags.sort } : {}),
    full: flags.full,
    selection: config.selection,
    manifests,
    capabilitiesConfig: config.capabilities,
    resolvedModels,
    overlays: loadedOverlays.summaries,
    overlayEntries: loadedOverlays.entries,
  });

  if (targetProviders.length > 0 && quota.providers.every(isFailed)) {
    process.exitCode = 1;
  }
  return flags.json
    ? JSON.stringify(response, null, 2)
    : renderCapabilityModelsToon(response, binPath, flags.full);
}

export async function selectCommand(
  args: string[],
  context: QuotaContext | undefined,
): Promise<string> {
  const binPath = context?.binPath ?? "model-runway";
  const flags = parseSelectFlags(args);
  const {
    config,
    catalog,
    manifests,
    resolvedModels,
    capability,
    allCapabilityProviders,
    loadedOverlays,
  } = await loadCapabilityContext(flags.capabilities, flags.capability, flags);

  const eligibleProviders = flags.allowDowngrade
    ? allCapabilityProviders
    : capabilityProvidersFor(
        resolvedModels,
        capability,
        manifests,
        flags.minTier,
      );

  let targetProviders: ProviderId[];
  if (allCapabilityProviders.length === 0) {
    targetProviders = [];
  } else if (flags.namedProviders) {
    targetProviders = intersectProviders(flags.providers, eligibleProviders);
    if (targetProviders.length === 0) {
      if (
        intersectProviders(flags.providers, allCapabilityProviders).length === 0
      ) {
        throw unmappedProviderError(
          capability,
          flags.providers,
          allCapabilityProviders,
        );
      }
      // Mapped for the capability but below the required tier: leave
      // targetProviders empty so the zero-eligible short-circuit returns
      // `no_eligible_model` (exit 0) without probing any provider.
    }
  } else {
    targetProviders = eligibleProviders;
  }

  const requestedScope = flags.namedProviders
    ? allCapabilityProviders.filter((provider) =>
        flags.providers.includes(provider),
      )
    : allCapabilityProviders;

  let quota: QuotaResponse;
  if (targetProviders.length === 0) {
    quota = { generatedAt: nowIso(), schemaVersion: 5, providers: [] };
  } else {
    quota = await fetchCapabilityQuota(flags, targetProviders);
  }

  // Discovery reads each agent CLI's cached model list; tests and hosts that
  // must not read real CLI homes turn it off with MODEL_RUNWAY_DISCOVERY=0.
  const discovery =
    flags.discovery && process.env[DISCOVERY_ENV]?.trim() !== "0"
      ? discoverModels(targetProviders)
      : undefined;
  const rejections = activeRejections();
  const selection = config.selection;

  // Every candidate `select` can consider: a mapped model rated on the
  // capability whose provider lane was probed. Each needed Orca agent is
  // queried once; a failed query fails open.
  const probed = new Set(quota.providers.map((provider) => provider.provider));
  const orcaCandidateIds = new Map<
    string,
    { provider: ProviderId; id: string }
  >();
  for (const entry of resolvedModels) {
    if (!probed.has(entry.provider)) continue;
    const hasPublished = entry.model.ratings[capability] !== undefined;
    const supportedEfforts =
      entry.efforts ??
      (entry.effortIds
        ? (Object.keys(entry.effortIds) as Effort[])
        : undefined);
    const hasSupportedMeasured = (
      Object.keys(entry.model.effortRatings ?? {}) as Effort[]
    ).some(
      (effort) =>
        entry.model.effortRatings?.[effort]?.[capability] !== undefined &&
        isEffortSupported(effort, supportedEfforts),
    );
    if (!hasPublished && !hasSupportedMeasured) continue;
    const launchIds = entry.effortIds
      ? Object.values(entry.effortIds)
      : [entry.id];
    for (const id of launchIds) {
      orcaCandidateIds.set(`${entry.provider}\0${id}`, {
        provider: entry.provider,
        id,
      });
    }
  }
  const orcaCheck = await checkOrcaLaunchable({
    models: [...orcaCandidateIds.values()],
    settings: {
      ...config.orcaModels,
      enabled:
        config.orcaModels.enabled &&
        process.env[ORCA_MODELS_ENV]?.trim() !== "0",
    },
  });

  const select = (adjusted: QuotaResponse) =>
    selectModel(adjusted, catalog, {
      capability,
      minTier: flags.minTier,
      allowDowngrade: flags.allowDowngrade,
      allowStale: flags.allowStale,
      ...(flags.minRunwaySeconds !== undefined
        ? { minRunwaySeconds: flags.minRunwaySeconds }
        : {}),
      ...(flags.seed !== undefined ? { seed: flags.seed } : {}),
      full: flags.full,
      selection,
      manifests,
      capabilitiesConfig: config.capabilities,
      resolvedModels,
      overlays: loadedOverlays.summaries,
      // The requested scope, so models on providers that were never probed
      // (none clears `minTier`) still report `below_tier`.
      unprobedScope: requestedScope,
      ...(flags.effort !== undefined ? { effort: flags.effort } : {}),
      ...(flags.effortPolicy !== undefined
        ? { effortPolicy: flags.effortPolicy }
        : {}),
      rejections,
      ...(discovery !== undefined ? { discovery } : {}),
      ...(orcaCheck.enabled ? { orcaUnlisted: orcaCheck.unlisted } : {}),
    });

  let response: SelectResponse;
  let held: HeldWindow[];
  try {
    if (flags.reserve) {
      const outcome = withReservations(quota, (adjusted, heldNow) => {
        const result = select(adjusted);
        const selected = result.selected;
        if (!selected) return { result: { result, held: heldNow } };
        // Baselines come from the reported reading, never the adjusted one.
        const lane = quota.providers.find(
          (provider) =>
            provider.provider === selected.provider &&
            (provider.accountKey ?? "default") ===
              (selected.accountKey ?? "default"),
        );
        const windowIds =
          selected.effective?.boundedBy ??
          (lane ? accountScope(lane)?.boundedBy : undefined) ??
          [];
        const effort =
          selected.effort !== undefined
            ? selected.effort
            : result.query.targetEffort;
        const reserve: NewReservation = {
          provider: selected.provider,
          ...(lane?.accountKey ? { accountKey: lane.accountKey } : {}),
          model: selected.id,
          ...(selected.costTier ? { costTier: selected.costTier } : {}),
          effort,
          points: reservationPoints(
            selected.costTier,
            effort,
            mergeBuffers(selection.reservationBuffers),
          ),
          windows: lane ? reservationWindows(lane, windowIds) : [],
          ...(flags.dispatchId !== undefined
            ? { dispatchId: flags.dispatchId }
            : {}),
          ...(selection.reservationTtlSeconds !== undefined
            ? { ttlSeconds: selection.reservationTtlSeconds }
            : {}),
        };
        return { result: { result, held: heldNow }, reserve };
      });
      response = {
        ...outcome.result.result,
        ...(outcome.reservation ? { reservation: outcome.reservation } : {}),
      };
      held = outcome.result.held;
    } else {
      const read = readReservations(quota);
      response = select(read.quota);
      held = read.held;
    }
  } catch (error) {
    throw ledgerError(error);
  }
  if (held.length > 0) response = { ...response, held };
  if (orcaCheck.enabled) {
    response = { ...response, orcaModels: orcaModelsReport(orcaCheck) };
  }

  // Fail-closed contract: provider failures are excluded in Stage 2 and yield
  // either another healthy pick or `selected: null` + `no_eligible_model` (exit 0).
  return flags.json
    ? JSON.stringify(response, null, 2)
    : renderSelectToon(response, binPath, flags.full);
}

/** Set to `0` to skip reading agent CLIs' cached model lists in `select`. */
export const DISCOVERY_ENV = "MODEL_RUNWAY_DISCOVERY";

/**
 * Set to `0` to skip asking Orca which models each launching agent lists.
 * `config.json`'s `orcaModels.enabled` is the durable switch; this is the
 * per-process opt-out.
 */
export const ORCA_MODELS_ENV = "MODEL_RUNWAY_ORCA_MODELS";

function ledgerError(error: unknown): unknown {
  if (
    error instanceof Error &&
    (error as { code?: unknown }).code === "LOCK_UNAVAILABLE"
  ) {
    return new CliError(
      "The reservation ledger is locked by another model-runway process",
      "RUNTIME_ERROR",
      ["Retry in a moment; a lock left by a crashed process is taken over"],
    );
  }
  return error;
}

export async function importBenchmarkCommand(
  args: string[],
  context?: QuotaContext,
): Promise<string> {
  const flags = parseImportBenchmarkFlags(args);
  const config = loadModelRunwayConfig();
  const result = await importBenchmark({
    file: flags.file,
    format: flags.format,
    ...(flags.output !== undefined ? { output: flags.output } : {}),
    ...(flags.tierCutoffs !== undefined
      ? { tierCutoffs: flags.tierCutoffs }
      : {}),
    ...(flags.minTasks !== undefined ? { minTasks: flags.minTasks } : {}),
    ...(flags.capabilities !== undefined
      ? { capabilities: flags.capabilities }
      : {}),
    capabilitiesConfig: {
      ...(config.capabilities.source !== undefined
        ? { source: config.capabilities.source }
        : {}),
      ...(config.capabilities.ttlSeconds !== undefined
        ? { ttlSeconds: config.capabilities.ttlSeconds }
        : {}),
    },
    ...(config.capabilities.overlays !== undefined
      ? { configOverlays: config.capabilities.overlays }
      : {}),
  });
  if (flags.json) return JSON.stringify(result, null, 2);
  return renderBenchmarkImportToon(result, context?.binPath ?? "model-runway");
}

export function releaseCommand(args: string[]): string {
  const flags = parseReleaseFlags(args);
  let released;
  try {
    released = releaseReservations({
      ...(flags.id !== undefined ? { id: flags.id } : {}),
      ...(flags.dispatchId !== undefined
        ? { dispatchId: flags.dispatchId }
        : {}),
      all: flags.all,
    });
  } catch (error) {
    throw ledgerError(error);
  }
  if (flags.json) return JSON.stringify({ released }, null, 2);
  return renderList(
    "released",
    released.map(reservationRow),
    "no matching active reservation",
  );
}

export function reservationsCommand(args: string[]): string {
  const flags = parseListFlags(args, "reservations");
  const reservations = listReservations();
  if (flags.json) return JSON.stringify({ reservations }, null, 2);
  return renderList(
    "reservations",
    reservations.map(reservationRow),
    "no active reservations",
  );
}

export function rejectCommand(args: string[]): string {
  const flags = parseRejectFlags(args);
  if (flags.clear) {
    const cleared = clearRejections({
      ...(flags.provider !== undefined ? { provider: flags.provider } : {}),
      ...(flags.model !== undefined ? { model: flags.model } : {}),
    });
    return flags.json
      ? JSON.stringify({ cleared }, null, 2)
      : `cleared: ${cleared}`;
  }
  const model = flags.model!;
  let message = flags.message;
  if (flags.fromOutput !== undefined) {
    let output: string;
    try {
      output = readFileSync(
        flags.fromOutput === "-" ? 0 : flags.fromOutput,
        "utf8",
      );
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CliError(
        `Failed to read agent output ${flags.fromOutput}: ${detail}`,
        "VALIDATION_ERROR",
        ["Pass a readable file, or - to read stdin"],
      );
    }
    message = findRejection(model, output);
    if (message === undefined) {
      // Not a refusal of this model: record nothing, so ordinary worker
      // failures never hide a model.
      return flags.json
        ? JSON.stringify({ rejected: null }, null, 2)
        : `rejected: none (no refusal of ${model} found in the output)`;
    }
  }
  const rejection = recordRejection({
    provider: flags.provider!,
    model,
    message: message ?? "rejected by the caller",
    ...(flags.ttlSeconds !== undefined ? { ttlSeconds: flags.ttlSeconds } : {}),
  });
  return flags.json
    ? JSON.stringify({ rejected: rejection }, null, 2)
    : renderList("rejected", [rejectionRow(rejection)], "");
}

export function rejectionsCommand(args: string[]): string {
  const flags = parseListFlags(args, "rejections");
  const rejections = activeRejections();
  if (flags.json) return JSON.stringify({ rejections }, null, 2);
  return renderList(
    "rejections",
    rejections.map(rejectionRow),
    "no active rejections",
  );
}

function reservationRow(
  reservation: ReturnType<typeof listReservations>[number],
) {
  return {
    id: reservation.id,
    dispatch: reservation.dispatchId ?? "-",
    provider: reservation.provider,
    account: reservation.accountKey ?? "-",
    model: reservation.model,
    effort: reservation.effort ?? "-",
    points: reservation.points,
    windows: reservation.windows.map(({ id }) => id).join(" ") || "-",
    expiresAt: reservation.expiresAt,
  };
}

function rejectionRow(rejection: ReturnType<typeof activeRejections>[number]) {
  return {
    provider: rejection.provider,
    model: rejection.model,
    expiresAt: rejection.expiresAt,
    message: rejection.message,
  };
}

function renderList(
  title: string,
  rows: Record<string, string | number>[],
  empty: string,
): string {
  if (rows.length === 0) return `${title}: ${empty}`;
  const keys = Object.keys(rows[0]!);
  const widths = keys.map((key) =>
    Math.max(key.length, ...rows.map((row) => String(row[key]).length)),
  );
  const line = (cells: string[]) =>
    cells
      .map((cell, index) =>
        index === cells.length - 1 ? cell : cell.padEnd(widths[index]!),
      )
      .join("  ");
  return [
    `${title}:`,
    line(keys),
    ...rows.map((row) => line(keys.map((key) => String(row[key])))),
  ].join("\n");
}

export async function authCommand(
  args: string[],
  context: QuotaContext | undefined,
): Promise<string> {
  const binPath = context?.binPath ?? "model-runway";
  const flags = parseFlags(args);
  if (flags.allowClaudeInference) {
    throw new CliError(
      "--allow-claude-inference is only supported by the quota command",
      "VALIDATION_ERROR",
      ["Run `model-runway --provider claude --allow-claude-inference`"],
    );
  }
  if (flags.profileOnly) {
    throw new CliError(
      "--profile-only is only supported by the quota command",
      "VALIDATION_ERROR",
      [
        "Set CLAUDE_CONFIG_DIR and run `model-runway --provider claude --profile-only --full --json`",
      ],
    );
  }
  if (flags.tui) {
    throw new CliError(
      "--tui is only supported by the quota command",
      "VALIDATION_ERROR",
      ["Run `model-runway --tui` for the human quota report"],
    );
  }
  if (flags.maxAgeSeconds !== undefined) {
    throw new CliError(
      "--max-age is only supported by the quota and models commands",
      "VALIDATION_ERROR",
      ["auth always reads the credential stores on disk"],
    );
  }
  // `auth` reports the credential state that is on disk right now, so it never
  // delegates a refresh even when the quota path would.
  const options: ProviderOptions = {
    allowKeychainPrompt: flags.allowKeychainPrompt,
    refreshCredentials: false,
  };

  const reports = await inspectAuth(flags.providers, options);
  return flags.json
    ? JSON.stringify(
        {
          generatedAt: nowIso(),
          schemaVersion: reports.some((report) => report.accountKey) ? 2 : 1,
          auth: reports,
        },
        null,
        2,
      )
    : renderAuthToon(reports, binPath);
}

function validateClaudeInference(flags: QuotaFlags): void {
  if (!flags.allowClaudeInference) return;
  if (!flags.providers.includes("claude")) {
    throw new CliError(
      "--allow-claude-inference requires the claude provider",
      "VALIDATION_ERROR",
      ["Run `model-runway --provider claude --allow-claude-inference`"],
    );
  }
  if (flags.profileOnly) {
    throw new CliError(
      "--allow-claude-inference cannot be combined with --profile-only",
      "VALIDATION_ERROR",
      ["Remove --profile-only to use the selected env credential"],
    );
  }
  if (flags.tui && !flags.once) {
    throw new CliError(
      "--allow-claude-inference requires --once with --tui",
      "VALIDATION_ERROR",
      ["Recurring TUI refreshes would repeatedly spend inference quota"],
    );
  }
}

/**
 * Read every provider and refresh the cache, unless the read is profile-only,
 * which never touches cached quota, or comes from a supplied snapshot. A
 * snapshot answers for every provider; otherwise a provider whose last
 * successful reading is younger than `maxAgeSeconds` and was taken under this
 * process's credential selection is served from the cache, and every other
 * provider asks its vendor.
 */
export async function fetchQuota(
  providers: ProviderId[],
  options: ProviderOptions,
  maxAgeSeconds = 0,
): Promise<QuotaResponse> {
  const snapshot = snapshotFile();
  // A mistyped fixture path would otherwise read as a fixture naming no provider
  if (snapshot && !isSnapshotFile(snapshot)) {
    throw new CliError(
      `${SNAPSHOT_ENV} is not a readable quota snapshot: ${snapshot}`,
      "VALIDATION_ERROR",
      [`Point ${SNAPSHOT_ENV} at a model-runway cache file, or unset it`],
    );
  }
  const writesCache = options.credentialMode !== "profile-only" && !snapshot;
  // Providers a lock holder already cached, so the report-wide write below
  // does not stamp them a second time
  const cached = new Set<ProviderId>();
  const fetched = (
    await Promise.all(
      providers.map((provider) =>
        snapshot
          ? snapshotReadings(provider, snapshot)
          : readProvider(
              provider,
              options,
              writesCache ? maxAgeSeconds : 0,
              () => cached.add(provider),
            ),
      ),
    )
  ).flat();
  // Stamp after every fetch returns: a vendor that computes a reset at
  // response time implies a cycle start no earlier than that instant, so a
  // stamp taken before the request would read an unopened window as
  // `future_cycle_start` by the request latency.
  const generatedAt = nowIso();
  const results = fetched.map((provider) =>
    withQuotaSemantics(provider, generatedAt),
  );
  if (writesCache) {
    writeCachedProvidersBestEffort(
      results.filter((provider) => !cached.has(provider.provider)),
      generatedAt,
    );
  }
  return annotateQuotaAdvice({
    generatedAt,
    providers: results,
  });
}

/**
 * One provider's readings when fresh reuse may answer. Processes that miss
 * the cache together take turns: the lock holder reads the vendor and caches
 * that provider's readings before releasing, so the others are answered by
 * the cache instead of each asking the vendor. `markCached` records that
 * this provider's readings are already in the cache.
 */
async function readProvider(
  provider: ProviderId,
  options: ProviderOptions,
  maxAgeSeconds: number,
  markCached: () => void,
): Promise<ProviderQuota[]> {
  if (!(maxAgeSeconds > 0)) return tracedReadings(provider, options);
  const reused = reusableReadings(provider, maxAgeSeconds);
  if (reused) return reused;
  const turn = await takeFetchTurn(fetchLockPathFor(provider), () =>
    reusableReadings(provider, maxAgeSeconds),
  );
  if (turn.kind === "answered") return turn.value;
  if (turn.kind === "unlocked") return tracedReadings(provider, options);
  try {
    const readings = await tracedReadings(provider, options);
    const readingAt = nowIso();
    writeCachedProvidersBestEffort(
      readings.map((reading) => withQuotaSemantics(reading, readingAt)),
      readingAt,
    );
    markCached();
    return readings;
  } finally {
    turn.lock.release();
  }
}

/**
 * How old a reused reading may be: `--max-age`, else the host's
 * `MODEL_RUNWAY_MAX_AGE`, else `0`, so reuse is opt-in. `--full` is the audit
 * tier, and account identity and source attempts are never cached, so the
 * host variable does not reach it; only an explicit `--max-age` does.
 */
function readMaxAge(flags: QuotaFlags): number {
  if (flags.maxAgeSeconds !== undefined) return flags.maxAgeSeconds;
  return flags.full ? 0 : (readMaxAgeEnv() ?? 0);
}

/** Env var naming a quota snapshot file that answers instead of any vendor. */
export const SNAPSHOT_ENV = "MODEL_RUNWAY_SNAPSHOT";

function snapshotFile(): string | undefined {
  return process.env[SNAPSHOT_ENV]?.trim() || undefined;
}

/** Read the vendor, recording which local files the reading depended on. */
async function tracedReadings(
  provider: ProviderId,
  options: ProviderOptions,
): Promise<ProviderQuota[]> {
  const { value, inputs } = await withInputTrace(() =>
    fetchAccountQuotas(PROVIDERS[provider], options),
  );
  for (const reading of value) stampReadingInputs(reading, inputs);
  return value;
}

function reusableReadings(
  provider: ProviderId,
  maxAgeSeconds: number,
): ProviderQuota[] | undefined {
  try {
    return readReusableProviders(provider, maxAgeSeconds);
  } catch {
    return undefined;
  }
}

/**
 * A provider's readings from the supplied snapshot. It never falls through to
 * the vendor: a provider the file does not name, or one whose windows have
 * reached their reset, is reported unavailable so a fixture cannot silently
 * read live credentials.
 */
function snapshotReadings(provider: ProviderId, file: string): ProviderQuota[] {
  let readings: ProviderQuota[] | "expired" | undefined;
  try {
    readings = readSnapshotProviders(file, provider);
  } catch {
    readings = undefined;
  }
  if (Array.isArray(readings)) {
    // A snapshot holds every lane's slot, so it publishes one report per
    // verified subscription the same way a live read does
    return coalesceVerifiedSubscriptions(
      readings.map((reading) => ({
        ...reading,
        state: { ...reading.state, sourcesTried: ["snapshot"] },
      })),
    );
  }
  return [
    failedProvider({
      provider,
      label: PROVIDERS[provider].label,
      status: "unavailable",
      error: readings === "expired" ? "snapshot_expired" : "not_in_snapshot",
      sourcesTried: ["snapshot"],
    }),
  ];
}

async function inspectAuth(
  providers: ProviderId[],
  options: ProviderOptions,
): Promise<AuthProviderReport[]> {
  const reports = (
    await Promise.all(
      providers.map((provider) =>
        inspectAccountAuth(PROVIDERS[provider], options),
      ),
    )
  ).flat();
  return reports.some((report) => report.accountKey)
    ? reports.map((report) => ({
        ...report,
        accountKey: report.accountKey ?? "default",
      }))
    : reports;
}

function isFailed(provider: ProviderQuota): boolean {
  return !["fresh", "stale"].includes(provider.state.status);
}

function validateProfileOnly(flags: QuotaFlags): void {
  if (!flags.profileOnly) return;
  if (flags.providers.length !== 1) {
    throw new CliError(
      "--profile-only requires exactly one --provider selector",
      "VALIDATION_ERROR",
      ["Choose `--provider claude` or `--provider codex`"],
    );
  }
  const provider = flags.providers[0];
  if (provider !== "claude" && provider !== "codex") {
    throw new CliError(
      `--profile-only does not support provider: ${provider}`,
      "VALIDATION_ERROR",
      ["Choose `--provider claude` or `--provider codex`"],
    );
  }
  if (snapshotFile()) {
    throw new CliError(
      `--profile-only cannot be combined with ${SNAPSHOT_ENV}`,
      "VALIDATION_ERROR",
      [`Unset ${SNAPSHOT_ENV} to read the selected profile`],
    );
  }
  if (flags.allowKeychainPrompt) {
    throw new CliError(
      "--profile-only cannot be combined with --allow-keychain-prompt",
      "VALIDATION_ERROR",
      ["Profile-only mode never reads Keychain credentials"],
    );
  }
  const selector = provider === "claude" ? "CLAUDE_CONFIG_DIR" : "CODEX_HOME";
  if (!process.env[selector]?.trim()) {
    throw new CliError(
      `--profile-only with --provider ${provider} requires explicit ${selector}`,
      "VALIDATION_ERROR",
      [`Set ${selector} to the profile directory to read`],
    );
  }
}

function writeCachedProvidersBestEffort(
  providers: ProviderQuota[],
  readingAt: string,
): void {
  try {
    writeCachedProviders(providers, readingAt);
  } catch {
    return;
  }
}
