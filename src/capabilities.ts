import { chmodSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import type { CostTier } from "./cost-tier.js";
import type {
  CapabilityModelOverride,
  UserCapabilitiesConfig,
} from "./config.js";
import { orderEfforts, parseEffort, type Effort } from "./effort.js";
import { CliError } from "./errors.js";
import {
  computeSupersededBy,
  rememberResolvedSupersession,
} from "./supersession.js";
import {
  ensurePrivateParent,
  readUntracedJsonFile,
  stateFilePath,
} from "./lib/fs.js";
import { providerFetch } from "./lib/http.js";
import { expandHome } from "./lib/user-config.js";
import type {
  ManifestCapabilityModelRule,
  ProviderCapabilitiesManifest,
  ProviderManifest,
} from "./providers/manifest.js";
import type {
  CapabilitiesCatalog,
  CapabilityAxisInfo,
  CapabilityModel,
  CapabilityRating,
  CapabilityTier,
  EffectiveCapabilityTier,
  ProviderId,
} from "./types.js";

/** Default remote source for model capability ratings. */
export const CAPABILITIES_URL =
  "https://primeradiant.com/model-capabilities/capabilities.md";

/** Environment variable overriding the `capabilities.md` URL or local file path. */
export const CAPABILITIES_ENV = "MODEL_RUNWAY_CAPABILITIES";

/** Cache filename under `$XDG_CACHE_HOME/model-runway`. */
export const CAPABILITIES_CACHE_FILE = "capabilities-cache.json";

/** Default cache freshness window for remote `capabilities.md` fetches (6 hours). */
export const DEFAULT_CAPABILITIES_TTL_SECONDS = 6 * 3600;

const FETCH_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export const CAPABILITY_TIERS = ["S", "A", "B", "C"] as const;

const TIER_RANKS: Readonly<Record<EffectiveCapabilityTier, number>> = {
  S: 3,
  A: 2,
  B: 1,
  C: 0,
  F: -1,
};

/** Short codes from `capabilities.md` Section 3 mapped to Section 1 canonical axis IDs. */
export const AXIS_SHORT_TO_CANONICAL: Readonly<Record<string, string>> = {
  overall: "global",
  global: "global",
  sw: "software_eng",
  term: "terminal_ops",
  arch: "architecture",
  perf: "perf_opt",
  ui: "ui_visual",
  off: "office_deliverables",
  res: "research_synthesis",
  math: "science_math",
  sec: "cybersecurity",
  reg: "regulated_domains",
  writ: "writing_creative",
  mling: "multilingual",
  tool: "tool_use",
  gui: "computer_use",
  vis: "vision_docs",
  hor: "long_horizon",
  orch: "orchestration",
  fg: "fast_grunt",
};

export function isCapabilityTier(value: unknown): value is CapabilityTier {
  return (
    typeof value === "string" &&
    (CAPABILITY_TIERS as readonly string[]).includes(value)
  );
}

/** Parse a capability tier letter (`S`, `A`, `B`, `C`), case-insensitively. */
export function parseCapabilityTier(
  value: string | undefined,
): CapabilityTier | undefined {
  if (!value) return undefined;
  const upper = value.trim().toUpperCase();
  return isCapabilityTier(upper) ? upper : undefined;
}

/**
 * Numeric rank for tier comparison (`S` = 3 > `A` = 2 > `B` = 1 > `C` = 0 > `F`
 * = -1, where output-only `F` meets no input tier).
 */
export function tierRank(tier: EffectiveCapabilityTier): number {
  return TIER_RANKS[tier];
}

/** True when `tier` meets or exceeds `minTier`. */
export function meetsTier(
  tier: EffectiveCapabilityTier,
  minTier: CapabilityTier,
): boolean {
  return tierRank(tier) >= tierRank(minTier);
}

/** Normalize an axis name or Section 3 short code (e.g. `sw` -> `software_eng`). */
export function normalizeCapabilityAxis(axis: string): string {
  const key = axis.trim().toLowerCase();
  return Object.hasOwn(AXIS_SHORT_TO_CANONICAL, key)
    ? AXIS_SHORT_TO_CANONICAL[key]!
    : key;
}

/** Format a rating's tier with optional provisional marker (e.g. `S` or `S*`). */
export function formatTier(
  tier: EffectiveCapabilityTier,
  provisional?: boolean,
): string {
  if (tier === "F") return "F";
  return provisional ? `${tier}*` : tier;
}

/**
 * Resolve the `capabilities.md` source in precedence order:
 * explicit `--capabilities` > `MODEL_RUNWAY_CAPABILITIES` > `config.capabilities.source` > default URL.
 */
export function resolveCapabilitiesSource(
  explicitSource?: string,
  configSource?: string,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const flag = explicitSource?.trim();
  if (flag) return flag;
  const envVal = environment[CAPABILITIES_ENV]?.trim();
  if (envVal) return envVal;
  const cfg = configSource?.trim();
  if (cfg) return cfg;
  return CAPABILITIES_URL;
}

export function capabilitiesCacheFilePath(): string {
  return stateFilePath(CAPABILITIES_CACHE_FILE);
}

export function isRemoteSource(source: string): boolean {
  return /^https?:\/\//i.test(source.trim());
}

/** Parse a `capabilities.md` document into a structured {@link CapabilitiesCatalog}. */
export function parseCapabilitiesMarkdown(
  markdown: string,
  source: string = CAPABILITIES_URL,
): CapabilitiesCatalog {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");

  let taxonomy = "unknown";
  let updated = "unknown";
  for (const line of lines) {
    const headerMatch =
      /^#\s+.*?\(`([^`]+)`\s*,\s*updated\s+(\d{4}-\d{2}-\d{2})\)/.exec(line);
    if (headerMatch) {
      taxonomy = headerMatch[1]!.trim();
      updated = headerMatch[2]!.trim();
      break;
    }
    const dateFallback = /^#\s+.*?(\d{4}-\d{2}-\d{2})/.exec(line);
    if (dateFallback) {
      updated = dateFallback[1]!;
      break;
    }
  }

  const axes: Record<string, CapabilityAxisInfo> = {};
  const section1Scores = new Map<string, Map<string, CapabilityRating>>();
  const models: CapabilityModel[] = [];
  const modelsBySlug = new Map<string, CapabilityModel>();
  const uncalibratedAxes: string[] = [];

  let section = 0;
  let currentAxis: CapabilityAxisInfo | undefined;
  let lastModel: CapabilityModel | undefined;

  for (const rawLine of lines) {
    const sectionMatch = /^##\s+(\d+)\.\s+/.exec(rawLine);
    if (sectionMatch) {
      section = Number(sectionMatch[1]);
      currentAxis = undefined;
      lastModel = undefined;
      continue;
    }

    if (section === 1) {
      const axisMatch = /^###\s+(.+?)\s*\(`([^`]+)`\)\s*$/.exec(rawLine);
      if (axisMatch) {
        const title = axisMatch[1]!.trim();
        const id = normalizeCapabilityAxis(axisMatch[2]!);
        currentAxis = { id, title };
        axes[id] = currentAxis;
        continue;
      }
      if (!currentAxis) continue;

      const trimmed = rawLine.trim();
      if (!trimmed) continue;
      if (!trimmed.startsWith("- ")) {
        if (!currentAxis.description) {
          currentAxis.description = trimmed;
        }
        continue;
      }

      parseSection1Line(trimmed, currentAxis.id, section1Scores);
      continue;
    }

    if (section === 3) {
      const modelLineMatch = /^-\s+`([^/`]+\/[^`]+)`\s*\|(.+)$/.exec(rawLine);
      if (modelLineMatch) {
        const slug = modelLineMatch[1]!.trim();
        const rest = modelLineMatch[2]!;
        const parsed = parseSection3Model(slug, rest, section1Scores.get(slug));
        if (parsed && !modelsBySlug.has(parsed.slug)) {
          models.push(parsed);
          modelsBySlug.set(parsed.slug, parsed);
          lastModel = parsed;
        } else {
          lastModel = undefined;
        }
        continue;
      }

      if (
        lastModel &&
        /^\s{2,}\S/.test(rawLine) &&
        !rawLine.trimStart().startsWith("- ")
      ) {
        const note = rawLine.trim();
        lastModel.effortNote = lastModel.effortNote
          ? `${lastModel.effortNote} ${note}`
          : note;
        continue;
      }
      if (rawLine.trim() === "") {
        lastModel = undefined;
      }
      continue;
    }

    if (section === 4) {
      if (/uncalibrated/i.test(rawLine)) {
        for (const match of rawLine.matchAll(/`([^`]+)`/g)) {
          const axis = normalizeCapabilityAxis(match[1]!);
          if (axis && !uncalibratedAxes.includes(axis)) {
            uncalibratedAxes.push(axis);
          }
        }
      }
    }
  }

  if (models.length === 0) {
    throw new CliError(
      `No models found in capabilities document: ${source}`,
      "VALIDATION_ERROR",
      [
        `Expected Prime Radiant capabilities.md format (see ${CAPABILITIES_URL})`,
      ],
    );
  }

  // Ensure `global` axis metadata exists even if Section 1 omitted it.
  if (!axes.global) {
    axes.global = { id: "global", title: "Overall frontier" };
  }

  return {
    taxonomy,
    updated,
    source,
    axes,
    models,
    ...(uncalibratedAxes.length > 0 ? { uncalibratedAxes } : {}),
  };
}

function parseSection1Line(
  line: string,
  axisId: string,
  section1Scores: Map<string, Map<string, CapabilityRating>>,
): void {
  const entryPattern = /`([^/`]+\/[^`]+)`\s*\(([^)]+)\)/g;
  for (const match of line.matchAll(entryPattern)) {
    const slug = match[1]!.trim();
    const meta = match[2]!;
    const ratingMatch =
      /(?:^|,\s*)(overall\s+)?([SABC])(\*?)\s+(\d+(?:\.\d+)?)(?:,|$)/.exec(
        meta,
      );
    if (!ratingMatch) continue;
    const isOverallLabel = Boolean(ratingMatch[1]);
    // In `fast_grunt`, entries cite `overall A 145`; keep `fg` tier from Section 3.
    if (isOverallLabel && axisId !== "global") continue;
    const tier = ratingMatch[2] as CapabilityTier;
    const provisional = ratingMatch[3] === "*";
    const score = Number(ratingMatch[4]);
    if (!Number.isFinite(score)) continue;
    let byAxis = section1Scores.get(slug);
    if (!byAxis) {
      byAxis = new Map();
      section1Scores.set(slug, byAxis);
    }
    if (!byAxis.has(axisId)) {
      byAxis.set(axisId, { tier, provisional, score });
    }
  }
}

function parseSection3Model(
  slug: string,
  rest: string,
  axisScores: Map<string, CapabilityRating> | undefined,
): CapabilityModel | undefined {
  const slash = slug.indexOf("/");
  if (slash <= 0 || slash === slug.length - 1) return undefined;
  const lab = slug.slice(0, slash).toLowerCase();
  const model = slug.slice(slash + 1);

  const segments = rest
    .split("|")
    .map((segment) => segment.trim())
    .filter(Boolean);

  let blendedPrice: number | undefined;
  let evaluatedEffort: Effort | "default" | undefined;
  let recommendedDefaultEffort: Effort | undefined;
  let recommendedEfforts: Record<string, Effort> | undefined;
  let openWeights = false;
  let openWeightsNote: string | undefined;
  let overall: (CapabilityRating & { score: number }) | undefined;
  const ratings: Record<string, CapabilityRating> = {};

  for (const segment of segments) {
    if (segment.startsWith("$")) {
      const price = Number(segment.slice(1));
      if (Number.isFinite(price) && price >= 0) {
        blendedPrice = price;
      }
      continue;
    }

    if (segment.startsWith("eff:")) {
      const effMatch = /^eff:([a-z0-9_-]+)(?:\s*\(rec\s+([^)]+)\))?/i.exec(
        segment,
      );
      if (effMatch) {
        const rawEval = effMatch[1]!.toLowerCase();
        if (rawEval === "default") {
          evaluatedEffort = "default";
        } else {
          const parsedEff = parseEffort(rawEval);
          if (parsedEff) evaluatedEffort = parsedEff;
        }
        if (effMatch[2]) {
          for (const pair of effMatch[2].split(",")) {
            const [rawKey, rawVal] = pair.split("=").map((part) => part.trim());
            if (!rawKey || !rawVal) continue;
            const parsedVal = parseEffort(rawVal);
            if (!parsedVal) continue;
            if (rawKey.toLowerCase() === "def") {
              recommendedDefaultEffort = parsedVal;
            } else {
              recommendedEfforts ??= {};
              recommendedEfforts[normalizeCapabilityAxis(rawKey)] = parsedVal;
            }
          }
        }
      }
      continue;
    }

    if (segment === "open" || segment.startsWith("open ")) {
      openWeights = true;
      const note = segment.slice(4).trim();
      if (note) openWeightsNote = note;
      continue;
    }

    if (segment.startsWith("overall:")) {
      const overallMatch = /^overall:([SABC])(\*?)\((\d+(?:\.\d+)?)\)$/.exec(
        segment,
      );
      if (overallMatch) {
        const score = Number(overallMatch[3]);
        if (Number.isFinite(score)) {
          overall = {
            tier: overallMatch[1] as CapabilityTier,
            provisional: overallMatch[2] === "*",
            score,
          };
          ratings.global = overall;
        }
      }
      continue;
    }

    // Per-axis tier tokens: `sw:S term:A* arch:S ...`
    for (const token of segment.split(/\s+/)) {
      const tokenMatch = /^([a-z0-9_-]+):([SABC])(\*?)$/i.exec(token);
      if (!tokenMatch) continue;
      const axisId = normalizeCapabilityAxis(tokenMatch[1]!);
      const tier = tokenMatch[2]!.toUpperCase() as CapabilityTier;
      const provisional = tokenMatch[3] === "*";
      const s1 = axisScores?.get(axisId);
      ratings[axisId] = {
        tier,
        provisional,
        ...(s1?.score !== undefined ? { score: s1.score } : {}),
      };
    }
  }

  if (!overall) return undefined;

  return {
    slug,
    lab,
    model,
    ...(blendedPrice !== undefined ? { blendedPrice } : {}),
    ...(evaluatedEffort !== undefined ? { evaluatedEffort } : {}),
    ...(recommendedDefaultEffort !== undefined
      ? { recommendedDefaultEffort }
      : {}),
    ...(recommendedEfforts !== undefined ? { recommendedEfforts } : {}),
    openWeights,
    ...(openWeightsNote !== undefined ? { openWeightsNote } : {}),
    overall,
    ratings,
  };
}

type CachedCapabilitiesPayload = {
  version: 1;
  url: string;
  fetchedAt: string;
  etag?: string;
  lastModified?: string;
  markdown: string;
};

function readCapabilitiesCache(
  cachePath: string,
): CachedCapabilitiesPayload | undefined {
  const raw = readUntracedJsonFile(cachePath);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (
    obj.version !== 1 ||
    typeof obj.url !== "string" ||
    typeof obj.fetchedAt !== "string" ||
    typeof obj.markdown !== "string" ||
    !Number.isFinite(Date.parse(obj.fetchedAt))
  ) {
    return undefined;
  }
  return {
    version: 1,
    url: obj.url,
    fetchedAt: obj.fetchedAt,
    ...(typeof obj.etag === "string" ? { etag: obj.etag } : {}),
    ...(typeof obj.lastModified === "string"
      ? { lastModified: obj.lastModified }
      : {}),
    markdown: obj.markdown,
  };
}

function writeCapabilitiesCacheBestEffort(
  cachePath: string,
  payload: CachedCapabilitiesPayload,
): void {
  try {
    ensurePrivateParent(cachePath);
    const tmpPath = `${cachePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    writeFileSync(tmpPath, JSON.stringify(payload), { mode: 0o600 });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Ignore on filesystems that do not support POSIX chmod.
    }
    renameSync(tmpPath, cachePath);
  } catch {
    // Cache writes are best-effort and must never fail a live command.
  }
}

function validateSafeCapabilitiesUrl(url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new CliError(`Invalid capabilities URL: ${url}`, "VALIDATION_ERROR", [
      `Pass an https:// URL or a local file path to --capabilities`,
    ]);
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
  throw new CliError(
    `Capabilities URL must use https:// (got ${url})`,
    "VALIDATION_ERROR",
    [`Use ${CAPABILITIES_URL} or pass a local file path`],
  );
}

export type LoadCapabilitiesOptions = {
  /** Explicit URL or local file path (overrides env and config). */
  source?: string;
  /** Config-level source override (lower precedence than `source` and env). */
  configSource?: string;
  /** Cache freshness TTL in seconds (default 6h). Pass `0` to revalidate. */
  ttlSeconds?: number;
  /** Custom cache path for tests. */
  cachePath?: string;
  /** Custom fetch implementation for tests. */
  fetchFn?: typeof globalThis.fetch;
  /** Current timestamp in ms for tests. */
  now?: () => number;
  environment?: Readonly<Record<string, string | undefined>>;
};

/**
 * Load `capabilities.md` from a local file or remote HTTPS URL (with local disk
 * caching, conditional revalidation, and stale-cache fallback when offline).
 */
export async function loadCapabilities(
  options: LoadCapabilitiesOptions = {},
): Promise<CapabilitiesCatalog> {
  const source = resolveCapabilitiesSource(
    options.source,
    options.configSource,
    options.environment,
  );

  if (!isRemoteSource(source)) {
    const resolved = expandHome(source);
    let markdown: string;
    try {
      markdown = readFileSync(resolved, "utf8");
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new CliError(
        `Failed to read capabilities file ${resolved}: ${detail}`,
        "VALIDATION_ERROR",
        [
          `Check the path, unset ${CAPABILITIES_ENV}, or pass --capabilities <file|url>`,
        ],
      );
    }
    return parseCapabilitiesMarkdown(markdown, resolved);
  }

  validateSafeCapabilitiesUrl(source);
  const cachePath = options.cachePath ?? capabilitiesCacheFilePath();
  const ttlSeconds = options.ttlSeconds ?? DEFAULT_CAPABILITIES_TTL_SECONDS;
  const now = (options.now ?? Date.now)();
  const cached = readCapabilitiesCache(cachePath);
  const matchingCache = cached?.url === source ? cached : undefined;

  if (matchingCache && ttlSeconds > 0) {
    const ageMs = now - Date.parse(matchingCache.fetchedAt);
    if (ageMs >= 0 && ageMs < ttlSeconds * 1000) {
      return parseCapabilitiesMarkdown(matchingCache.markdown, source);
    }
  }

  const headers: Record<string, string> = {
    Accept: "text/markdown, text/plain;q=0.9, */*;q=0.1",
  };
  if (matchingCache?.etag) headers["If-None-Match"] = matchingCache.etag;
  if (matchingCache?.lastModified) {
    headers["If-Modified-Since"] = matchingCache.lastModified;
  }

  const doFetch = options.fetchFn ?? providerFetch;
  try {
    const response = await doFetch(source, {
      method: "GET",
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });

    if (response.status === 304 && matchingCache) {
      const refreshed: CachedCapabilitiesPayload = {
        ...matchingCache,
        fetchedAt: new Date(now).toISOString(),
        ...(response.headers.get("etag")
          ? { etag: response.headers.get("etag")! }
          : {}),
        ...(response.headers.get("last-modified")
          ? { lastModified: response.headers.get("last-modified")! }
          : {}),
      };
      writeCapabilitiesCacheBestEffort(cachePath, refreshed);
      return parseCapabilitiesMarkdown(matchingCache.markdown, source);
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
    }

    const markdown = await readBoundedResponseText(
      response,
      MAX_RESPONSE_BYTES,
    );
    const catalog = parseCapabilitiesMarkdown(markdown, source);
    writeCapabilitiesCacheBestEffort(cachePath, {
      version: 1,
      url: source,
      fetchedAt: new Date(now).toISOString(),
      ...(response.headers.get("etag")
        ? { etag: response.headers.get("etag")! }
        : {}),
      ...(response.headers.get("last-modified")
        ? { lastModified: response.headers.get("last-modified")! }
        : {}),
      markdown,
    });
    return catalog;
  } catch (error) {
    if (matchingCache) {
      return {
        ...parseCapabilitiesMarkdown(matchingCache.markdown, source),
        stale: true,
      };
    }
    if (error instanceof CliError) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(
      `Failed to fetch capabilities from ${source}: ${detail}`,
      "RUNTIME_ERROR",
      [
        `Check network connectivity, or pass a local copy with --capabilities <file> or ${CAPABILITIES_ENV}`,
      ],
    );
  }
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const contentLength = response.headers.get("content-length");
  if (contentLength && Number(contentLength) > maxBytes) {
    throw new Error(`capabilities response exceeded ${maxBytes} bytes`);
  }
  const buffer = Buffer.from(await response.arrayBuffer());
  if (buffer.byteLength > maxBytes) {
    throw new Error(`capabilities response exceeded ${maxBytes} bytes`);
  }
  return buffer.toString("utf8");
}

/**
 * A capabilities.md model resolved onto a specific `model-runway` provider
 * (including any manifest rule or user config override).
 */
export type ResolvedCapabilityModel = {
  provider: ProviderId;
  /** Provider-native model ID (e.g. `claude-fable-5-2` or `anthropic/claude-fable-5-2`). */
  id: string;
  /** Display label (defaults to `id`). */
  label: string;
  /** Canonical `lab/model` slug from `capabilities.md`. */
  slug: string;
  /** Full capability model entry from `capabilities.md`. */
  model: CapabilityModel;
  /** Explicit user/manifest scope binding. */
  scope?: string;
  /** Whether `scope` / `windowIds` came from an explicit user override (strict join). */
  explicitJoin?: boolean;
  /** Model-scoped quota window IDs to match before falling back to account scope. */
  windowIds?: string[];
  /** Optional measured average task cost from user config override. */
  averageTaskCost?: number;
  /** Optional explicit cost tier override from user config. */
  costTier?: CostTier;
  /** Optional supported efforts override from manifest/config. */
  efforts?: Effort[];
  /** Optional per-effort launch model IDs (filtered to unclaimed launch IDs). */
  effortIds?: Partial<Record<Effort, string>>;
};

/**
 * Resolve every active `capabilities.md` model onto the providers that serve
 * its lab or slug according to bundled/user provider manifests and `config.json`.
 */
export function resolveProviderCapabilityModels(
  catalog: CapabilitiesCatalog,
  manifests: readonly ProviderManifest[],
  userConfig?: UserCapabilitiesConfig,
): ResolvedCapabilityModel[] {
  const overridesByProvider = new Map<
    string,
    Map<string, CapabilityModelOverride>
  >();
  for (const override of userConfig?.modelOverrides ?? []) {
    let bySlug = overridesByProvider.get(override.provider);
    if (!bySlug) {
      bySlug = new Map();
      overridesByProvider.set(override.provider, bySlug);
    }
    bySlug.set(override.slug, override);
  }

  const resolved: ResolvedCapabilityModel[] = [];

  for (const manifest of manifests) {
    const configMapping = userConfig?.providers?.[manifest.id];
    const mapping = mergeCapabilitiesMapping(
      manifest.capabilities,
      configMapping,
    );
    const providerOverrides = overridesByProvider.get(manifest.id);

    if (!mapping && (!providerOverrides || providerOverrides.size === 0)) {
      continue;
    }

    const labs = new Set((mapping?.labs ?? []).map((lab) => lab.toLowerCase()));
    const wildcardLabs = labs.has("*");
    const slugs = new Set(mapping?.slugs ?? []);
    const idFormat = mapping?.idFormat ?? "model";
    const rules = mapping?.modelRules ?? [];
    const candidates: ResolvedCapabilityModel[] = [];

    for (const capModel of catalog.models) {
      const override = providerOverrides?.get(capModel.slug);
      const matched =
        override !== undefined ||
        wildcardLabs ||
        labs.has(capModel.lab) ||
        slugs.has(capModel.slug);
      if (!matched) continue;

      const rule = findMatchingRule(rules, capModel);
      const id =
        override?.id ??
        rule?.id ??
        (idFormat === "slug" ? capModel.slug : capModel.model);
      const label = override?.label ?? id;
      const scope = override?.scope ?? rule?.scope ?? mapping?.defaultScope;
      const windowIds = override?.windowIds ?? rule?.windowIds;
      const explicitJoin =
        override?.scope !== undefined || (override?.windowIds?.length ?? 0) > 0;
      let efforts: Effort[] | undefined = override?.efforts ?? rule?.efforts;
      let effortIds: Partial<Record<Effort, string>> | undefined;

      if (override?.effortIds !== undefined) {
        // effortIds keys are this model's supported efforts. Never offer a launch
        // ID already claimed by an earlier model on this provider (first-wins).
        effortIds = {};
        efforts = [];
        for (const effort of orderEfforts(
          Object.keys(override.effortIds)
            .map((key) => parseEffort(key))
            .filter((value): value is Effort => value !== undefined),
        )) {
          const launchId = override.effortIds[effort];
          if (
            launchId === undefined ||
            Object.values(effortIds).includes(launchId)
          ) {
            continue;
          }
          effortIds[effort] = launchId;
          efforts.push(effort);
        }
        if (efforts.length === 0) continue;
      }

      candidates.push({
        provider: manifest.id,
        id,
        label,
        slug: capModel.slug,
        model: capModel,
        ...(scope !== undefined ? { scope } : {}),
        ...(explicitJoin ? { explicitJoin: true } : {}),
        ...(windowIds !== undefined ? { windowIds } : {}),
        ...(override?.averageTaskCost !== undefined
          ? { averageTaskCost: override.averageTaskCost }
          : {}),
        ...(override?.costTier !== undefined
          ? { costTier: override.costTier }
          : {}),
        ...(efforts !== undefined ? { efforts } : {}),
        ...(effortIds !== undefined ? { effortIds } : {}),
      });
    }

    const superseded = computeSupersededBy(candidates);
    const seenIds = new Set<string>();
    const retained = new Map<
      ResolvedCapabilityModel,
      ResolvedCapabilityModel
    >();
    for (const entry of [
      ...candidates.filter((item) => !superseded.has(item)),
      ...candidates.filter((item) => superseded.has(item)),
    ]) {
      if (!entry.effortIds) {
        if (seenIds.has(entry.id)) continue;
        seenIds.add(entry.id);
        retained.set(entry, entry);
        continue;
      }
      const effortIds: Partial<Record<Effort, string>> = {};
      const efforts: Effort[] = [];
      for (const effort of entry.efforts ?? []) {
        const id = entry.effortIds[effort];
        if (id === undefined || seenIds.has(id)) continue;
        effortIds[effort] = id;
        efforts.push(effort);
        seenIds.add(id);
      }
      if (efforts.length) retained.set(entry, { ...entry, efforts, effortIds });
    }
    for (const entry of candidates) {
      const kept = retained.get(entry);
      if (kept) {
        rememberResolvedSupersession(kept, superseded.get(entry));
        resolved.push(kept);
      }
    }
  }

  return resolved;
}

function mergeCapabilitiesMapping(
  base: ProviderCapabilitiesManifest | undefined,
  override: ProviderCapabilitiesManifest | undefined,
): ProviderCapabilitiesManifest | undefined {
  if (!base) return override;
  if (!override) return base;
  return {
    ...(override.labs !== undefined
      ? { labs: override.labs }
      : base.labs !== undefined
        ? { labs: base.labs }
        : {}),
    ...(override.slugs !== undefined
      ? { slugs: override.slugs }
      : base.slugs !== undefined
        ? { slugs: base.slugs }
        : {}),
    ...(override.idFormat !== undefined
      ? { idFormat: override.idFormat }
      : base.idFormat !== undefined
        ? { idFormat: base.idFormat }
        : {}),
    ...(override.defaultScope !== undefined
      ? { defaultScope: override.defaultScope }
      : base.defaultScope !== undefined
        ? { defaultScope: base.defaultScope }
        : {}),
    ...(override.modelRules !== undefined || base.modelRules !== undefined
      ? {
          modelRules: [
            ...(override.modelRules ?? []),
            ...(base.modelRules ?? []),
          ],
        }
      : {}),
  };
}

function findMatchingRule(
  rules: readonly ManifestCapabilityModelRule[],
  capModel: CapabilityModel,
): ManifestCapabilityModelRule | undefined {
  return rules.find(
    (rule) =>
      matchesGlob(rule.match, capModel.slug) ||
      matchesGlob(rule.match, capModel.model),
  );
}

function matchesGlob(pattern: string, candidate: string): boolean {
  if (pattern === candidate) return true;
  if (!pattern.includes("*")) return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  const regex = new RegExp(`^${escaped.replace(/\*/g, ".*")}$`, "i");
  return regex.test(candidate);
}

/** Sorted list of calibrated capability axes present across models in `catalog`. */
export function availableCapabilityAxes(
  catalog: CapabilitiesCatalog,
): string[] {
  const axes = new Set<string>();
  for (const model of catalog.models) {
    for (const axis of Object.keys(model.ratings)) {
      axes.add(axis);
    }
    for (const byAxis of Object.values(model.effortRatings ?? {})) {
      for (const axis of Object.keys(byAxis ?? {})) {
        axes.add(axis);
      }
    }
  }
  return [...axes].sort((left, right) => {
    if (left === "global") return -1;
    if (right === "global") return 1;
    return left.localeCompare(right);
  });
}

/**
 * Providers that have at least one resolved model rated on `capability`
 * (optionally clearing `minTier`), returned in manifest order.
 */
export function capabilityProvidersFor(
  resolvedModels: readonly ResolvedCapabilityModel[],
  capability: string,
  manifests: readonly ProviderManifest[],
  minTier?: CapabilityTier,
): ProviderId[] {
  const axis = normalizeCapabilityAxis(capability);
  const supersededByMap = computeSupersededBy(resolvedModels);
  const present = new Set<ProviderId>();
  for (const entry of resolvedModels) {
    const tiers: CapabilityTier[] = [];
    const published = entry.model.ratings[axis];
    if (published) tiers.push(published.tier);
    for (const byAxis of Object.values(entry.model.effortRatings ?? {})) {
      const measured = byAxis?.[axis];
      if (measured) tiers.push(measured.tier);
    }
    if (tiers.length === 0) continue;
    if (minTier !== undefined) {
      // Superseded models have effective tier F, which meets no input tier.
      if (supersededByMap.has(entry)) continue;
      if (!tiers.some((tier) => meetsTier(tier, minTier))) continue;
    }
    present.add(entry.provider);
  }
  const ordered = manifests
    .map((manifest) => manifest.id)
    .filter((provider) => present.has(provider));
  for (const provider of present) {
    if (!ordered.includes(provider)) ordered.push(provider);
  }
  return ordered;
}
