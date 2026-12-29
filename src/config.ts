import { readFileSync } from "node:fs";
import {
  COST_TIERS,
  isCostTier,
  type CostBands,
  type CostTier,
} from "./cost-tier.js";
import { isEffortPolicy, parseEffort, type Effort } from "./effort.js";
import { CliError } from "./errors.js";
import { expandHome, userConfigFilePath } from "./lib/user-config.js";
import {
  defaultOrcaModelsSettings,
  resolveOrcaModelsSettings,
  type OrcaModelsSettings,
} from "./orca-models.js";
import {
  validateProviderCapabilitiesManifest,
  type ProviderCapabilitiesManifest,
} from "./providers/manifest.js";
import type { BufferRow } from "./reservations.js";
import type { ProviderId, SelectionConfig } from "./types.js";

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

/** Default selection thresholds applied when `config.json` omits `selection` fields. */
export const DEFAULT_SELECTION_CONFIG: Readonly<SelectionConfig> = {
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

/** Per-model local override in `config.json` under `capabilities.modelOverrides`. */
export type CapabilityModelOverride = {
  provider: ProviderId;
  /** Canonical `lab/model` slug from `capabilities.md`. */
  slug: string;
  /** Optional provider-native launch model ID override. */
  id?: string;
  /** Optional human-readable label override. */
  label?: string;
  /** Optional explicit quota scope override (e.g. `gemini`). */
  scope?: string;
  /** Optional explicit model-scoped quota window IDs. */
  windowIds?: string[];
  /** Optional measured average per-task cost override. */
  averageTaskCost?: number;
  /** Optional explicit cost tier override. */
  costTier?: CostTier;
  /** Optional supported efforts override. */
  efforts?: Effort[];
  /** Optional per-effort launch model IDs; its keys are the supported efforts. */
  effortIds?: Partial<Record<Effort, string>>;
};

export type UserCapabilitiesConfig = {
  /** Override URL or local file path for `capabilities.md`. */
  source?: string;
  /** Cache TTL in seconds for remote `capabilities.md` fetches. */
  ttlSeconds?: number;
  /** Per-provider lab/slug/rule mappings extending or overriding bundled manifests. */
  providers?: Record<string, ProviderCapabilitiesManifest>;
  /** Fine-grained per-(provider, slug) overrides. */
  modelOverrides?: CapabilityModelOverride[];
  /** Overlay JSON files loaded after the overlay directory (`capabilities.overlays`). */
  overlays?: string[];
};

export type ModelRunwayConfig = {
  selection: SelectionConfig;
  capabilities: UserCapabilitiesConfig;
  /** The Orca launch-agent model-list check (`orcaModels` in `config.json`). */
  orcaModels: OrcaModelsSettings;
};

/**
 * Load and validate `selection` and `capabilities` sections from
 * `~/.config/model-runway/config.json` (or an explicit path). When the file
 * does not exist, returns defaults with no error. Invalid JSON or invalid
 * `selection` / `capabilities` values fail loudly with `VALIDATION_ERROR`.
 */
export function loadModelRunwayConfig(
  filePath: string = userConfigFilePath(),
): ModelRunwayConfig {
  const resolved = expandHome(filePath);
  let text: string;
  try {
    text = readFileSync(resolved, "utf8");
  } catch (error) {
    if (errorCode(error) === "ENOENT") {
      return defaultModelRunwayConfig();
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(
      `Failed to read config file ${resolved}: ${detail}`,
      "VALIDATION_ERROR",
      [`Check file permissions on ${resolved}`],
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(
      `Invalid JSON in config file ${resolved}: ${detail}`,
      "VALIDATION_ERROR",
      [`Fix the JSON syntax in ${resolved}`],
    );
  }

  if (!isPlainObject(parsed)) {
    throw validationError(resolved, "root value must be a JSON object");
  }

  return {
    selection: validateSelectionConfig(parsed.selection, resolved),
    capabilities: validateCapabilitiesConfig(parsed.capabilities, resolved),
    orcaModels: resolveOrcaModelsSettings(parsed.orcaModels, resolved),
  };
}

export function defaultModelRunwayConfig(): ModelRunwayConfig {
  return {
    selection: {
      ...DEFAULT_SELECTION_CONFIG,
      spendPriorityBands: { ...DEFAULT_SELECTION_CONFIG.spendPriorityBands },
    },
    capabilities: {},
    orcaModels: defaultOrcaModelsSettings(),
  };
}

/** Validate a `selection` config object and apply defaults. */
export function validateSelectionConfig(
  raw: unknown,
  sourcePath?: string,
): SelectionConfig {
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

function validateDispatchSettings(
  raw: Record<string, unknown>,
  sourcePath?: string,
): Partial<SelectionConfig> {
  const result: Partial<SelectionConfig> = {};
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
    const buffers: Partial<Record<CostTier, Partial<BufferRow>>> = {};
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

function validateCapabilitiesConfig(
  raw: unknown,
  sourcePath?: string,
): UserCapabilitiesConfig {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) {
    throw validationError(sourcePath, "`capabilities` must be an object");
  }
  const result: UserCapabilitiesConfig = {};
  if (raw.source !== undefined) {
    if (typeof raw.source !== "string" || !raw.source.trim()) {
      throw validationError(
        sourcePath,
        "`capabilities.source` must be a non-empty URL or file path",
      );
    }
    result.source = raw.source.trim();
  }
  if (raw.ttlSeconds !== undefined) {
    result.ttlSeconds = validateNonNegativeNumber(
      raw.ttlSeconds,
      "capabilities.ttlSeconds",
      sourcePath,
    );
  }
  if (raw.providers !== undefined) {
    if (!isPlainObject(raw.providers)) {
      throw validationError(
        sourcePath,
        "`capabilities.providers` must be an object keyed by provider ID",
      );
    }
    const providers: Record<string, ProviderCapabilitiesManifest> = {};
    for (const [providerId, mapping] of Object.entries(raw.providers)) {
      providers[providerId] = validateProviderCapabilitiesManifest(
        mapping,
        `capabilities.providers.${providerId}`,
        sourcePath ?? "<config>",
      );
    }
    result.providers = providers;
  }
  if (raw.modelOverrides !== undefined) {
    if (!Array.isArray(raw.modelOverrides)) {
      throw validationError(
        sourcePath,
        "`capabilities.modelOverrides` must be an array",
      );
    }
    result.modelOverrides = raw.modelOverrides.map((item, index) =>
      validateModelOverride(
        item,
        `capabilities.modelOverrides[${index}]`,
        sourcePath,
      ),
    );
  }
  if (raw.overlays !== undefined) {
    result.overlays = validateStringArray(
      raw.overlays,
      "capabilities.overlays",
      sourcePath,
    );
  }
  return result;
}

function validateModelOverride(
  raw: unknown,
  field: string,
  sourcePath?: string,
): CapabilityModelOverride {
  if (!isPlainObject(raw)) {
    throw validationError(sourcePath, `\`${field}\` must be an object`);
  }
  const provider = validateNonEmptyString(
    raw.provider,
    `${field}.provider`,
    sourcePath,
  );
  const slug = validateNonEmptyString(raw.slug, `${field}.slug`, sourcePath);
  const id =
    raw.id === undefined
      ? undefined
      : validateNonEmptyString(raw.id, `${field}.id`, sourcePath);
  const label =
    raw.label === undefined
      ? undefined
      : validateNonEmptyString(raw.label, `${field}.label`, sourcePath);
  const scope =
    raw.scope === undefined
      ? undefined
      : validateNonEmptyString(raw.scope, `${field}.scope`, sourcePath);
  const windowIds =
    raw.windowIds === undefined
      ? undefined
      : validateStringArray(raw.windowIds, `${field}.windowIds`, sourcePath);
  const averageTaskCost =
    raw.averageTaskCost === undefined
      ? undefined
      : validateNonNegativeNumber(
          raw.averageTaskCost,
          `${field}.averageTaskCost`,
          sourcePath,
        );
  if (raw.costTier !== undefined && !isCostTier(raw.costTier)) {
    throw validationError(
      sourcePath,
      `\`${field}.costTier\` must be one of ${COST_TIERS.join(", ")}`,
    );
  }
  const costTier = raw.costTier;
  const efforts =
    raw.efforts === undefined
      ? undefined
      : validateEffortsArray(raw.efforts, `${field}.efforts`, sourcePath);
  const effortIds = validateEffortIds(
    raw.effortIds,
    efforts,
    `${field}.effortIds`,
    sourcePath,
  );
  return {
    provider,
    slug,
    ...(id !== undefined ? { id } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(scope !== undefined ? { scope } : {}),
    ...(windowIds !== undefined ? { windowIds } : {}),
    ...(averageTaskCost !== undefined ? { averageTaskCost } : {}),
    ...(costTier !== undefined ? { costTier } : {}),
    ...(efforts !== undefined ? { efforts } : {}),
    ...(effortIds !== undefined ? { effortIds } : {}),
  };
}

function validateEffortIds(
  raw: unknown,
  efforts: readonly Effort[] | undefined,
  field: string,
  sourcePath?: string,
): Partial<Record<Effort, string>> | undefined {
  if (raw === undefined) return undefined;
  if (!isPlainObject(raw)) {
    throw validationError(
      sourcePath,
      `\`${field}\` must be an object mapping effort names to launch model IDs`,
    );
  }
  if (efforts !== undefined && efforts.length > 0) {
    throw validationError(
      sourcePath,
      `\`${field}\` cannot be combined with a non-empty \`${field.replace(/\.effortIds$/, ".efforts")}\` list`,
    );
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) {
    throw validationError(
      sourcePath,
      `\`${field}\` must not be an empty object`,
    );
  }
  const result: Partial<Record<Effort, string>> = {};
  const seenIds = new Set<string>();
  for (const [key, value] of entries) {
    const effort = parseEffort(key);
    if (effort === undefined) {
      throw validationError(
        sourcePath,
        `\`${field}.${key}\` effort name must be one of none, minimal, low, medium, high, xhigh, max`,
      );
    }
    if (result[effort] !== undefined) {
      throw validationError(
        sourcePath,
        `\`${field}\` names effort ${effort} more than once`,
      );
    }
    if (typeof value !== "string" || !value.trim()) {
      throw validationError(
        sourcePath,
        `\`${field}.${key}\` must be a non-empty launch model ID`,
      );
    }
    const launchId = value.trim();
    if (seenIds.has(launchId)) {
      throw validationError(
        sourcePath,
        `\`${field}\` uses launch model ID ${launchId} more than once`,
      );
    }
    seenIds.add(launchId);
    result[effort] = launchId;
  }
  return result;
}

function validateEffortsArray(
  raw: unknown,
  field: string,
  sourcePath?: string,
): Effort[] {
  if (!Array.isArray(raw)) {
    throw validationError(
      sourcePath,
      `\`${field}\` must be an array of effort names`,
    );
  }
  return raw.map((value, index) => {
    const effort = typeof value === "string" ? parseEffort(value) : undefined;
    if (effort === undefined) {
      throw validationError(
        sourcePath,
        `\`${field}[${index}]\` must be one of none, minimal, low, medium, high, xhigh, max`,
      );
    }
    return effort;
  });
}

function validateStringArray(
  raw: unknown,
  field: string,
  sourcePath?: string,
): string[] {
  if (
    !Array.isArray(raw) ||
    !raw.every((item) => typeof item === "string" && item.trim().length > 0)
  ) {
    throw validationError(
      sourcePath,
      `\`${field}\` must be an array of non-empty strings`,
    );
  }
  return raw.map((item) => item.trim());
}

function validateNonEmptyString(
  raw: unknown,
  field: string,
  sourcePath?: string,
): string {
  if (typeof raw !== "string" || !raw.trim()) {
    throw validationError(
      sourcePath,
      `\`${field}\` must be a non-empty string`,
    );
  }
  return raw.trim();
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
): CliError {
  const message = sourcePath
    ? `Invalid config file ${sourcePath}: ${reason}`
    : `Invalid config: ${reason}`;
  return new CliError(message, "VALIDATION_ERROR", [
    sourcePath
      ? `Fix ${sourcePath}`
      : "Check model-runway configuration schema",
  ]);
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
