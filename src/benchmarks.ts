import { readFileSync } from "node:fs";
import { join } from "node:path";
import { COST_TIERS, isCostTier, type CostBands } from "./cost-tier.js";
import { isEffortPolicy, parseEffort, type Effort } from "./effort.js";
import { CliError } from "./errors.js";
import { configDir, expandHome } from "./lib/user-config.js";
import { isProviderId, registeredProviderIds } from "./providers/index.js";
import {
  type BenchmarkModelEntry,
  type BenchmarkSelectionConfig,
  type BenchmarkThresholds,
  type BenchmarkTierThresholds,
  type BenchmarksConfig,
  type DifficultyTier,
  type ProviderId,
} from "./types.js";

/** Environment variable overriding the default `benchmarks.json` location. */
export const BENCHMARKS_ENV = "MODEL_RUNWAY_BENCHMARKS";

const DIFFICULTY_TIERS = ["low", "medium", "high"] as const;
const TIER_KEY_SET = new Set<string>(DIFFICULTY_TIERS);
const SELECTION_KEY_SET = new Set<string>([
  "minRunwaySeconds",
  "minPercentRemaining",
  "spendPriorityBands",
  "spendPriorityBorderMargin",
  "costRelativeTolerance",
  "costAbsoluteTolerance",
  "costBands",
  "effortPolicy",
  "reservationTtlSeconds",
  "reservationBuffers",
]);
const BUFFER_EFFORT_KEYS = new Set<string>(["low", "medium", "high", "xhigh"]);
const SPEND_PRIORITY_BAND_KEYS = new Set<string>(["surplus", "tight"]);

/** Default selection thresholds applied when `selection` fields are omitted. */
export const DEFAULT_SELECTION_CONFIG: Readonly<BenchmarkSelectionConfig> = {
  minRunwaySeconds: 900,
  minPercentRemaining: 5,
  spendPriorityBands: {
    surplus: 0.25,
    tight: -0.25,
  },
  spendPriorityBorderMargin: 0.1,
  costRelativeTolerance: 0.2,
  costAbsoluteTolerance: 0,
};

/**
 * Resolve the path to `benchmarks.json` in precedence order:
 * `--benchmarks` > `MODEL_RUNWAY_BENCHMARKS` > `$XDG_CONFIG_HOME/model-runway/benchmarks.json`
 * (falling back to `~/.config/model-runway/benchmarks.json`).
 */
export function resolveBenchmarksPath(
  explicitPath?: string,
  environment: Record<string, string | undefined> = process.env,
): string {
  const flagPath = explicitPath?.trim();
  if (flagPath) return expandHome(flagPath);
  const envPath = environment[BENCHMARKS_ENV]?.trim();
  if (envPath) return expandHome(envPath);
  return join(configDir(environment), "benchmarks.json");
}

/**
 * Read and validate `benchmarks.json` without tracing it as a credential input,
 * so fresh-reuse input hashing for provider caches stays unaffected.
 */
export function loadBenchmarks(filePath: string): BenchmarksConfig {
  const resolved = expandHome(filePath);
  let text: string;
  try {
    text = readFileSync(resolved, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      throw new CliError(
        `Benchmarks file not found: ${resolved}`,
        "VALIDATION_ERROR",
        [
          `Create ${resolved}, set ${BENCHMARKS_ENV}, or pass --benchmarks <file>`,
        ],
      );
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(
      `Failed to read benchmarks file ${resolved}: ${detail}`,
      "VALIDATION_ERROR",
      [
        `Check file permissions or pass a readable file with --benchmarks <file>`,
      ],
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(
      `Invalid JSON in benchmarks file ${resolved}: ${detail}`,
      "VALIDATION_ERROR",
      [`Fix the JSON syntax in ${resolved}`],
    );
  }

  return validateBenchmarks(parsed, resolved);
}

/** Validate the full `benchmarks.json` schema and apply selection defaults. */
export function validateBenchmarks(
  raw: unknown,
  sourcePath?: string,
): BenchmarksConfig {
  if (!isPlainObject(raw)) {
    throw validationError(sourcePath, "root value must be a JSON object");
  }

  const thresholds = validateThresholds(raw.thresholds, sourcePath);
  const selection = validateSelection(raw.selection, sourcePath);
  const models = validateModels(raw.models, sourcePath);

  return { thresholds, selection, models };
}

/**
 * Look up the numeric threshold for `(capability, difficulty)` in either flat
 * or capability-keyed `thresholds`. Fails loudly if a keyed table omits the
 * requested capability.
 */
export function resolveDifficultyThreshold(
  thresholds: BenchmarkThresholds,
  capability: string,
  difficulty: DifficultyTier,
  sourcePath?: string,
): number {
  if (isFlatThresholds(thresholds)) {
    return thresholds[difficulty];
  }
  if (!Object.hasOwn(thresholds, capability)) {
    const available = Object.keys(thresholds).sort();
    throw validationError(
      sourcePath,
      `no difficulty thresholds defined for capability "${capability}"`,
      available.length > 0
        ? [`Configured threshold capabilities: ${available.join(", ")}`]
        : undefined,
    );
  }
  return thresholds[capability]![difficulty];
}

function isFlatThresholds(
  thresholds: BenchmarkThresholds,
): thresholds is BenchmarkTierThresholds {
  return (
    Object.hasOwn(thresholds, "low") &&
    typeof (thresholds as Record<string, unknown>).low === "number"
  );
}

function validateThresholds(
  raw: unknown,
  sourcePath?: string,
): BenchmarkThresholds {
  if (!isPlainObject(raw)) {
    throw validationError(sourcePath, "`thresholds` must be an object");
  }
  const keys = Object.keys(raw);
  if (keys.length === 0) {
    throw validationError(sourcePath, "`thresholds` must not be empty");
  }

  const looksFlat =
    keys.some((key) => TIER_KEY_SET.has(key)) &&
    !DIFFICULTY_TIERS.some((tier) => isPlainObject(raw[tier]));

  if (looksFlat) {
    return validateTierThresholds(raw, "thresholds", sourcePath);
  }

  const keyed: Record<string, BenchmarkTierThresholds> = {};
  for (const [capability, value] of Object.entries(raw)) {
    if (!capability.trim() || capability !== capability.trim()) {
      throw validationError(
        sourcePath,
        `threshold capability key ${JSON.stringify(capability)} must be a non-empty trimmed string`,
      );
    }
    setOwnProperty(
      keyed,
      capability,
      validateTierThresholds(value, `thresholds.${capability}`, sourcePath),
    );
  }
  return keyed;
}

function validateTierThresholds(
  raw: unknown,
  path: string,
  sourcePath?: string,
): BenchmarkTierThresholds {
  if (!isPlainObject(raw)) {
    throw validationError(
      sourcePath,
      `\`${path}\` must be an object with numeric low, medium, and high thresholds`,
    );
  }
  for (const key of Object.keys(raw)) {
    if (!TIER_KEY_SET.has(key)) {
      throw validationError(
        sourcePath,
        `\`${path}.${key}\` is not a supported difficulty tier (expected low, medium, high)`,
      );
    }
  }
  const low = validateNonNegativeNumber(raw.low, `${path}.low`, sourcePath);
  const medium = validateNonNegativeNumber(
    raw.medium,
    `${path}.medium`,
    sourcePath,
  );
  const high = validateNonNegativeNumber(raw.high, `${path}.high`, sourcePath);
  if (low > medium || medium > high) {
    throw validationError(
      sourcePath,
      `\`${path}\` must satisfy low <= medium <= high (got low=${low}, medium=${medium}, high=${high})`,
    );
  }
  return { low, medium, high };
}

function validateSelection(
  raw: unknown,
  sourcePath?: string,
): BenchmarkSelectionConfig {
  if (raw === undefined) {
    return {
      ...DEFAULT_SELECTION_CONFIG,
      spendPriorityBands: { ...DEFAULT_SELECTION_CONFIG.spendPriorityBands },
    };
  }
  if (!isPlainObject(raw)) {
    throw validationError(sourcePath, "`selection` must be an object");
  }
  for (const key of Object.keys(raw)) {
    if (!SELECTION_KEY_SET.has(key)) {
      throw validationError(
        sourcePath,
        `\`selection.${key}\` is not a supported selection setting`,
      );
    }
  }

  const minRunwaySeconds =
    raw.minRunwaySeconds === undefined
      ? DEFAULT_SELECTION_CONFIG.minRunwaySeconds
      : validateNonNegativeNumber(
          raw.minRunwaySeconds,
          "selection.minRunwaySeconds",
          sourcePath,
        );

  const minPercentRemaining =
    raw.minPercentRemaining === undefined
      ? DEFAULT_SELECTION_CONFIG.minPercentRemaining
      : validateNonNegativeNumber(
          raw.minPercentRemaining,
          "selection.minPercentRemaining",
          sourcePath,
        );
  if (minPercentRemaining > 100) {
    throw validationError(
      sourcePath,
      "`selection.minPercentRemaining` must be between 0 and 100",
    );
  }

  let surplus = DEFAULT_SELECTION_CONFIG.spendPriorityBands.surplus;
  let tight = DEFAULT_SELECTION_CONFIG.spendPriorityBands.tight;
  if (raw.spendPriorityBands !== undefined) {
    if (!isPlainObject(raw.spendPriorityBands)) {
      throw validationError(
        sourcePath,
        "`selection.spendPriorityBands` must be an object",
      );
    }
    for (const key of Object.keys(raw.spendPriorityBands)) {
      if (!SPEND_PRIORITY_BAND_KEYS.has(key)) {
        throw validationError(
          sourcePath,
          `\`selection.spendPriorityBands.${key}\` is not a supported band cutoff`,
        );
      }
    }
    if (raw.spendPriorityBands.surplus !== undefined) {
      surplus = validateFiniteNumber(
        raw.spendPriorityBands.surplus,
        "selection.spendPriorityBands.surplus",
        sourcePath,
      );
    }
    if (raw.spendPriorityBands.tight !== undefined) {
      tight = validateFiniteNumber(
        raw.spendPriorityBands.tight,
        "selection.spendPriorityBands.tight",
        sourcePath,
      );
    }
  }
  if (tight > surplus) {
    throw validationError(
      sourcePath,
      `\`selection.spendPriorityBands\` must satisfy tight <= surplus (got tight=${tight}, surplus=${surplus})`,
    );
  }

  const spendPriorityBorderMargin =
    raw.spendPriorityBorderMargin === undefined
      ? DEFAULT_SELECTION_CONFIG.spendPriorityBorderMargin
      : validateNonNegativeNumber(
          raw.spendPriorityBorderMargin,
          "selection.spendPriorityBorderMargin",
          sourcePath,
        );

  const costRelativeTolerance =
    raw.costRelativeTolerance === undefined
      ? DEFAULT_SELECTION_CONFIG.costRelativeTolerance
      : validateNonNegativeNumber(
          raw.costRelativeTolerance,
          "selection.costRelativeTolerance",
          sourcePath,
        );

  const costAbsoluteTolerance =
    raw.costAbsoluteTolerance === undefined
      ? DEFAULT_SELECTION_CONFIG.costAbsoluteTolerance
      : validateNonNegativeNumber(
          raw.costAbsoluteTolerance,
          "selection.costAbsoluteTolerance",
          sourcePath,
        );

  return {
    minRunwaySeconds,
    minPercentRemaining,
    spendPriorityBands: { surplus, tight },
    spendPriorityBorderMargin,
    costRelativeTolerance,
    costAbsoluteTolerance,
    ...validateDispatchSettings(raw, sourcePath),
  };
}

/** The optional cost-tier, effort and reservation settings of `selection`. */
function validateDispatchSettings(
  raw: Record<string, unknown>,
  sourcePath?: string,
): Partial<BenchmarkSelectionConfig> {
  const result: Partial<BenchmarkSelectionConfig> = {};
  if (raw.costBands !== undefined) {
    const bands = raw.costBands;
    if (
      !Array.isArray(bands) ||
      bands.length !== 3 ||
      !bands.every(
        (value) =>
          typeof value === "number" && value > 0 && Number.isFinite(value),
      ) ||
      !(bands[0] < bands[1] && bands[1] < bands[2])
    ) {
      throw validationError(
        sourcePath,
        "`selection.costBands` must be three ascending positive numbers, e.g. [1, 5, 12]",
      );
    }
    result.costBands = [bands[0], bands[1], bands[2]] as CostBands;
  }
  if (raw.effortPolicy !== undefined) {
    if (!isEffortPolicy(raw.effortPolicy)) {
      throw validationError(
        sourcePath,
        "`selection.effortPolicy` must be efficient, balanced, or quality",
      );
    }
    result.effortPolicy = raw.effortPolicy;
  }
  if (raw.reservationTtlSeconds !== undefined) {
    const ttl = validateNonNegativeNumber(
      raw.reservationTtlSeconds,
      "selection.reservationTtlSeconds",
      sourcePath,
    );
    if (ttl <= 0) {
      throw validationError(
        sourcePath,
        "`selection.reservationTtlSeconds` must be greater than 0",
      );
    }
    result.reservationTtlSeconds = ttl;
  }
  if (raw.reservationBuffers !== undefined) {
    if (!isPlainObject(raw.reservationBuffers)) {
      throw validationError(
        sourcePath,
        "`selection.reservationBuffers` must be an object keyed by cost tier",
      );
    }
    const buffers: NonNullable<BenchmarkSelectionConfig["reservationBuffers"]> =
      {};
    for (const [tier, row] of Object.entries(raw.reservationBuffers)) {
      if (!isCostTier(tier)) {
        throw validationError(
          sourcePath,
          `\`selection.reservationBuffers.${tier}\` is not a cost tier (${COST_TIERS.join(", ")})`,
        );
      }
      if (!isPlainObject(row)) {
        throw validationError(
          sourcePath,
          `\`selection.reservationBuffers.${tier}\` must be an object keyed by effort`,
        );
      }
      const cells: Record<string, number> = {};
      for (const [effort, points] of Object.entries(row)) {
        if (!BUFFER_EFFORT_KEYS.has(effort)) {
          throw validationError(
            sourcePath,
            `\`selection.reservationBuffers.${tier}.${effort}\` must be low, medium, high, or xhigh`,
          );
        }
        const value = validateNonNegativeNumber(
          points,
          `selection.reservationBuffers.${tier}.${effort}`,
          sourcePath,
        );
        if (value > 100) {
          throw validationError(
            sourcePath,
            `\`selection.reservationBuffers.${tier}.${effort}\` must be at most 100`,
          );
        }
        cells[effort] = value;
      }
      buffers[tier] = cells;
    }
    result.reservationBuffers = buffers;
  }
  return result;
}

function validateModels(
  raw: unknown,
  sourcePath?: string,
): BenchmarkModelEntry[] {
  if (!Array.isArray(raw)) {
    throw validationError(sourcePath, "`models` must be an array");
  }
  const seen = new Set<string>();
  const entries: BenchmarkModelEntry[] = [];

  for (let index = 0; index < raw.length; index++) {
    const item = raw[index];
    const prefix = `models[${index}]`;
    if (!isPlainObject(item)) {
      throw validationError(sourcePath, `\`${prefix}\` must be an object`);
    }

    if (typeof item.provider !== "string" || !isProviderId(item.provider)) {
      throw validationError(
        sourcePath,
        `\`${prefix}.provider\` is unsupported: ${JSON.stringify(item.provider)}`,
        [`Supported providers: ${registeredProviderIds().join(", ")}`],
      );
    }
    const provider = item.provider as ProviderId;

    if (typeof item.id !== "string" || !item.id.trim()) {
      throw validationError(
        sourcePath,
        `\`${prefix}.id\` must be a non-empty string`,
      );
    }
    if (item.id !== item.id.trim()) {
      throw validationError(
        sourcePath,
        `\`${prefix}.id\` ${JSON.stringify(item.id)} must not have leading or trailing whitespace`,
      );
    }
    const id = item.id;

    const identity = `${provider}/${id}`;
    if (seen.has(identity)) {
      throw validationError(
        sourcePath,
        `duplicate model entry "${identity}" in \`models\``,
      );
    }
    seen.add(identity);

    let label: string | undefined;
    if (item.label !== undefined) {
      if (typeof item.label !== "string" || !item.label.trim()) {
        throw validationError(
          sourcePath,
          `\`${prefix}.label\` must be a non-empty string when provided`,
        );
      }
      label = item.label;
    }

    let scope: string | undefined;
    if (item.scope !== undefined) {
      if (typeof item.scope !== "string" || !item.scope.trim()) {
        throw validationError(
          sourcePath,
          `\`${prefix}.scope\` must be a non-empty string when provided`,
        );
      }
      scope = item.scope;
    }

    let windowIds: string[] | undefined;
    if (item.windowIds !== undefined) {
      if (!Array.isArray(item.windowIds)) {
        throw validationError(
          sourcePath,
          `\`${prefix}.windowIds\` must be an array of non-empty strings`,
        );
      }
      windowIds = item.windowIds.map((windowId, windowIndex) => {
        if (typeof windowId !== "string" || !windowId.trim()) {
          throw validationError(
            sourcePath,
            `\`${prefix}.windowIds[${windowIndex}]\` must be a non-empty string`,
          );
        }
        return windowId;
      });
    }

    if (!isPlainObject(item.scores)) {
      throw validationError(
        sourcePath,
        `\`${prefix}.scores\` must be an object mapping capability names to non-negative numbers`,
      );
    }
    const scores: Record<string, number> = {};
    for (const [capability, score] of Object.entries(item.scores)) {
      if (!capability.trim() || capability !== capability.trim()) {
        throw validationError(
          sourcePath,
          `\`${prefix}.scores\` capability key ${JSON.stringify(capability)} must be a non-empty trimmed string`,
        );
      }
      setOwnProperty(
        scores,
        capability,
        validateNonNegativeNumber(
          score,
          `${prefix}.scores.${capability}`,
          sourcePath,
        ),
      );
    }

    let averageTaskCost: number | undefined;
    if (item.averageTaskCost !== undefined) {
      averageTaskCost = validateNonNegativeNumber(
        item.averageTaskCost,
        `${prefix}.averageTaskCost`,
        sourcePath,
      );
    }

    const pricing = validatePricing(item.pricing, prefix, sourcePath);

    if (item.costTier !== undefined && !isCostTier(item.costTier)) {
      throw validationError(
        sourcePath,
        `\`${prefix}.costTier\` must be one of ${COST_TIERS.join(", ")}`,
      );
    }
    const costTier = item.costTier;

    let efforts: Effort[] | undefined;
    if (item.efforts !== undefined) {
      if (!Array.isArray(item.efforts)) {
        throw validationError(
          sourcePath,
          `\`${prefix}.efforts\` must be an array of effort names`,
        );
      }
      efforts = item.efforts.map((value, effortIndex) => {
        const effort =
          typeof value === "string" ? parseEffort(value) : undefined;
        if (effort === undefined) {
          throw validationError(
            sourcePath,
            `\`${prefix}.efforts[${effortIndex}]\` must be one of none, minimal, low, medium, high, xhigh, max`,
          );
        }
        return effort;
      });
    }

    entries.push({
      provider,
      id,
      ...(label !== undefined ? { label } : {}),
      ...(scope !== undefined ? { scope } : {}),
      ...(windowIds !== undefined ? { windowIds } : {}),
      scores,
      ...(averageTaskCost !== undefined ? { averageTaskCost } : {}),
      ...(pricing !== undefined ? { pricing } : {}),
      ...(costTier !== undefined ? { costTier } : {}),
      ...(efforts !== undefined ? { efforts } : {}),
    });
  }

  return entries;
}

function validatePricing(
  raw: unknown,
  prefix: string,
  sourcePath?: string,
): BenchmarkModelEntry["pricing"] {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw validationError(
      sourcePath,
      `\`${prefix}.pricing\` must be an object with inputPerM and outputPerM`,
    );
  }
  for (const key of Object.keys(raw)) {
    if (key !== "inputPerM" && key !== "outputPerM") {
      throw validationError(
        sourcePath,
        `\`${prefix}.pricing.${key}\` is not a supported pricing field`,
      );
    }
  }
  return {
    inputPerM: validateNonNegativeNumber(
      raw.inputPerM,
      `${prefix}.pricing.inputPerM`,
      sourcePath,
    ),
    outputPerM: validateNonNegativeNumber(
      raw.outputPerM,
      `${prefix}.pricing.outputPerM`,
      sourcePath,
    ),
  };
}

function validateFiniteNumber(
  value: unknown,
  path: string,
  sourcePath?: string,
): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw validationError(sourcePath, `\`${path}\` must be a finite number`);
  }
  return value;
}

function validateNonNegativeNumber(
  value: unknown,
  path: string,
  sourcePath?: string,
): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw validationError(
      sourcePath,
      `\`${path}\` must be a finite non-negative number`,
    );
  }
  return value;
}

function validationError(
  sourcePath: string | undefined,
  reason: string,
  hints?: string[],
): CliError {
  const message = sourcePath
    ? `Invalid benchmarks file ${sourcePath}: ${reason}`
    : `Invalid benchmarks config: ${reason}`;
  return new CliError(
    message,
    "VALIDATION_ERROR",
    hints ?? [
      sourcePath
        ? `Fix ${sourcePath} or pass another file with --benchmarks <file>`
        : "Check benchmarks configuration schema",
    ],
  );
}

function setOwnProperty<T>(
  target: Record<string, T>,
  key: string,
  value: T,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string | undefined {
  return error &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}
