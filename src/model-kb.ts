import {
  catalogEntriesFromManifests,
  getActiveProviderManifests,
} from "./providers/manifest.js";
import type { ModelCatalog, ModelCatalogEntry } from "./types.js";

/**
 * A deliberately coarse, editorial catalog of provider-native models.
 *
 * Entries are loaded from the `models` arrays in bundled `providers/*.json`
 * manifests plus any user-defined provider JSON files in
 * `~/.config/model-runway/providers/`, so adding a provider JSON file
 * automatically registers its catalog models without recompiling.
 *
 * Buckets are relative to the current general-purpose frontier, not scores or
 * claims of exact capability. They are maintained from public provider
 * materials and leaderboards, including Artificial Analysis, without copying
 * or redistributing any third-party scores.
 */
export const MODEL_CATALOG: ModelCatalog = {
  version: "2026-10-08",
  provenance:
    "Curated editorial intelligence buckets informed by public provider materials and leaderboards, including Artificial Analysis (https://artificialanalysis.ai/). No third-party scores are reproduced.",
  get entries(): ModelCatalogEntry[] {
    return catalogEntriesFromManifests(getActiveProviderManifests());
  },
};
