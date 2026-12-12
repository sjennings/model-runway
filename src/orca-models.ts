import { CliError } from "./errors.js";
import {
  queryOrcaAgentModels,
  type OrcaAgentModelsQuery,
} from "./lib/orca-cli.js";
import type { ProviderId } from "./types.js";

/**
 * The Orca agent(s) a provider can launch through. Mirrors `PROVIDER_AGENTS`
 * in orca-dispatch: any one installed agent is enough, and a provider with no
 * entry here is never checked. Overridable from `config.json`.
 */
export const DEFAULT_PROVIDER_AGENTS: Readonly<
  Record<string, readonly string[]>
> = {
  claude: ["claude"],
  codex: ["pi"],
  zai: ["pi"],
  kimi: ["pi", "kimi"],
  agy: ["antigravity"],
  minimax: ["pi"],
  mimo: ["mimo-code"],
};

/** Pi's provider prefix for each model-runway provider launched through pi. */
export const DEFAULT_PI_PREFIX: Readonly<Record<string, string>> = {
  codex: "openai-codex",
  zai: "zai",
  kimi: "kimi-coding",
  minimax: "minimax",
};

/**
 * model-runway ids that pi lists under another name, keyed by pi prefix.
 * Without an entry, {@link PI_ID_STRIP} applies.
 */
export const DEFAULT_PI_MODEL_MAP: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  "kimi-coding": {
    "kimi-for-coding": "kimi-for-coding",
    "kimi-for-coding-highspeed": "kimi-for-coding-highspeed",
  },
};

/** Prefix stripped from a model-runway id under a pi prefix, keyed by prefix. */
export const PI_ID_STRIP: Readonly<Record<string, string>> = {
  "kimi-coding": "kimi-",
};

/**
 * Effort suffixes an antigravity model id may carry. Orca lists the base ids
 * (`gemini-4-neon`), while model-runway ids may keep the effort
 * (`gemini-4-neon-high`).
 */
export const ANTIGRAVITY_EFFORT_SUFFIXES: readonly string[] = [
  "-none",
  "-minimal",
  "-low",
  "-medium",
  "-high",
  "-xhigh",
  "-max",
];

/** The agent named in a refusal, per provider (`LAUNCH_AGENT` in orca-dispatch). */
export const DEFAULT_LAUNCH_AGENT: Readonly<Record<string, string>> = {
  claude: "claude",
  codex: "pi",
  zai: "pi",
  kimi: "pi",
  minimax: "pi",
  agy: "antigravity",
  mimo: "mimo-code",
};

/** Short by design: a slow orca must never hold up a selection. */
export const DEFAULT_ORCA_TIMEOUT_SECONDS = 10;

export type OrcaModelsSettings = {
  /** Master switch; on by default so existing callers need no new flag. */
  enabled: boolean;
  /** The `orca` binary to run. */
  orca: string;
  timeoutSeconds: number;
  providerAgents: Record<string, string[]>;
  piPrefix: Record<string, string>;
  piModelMap: Record<string, Record<string, string>>;
  agyModelMap: Record<string, string>;
  /** Whether kimi may also launch through the native `kimi` agent. */
  kimiNativeFallback: boolean;
  /** Ids treated as listed although Orca's own list omits them, keyed by agent. */
  unlistedModelsAllowed: Record<string, string[]>;
};

export function defaultOrcaModelsSettings(): OrcaModelsSettings {
  return {
    enabled: true,
    orca: "orca",
    timeoutSeconds: DEFAULT_ORCA_TIMEOUT_SECONDS,
    providerAgents: mapOfLists(DEFAULT_PROVIDER_AGENTS),
    piPrefix: { ...DEFAULT_PI_PREFIX },
    piModelMap: mapOfMaps(DEFAULT_PI_MODEL_MAP),
    agyModelMap: {},
    kimiNativeFallback: true,
    unlistedModelsAllowed: {},
  };
}

/**
 * Validate and apply an `orcaModels` section from `config.json` over the
 * defaults. Unknown keys fail loudly, like the rest of the config file.
 */
export function resolveOrcaModelsSettings(
  raw: unknown,
  sourcePath?: string,
): OrcaModelsSettings {
  const settings = defaultOrcaModelsSettings();
  if (raw === undefined) return settings;
  if (!isPlainObject(raw)) {
    throw validationError(sourcePath, "`orcaModels` must be an object");
  }
  const allowed = new Set([
    "enabled",
    "orca",
    "timeoutSeconds",
    "providerAgents",
    "piPrefix",
    "piModelMap",
    "agyModelMap",
    "kimiNativeFallback",
    "unlistedModelsAllowed",
  ]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw validationError(
        sourcePath,
        `\`orcaModels.${key}\` is not a supported Orca model-check setting`,
      );
    }
  }
  if (raw.enabled !== undefined) {
    if (typeof raw.enabled !== "boolean") {
      throw validationError(
        sourcePath,
        "`orcaModels.enabled` must be a boolean",
      );
    }
    settings.enabled = raw.enabled;
  }
  if (raw.orca !== undefined) {
    settings.orca = nonEmptyString(raw.orca, "orcaModels.orca", sourcePath);
  }
  if (raw.timeoutSeconds !== undefined) {
    const seconds = raw.timeoutSeconds;
    if (
      typeof seconds !== "number" ||
      !Number.isFinite(seconds) ||
      seconds <= 0 ||
      seconds > 120
    ) {
      throw validationError(
        sourcePath,
        "`orcaModels.timeoutSeconds` must be a number of seconds between 0 (exclusive) and 120",
      );
    }
    settings.timeoutSeconds = seconds;
  }
  if (raw.kimiNativeFallback !== undefined) {
    if (typeof raw.kimiNativeFallback !== "boolean") {
      throw validationError(
        sourcePath,
        "`orcaModels.kimiNativeFallback` must be a boolean",
      );
    }
    settings.kimiNativeFallback = raw.kimiNativeFallback;
  }
  if (raw.providerAgents !== undefined) {
    settings.providerAgents = {
      ...settings.providerAgents,
      ...stringListMap(
        raw.providerAgents,
        "orcaModels.providerAgents",
        sourcePath,
      ),
    };
  }
  if (raw.piPrefix !== undefined) {
    settings.piPrefix = {
      ...settings.piPrefix,
      ...stringMap(raw.piPrefix, "orcaModels.piPrefix", sourcePath),
    };
  }
  if (raw.agyModelMap !== undefined) {
    settings.agyModelMap = {
      ...settings.agyModelMap,
      ...stringMap(raw.agyModelMap, "orcaModels.agyModelMap", sourcePath),
    };
  }
  if (raw.piModelMap !== undefined) {
    if (!isPlainObject(raw.piModelMap)) {
      throw validationError(
        sourcePath,
        "`orcaModels.piModelMap` must be an object keyed by pi prefix",
      );
    }
    for (const [prefix, entries] of Object.entries(raw.piModelMap)) {
      settings.piModelMap[prefix] = {
        ...(settings.piModelMap[prefix] ?? {}),
        ...stringMap(entries, `orcaModels.piModelMap.${prefix}`, sourcePath),
      };
    }
  }
  if (raw.unlistedModelsAllowed !== undefined) {
    settings.unlistedModelsAllowed = {
      ...settings.unlistedModelsAllowed,
      ...stringListMap(
        raw.unlistedModelsAllowed,
        "orcaModels.unlistedModelsAllowed",
        sourcePath,
      ),
    };
  }
  return settings;
}

export type OrcaLaunchVariant = {
  agent: string;
  /** The id passed to `--model`, or `null` when the agent takes no model. */
  model: string | null;
};

/** pi's `prefix/id` for a model-runway id under one pi prefix. */
export function piModel(
  prefix: string,
  modelId: string,
  settings: OrcaModelsSettings,
): string {
  const mapped = settings.piModelMap[prefix]?.[modelId];
  if (mapped) return `${prefix}/${mapped}`;
  const strip = PI_ID_STRIP[prefix];
  if (strip && modelId.startsWith(strip) && modelId.length > strip.length) {
    modelId = modelId.slice(strip.length);
  }
  return `${prefix}/${modelId}`;
}

/** The antigravity id for a model-runway id. */
export function agyModel(
  modelId: string,
  settings: OrcaModelsSettings,
): string {
  return settings.agyModelMap[modelId] || modelId;
}

/**
 * The Orca agents a model-runway (provider, id) pair can launch through, best
 * first, mirroring orca-dispatch's `launch_variants()`. An empty list means
 * the provider has no known agent and is never checked.
 */
export function launchVariants(
  provider: string,
  modelId: string,
  settings: OrcaModelsSettings,
): OrcaLaunchVariant[] {
  const agents = settings.providerAgents[provider];
  if (!agents || agents.length === 0) return [];
  const variants: OrcaLaunchVariant[] = [];
  for (const agent of agents) {
    if (agent === "pi") {
      const prefix = settings.piPrefix[provider];
      if (!prefix) continue;
      variants.push({ agent, model: piModel(prefix, modelId, settings) });
    } else if (agent === "antigravity") {
      variants.push({ agent, model: agyModel(modelId, settings) });
    } else if (agent === "kimi" || agent === "mimo-code") {
      // Started without `--model`, so never checked; see `unlistedReason`.
      if (agent === "kimi" && !settings.kimiNativeFallback) continue;
      variants.push({ agent, model: null });
    } else {
      variants.push({ agent, model: modelId });
    }
  }
  return variants;
}

export type OrcaCatalogEntry = Record<string, unknown>;

export type OrcaAgentCatalog = {
  agent: string;
  /**
   * Orca's readable model list for the agent, or `undefined` when the query
   * failed, could not be parsed, or listed nothing. An unreadable catalog
   * never refuses a model.
   */
  models?: OrcaCatalogEntry[];
  /** Why the catalog is unreadable, for the fail-open note. */
  error?: string;
};

export type OrcaLaunchCheck = {
  /** False when the config switch (or the env opt-out) turned the check off. */
  enabled: boolean;
  /** `provider\0id` -> the reason the model cannot be launched. */
  unlisted: Map<string, string>;
  /** One row per agent queried. */
  agents: OrcaAgentCatalog[];
  /** Human-readable fail-open notes, empty when every catalog was readable. */
  notes: string[];
};

/** `provider\0id`, the key `select` matches candidates on. */
export function orcaModelKey(provider: string, modelId: string): string {
  return `${provider}\0${modelId}`;
}

/**
 * Why one launch variant's agent does not list its model, or `undefined` when
 * it does, when the catalog cannot be read, or when the id is explicitly
 * allowed. Matching follows orca-dispatch's 0.2.2 check: an entry matches on
 * `id` or `resolvedModel`, and an antigravity id may carry an effort suffix
 * the listed base id does not.
 */
export function unlistedReason(
  variant: OrcaLaunchVariant,
  modelRunwayId: string,
  catalog: OrcaAgentCatalog | undefined,
  settings: OrcaModelsSettings,
): string | undefined {
  // An agent launched without `--model` (kimi, mimo-code) has no model to
  // check, as in orca-dispatch: it is always launchable.
  const model = variant.model;
  if (model === null) return undefined;
  const allowed = settings.unlistedModelsAllowed[variant.agent] ?? [];
  if (allowed.includes(model)) return undefined;
  if (!catalog || catalog.models === undefined) return undefined;
  const candidates = new Set([model]);
  if (variant.agent === "antigravity") {
    for (const suffix of ANTIGRAVITY_EFFORT_SUFFIXES) {
      if (model.endsWith(suffix) && model.length > suffix.length) {
        candidates.add(model.slice(0, -suffix.length));
      }
    }
  }
  const listed = catalog.models.some(
    (entry) =>
      isPlainObject(entry) &&
      (candidates.has(entry.id as string) ||
        candidates.has(entry.resolvedModel as string)),
  );
  return listed
    ? undefined
    : `Orca's ${variant.agent} does not list model ${model}`;
}

/**
 * Why the Orca agent(s) for `provider` cannot launch `modelId`, or
 * `undefined` when any of them can, when no agent is known, or when every
 * relevant catalog is unreadable.
 */
export function orcaUnlistedReason(
  provider: string,
  modelId: string,
  catalogs: ReadonlyMap<string, OrcaAgentCatalog>,
  settings: OrcaModelsSettings,
): string | undefined {
  const variants = launchVariants(provider, modelId, settings);
  if (variants.length === 0) return undefined;
  let first: string | undefined;
  for (const variant of variants) {
    const reason = unlistedReason(
      variant,
      modelId,
      catalogs.get(variant.agent),
      settings,
    );
    // Any launchable agent keeps the model; a failed query keeps it too.
    if (reason === undefined) return undefined;
    first ??= reason;
  }
  return first;
}

/** Parse `orca agent models --json` stdout into catalog entries. */
export function parseOrcaModelsOutput(
  agent: string,
  stdout: string,
): OrcaAgentCatalog {
  const parsed = parseJsonObject(stdout);
  if (parsed === undefined) {
    return { agent, error: `orca printed no JSON for ${agent}` };
  }
  if (parsed.ok === false) {
    return { agent, error: `orca returned ok:false for ${agent}` };
  }
  const result = isPlainObject(parsed.result) ? parsed.result : undefined;
  const models = result?.models;
  if (!Array.isArray(models)) {
    return { agent, error: `orca listed no models for ${agent}` };
  }
  const entries = models.filter(isPlainObject);
  if (entries.length === 0) {
    // An empty list is not a readable catalog: it must not refuse anything.
    return { agent, error: `orca listed no models for ${agent}` };
  }
  return { agent, models: entries };
}

export type OrcaCatalogQuery = (query: OrcaAgentModelsQuery) => Promise<string>;

const defaultQuery: OrcaCatalogQuery = (query) => queryOrcaAgentModels(query);

/**
 * Check every (provider, id) against the Orca agent(s) that would launch it.
 * Each agent is queried at most once per call. Any query failure, timeout, or
 * unparsable output leaves the catalog unreadable, which fails open: the model
 * is not skipped and the reason is noted.
 */
export async function checkOrcaLaunchable(input: {
  models: readonly { provider: ProviderId | string; id: string }[];
  settings: OrcaModelsSettings;
  query?: OrcaCatalogQuery;
}): Promise<OrcaLaunchCheck> {
  const settings = input.settings;
  if (!settings.enabled) {
    return { enabled: false, unlisted: new Map(), agents: [], notes: [] };
  }
  const query = input.query ?? defaultQuery;

  const agents = new Set<string>();
  for (const model of input.models) {
    for (const variant of launchVariants(model.provider, model.id, settings)) {
      if (variant.model !== null) agents.add(variant.agent);
    }
  }

  const catalogs = new Map<string, OrcaAgentCatalog>();
  const notes: string[] = [];
  for (const agent of agents) {
    let catalog: OrcaAgentCatalog;
    try {
      const stdout = await query({
        agent,
        orca: settings.orca,
        timeoutMs: Math.round(settings.timeoutSeconds * 1000),
      });
      catalog = parseOrcaModelsOutput(agent, stdout);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      catalog = { agent, error: detail };
    }
    if (catalog.error !== undefined) {
      notes.push(
        `Orca model check skipped for ${agent} (${catalog.error}); no model was skipped on its account`,
      );
    }
    catalogs.set(agent, catalog);
  }

  const unlisted = new Map<string, string>();
  for (const model of input.models) {
    const reason = orcaUnlistedReason(
      model.provider,
      model.id,
      catalogs,
      settings,
    );
    if (reason !== undefined) {
      unlisted.set(orcaModelKey(model.provider, model.id), reason);
    }
  }
  return {
    enabled: true,
    unlisted,
    agents: [...catalogs.values()],
    notes,
  };
}

/** The `orcaModels` block attached to a `select` response when the check ran. */
export type OrcaModelsReport = {
  enabled: boolean;
  agents: {
    agent: string;
    /** How many models Orca listed, or `null` when the catalog is unreadable. */
    listed: number | null;
    error?: string;
  }[];
  skipped: { provider: string; id: string; reason: string }[];
  notes: string[];
};

export function orcaModelsReport(check: OrcaLaunchCheck): OrcaModelsReport {
  return {
    enabled: check.enabled,
    agents: check.agents.map((catalog) => ({
      agent: catalog.agent,
      listed: catalog.models ? catalog.models.length : null,
      ...(catalog.error !== undefined ? { error: catalog.error } : {}),
    })),
    skipped: [...check.unlisted.entries()].map(([key, reason]) => {
      const [provider = "", id = ""] = key.split("\0");
      return { provider, id, reason };
    }),
    notes: check.notes,
  };
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  const direct = tryParse(trimmed);
  if (direct !== undefined) return direct;
  // Orca may print a banner before the payload: take the outermost braces.
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start === -1 || end <= start) return undefined;
  return tryParse(trimmed.slice(start, end + 1));
}

function tryParse(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function mapOfLists(
  source: Readonly<Record<string, readonly string[]>>,
): Record<string, string[]> {
  return Object.fromEntries(
    Object.entries(source).map(([key, value]) => [key, [...value]]),
  );
}

function mapOfMaps(
  source: Readonly<Record<string, Readonly<Record<string, string>>>>,
): Record<string, Record<string, string>> {
  return Object.fromEntries(
    Object.entries(source).map(([key, value]) => [key, { ...value }]),
  );
}

function stringMap(
  raw: unknown,
  field: string,
  sourcePath?: string,
): Record<string, string> {
  if (!isPlainObject(raw)) {
    throw validationError(sourcePath, `\`${field}\` must be an object`);
  }
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    out[key] = nonEmptyString(value, `${field}.${key}`, sourcePath);
  }
  return out;
}

function stringListMap(
  raw: unknown,
  field: string,
  sourcePath?: string,
): Record<string, string[]> {
  if (!isPlainObject(raw)) {
    throw validationError(sourcePath, `\`${field}\` must be an object`);
  }
  const out: Record<string, string[]> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (
      !Array.isArray(value) ||
      !value.every((item) => typeof item === "string" && item.trim())
    ) {
      throw validationError(
        sourcePath,
        `\`${field}.${key}\` must be an array of non-empty strings`,
      );
    }
    out[key] = value.map((item) => (item as string).trim());
  }
  return out;
}

function nonEmptyString(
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

function validationError(
  sourcePath: string | undefined,
  reason: string,
): CliError {
  return new CliError(
    sourcePath
      ? `Invalid config file ${sourcePath}: ${reason}`
      : `Invalid config: ${reason}`,
    "VALIDATION_ERROR",
    [
      sourcePath
        ? `Fix ${sourcePath}`
        : "Check model-runway configuration schema",
    ],
  );
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
