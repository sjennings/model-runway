import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEffort, type Effort } from "../effort.js";
import { CliError } from "../errors.js";
import { configDir, expandHome } from "../lib/user-config.js";
import type { ProviderId, QuotaWindow } from "../types.js";

type QuotaWindowKind = QuotaWindow["kind"];

/** Environment variable overriding the user providers directory. */
export const PROVIDERS_DIR_ENV = "MODEL_RUNWAY_PROVIDERS_DIR";

const PROVIDER_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,31}$/;
const ENV_VAR_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WINDOW_KINDS = new Set<string>([
  "session",
  "weekly",
  "monthly",
  "credits",
  "model",
  "unknown",
]);
const SEMANTICS_MODES = new Set<string>([
  "all_models",
  "per_window",
  "credits_only",
  "unknown",
]);

export type TuiAccentSpec = {
  rgb: [number, number, number];
  ansi16: string;
  bold?: boolean;
};

export type ProviderTuiConfig = {
  dark?: TuiAccentSpec;
  light?: TuiAccentSpec;
};

export type AuthSourceManifest =
  | {
      type: "env";
      var: string;
      sourceName?: string;
    }
  | {
      type: "pi";
      providerId: string;
      sourceName?: string;
    }
  | {
      type: "json-file";
      path: string;
      pointer: string;
      sourceName?: string;
    };

export type ValueExtractor = {
  path: string;
  scale?: "percent" | "fraction";
  equals?: string | number | boolean | null;
};

export type CreditsArrayExtractor = {
  path: string;
  matchField: string;
  matchValues: string[];
  amountPath: string;
  unitMap?: Record<string, "usd" | "credits">;
};

export type CreditsExtractor = {
  remaining?: ValueExtractor;
  unlimited?: ValueExtractor;
  unit?: "usd" | "credits";
  array?: CreditsArrayExtractor;
};

export type WindowExtractor = {
  id: string;
  label: string;
  kind: QuotaWindowKind;
  percentUsed?: ValueExtractor;
  percentRemaining?: ValueExtractor;
  used?: ValueExtractor;
  remaining?: ValueExtractor;
  limit?: ValueExtractor;
  spentUsd?: ValueExtractor;
  limitUsd?: ValueExtractor;
  windowSeconds?: number | ValueExtractor;
  startsAt?: ValueExtractor;
  resetsAt?: ValueExtractor;
  resetText?: ValueExtractor;
};

export type WindowListExtractor = {
  path: string;
  idPath: string;
  idPrefix?: string;
  labelPath?: string;
  kind?: QuotaWindowKind;
  percentUsed?: ValueExtractor;
  percentRemaining?: ValueExtractor;
  used?: ValueExtractor;
  remaining?: ValueExtractor;
  limit?: ValueExtractor;
  windowSeconds?: number | ValueExtractor;
  startsAt?: ValueExtractor;
  resetsAt?: ValueExtractor;
  resetText?: ValueExtractor;
};

export type HttpRequestManifest = {
  url: string;
  method?: "GET" | "POST";
  headers?: Record<string, string>;
  body?: unknown;
  timeoutMs?: number;
};

export type HttpResponseManifest = {
  plan?: ValueExtractor;
  accountId?: ValueExtractor;
  credits?: CreditsExtractor;
  windows?: WindowExtractor[];
  windowList?: WindowListExtractor;
};

export type ProviderSemanticsManifest = {
  mode: "all_models" | "per_window" | "credits_only" | "unknown";
  description?: string;
  requiredWindowIds?: string[];
};

export type ManifestCapabilityModelRule = {
  /** Exact model name/slug or wildcard glob (e.g. `claude-fable-*`, `gemini-*`). */
  match: string;
  /** Optional provider-native launch model ID override. */
  id?: string;
  /** Optional quota scope name (e.g. `gemini` for Antigravity). */
  scope?: string;
  /** Optional model-scoped quota window IDs (e.g. `["model:fable"]`). */
  windowIds?: string[];
  /** Optional supported reasoning efforts override. */
  efforts?: Effort[];
};

export type ProviderCapabilitiesManifest = {
  /**
   * Lab prefixes from `capabilities.md` served by this provider
   * (e.g. `["anthropic"]`, or `["*"]` for multi-lab aggregators).
   */
  labs?: string[];
  /** Explicit `lab/model` slugs from `capabilities.md` served by this provider. */
  slugs?: string[];
  /**
   * How to derive the provider model ID from `lab/model`:
   * `"model"` (default) strips the lab prefix; `"slug"` keeps `lab/model`.
   */
  idFormat?: "model" | "slug";
  /** Default quota scope when no model-specific window or rule matches. */
  defaultScope?: string;
  /** Per-model scope, windowId, id, or effort rules. */
  modelRules?: ManifestCapabilityModelRule[];
};

export type ProviderManifest = {
  schemaVersion: 1;
  id: ProviderId;
  label: string;
  order?: number;
  enabled?: boolean;
  adapter: "builtin" | "http-json" | "auth-only";
  builtin?: string;
  tui?: ProviderTuiConfig;
  auth?: AuthSourceManifest[];
  request?: HttpRequestManifest;
  response?: HttpResponseManifest;
  semantics?: ProviderSemanticsManifest;
  capabilities?: ProviderCapabilitiesManifest;
  /** Internal provenance metadata (not serialized). */
  sourcePath?: string;
  origin?: "bundled" | "user";
};

/** Resolve the bundled `providers/` directory shipped with model-runway. */
export function bundledProvidersDir(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const candidate of [
    resolve(here, "../../providers"),
    resolve(here, "../../../providers"),
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return resolve(here, "../../providers");
}

/**
 * Resolve the user-defined providers directory:
 * `$MODEL_RUNWAY_PROVIDERS_DIR` > `$XDG_CONFIG_HOME/model-runway/providers` > `~/.config/model-runway/providers`.
 */
export function userProvidersDir(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const explicit = environment[PROVIDERS_DIR_ENV]?.trim();
  if (explicit) return expandHome(explicit);
  return join(configDir(environment), "providers");
}

/** Load and validate a single JSON manifest file. */
export function loadManifestFile(
  filePath: string,
  origin: "bundled" | "user",
): ProviderManifest {
  let text: string;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(
      `Failed to read provider manifest ${filePath}: ${detail}`,
      "VALIDATION_ERROR",
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(
      `Invalid JSON in provider manifest ${filePath}: ${detail}`,
      "VALIDATION_ERROR",
    );
  }
  return validateProviderManifest(raw, filePath, origin);
}

/** Validate a parsed provider manifest object. */
export function validateProviderManifest(
  raw: unknown,
  sourcePath = "<manifest>",
  origin: "bundled" | "user" = "user",
): ProviderManifest {
  if (!isPlainObject(raw)) {
    throw manifestError(sourcePath, "root value must be a JSON object");
  }
  if (raw.schemaVersion !== 1) {
    throw manifestError(sourcePath, "`schemaVersion` must be 1");
  }
  const id = requireNonEmptyString(raw.id, "id", sourcePath);
  if (!PROVIDER_ID_PATTERN.test(id)) {
    throw manifestError(
      sourcePath,
      "`id` must match /^[a-z0-9][a-z0-9-]{0,31}$/",
    );
  }
  const label = requireNonEmptyString(raw.label, "label", sourcePath);
  const order =
    raw.order === undefined
      ? undefined
      : requireFiniteNumber(raw.order, "order", sourcePath);
  const enabled =
    raw.enabled === undefined
      ? true
      : requireBoolean(raw.enabled, "enabled", sourcePath);

  const adapter = raw.adapter;
  if (
    adapter !== "builtin" &&
    adapter !== "http-json" &&
    adapter !== "auth-only"
  ) {
    throw manifestError(
      sourcePath,
      '`adapter` must be "builtin", "http-json", or "auth-only"',
    );
  }

  const builtin =
    raw.builtin === undefined
      ? undefined
      : requireNonEmptyString(raw.builtin, "builtin", sourcePath);
  const tui =
    raw.tui === undefined ? undefined : validateTui(raw.tui, sourcePath);
  const auth =
    raw.auth === undefined ? undefined : validateAuthList(raw.auth, sourcePath);
  const request =
    raw.request === undefined
      ? undefined
      : validateRequest(raw.request, sourcePath);
  const response =
    raw.response === undefined
      ? undefined
      : validateResponse(raw.response, sourcePath);
  const semantics =
    raw.semantics === undefined
      ? undefined
      : validateSemantics(raw.semantics, sourcePath);
  const capabilities =
    raw.capabilities === undefined
      ? undefined
      : validateProviderCapabilitiesManifest(
          raw.capabilities,
          "capabilities",
          sourcePath,
        );

  if (enabled && (adapter === "http-json" || adapter === "auth-only")) {
    if (!auth || auth.length === 0) {
      throw manifestError(
        sourcePath,
        `\`auth\` must be a non-empty array for adapter "${adapter}"`,
      );
    }
  }
  if (enabled && adapter === "http-json") {
    if (!request) {
      throw manifestError(
        sourcePath,
        '`request` is required for adapter "http-json"',
      );
    }
    if (!response) {
      throw manifestError(
        sourcePath,
        '`response` is required for adapter "http-json"',
      );
    }
  }

  return {
    schemaVersion: 1,
    id,
    label,
    ...(order !== undefined ? { order } : {}),
    enabled,
    adapter,
    ...(builtin !== undefined ? { builtin } : {}),
    ...(tui !== undefined ? { tui } : {}),
    ...(auth !== undefined ? { auth } : {}),
    ...(request !== undefined ? { request } : {}),
    ...(response !== undefined ? { response } : {}),
    ...(semantics !== undefined ? { semantics } : {}),
    ...(capabilities !== undefined ? { capabilities } : {}),
    sourcePath,
    origin,
  };
}

/** Load all `.json` provider manifests from a directory (sorted by filename). */
export function loadManifestDirectory(
  directory: string,
  origin: "bundled" | "user",
): ProviderManifest[] {
  if (!existsSync(directory)) return [];
  const entries = readdirSync(directory)
    .filter((name) => name.endsWith(".json") && !name.startsWith("."))
    .sort();
  return entries.map((name) => loadManifestFile(join(directory, name), origin));
}

/**
 * Load bundled manifests and merge any user-defined overrides/additions.
 * Disabled manifests (`enabled: false`) are omitted from the returned list.
 */
export function loadMergedProviderManifests(
  options: {
    bundledDir?: string;
    userDir?: string;
    environment?: Readonly<Record<string, string | undefined>>;
  } = {},
): ProviderManifest[] {
  const env = options.environment ?? process.env;
  const bundled = loadManifestDirectory(
    options.bundledDir ?? bundledProvidersDir(),
    "bundled",
  );
  const user = loadManifestDirectory(
    options.userDir ?? userProvidersDir(env),
    "user",
  );

  const byId = new Map<string, ProviderManifest>();
  for (const manifest of bundled) {
    byId.set(manifest.id, manifest);
  }
  for (const manifest of user) {
    const existing = byId.get(manifest.id);
    if (existing && manifest.enabled === false) {
      byId.delete(manifest.id);
      continue;
    }
    if (manifest.enabled === false) {
      continue;
    }
    // Preserve bundled order when a user overrides a bundled provider without
    // specifying an explicit order.
    byId.set(manifest.id, {
      ...manifest,
      order: manifest.order ?? existing?.order,
    });
  }

  return [...byId.values()]
    .filter((manifest) => manifest.enabled !== false)
    .sort((left, right) => {
      const leftOrder = left.order ?? 1000;
      const rightOrder = right.order ?? 1000;
      if (leftOrder !== rightOrder) return leftOrder - rightOrder;
      return left.id.localeCompare(right.id);
    });
}

/** Collect environment variable names referenced by declarative `auth[]` sources. */
export function manifestCredentialEnvVars(
  manifests: readonly ProviderManifest[],
): string[] {
  const vars = new Set<string>();
  for (const manifest of manifests) {
    for (const source of manifest.auth ?? []) {
      if (source.type === "env") {
        vars.add(source.var);
      }
    }
  }
  return [...vars].sort();
}

let activeManifests: ProviderManifest[] | undefined;
const activeManifestsById = new Map<string, ProviderManifest>();

/** Store the active loaded manifests (called by `reloadProviders`). */
export function setActiveProviderManifests(
  manifests: readonly ProviderManifest[],
): void {
  activeManifests = [...manifests];
  activeManifestsById.clear();
  for (const manifest of activeManifests) {
    activeManifestsById.set(manifest.id, manifest);
  }
}

/** Return the active loaded manifests, initializing from disk on first access. */
export function getActiveProviderManifests(): readonly ProviderManifest[] {
  if (!activeManifests) {
    setActiveProviderManifests(loadMergedProviderManifests());
  }
  return activeManifests!;
}

/** Look up an active loaded provider manifest by ID. */
export function getActiveProviderManifest(
  id: string,
): ProviderManifest | undefined {
  if (!activeManifests) {
    setActiveProviderManifests(loadMergedProviderManifests());
  }
  return activeManifestsById.get(id);
}

function validateTui(raw: unknown, sourcePath: string): ProviderTuiConfig {
  if (!isPlainObject(raw)) {
    throw manifestError(sourcePath, "`tui` must be an object");
  }
  return {
    ...(raw.dark !== undefined
      ? { dark: validateAccent(raw.dark, "tui.dark", sourcePath) }
      : {}),
    ...(raw.light !== undefined
      ? { light: validateAccent(raw.light, "tui.light", sourcePath) }
      : {}),
  };
}

function validateAccent(
  raw: unknown,
  field: string,
  sourcePath: string,
): TuiAccentSpec {
  if (!isPlainObject(raw)) {
    throw manifestError(sourcePath, `\`${field}\` must be an object`);
  }
  if (
    !Array.isArray(raw.rgb) ||
    raw.rgb.length !== 3 ||
    !raw.rgb.every(
      (n) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 255,
    )
  ) {
    throw manifestError(
      sourcePath,
      `\`${field}.rgb\` must be a 3-element integer array [0..255]`,
    );
  }
  const ansi16 = requireNonEmptyString(
    raw.ansi16,
    `${field}.ansi16`,
    sourcePath,
  );
  const bold =
    raw.bold === undefined
      ? undefined
      : requireBoolean(raw.bold, `${field}.bold`, sourcePath);
  return {
    rgb: [raw.rgb[0], raw.rgb[1], raw.rgb[2]],
    ansi16,
    ...(bold !== undefined ? { bold } : {}),
  };
}

function validateAuthList(
  raw: unknown,
  sourcePath: string,
): AuthSourceManifest[] {
  if (!Array.isArray(raw)) {
    throw manifestError(sourcePath, "`auth` must be an array");
  }
  return raw.map((item, index) => {
    const field = `auth[${index}]`;
    if (!isPlainObject(item)) {
      throw manifestError(sourcePath, `\`${field}\` must be an object`);
    }
    const sourceName =
      item.sourceName === undefined
        ? undefined
        : requireNonEmptyString(
            item.sourceName,
            `${field}.sourceName`,
            sourcePath,
          );
    if (item.type === "env") {
      const envVar = requireNonEmptyString(
        item.var,
        `${field}.var`,
        sourcePath,
      );
      if (!ENV_VAR_PATTERN.test(envVar)) {
        throw manifestError(
          sourcePath,
          `\`${field}.var\` must be a valid environment variable name`,
        );
      }
      return {
        type: "env",
        var: envVar,
        ...(sourceName ? { sourceName } : {}),
      };
    }
    if (item.type === "pi") {
      const providerId = requireNonEmptyString(
        item.providerId,
        `${field}.providerId`,
        sourcePath,
      );
      return {
        type: "pi",
        providerId,
        ...(sourceName ? { sourceName } : {}),
      };
    }
    if (item.type === "json-file") {
      const path = requireNonEmptyString(
        item.path,
        `${field}.path`,
        sourcePath,
      );
      const pointer = requireNonEmptyString(
        item.pointer,
        `${field}.pointer`,
        sourcePath,
      );
      return {
        type: "json-file",
        path,
        pointer,
        ...(sourceName ? { sourceName } : {}),
      };
    }
    throw manifestError(
      sourcePath,
      `\`${field}.type\` must be "env", "pi", or "json-file"`,
    );
  });
}

function validateRequest(
  raw: unknown,
  sourcePath: string,
): HttpRequestManifest {
  if (!isPlainObject(raw)) {
    throw manifestError(sourcePath, "`request` must be an object");
  }
  const url = requireNonEmptyString(raw.url, "request.url", sourcePath);
  validateSafeEndpointUrl(url, sourcePath);

  const method =
    raw.method === undefined
      ? "GET"
      : raw.method === "GET" || raw.method === "POST"
        ? raw.method
        : (() => {
            throw manifestError(
              sourcePath,
              '`request.method` must be "GET" or "POST"',
            );
          })();

  let headers: Record<string, string> | undefined;
  if (raw.headers !== undefined) {
    if (!isPlainObject(raw.headers)) {
      throw manifestError(sourcePath, "`request.headers` must be an object");
    }
    headers = {};
    for (const [key, value] of Object.entries(raw.headers)) {
      if (typeof value !== "string") {
        throw manifestError(
          sourcePath,
          `\`request.headers.${key}\` must be a string`,
        );
      }
      headers[key] = value;
    }
  }

  let timeoutMs: number | undefined;
  if (raw.timeoutMs !== undefined) {
    timeoutMs = requireFiniteNumber(
      raw.timeoutMs,
      "request.timeoutMs",
      sourcePath,
    );
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 60_000) {
      throw manifestError(
        sourcePath,
        "`request.timeoutMs` must be an integer between 100 and 60000",
      );
    }
  }

  return {
    url,
    method,
    ...(headers ? { headers } : {}),
    ...(raw.body !== undefined ? { body: raw.body } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

function validateSafeEndpointUrl(url: string, sourcePath: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw manifestError(sourcePath, "`request.url` must be a valid URL");
  }
  if (parsed.protocol === "https:") return;
  if (
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]")
  ) {
    return;
  }
  throw manifestError(
    sourcePath,
    "`request.url` must use https:// (or http://localhost for local endpoints)",
  );
}

function validateResponse(
  raw: unknown,
  sourcePath: string,
): HttpResponseManifest {
  if (!isPlainObject(raw)) {
    throw manifestError(sourcePath, "`response` must be an object");
  }
  return {
    ...(raw.plan !== undefined
      ? { plan: validateExtractor(raw.plan, "response.plan", sourcePath) }
      : {}),
    ...(raw.accountId !== undefined
      ? {
          accountId: validateExtractor(
            raw.accountId,
            "response.accountId",
            sourcePath,
          ),
        }
      : {}),
    ...(raw.credits !== undefined
      ? { credits: validateCredits(raw.credits, sourcePath) }
      : {}),
    ...(raw.windows !== undefined
      ? { windows: validateWindows(raw.windows, sourcePath) }
      : {}),
    ...(raw.windowList !== undefined
      ? { windowList: validateWindowList(raw.windowList, sourcePath) }
      : {}),
  };
}

function validateExtractor(
  raw: unknown,
  field: string,
  sourcePath: string,
): ValueExtractor {
  if (typeof raw === "string") {
    const path = requireNonEmptyString(raw, field, sourcePath);
    return { path };
  }
  if (!isPlainObject(raw)) {
    throw manifestError(
      sourcePath,
      `\`${field}\` must be a path string or extractor object`,
    );
  }
  const path = requireNonEmptyString(raw.path, `${field}.path`, sourcePath);
  const scale =
    raw.scale === undefined
      ? undefined
      : raw.scale === "percent" || raw.scale === "fraction"
        ? raw.scale
        : (() => {
            throw manifestError(
              sourcePath,
              `\`${field}.scale\` must be "percent" or "fraction"`,
            );
          })();
  const equals =
    raw.equals === undefined
      ? undefined
      : typeof raw.equals === "string" ||
          typeof raw.equals === "number" ||
          typeof raw.equals === "boolean" ||
          raw.equals === null
        ? raw.equals
        : (() => {
            throw manifestError(
              sourcePath,
              `\`${field}.equals\` must be a JSON scalar`,
            );
          })();
  return {
    path,
    ...(scale !== undefined ? { scale } : {}),
    ...(equals !== undefined ? { equals } : {}),
  };
}

function validateNumberOrExtractor(
  raw: unknown,
  field: string,
  sourcePath: string,
): number | ValueExtractor {
  if (typeof raw === "number") {
    return requireFiniteNumber(raw, field, sourcePath);
  }
  return validateExtractor(raw, field, sourcePath);
}

function validateCredits(raw: unknown, sourcePath: string): CreditsExtractor {
  if (!isPlainObject(raw)) {
    throw manifestError(sourcePath, "`response.credits` must be an object");
  }
  const unit =
    raw.unit === undefined
      ? undefined
      : raw.unit === "usd" || raw.unit === "credits"
        ? raw.unit
        : (() => {
            throw manifestError(
              sourcePath,
              '`response.credits.unit` must be "usd" or "credits"',
            );
          })();
  let array: CreditsArrayExtractor | undefined;
  if (raw.array !== undefined) {
    if (!isPlainObject(raw.array)) {
      throw manifestError(
        sourcePath,
        "`response.credits.array` must be an object",
      );
    }
    const path = requireNonEmptyString(
      raw.array.path,
      "response.credits.array.path",
      sourcePath,
    );
    const matchField = requireNonEmptyString(
      raw.array.matchField,
      "response.credits.array.matchField",
      sourcePath,
    );
    if (
      !Array.isArray(raw.array.matchValues) ||
      raw.array.matchValues.length === 0 ||
      !raw.array.matchValues.every((v) => typeof v === "string" && v.length > 0)
    ) {
      throw manifestError(
        sourcePath,
        "`response.credits.array.matchValues` must be a non-empty string array",
      );
    }
    const amountPath = requireNonEmptyString(
      raw.array.amountPath,
      "response.credits.array.amountPath",
      sourcePath,
    );
    let unitMap: Record<string, "usd" | "credits"> | undefined;
    if (raw.array.unitMap !== undefined) {
      if (!isPlainObject(raw.array.unitMap)) {
        throw manifestError(
          sourcePath,
          "`response.credits.array.unitMap` must be an object",
        );
      }
      unitMap = {};
      for (const [key, value] of Object.entries(raw.array.unitMap)) {
        if (value !== "usd" && value !== "credits") {
          throw manifestError(
            sourcePath,
            `\`response.credits.array.unitMap.${key}\` must be "usd" or "credits"`,
          );
        }
        unitMap[key] = value;
      }
    }
    array = {
      path,
      matchField,
      matchValues: raw.array.matchValues as string[],
      amountPath,
      ...(unitMap ? { unitMap } : {}),
    };
  }
  return {
    ...(raw.remaining !== undefined
      ? {
          remaining: validateExtractor(
            raw.remaining,
            "response.credits.remaining",
            sourcePath,
          ),
        }
      : {}),
    ...(raw.unlimited !== undefined
      ? {
          unlimited: validateExtractor(
            raw.unlimited,
            "response.credits.unlimited",
            sourcePath,
          ),
        }
      : {}),
    ...(unit ? { unit } : {}),
    ...(array ? { array } : {}),
  };
}

function validateWindows(raw: unknown, sourcePath: string): WindowExtractor[] {
  if (!Array.isArray(raw)) {
    throw manifestError(sourcePath, "`response.windows` must be an array");
  }
  return raw.map((item, index) => {
    const field = `response.windows[${index}]`;
    if (!isPlainObject(item)) {
      throw manifestError(sourcePath, `\`${field}\` must be an object`);
    }
    const id = requireNonEmptyString(item.id, `${field}.id`, sourcePath);
    const label = requireNonEmptyString(
      item.label,
      `${field}.label`,
      sourcePath,
    );
    const kind = requireWindowKind(item.kind, `${field}.kind`, sourcePath);
    return {
      id,
      label,
      kind,
      ...(item.percentUsed !== undefined
        ? {
            percentUsed: validateExtractor(
              item.percentUsed,
              `${field}.percentUsed`,
              sourcePath,
            ),
          }
        : {}),
      ...(item.percentRemaining !== undefined
        ? {
            percentRemaining: validateExtractor(
              item.percentRemaining,
              `${field}.percentRemaining`,
              sourcePath,
            ),
          }
        : {}),
      ...(item.used !== undefined
        ? { used: validateExtractor(item.used, `${field}.used`, sourcePath) }
        : {}),
      ...(item.remaining !== undefined
        ? {
            remaining: validateExtractor(
              item.remaining,
              `${field}.remaining`,
              sourcePath,
            ),
          }
        : {}),
      ...(item.limit !== undefined
        ? { limit: validateExtractor(item.limit, `${field}.limit`, sourcePath) }
        : {}),
      ...(item.spentUsd !== undefined
        ? {
            spentUsd: validateExtractor(
              item.spentUsd,
              `${field}.spentUsd`,
              sourcePath,
            ),
          }
        : {}),
      ...(item.limitUsd !== undefined
        ? {
            limitUsd: validateExtractor(
              item.limitUsd,
              `${field}.limitUsd`,
              sourcePath,
            ),
          }
        : {}),
      ...(item.windowSeconds !== undefined
        ? {
            windowSeconds: validateNumberOrExtractor(
              item.windowSeconds,
              `${field}.windowSeconds`,
              sourcePath,
            ),
          }
        : {}),
      ...(item.startsAt !== undefined
        ? {
            startsAt: validateExtractor(
              item.startsAt,
              `${field}.startsAt`,
              sourcePath,
            ),
          }
        : {}),
      ...(item.resetsAt !== undefined
        ? {
            resetsAt: validateExtractor(
              item.resetsAt,
              `${field}.resetsAt`,
              sourcePath,
            ),
          }
        : {}),
      ...(item.resetText !== undefined
        ? {
            resetText: validateExtractor(
              item.resetText,
              `${field}.resetText`,
              sourcePath,
            ),
          }
        : {}),
    };
  });
}

function validateWindowList(
  raw: unknown,
  sourcePath: string,
): WindowListExtractor {
  const field = "response.windowList";
  if (!isPlainObject(raw)) {
    throw manifestError(sourcePath, `\`${field}\` must be an object`);
  }
  const path = requireNonEmptyString(raw.path, `${field}.path`, sourcePath);
  const idPath = requireNonEmptyString(
    raw.idPath,
    `${field}.idPath`,
    sourcePath,
  );
  const idPrefix =
    raw.idPrefix === undefined
      ? undefined
      : requireNonEmptyString(raw.idPrefix, `${field}.idPrefix`, sourcePath);
  const labelPath =
    raw.labelPath === undefined
      ? undefined
      : requireNonEmptyString(raw.labelPath, `${field}.labelPath`, sourcePath);
  const kind =
    raw.kind === undefined
      ? undefined
      : requireWindowKind(raw.kind, `${field}.kind`, sourcePath);
  return {
    path,
    idPath,
    ...(idPrefix ? { idPrefix } : {}),
    ...(labelPath ? { labelPath } : {}),
    ...(kind ? { kind } : {}),
    ...(raw.percentUsed !== undefined
      ? {
          percentUsed: validateExtractor(
            raw.percentUsed,
            `${field}.percentUsed`,
            sourcePath,
          ),
        }
      : {}),
    ...(raw.percentRemaining !== undefined
      ? {
          percentRemaining: validateExtractor(
            raw.percentRemaining,
            `${field}.percentRemaining`,
            sourcePath,
          ),
        }
      : {}),
    ...(raw.used !== undefined
      ? { used: validateExtractor(raw.used, `${field}.used`, sourcePath) }
      : {}),
    ...(raw.remaining !== undefined
      ? {
          remaining: validateExtractor(
            raw.remaining,
            `${field}.remaining`,
            sourcePath,
          ),
        }
      : {}),
    ...(raw.limit !== undefined
      ? { limit: validateExtractor(raw.limit, `${field}.limit`, sourcePath) }
      : {}),
    ...(raw.windowSeconds !== undefined
      ? {
          windowSeconds: validateNumberOrExtractor(
            raw.windowSeconds,
            `${field}.windowSeconds`,
            sourcePath,
          ),
        }
      : {}),
    ...(raw.startsAt !== undefined
      ? {
          startsAt: validateExtractor(
            raw.startsAt,
            `${field}.startsAt`,
            sourcePath,
          ),
        }
      : {}),
    ...(raw.resetsAt !== undefined
      ? {
          resetsAt: validateExtractor(
            raw.resetsAt,
            `${field}.resetsAt`,
            sourcePath,
          ),
        }
      : {}),
    ...(raw.resetText !== undefined
      ? {
          resetText: validateExtractor(
            raw.resetText,
            `${field}.resetText`,
            sourcePath,
          ),
        }
      : {}),
  };
}

function validateSemantics(
  raw: unknown,
  sourcePath: string,
): ProviderSemanticsManifest {
  if (!isPlainObject(raw)) {
    throw manifestError(sourcePath, "`semantics` must be an object");
  }
  if (typeof raw.mode !== "string" || !SEMANTICS_MODES.has(raw.mode)) {
    throw manifestError(
      sourcePath,
      '`semantics.mode` must be "all_models", "per_window", "credits_only", or "unknown"',
    );
  }
  const description =
    raw.description === undefined
      ? undefined
      : requireNonEmptyString(
          raw.description,
          "semantics.description",
          sourcePath,
        );
  let requiredWindowIds: string[] | undefined;
  if (raw.requiredWindowIds !== undefined) {
    if (
      !Array.isArray(raw.requiredWindowIds) ||
      !raw.requiredWindowIds.every(
        (id) => typeof id === "string" && id.length > 0,
      )
    ) {
      throw manifestError(
        sourcePath,
        "`semantics.requiredWindowIds` must be an array of non-empty strings",
      );
    }
    requiredWindowIds = raw.requiredWindowIds as string[];
  }
  return {
    mode: raw.mode as ProviderSemanticsManifest["mode"],
    ...(description ? { description } : {}),
    ...(requiredWindowIds ? { requiredWindowIds } : {}),
  };
}

/** Validate a `capabilities` lab/model mapping block (used in manifests and config.json). */
export function validateProviderCapabilitiesManifest(
  raw: unknown,
  field: string,
  sourcePath: string,
): ProviderCapabilitiesManifest {
  if (!isPlainObject(raw)) {
    throw manifestError(sourcePath, `\`${field}\` must be an object`);
  }
  const labs =
    raw.labs === undefined
      ? undefined
      : requireStringArray(raw.labs, `${field}.labs`, sourcePath);
  const slugs =
    raw.slugs === undefined
      ? undefined
      : requireStringArray(raw.slugs, `${field}.slugs`, sourcePath);
  let idFormat: "model" | "slug" | undefined;
  if (raw.idFormat !== undefined) {
    if (raw.idFormat !== "model" && raw.idFormat !== "slug") {
      throw manifestError(
        sourcePath,
        `\`${field}.idFormat\` must be "model" or "slug"`,
      );
    }
    idFormat = raw.idFormat;
  }
  const defaultScope =
    raw.defaultScope === undefined
      ? undefined
      : requireNonEmptyString(
          raw.defaultScope,
          `${field}.defaultScope`,
          sourcePath,
        );
  let modelRules: ManifestCapabilityModelRule[] | undefined;
  if (raw.modelRules !== undefined) {
    if (!Array.isArray(raw.modelRules)) {
      throw manifestError(
        sourcePath,
        `\`${field}.modelRules\` must be an array`,
      );
    }
    modelRules = raw.modelRules.map((item, index) => {
      const ruleField = `${field}.modelRules[${index}]`;
      if (!isPlainObject(item)) {
        throw manifestError(sourcePath, `\`${ruleField}\` must be an object`);
      }
      const match = requireNonEmptyString(
        item.match,
        `${ruleField}.match`,
        sourcePath,
      );
      const id =
        item.id === undefined
          ? undefined
          : requireNonEmptyString(item.id, `${ruleField}.id`, sourcePath);
      const scope =
        item.scope === undefined
          ? undefined
          : requireNonEmptyString(item.scope, `${ruleField}.scope`, sourcePath);
      const windowIds =
        item.windowIds === undefined
          ? undefined
          : requireStringArray(
              item.windowIds,
              `${ruleField}.windowIds`,
              sourcePath,
            );
      let efforts: Effort[] | undefined;
      if (item.efforts !== undefined) {
        if (!Array.isArray(item.efforts)) {
          throw manifestError(
            sourcePath,
            `\`${ruleField}.efforts\` must be an array of effort names`,
          );
        }
        efforts = item.efforts.map((value, effortIndex) => {
          const parsed =
            typeof value === "string" ? parseEffort(value) : undefined;
          if (parsed === undefined) {
            throw manifestError(
              sourcePath,
              `\`${ruleField}.efforts[${effortIndex}]\` must be one of none, minimal, low, medium, high, xhigh, max`,
            );
          }
          return parsed;
        });
      }
      return {
        match,
        ...(id !== undefined ? { id } : {}),
        ...(scope !== undefined ? { scope } : {}),
        ...(windowIds !== undefined ? { windowIds } : {}),
        ...(efforts !== undefined ? { efforts } : {}),
      };
    });
  }
  return {
    ...(labs !== undefined ? { labs } : {}),
    ...(slugs !== undefined ? { slugs } : {}),
    ...(idFormat !== undefined ? { idFormat } : {}),
    ...(defaultScope !== undefined ? { defaultScope } : {}),
    ...(modelRules !== undefined ? { modelRules } : {}),
  };
}

function requireWindowKind(
  raw: unknown,
  field: string,
  sourcePath: string,
): QuotaWindowKind {
  if (typeof raw !== "string" || !WINDOW_KINDS.has(raw)) {
    throw manifestError(
      sourcePath,
      `\`${field}\` must be one of: ${[...WINDOW_KINDS].join(", ")}`,
    );
  }
  return raw as QuotaWindowKind;
}

function requireStringArray(
  raw: unknown,
  field: string,
  sourcePath: string,
): string[] {
  if (
    !Array.isArray(raw) ||
    !raw.every((item) => typeof item === "string" && item.trim().length > 0)
  ) {
    throw manifestError(
      sourcePath,
      `\`${field}\` must be an array of non-empty strings`,
    );
  }
  return raw as string[];
}

function requireNonEmptyString(
  raw: unknown,
  field: string,
  sourcePath: string,
): string {
  if (typeof raw !== "string" || raw.trim().length === 0) {
    throw manifestError(sourcePath, `\`${field}\` must be a non-empty string`);
  }
  return raw.trim();
}

function requireFiniteNumber(
  raw: unknown,
  field: string,
  sourcePath: string,
): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    throw manifestError(sourcePath, `\`${field}\` must be a finite number`);
  }
  return raw;
}

function requireBoolean(
  raw: unknown,
  field: string,
  sourcePath: string,
): boolean {
  if (typeof raw !== "boolean") {
    throw manifestError(sourcePath, `\`${field}\` must be a boolean`);
  }
  return raw;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function manifestError(sourcePath: string, detail: string): CliError {
  return new CliError(
    `Invalid provider manifest ${sourcePath}: ${detail}`,
    "VALIDATION_ERROR",
  );
}
