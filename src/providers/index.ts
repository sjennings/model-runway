import { agyAdapter } from "./agy.js";
import { claudeAdapter } from "./claude.js";
import { codexAdapter } from "./codex.js";
import { createDeclarativeAdapter } from "./declarative.js";
import { deepseekAdapter } from "./deepseek.js";
import { grokAdapter } from "./grok.js";
import { kimiAdapter } from "./kimi.js";
import {
  getActiveProviderManifest,
  getActiveProviderManifests,
  loadMergedProviderManifests,
  manifestCredentialEnvVars,
  setActiveProviderManifests,
  type ProviderManifest,
} from "./manifest.js";
import { setDynamicCredentialEnvVars } from "../lib/reuse-context.js";
import { mimoAdapter } from "./mimo.js";
import { minimaxAdapter } from "./minimax.js";
import { opencodeGoAdapter } from "./opencode-go.js";
import { openrouterAdapter } from "./openrouter.js";
import { zaiAdapter } from "./zai.js";
import {
  type BuiltinProviderId,
  type ProviderAdapter,
  type ProviderId,
} from "../types.js";

export const BUILTIN_ADAPTERS: Readonly<
  Record<BuiltinProviderId, ProviderAdapter>
> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  agy: agyAdapter,
  zai: zaiAdapter,
  kimi: kimiAdapter,
  "opencode-go": opencodeGoAdapter,
  deepseek: deepseekAdapter,
  grok: grokAdapter,
  minimax: minimaxAdapter,
  mimo: mimoAdapter,
  openrouter: openrouterAdapter,
};

/**
 * Active provider adapters keyed by provider ID in manifest declaration order.
 * Kept mutable so tests can stub individual providers while custom JSON
 * providers loaded from `providers/` or `~/.config/model-runway/providers/`
 * register alongside the built-ins.
 */
export const PROVIDERS: Record<ProviderId, ProviderAdapter> = {} as Record<
  ProviderId,
  ProviderAdapter
>;

/**
 * Reload provider manifests from the bundled `providers/` directory and the
 * user providers directory (`MODEL_RUNWAY_PROVIDERS_DIR` or
 * `~/.config/model-runway/providers/`), updating `PROVIDERS` in place.
 */
export function reloadProviders(
  options: {
    bundledDir?: string;
    userDir?: string;
    environment?: Readonly<Record<string, string | undefined>>;
  } = {},
): ProviderManifest[] {
  const manifests = loadMergedProviderManifests(options);
  setActiveProviderManifests(manifests);

  for (const existingKey of Object.keys(PROVIDERS)) {
    delete PROVIDERS[existingKey];
  }

  for (const manifest of manifests) {
    if (manifest.adapter === "builtin") {
      const builtinKey = (manifest.builtin ?? manifest.id) as BuiltinProviderId;
      const adapter = BUILTIN_ADAPTERS[builtinKey];
      if (!adapter) {
        throw new Error(
          `Provider manifest "${manifest.id}" references unknown builtin adapter: ${builtinKey}`,
        );
      }
      PROVIDERS[manifest.id] =
        manifest.id === adapter.id && manifest.label === adapter.label
          ? adapter
          : { ...adapter, id: manifest.id, label: manifest.label };
    } else {
      PROVIDERS[manifest.id] = createDeclarativeAdapter(manifest);
    }
  }

  setDynamicCredentialEnvVars(manifestCredentialEnvVars(manifests));
  return manifests;
}

// Initialize registry from bundled + user manifests on module load.
reloadProviders();

/** All currently registered provider IDs in canonical/manifest order. */
export function registeredProviderIds(): ProviderId[] {
  return Object.keys(PROVIDERS);
}

/** Return the loaded manifests in order. */
export function getLoadedManifests(): readonly ProviderManifest[] {
  return getActiveProviderManifests();
}

/** Look up a loaded provider manifest by ID. */
export function getProviderManifest(id: string): ProviderManifest | undefined {
  return getActiveProviderManifest(id);
}

export function isProviderId(value: string): value is ProviderId {
  return Object.prototype.hasOwnProperty.call(PROVIDERS, value);
}

export function parseProviders(value: string | undefined): ProviderId[] {
  if (!value) return registeredProviderIds();
  const providers = value
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const invalid = providers.find((provider) => !isProviderId(provider));
  if (invalid) {
    throw new Error(`unsupported provider: ${invalid}`);
  }
  return [...new Set(providers)];
}
