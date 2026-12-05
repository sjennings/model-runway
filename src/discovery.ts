import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { orderEfforts, parseEffort, type Effort } from "./effort.js";
import { readUntracedJsonFile } from "./lib/fs.js";
import type { ProviderId } from "./types.js";

/**
 * Which models an installed agent CLI offers, read from the model list the
 * CLI itself caches on disk. No network call and no subprocess: when a CLI
 * has not written its cache, the provider is simply not discovered and
 * nothing is excluded on its account.
 *
 * Cache locations and formats follow OrcaCompass (Apache-2.0),
 * `src/placements/agents/{codex,claude,grok}.ts`.
 */
export type DiscoveredModel = {
  id: string;
  /** Efforts the CLI accepts for this model; empty when it takes none. */
  efforts: Effort[];
  defaultEffort?: Effort;
};

export type ProviderDiscovery = {
  provider: ProviderId;
  /** The cache file the list came from. */
  source: string;
  models: Map<string, DiscoveredModel>;
};

export type Discovery = ReadonlyMap<ProviderId, ProviderDiscovery>;

type Environment = Record<string, string | undefined>;

const home = (env: Environment) => env.HOME?.trim() || homedir();
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function effortsOf(values: unknown[]): Effort[] {
  return orderEfforts(
    values
      .map((value) => parseEffort(String(value)))
      .filter((effort): effort is Effort => effort !== undefined),
  );
}

function discovered(
  provider: ProviderId,
  source: string,
  models: DiscoveredModel[],
): ProviderDiscovery | undefined {
  if (models.length === 0) return undefined;
  return {
    provider,
    source,
    models: new Map(models.map((model) => [model.id, model])),
  };
}

/** Codex CLI's `models_cache.json`: `models[]` with `visibility` and `supported_reasoning_levels`. */
export function discoverCodex(env: Environment = process.env) {
  const codexHome = env.CODEX_HOME?.trim() || join(home(env), ".codex");
  const source = join(codexHome, "models_cache.json");
  const raw = readUntracedJsonFile(source);
  const models = isObject(raw) && Array.isArray(raw.models) ? raw.models : [];
  return discovered(
    "codex",
    source,
    models
      .filter(
        (model): model is Record<string, unknown> =>
          isObject(model) &&
          model.visibility === "list" &&
          typeof model.slug === "string",
      )
      .map((model) => {
        const levels = Array.isArray(model.supported_reasoning_levels)
          ? model.supported_reasoning_levels.map((level) =>
              isObject(level) ? level.effort : undefined,
            )
          : [];
        const defaultEffort =
          typeof model.default_reasoning_level === "string"
            ? parseEffort(model.default_reasoning_level)
            : undefined;
        return {
          id: model.slug as string,
          efforts: effortsOf(levels),
          ...(defaultEffort ? { defaultEffort } : {}),
        };
      }),
  );
}

/**
 * Claude Code's cached account catalog,
 * `<config>/cache/model-catalog/<account>-<hash>-cc.json`. Several can exist
 * after an account change; the newest `fetchedAt` wins.
 */
export function discoverClaude(env: Environment = process.env) {
  const configDir = env.CLAUDE_CONFIG_DIR?.trim() || join(home(env), ".claude");
  const dir = join(configDir, "cache", "model-catalog");
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return undefined;
  }
  const newest = names
    .filter((name) => name.endsWith("-cc.json"))
    .map((name) => {
      const path = join(dir, name);
      const raw = readUntracedJsonFile(path);
      const catalog = isObject(raw) ? raw.catalog : undefined;
      const config = isObject(catalog) ? catalog.config : undefined;
      return {
        path,
        fetchedAt: isObject(raw) ? Number(raw.fetchedAt) || 0 : 0,
        models: isObject(config) ? config.models : undefined,
      };
    })
    .filter((candidate) => Array.isArray(candidate.models))
    .sort((left, right) => right.fetchedAt - left.fetchedAt)[0];
  if (!newest) return undefined;
  return discovered(
    "claude",
    newest.path,
    (newest.models as unknown[])
      .filter(
        (model): model is Record<string, unknown> =>
          isObject(model) && typeof model.id === "string",
      )
      .map((model) => {
        const thinking = isObject(model.thinking) ? model.thinking : {};
        const options = Array.isArray(thinking.effort_options)
          ? thinking.effort_options.map((option) =>
              isObject(option) ? option.id : undefined,
            )
          : [];
        return { id: model.id as string, efforts: effortsOf(options) };
      }),
  );
}

/** grok's `models_cache.json`: `models` keyed by id, each with `info.reasoning_efforts`. */
export function discoverGrok(env: Environment = process.env) {
  const grokHome = env.GROK_HOME?.trim() || join(home(env), ".grok");
  const source = join(grokHome, "models_cache.json");
  const raw = readUntracedJsonFile(source);
  const models = isObject(raw) && isObject(raw.models) ? raw.models : {};
  const out: DiscoveredModel[] = [];
  for (const [key, entry] of Object.entries(models)) {
    const info = isObject(entry) && isObject(entry.info) ? entry.info : {};
    if (info.hidden === true) continue;
    const id = typeof info.id === "string" ? info.id : key;
    // On multi-agent models effort sets how many agents run: never pass it.
    const levels =
      /multi-?agent/i.test(id) ||
      info.supports_reasoning_effort === false ||
      !Array.isArray(info.reasoning_efforts)
        ? []
        : info.reasoning_efforts.map((level) =>
            isObject(level) ? (level.value ?? level.id) : level,
          );
    const defaultEffort =
      typeof info.reasoning_effort === "string"
        ? parseEffort(info.reasoning_effort)
        : undefined;
    out.push({
      id,
      efforts: effortsOf(levels),
      ...(defaultEffort ? { defaultEffort } : {}),
    });
  }
  return discovered("grok", source, out);
}

const DISCOVERERS: Readonly<
  Record<string, (env: Environment) => ProviderDiscovery | undefined>
> = {
  codex: discoverCodex,
  claude: discoverClaude,
  grok: discoverGrok,
};

/** Providers whose CLI model list model-runway can read. */
export const DISCOVERABLE_PROVIDERS: readonly ProviderId[] =
  Object.keys(DISCOVERERS);

/** Discover the offered models of each listed provider that has a readable cache. */
export function discoverModels(
  providers: readonly ProviderId[],
  env: Environment = process.env,
): Discovery {
  const result = new Map<ProviderId, ProviderDiscovery>();
  for (const provider of new Set(providers)) {
    const discover = Object.hasOwn(DISCOVERERS, provider)
      ? DISCOVERERS[provider]
      : undefined;
    const found = discover?.(env);
    if (found) result.set(provider, found);
  }
  return result;
}
