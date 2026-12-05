import {
  EFFORT_POLICIES,
  isEffortPolicy,
  parseEffort,
  type Effort,
  type EffortPolicy,
} from "./effort.js";
import { CliError } from "./errors.js";
import { modelCatalogProviderIds } from "./models.js";
import {
  isProviderId,
  parseProviders,
  registeredProviderIds,
} from "./providers/index.js";
import { TUI_THEME_SETTINGS, type TuiThemeSetting } from "./tui.js";
import {
  type CapabilitySortKey,
  type DifficultyTier,
  type IntelligenceBucket,
  type ProviderId,
} from "./types.js";

export type QuotaFlags = {
  providers: ProviderId[];
  /**
   * True when `--provider` was passed at all, even blank (`--provider=`).
   * Such providers are never folded out of the human report or omitted from
   * default TOON, matching upstream behavior.
   */
  explicitProviders: boolean;
  /**
   * True only when `--provider` named at least one provider. A blank
   * `--provider=` leaves this false, so `models --capability` and `select`
   * behave as if `--provider` were not passed.
   */
  namedProviders: boolean;
  json: boolean;
  full: boolean;
  tui: boolean;
  allowKeychainPrompt: boolean;
  /** Permit one bounded Claude inference to recover env-token quota headers. */
  allowClaudeInference: boolean;
  /**
   * Opt out of delegated credential refresh: never run a vendor CLI's own
   * non-interactive refresh command, even when a stored access token is
   * expired. Defaults to false, so the quota path recovers on its own.
   */
  noCredentialRefresh: boolean;
  /** Restrict quota discovery to the selected provider's profile file. */
  profileOnly: boolean;
  /** Live `--tui` refresh interval; the caller applies the default. */
  refreshSeconds?: number;
  /** Render one `--tui` frame and exit instead of staying live. */
  once: boolean;
  /** Start `--tui` with providers that are not set up drawn as full cards. */
  all: boolean;
  /**
   * Oldest successful reading a read may reuse instead of asking the vendor;
   * `0` always asks. Absent, the caller falls back to {@link MAX_AGE_ENV}.
   */
  maxAgeSeconds?: number;
  /** `--tui` palette selection; unset defers to `MODEL_RUNWAY_THEME`, then `dark`. */
  theme?: TuiThemeSetting;
};

/** Refresh bounds: fast enough to feel live, slow enough to stay polite. */
export const MIN_REFRESH_SECONDS = 30;
export const MAX_REFRESH_SECONDS = 86_400;

/**
 * Fresh reuse is opt-in: with neither `--max-age` nor this variable every
 * read asks the vendor. A host whose consumer polls per decision (a
 * dispatcher, a test run) sets it once to absorb bursts that would otherwise
 * trip a vendor's usage-endpoint rate limit; the flag wins over it.
 */
export const MAX_AGE_ENV = "MODEL_RUNWAY_MAX_AGE";
export const MAX_MAX_AGE_SECONDS = 3_600;

export type ModelsFlags = QuotaFlags & {
  intelligence?: IntelligenceBucket;
  sort?: CapabilitySortKey;
  capability?: string;
  difficulty?: DifficultyTier;
  minScore?: number;
  benchmarks?: string;
};

export type SelectFlags = QuotaFlags & {
  capability: string;
  difficulty: DifficultyTier;
  benchmarks?: string;
  allowDowngrade: boolean;
  allowStale: boolean;
  minRunwaySeconds?: number;
  seed?: number;
  effort?: Effort;
  effortPolicy?: EffortPolicy;
  /** Record a hold on the selected model's quota windows. */
  reserve: boolean;
  /** Caller's id for the dispatch; implies `reserve`. */
  dispatchId?: string;
  /** Check models against each agent CLI's cached model list. */
  discovery: boolean;
};

type CommonFlags = ModelsFlags & {
  allowDowngrade: boolean;
  allowStale: boolean;
  minRunwaySeconds?: number;
  seed?: number;
};

/**
 * Parse the flags shared by the `quota` and `auth` commands. Command routing is
 * owned by {@link runAxiCli}; this only interprets the flags that follow.
 * `--full` is accepted by both commands but only consumed by `quota`.
 */
export function parseFlags(args: string[]): QuotaFlags {
  const flags = parseCommonFlags(args);
  if (flags.intelligence !== undefined || flags.sort !== undefined) {
    throw new CliError(
      "--intelligence and --sort are only supported by the models command",
      "VALIDATION_ERROR",
      ["Run `model-runway models --help` for supported models flags"],
    );
  }
  if (
    flags.capability !== undefined ||
    flags.difficulty !== undefined ||
    flags.minScore !== undefined ||
    flags.benchmarks !== undefined
  ) {
    throw new CliError(
      "--capability, --difficulty, --min-score, and --benchmarks are only supported by the models and select commands",
      "VALIDATION_ERROR",
      ["Run `model-runway models --help` or `model-runway select --help`"],
    );
  }
  rejectSelectOnlyFlags(flags);
  return stripSelectFlags(flags);
}

/** Reject the flags only the quota command accepts (`models` and `select`). */
function rejectQuotaOnlyFlags(flags: QuotaFlags): void {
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
}

/** Parse flags accepted by the `models` evidence-join command. */
export function parseModelsFlags(args: string[]): ModelsFlags {
  const catalogProviders = modelCatalogProviderIds();
  const parsed = parseCommonFlags(args, catalogProviders);
  rejectQuotaOnlyFlags(parsed);
  rejectSelectOnlyFlags(parsed);
  const flags = stripSelectFlags(parsed);
  if (flags.capability !== undefined) {
    if (flags.intelligence !== undefined) {
      throw new CliError(
        "--intelligence cannot be combined with --capability",
        "VALIDATION_ERROR",
        [
          "Use --difficulty or --min-score to filter capability-benchmarked models",
        ],
      );
    }
    if (!flags.namedProviders) {
      return { ...flags, providers: registeredProviderIds() };
    }
    return flags;
  }
  if (flags.difficulty !== undefined) {
    throw new CliError(
      "--difficulty requires --capability <dim>",
      "VALIDATION_ERROR",
      [
        "Run `model-runway models --capability <dim> --difficulty <low|medium|high>`",
      ],
    );
  }
  if (flags.minScore !== undefined) {
    throw new CliError(
      "--min-score requires --capability <dim>",
      "VALIDATION_ERROR",
      ["Run `model-runway models --capability <dim> --min-score <n>`"],
    );
  }
  if (flags.benchmarks !== undefined) {
    throw new CliError(
      "--benchmarks requires --capability <dim>",
      "VALIDATION_ERROR",
      ["Run `model-runway models --capability <dim> --benchmarks <file>`"],
    );
  }
  if (flags.sort === "score") {
    throw new CliError(
      "--sort score requires --capability <dim>",
      "VALIDATION_ERROR",
      ["Pass --capability <dim> or use --sort runway"],
    );
  }
  const unsupported = flags.providers.find(
    (provider) => !catalogProviders.includes(provider),
  );
  if (unsupported) {
    throw new CliError(
      `models does not support provider: ${unsupported}`,
      "VALIDATION_ERROR",
      [`Supported model providers: ${catalogProviders.join(", ")}`],
    );
  }
  return flags;
}

/** Parse flags accepted by the `select` model-selection command. */
export function parseSelectFlags(args: string[]): SelectFlags {
  const dispatch = extractSelectDispatchFlags(args);
  const flags = parseCommonFlags(dispatch.rest, registeredProviderIds());
  rejectQuotaOnlyFlags(flags);
  if (
    flags.intelligence !== undefined ||
    flags.sort !== undefined ||
    flags.minScore !== undefined
  ) {
    throw new CliError(
      "--intelligence, --sort, and --min-score are only supported by the models command",
      "VALIDATION_ERROR",
      ["Run `model-runway models --help` for supported models flags"],
    );
  }
  if (flags.capability === undefined) {
    throw new CliError(
      "select requires --capability <dim>",
      "VALIDATION_ERROR",
      ["Run `model-runway select --capability coding --difficulty medium`"],
    );
  }
  if (flags.difficulty === undefined) {
    throw new CliError(
      "select requires --difficulty <low|medium|high>",
      "VALIDATION_ERROR",
      [
        `Run \`model-runway select --capability ${flags.capability} --difficulty medium\``,
      ],
    );
  }
  return {
    ...flags,
    capability: flags.capability,
    difficulty: flags.difficulty,
    ...(dispatch.effort !== undefined ? { effort: dispatch.effort } : {}),
    ...(dispatch.effortPolicy !== undefined
      ? { effortPolicy: dispatch.effortPolicy }
      : {}),
    reserve: dispatch.reserve || dispatch.dispatchId !== undefined,
    ...(dispatch.dispatchId !== undefined
      ? { dispatchId: dispatch.dispatchId }
      : {}),
    discovery: dispatch.discovery,
  };
}

/** Read a `--flag value` or `--flag=value` pair at `index`, if `arg` is `name`. */
function flagValue(
  args: string[],
  index: number,
  name: string,
): { value: string | undefined; consumed: number } | undefined {
  const arg = args[index]!;
  if (arg === name) return { value: args[index + 1], consumed: 2 };
  if (arg.startsWith(`${name}=`))
    return { value: arg.slice(name.length + 1), consumed: 1 };
  return undefined;
}

function requireValue(
  name: string,
  value: string | undefined,
  hint: string,
): string {
  const trimmed = value?.trim();
  if (
    !trimmed ||
    (value !== undefined && value.startsWith("--") && !trimmed.includes("="))
  ) {
    throw new CliError(`${name} requires ${hint}`, "VALIDATION_ERROR", [
      `Pass ${name}=... if the value begins with --`,
    ]);
  }
  return trimmed;
}

/**
 * Pull the dispatch flags only `select` accepts (`--effort`,
 * `--effort-policy`, `--reserve`, `--dispatch`, `--no-discovery`) out of
 * `args`, so every other command still rejects them as unknown.
 */
function extractSelectDispatchFlags(args: string[]): {
  rest: string[];
  effort?: Effort;
  effortPolicy?: EffortPolicy;
  reserve: boolean;
  dispatchId?: string;
  discovery: boolean;
} {
  const rest: string[] = [];
  let effort: Effort | undefined;
  let effortPolicy: EffortPolicy | undefined;
  let reserve = false;
  let dispatchId: string | undefined;
  let discovery = true;
  for (let index = 0; index < args.length; ) {
    const arg = args[index]!;
    if (arg === "--reserve") {
      reserve = true;
      index++;
      continue;
    }
    if (arg === "--no-discovery") {
      discovery = false;
      index++;
      continue;
    }
    const effortFlag = flagValue(args, index, "--effort");
    if (effortFlag) {
      const raw = requireValue(
        "--effort",
        effortFlag.value,
        "none, minimal, low, medium, high, xhigh, or max",
      );
      effort = parseEffort(raw);
      if (effort === undefined) {
        throw new CliError(
          "--effort requires none, minimal, low, medium, high, xhigh, or max",
          "VALIDATION_ERROR",
          ["Pass --effort high, or omit it to derive effort from --difficulty"],
        );
      }
      index += effortFlag.consumed;
      continue;
    }
    const policyFlag = flagValue(args, index, "--effort-policy");
    if (policyFlag) {
      const raw = requireValue(
        "--effort-policy",
        policyFlag.value,
        EFFORT_POLICIES.join(", "),
      );
      if (!isEffortPolicy(raw)) {
        throw new CliError(
          `--effort-policy requires ${EFFORT_POLICIES.join(", ")}`,
          "VALIDATION_ERROR",
          ["Pass --effort-policy balanced"],
        );
      }
      effortPolicy = raw;
      index += policyFlag.consumed;
      continue;
    }
    const dispatchFlag = flagValue(args, index, "--dispatch");
    if (dispatchFlag) {
      dispatchId = requireValue("--dispatch", dispatchFlag.value, "an id");
      index += dispatchFlag.consumed;
      continue;
    }
    rest.push(arg);
    index++;
  }
  if (effort !== undefined && effortPolicy !== undefined) {
    throw new CliError(
      "--effort and --effort-policy are mutually exclusive",
      "VALIDATION_ERROR",
      ["Pass --effort for a fixed effort, or --effort-policy to derive it"],
    );
  }
  return {
    rest,
    ...(effort !== undefined ? { effort } : {}),
    ...(effortPolicy !== undefined ? { effortPolicy } : {}),
    reserve,
    ...(dispatchId !== undefined ? { dispatchId } : {}),
    discovery,
  };
}

export type ReleaseFlags = {
  id?: string;
  dispatchId?: string;
  all: boolean;
  json: boolean;
};

/** `release <reservation-id> | --dispatch <id> | --all [--json]`. */
export function parseReleaseFlags(args: string[]): ReleaseFlags {
  let id: string | undefined;
  let dispatchId: string | undefined;
  let all = false;
  let json = false;
  for (let index = 0; index < args.length; ) {
    const arg = args[index]!;
    if (arg === "--all") {
      all = true;
      index++;
      continue;
    }
    if (arg === "--json") {
      json = true;
      index++;
      continue;
    }
    const dispatchFlag = flagValue(args, index, "--dispatch");
    if (dispatchFlag) {
      dispatchId = requireValue("--dispatch", dispatchFlag.value, "an id");
      index += dispatchFlag.consumed;
      continue;
    }
    if (!arg.startsWith("-") && id === undefined) {
      id = arg;
      index++;
      continue;
    }
    throw new CliError(`unknown argument: ${arg}`, "VALIDATION_ERROR", [
      "Run `model-runway release <reservation-id>`, `--dispatch <id>`, or `--all`",
    ]);
  }
  const chosen = [id !== undefined, dispatchId !== undefined, all].filter(
    Boolean,
  ).length;
  if (chosen !== 1) {
    throw new CliError(
      "release requires exactly one of <reservation-id>, --dispatch <id>, or --all",
      "VALIDATION_ERROR",
      ["Run `model-runway reservations` to list active reservations"],
    );
  }
  return {
    ...(id !== undefined ? { id } : {}),
    ...(dispatchId !== undefined ? { dispatchId } : {}),
    all,
    json,
  };
}

export type RejectFlags = {
  provider?: ProviderId;
  model?: string;
  message?: string;
  /** File holding the agent's output, or `-` for stdin. */
  fromOutput?: string;
  ttlSeconds?: number;
  clear: boolean;
  json: boolean;
};

/**
 * `reject --provider <p> --model <id> [--message <text> | --from-output <file|->] [--for <dur>]`
 * or `reject --clear [--provider <p>] [--model <id>]`.
 */
export function parseRejectFlags(args: string[]): RejectFlags {
  let provider: ProviderId | undefined;
  let model: string | undefined;
  let message: string | undefined;
  let fromOutput: string | undefined;
  let ttlSeconds: number | undefined;
  let clear = false;
  let json = false;
  for (let index = 0; index < args.length; ) {
    const arg = args[index]!;
    if (arg === "--clear") {
      clear = true;
      index++;
      continue;
    }
    if (arg === "--json") {
      json = true;
      index++;
      continue;
    }
    const providerFlag = flagValue(args, index, "--provider");
    if (providerFlag) {
      const value = requireValue(
        "--provider",
        providerFlag.value,
        "a provider",
      );
      if (value.includes(",") || !isProviderId(value)) {
        throw new CliError(
          "--provider requires exactly one provider",
          "VALIDATION_ERROR",
          [`Supported providers: ${registeredProviderIds().join(", ")}`],
        );
      }
      provider = value;
      index += providerFlag.consumed;
      continue;
    }
    const modelFlag = flagValue(args, index, "--model");
    if (modelFlag) {
      model = requireValue("--model", modelFlag.value, "a model id");
      index += modelFlag.consumed;
      continue;
    }
    const messageFlag = flagValue(args, index, "--message");
    if (messageFlag) {
      message = requireValue("--message", messageFlag.value, "text");
      index += messageFlag.consumed;
      continue;
    }
    const outputFlag = flagValue(args, index, "--from-output");
    if (outputFlag) {
      fromOutput =
        outputFlag.value?.trim() === "-"
          ? "-"
          : requireValue("--from-output", outputFlag.value, "a file or -");
      index += outputFlag.consumed;
      continue;
    }
    const forFlag = flagValue(args, index, "--for");
    if (forFlag) {
      const seconds = parseDurationSeconds(forFlag.value);
      if (seconds === undefined || seconds <= 0) {
        throw new CliError(
          "--for requires a duration such as 30m, 6h, or 24h",
          "VALIDATION_ERROR",
          ["Omit --for to keep the default of 24h"],
        );
      }
      ttlSeconds = seconds;
      index += forFlag.consumed;
      continue;
    }
    throw new CliError(`unknown argument: ${arg}`, "VALIDATION_ERROR", [
      "Run `model-runway reject --provider <p> --model <id> --message <text>`",
    ]);
  }
  if (clear) {
    if (
      message !== undefined ||
      fromOutput !== undefined ||
      ttlSeconds !== undefined
    ) {
      throw new CliError(
        "--clear takes only --provider and --model",
        "VALIDATION_ERROR",
        [
          "Run `model-runway reject --clear --provider codex --model gpt-6-sol`",
        ],
      );
    }
  } else {
    if (provider === undefined || model === undefined) {
      throw new CliError(
        "reject requires --provider and --model",
        "VALIDATION_ERROR",
        [
          "Run `model-runway reject --provider codex --model gpt-6-sol --from-output worker.log`",
        ],
      );
    }
    if (message !== undefined && fromOutput !== undefined) {
      throw new CliError(
        "--message and --from-output are mutually exclusive",
        "VALIDATION_ERROR",
        [
          "Pass the agent's output with --from-output, or a note with --message",
        ],
      );
    }
  }
  return {
    ...(provider !== undefined ? { provider } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(message !== undefined ? { message } : {}),
    ...(fromOutput !== undefined ? { fromOutput } : {}),
    ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
    clear,
    json,
  };
}

/** `reservations [--json]` and `rejections [--json]`. */
export function parseListFlags(
  args: string[],
  command: string,
): { json: boolean } {
  let json = false;
  for (const arg of args) {
    if (arg === "--json") {
      json = true;
      continue;
    }
    throw new CliError(`unknown argument: ${arg}`, "VALIDATION_ERROR", [
      `Run \`model-runway ${command} --json\``,
    ]);
  }
  return { json };
}

function rejectSelectOnlyFlags(flags: CommonFlags): void {
  if (
    flags.allowDowngrade ||
    flags.allowStale ||
    flags.minRunwaySeconds !== undefined ||
    flags.seed !== undefined
  ) {
    throw new CliError(
      "--allow-downgrade, --allow-stale, --min-runway, and --seed are only supported by the select command",
      "VALIDATION_ERROR",
      ["Run `model-runway select --help` for supported select flags"],
    );
  }
}

function stripSelectFlags(flags: CommonFlags): ModelsFlags {
  const result: Partial<CommonFlags> = { ...flags };
  delete result.allowDowngrade;
  delete result.allowStale;
  delete result.minRunwaySeconds;
  delete result.seed;
  return result as ModelsFlags;
}

function parseCommonFlags(
  args: string[],
  defaultProviders?: readonly ProviderId[],
): CommonFlags {
  const providerValues: string[] = [];
  let json = false;
  let full = false;
  let tui = false;
  let once = false;
  let all = false;
  let refreshSeconds: number | undefined;
  let maxAgeSeconds: number | undefined;
  let theme: TuiThemeSetting | undefined;
  let allowKeychainPrompt = false;
  let allowClaudeInference = false;
  let noCredentialRefresh = false;
  let profileOnly = false;
  let intelligence: IntelligenceBucket | undefined;
  let sort: CapabilitySortKey | undefined;
  let capability: string | undefined;
  let difficulty: DifficultyTier | undefined;
  let minScore: number | undefined;
  let benchmarks: string | undefined;
  let allowDowngrade = false;
  let allowStale = false;
  let minRunwaySeconds: number | undefined;
  let seed: number | undefined;

  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === "--") {
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "--full") {
      full = true;
      continue;
    }
    if (arg === "--tui") {
      tui = true;
      continue;
    }
    if (arg === "--once") {
      once = true;
      continue;
    }
    if (arg === "--all") {
      all = true;
      continue;
    }
    if (arg === "--refresh") {
      refreshSeconds = parseRefreshValue(args[index + 1]);
      index++;
      continue;
    }
    if (arg.startsWith("--refresh=")) {
      refreshSeconds = parseRefreshValue(arg.slice("--refresh=".length));
      continue;
    }
    if (arg === "--max-age") {
      maxAgeSeconds = parseMaxAgeValue(args[index + 1]);
      index++;
      continue;
    }
    if (arg.startsWith("--max-age=")) {
      maxAgeSeconds = parseMaxAgeValue(arg.slice("--max-age=".length));
      continue;
    }
    if (arg === "--theme") {
      theme = parseThemeValue(args[index + 1], "--theme");
      index++;
      continue;
    }
    if (arg.startsWith("--theme=")) {
      theme = parseThemeValue(arg.slice("--theme=".length), "--theme");
      continue;
    }
    if (arg === "--allow-keychain-prompt") {
      allowKeychainPrompt = true;
      continue;
    }
    if (arg === "--allow-claude-inference") {
      allowClaudeInference = true;
      continue;
    }
    if (arg === "--no-credential-refresh") {
      noCredentialRefresh = true;
      continue;
    }
    if (arg === "--profile-only") {
      profileOnly = true;
      continue;
    }
    if (arg === "--intelligence") {
      intelligence = parseIntelligenceValue(args[index + 1], "--intelligence");
      index++;
      continue;
    }
    if (arg.startsWith("--intelligence=")) {
      intelligence = parseIntelligenceValue(
        arg.slice("--intelligence=".length),
        "--intelligence",
      );
      continue;
    }
    if (arg === "--sort") {
      sort = parseSortValue(args[index + 1]);
      index++;
      continue;
    }
    if (arg.startsWith("--sort=")) {
      sort = parseSortValue(arg.slice("--sort=".length));
      continue;
    }
    if (arg === "--capability") {
      capability = parseTextValue(args[index + 1], true, CAPABILITY_VALUE);
      index++;
      continue;
    }
    if (arg.startsWith("--capability=")) {
      capability = parseTextValue(
        arg.slice("--capability=".length),
        false,
        CAPABILITY_VALUE,
      );
      continue;
    }
    if (arg === "--difficulty") {
      difficulty = parseDifficultyValue(args[index + 1]);
      index++;
      continue;
    }
    if (arg.startsWith("--difficulty=")) {
      difficulty = parseDifficultyValue(arg.slice("--difficulty=".length));
      continue;
    }
    if (arg === "--min-score") {
      minScore = parseMinScoreValue(args[index + 1]);
      index++;
      continue;
    }
    if (arg.startsWith("--min-score=")) {
      minScore = parseMinScoreValue(arg.slice("--min-score=".length));
      continue;
    }
    if (arg === "--benchmarks") {
      benchmarks = parseTextValue(args[index + 1], true, BENCHMARKS_VALUE);
      index++;
      continue;
    }
    if (arg.startsWith("--benchmarks=")) {
      benchmarks = parseTextValue(
        arg.slice("--benchmarks=".length),
        false,
        BENCHMARKS_VALUE,
      );
      continue;
    }
    if (arg === "--allow-downgrade") {
      allowDowngrade = true;
      continue;
    }
    if (arg === "--allow-stale") {
      allowStale = true;
      continue;
    }
    if (arg === "--min-runway") {
      minRunwaySeconds = parseMinRunwayValue(args[index + 1]);
      index++;
      continue;
    }
    if (arg.startsWith("--min-runway=")) {
      minRunwaySeconds = parseMinRunwayValue(arg.slice("--min-runway=".length));
      continue;
    }
    if (arg === "--seed") {
      seed = parseSeedValue(args[index + 1]);
      index++;
      continue;
    }
    if (arg.startsWith("--seed=")) {
      seed = parseSeedValue(arg.slice("--seed=".length));
      continue;
    }
    if (arg === "--provider") {
      const value = args[index + 1];
      if (!value) {
        throw new CliError(
          "--provider requires a comma-separated provider list",
          "VALIDATION_ERROR",
          ["Pass --provider=... if the value begins with --"],
        );
      }
      providerValues.push(value);
      index++;
      continue;
    }
    if (arg.startsWith("--provider=")) {
      providerValues.push(arg.slice("--provider=".length));
      continue;
    }
    throw new CliError(`unknown argument: ${arg}`, "VALIDATION_ERROR", [
      "Run `model-runway --help` for supported commands and flags",
    ]);
  }

  if (tui && json) {
    throw new CliError(
      "--tui and --json are mutually exclusive output modes",
      "VALIDATION_ERROR",
      [
        "Run `model-runway --tui` for the human report or `model-runway --json` for machine output",
      ],
    );
  }
  const liveOnlyFlag =
    refreshSeconds !== undefined ? "--refresh" : once ? "--once" : undefined;
  if (liveOnlyFlag && !tui) {
    throw new CliError(
      `${liveOnlyFlag} is only supported with --tui`,
      "VALIDATION_ERROR",
      ["Run `model-runway --tui --refresh 5m` for the live human report"],
    );
  }
  if (all && !tui) {
    throw new CliError(
      "--all is only supported with --tui",
      "VALIDATION_ERROR",
      ["Run `model-runway --tui --all` to draw every provider as a full card"],
    );
  }
  if (theme !== undefined && !tui) {
    throw new CliError(
      "--theme is only supported with --tui",
      "VALIDATION_ERROR",
      ["Run `model-runway --tui --theme light` for the human report"],
    );
  }

  const { providers, namedProviders } = parseProviderScope(
    providerValues,
    defaultProviders,
  );

  return {
    providers,
    explicitProviders: providerValues.length > 0,
    namedProviders,
    json,
    full,
    tui,
    once,
    all,
    allowKeychainPrompt,
    allowClaudeInference,
    noCredentialRefresh,
    profileOnly,
    ...(refreshSeconds !== undefined ? { refreshSeconds } : {}),
    ...(maxAgeSeconds !== undefined ? { maxAgeSeconds } : {}),
    ...(theme !== undefined ? { theme } : {}),
    ...(intelligence ? { intelligence } : {}),
    ...(sort ? { sort } : {}),
    ...(capability !== undefined ? { capability } : {}),
    ...(difficulty !== undefined ? { difficulty } : {}),
    ...(minScore !== undefined ? { minScore } : {}),
    ...(benchmarks !== undefined ? { benchmarks } : {}),
    allowDowngrade,
    allowStale,
    ...(minRunwaySeconds !== undefined ? { minRunwaySeconds } : {}),
    ...(seed !== undefined ? { seed } : {}),
  };
}

function parseIntelligenceValue(
  value: string | undefined,
  flag: string,
): IntelligenceBucket {
  if (value === "high" || value === "medium" || value === "low") return value;
  throw new CliError(
    `${flag} requires high, medium, or low`,
    "VALIDATION_ERROR",
    ["Run `model-runway models --help` for supported models flags"],
  );
}

/** A whole-unit duration (`45s`, `5m`, `1h`) or bare seconds. */
function parseDurationSeconds(value: string | undefined): number | undefined {
  const match = /^(\d{1,7})(s|m|h)?$/.exec(value?.trim() ?? "");
  if (!match) return undefined;
  const multiplier = match[2] === "h" ? 3600 : match[2] === "m" ? 60 : 1;
  return Number(match[1]) * multiplier;
}

/**
 * Validate a `--tui` theme setting from the flag or `MODEL_RUNWAY_THEME`. An
 * unrecognised value is a usage error, never a silent fallback.
 */
export function parseThemeValue(
  value: string | undefined,
  source: "--theme" | "MODEL_RUNWAY_THEME",
): TuiThemeSetting {
  const trimmed = value?.trim() ?? "";
  const match = TUI_THEME_SETTINGS.find((candidate) => candidate === trimmed);
  if (match !== undefined) return match;
  throw new CliError(
    `${source} requires light, dark, or system`,
    "VALIDATION_ERROR",
    source === "--theme"
      ? ["Pass --theme=... if the value begins with --"]
      : ["Unset MODEL_RUNWAY_THEME or pass --theme to override it"],
  );
}

/** Accept a whole-unit duration (`45s`, `5m`, `1h`) or bare seconds. */
function parseRefreshValue(value: string | undefined): number {
  const seconds = parseDurationSeconds(value);
  if (seconds === undefined) {
    throw new CliError(
      "--refresh requires a duration such as 30s, 5m, or 1h",
      "VALIDATION_ERROR",
      ["Pass --refresh=... if the value begins with --"],
    );
  }
  if (seconds < MIN_REFRESH_SECONDS || seconds > MAX_REFRESH_SECONDS) {
    throw new CliError(
      `--refresh must be between ${MIN_REFRESH_SECONDS}s and ${MAX_REFRESH_SECONDS / 3600}h`,
      "VALIDATION_ERROR",
      ["Provider quota windows do not move fast enough for tighter polling"],
    );
  }
  return seconds;
}

/**
 * The host-wide fresh-reuse bound from {@link MAX_AGE_ENV}, or `undefined`
 * when it is unset or blank. A value that does not parse fails the read
 * rather than silently turning reuse off.
 */
export function readMaxAgeEnv(
  environment: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const value = environment[MAX_AGE_ENV];
  if (value === undefined || value.trim() === "") return undefined;
  return parseMaxAgeValue(value, MAX_AGE_ENV);
}

/** Accept `0`, a whole-unit duration (`45s`, `2m`, `1h`), or bare seconds. */
function parseMaxAgeValue(
  value: string | undefined,
  name = "--max-age",
): number {
  const seconds = parseDurationSeconds(value);
  if (seconds === undefined) {
    throw new CliError(
      `${name} requires a duration such as 0, 90s, or 2m`,
      "VALIDATION_ERROR",
      [
        name === "--max-age"
          ? "Pass --max-age 0 to always read the vendor"
          : `Unset ${name} to always read the vendor`,
      ],
    );
  }
  if (seconds > MAX_MAX_AGE_SECONDS) {
    throw new CliError(
      `${name} must be at most ${MAX_MAX_AGE_SECONDS / 60}m`,
      "VALIDATION_ERROR",
      ["Reuse only absorbs bursts; it is not a long-lived cache"],
    );
  }
  return seconds;
}

function parseSortValue(value: string | undefined): CapabilitySortKey {
  if (value === "runway" || value === "score") return value;
  throw new CliError(
    "--sort requires a supported comparator",
    "VALIDATION_ERROR",
    ["Supported sort keys: runway (or score with --capability)"],
  );
}

const CAPABILITY_VALUE = {
  message: "--capability requires a capability name",
  hint: "Pass --capability=<name> if the value begins with --",
} as const;

const BENCHMARKS_VALUE = {
  message: "--benchmarks requires a path to a benchmarks JSON file",
  hint: "Pass --benchmarks=... if the value begins with --",
} as const;

/**
 * Parse a required non-blank text value. A space-separated value that starts
 * with `-` is taken as the next flag, not the value.
 */
function parseTextValue(
  value: string | undefined,
  spaceSeparated: boolean,
  diagnostic: { readonly message: string; readonly hint: string },
): string {
  const trimmed = value?.trim() ?? "";
  if (!trimmed || (spaceSeparated && trimmed.startsWith("-"))) {
    throw new CliError(diagnostic.message, "VALIDATION_ERROR", [
      diagnostic.hint,
    ]);
  }
  return trimmed;
}

function parseDifficultyValue(value: string | undefined): DifficultyTier {
  if (value === "low" || value === "medium" || value === "high") return value;
  throw new CliError(
    "--difficulty requires low, medium, or high",
    "VALIDATION_ERROR",
    ["Example: --difficulty medium"],
  );
}

function parseMinScoreValue(value: string | undefined): number {
  const trimmed = value?.trim() ?? "";
  if (trimmed === "") {
    throw new CliError(
      "--min-score requires a non-negative number",
      "VALIDATION_ERROR",
      ["Example: --min-score 80"],
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new CliError(
      "--min-score requires a non-negative number",
      "VALIDATION_ERROR",
      ["Example: --min-score 80"],
    );
  }
  return parsed;
}

function parseMinRunwayValue(value: string | undefined): number {
  const seconds = parseDurationSeconds(value);
  if (seconds === undefined) {
    throw new CliError(
      "--min-runway requires a non-negative duration such as 0, 900s, 15m, or 1h",
      "VALIDATION_ERROR",
      ["Example: --min-runway 15m"],
    );
  }
  return seconds;
}

/** Largest `--seed`: the seeded draw uses a 32-bit state. */
const MAX_SEED = 4_294_967_295;

function parseSeedValue(value: string | undefined): number {
  const trimmed = value?.trim() ?? "";
  if (!/^\d+$/.test(trimmed)) {
    throw new CliError(
      "--seed requires a non-negative integer",
      "VALIDATION_ERROR",
      ["Example: --seed 42"],
    );
  }
  // The seeded draw keeps 32 bits of the seed, so a larger seed would
  // silently collide with a smaller one; reject it instead.
  const parsed = Number(trimmed);
  if (parsed > MAX_SEED) {
    throw new CliError(
      `--seed requires an integer from 0 to ${MAX_SEED} (got ${trimmed})`,
      "VALIDATION_ERROR",
      ["Example: --seed 42"],
    );
  }
  return parsed;
}

/**
 * Union every `--provider` value in first-seen order. `parseProviders`
 * already de-duplicates within one value; this de-duplicates across repeats,
 * so `--provider zai --provider codex` equals `--provider zai,codex`.
 */
function parseProviderScope(
  values: readonly string[],
  defaultProviders?: readonly ProviderId[],
): { providers: ProviderId[]; namedProviders: boolean } {
  const fallback = (): ProviderId[] =>
    defaultProviders ? [...defaultProviders] : parseProviders(undefined);
  if (values.length === 0) {
    return { providers: fallback(), namedProviders: false };
  }
  try {
    const seen = new Set<ProviderId>();
    const providers: ProviderId[] = [];
    for (const value of values) {
      if (!value.trim()) continue;
      for (const provider of parseProviders(value)) {
        if (seen.has(provider)) continue;
        seen.add(provider);
        providers.push(provider);
      }
    }
    return providers.length > 0
      ? { providers, namedProviders: true }
      : { providers: fallback(), namedProviders: false };
  } catch (error) {
    throw new CliError(
      error instanceof Error ? error.message : "unsupported provider",
      "VALIDATION_ERROR",
      [`Supported providers: ${registeredProviderIds().join(", ")}`],
    );
  }
}
