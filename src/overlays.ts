import { readFileSync, readdirSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import {
  AXIS_SHORT_TO_CANONICAL,
  isCapabilityTier,
  normalizeCapabilityAxis,
} from "./capabilities.js";
import type { ResolvedCapabilityModel } from "./capabilities.js";
import { EFFORT_LADDER, parseEffort, type Effort } from "./effort.js";
import { CliError } from "./errors.js";
import { configDir, expandHome } from "./lib/user-config.js";
import type {
  CapabilitiesCatalog,
  CapabilityModel,
  CapabilityRating,
  CapabilityTier,
  OverlaySourceSummary,
  UnmatchedOverlayEntry,
} from "./types.js";

/** Environment variable overriding the overlay directory. */
export const OVERLAYS_DIR_ENV = "MODEL_RUNWAY_OVERLAYS_DIR";
/** Environment variable listing additional overlay files. */
export const OVERLAYS_ENV = "MODEL_RUNWAY_OVERLAYS";

/** Per-axis metadata declared in an overlay's `axes` object. */
export type OverlayAxisMetadata = {
  title?: string;
  description?: string;
  shortCode?: string;
};

/** One axis rating measured by an overlay. */
export type OverlayRating = {
  tier: CapabilityTier;
  score: number;
  provisional?: boolean;
};

/** One overlay entry: measurements for one slug at one effort across axes. */
export type OverlayEntry = {
  slug: string;
  effort: Effort;
  ratings: Record<string, OverlayRating>;
  axisAverageTaskCost?: Record<string, number>;
};

/** Validated schema v1 overlay document. */
export type BenchmarkOverlay = {
  schemaVersion: 1;
  name: string;
  source: string;
  updated?: string;
  axes?: Record<string, OverlayAxisMetadata>;
  entries: OverlayEntry[];
};

/** A validated overlay file with the path it was read from. */
export type LoadedOverlayFile = {
  path: string;
  overlay: BenchmarkOverlay;
};

/** One merged `(slug, effort)` measurement set after applying precedence. */
export type MergedOverlayEntry = {
  slug: string;
  effort: Effort;
  ratings: Record<string, OverlayRating>;
  axisAverageTaskCost: Record<string, number>;
};

/** In-memory result of loading and merging all overlay sources. */
export type LoadedOverlays = {
  /** Validated files in load order (later files override earlier ones). */
  files: LoadedOverlayFile[];
  /** Merged overlay axis metadata, keyed by canonical axis ID. */
  axes: Record<string, OverlayAxisMetadata>;
  /** Overlay short codes (lowercase) mapped to canonical axis IDs. */
  shortCodes: Record<string, string>;
  /** Declaring file and axis for each overlay short code (internal checks). */
  shortCodeOrigin: Record<string, { file: string; axis: string }>;
  /** Merged per-`(slug, effort)` entries, sorted by slug then effort ladder. */
  entries: MergedOverlayEntry[];
  /** Name, source and date of each loaded overlay for reporting. */
  summaries: OverlaySourceSummary[];
};

export type LoadOverlaysOptions = {
  /** Paths from `config.json` `capabilities.overlays`. */
  configOverlays?: readonly string[];
  /** Paths from repeated `--overlay` flags, in flag order. */
  overlayFiles?: readonly string[];
  /** When true (`--no-overlays`), load nothing from any source. */
  noOverlays?: boolean;
  environment?: Readonly<Record<string, string | undefined>>;
};

/**
 * Resolve the overlay directory: `$MODEL_RUNWAY_OVERLAYS_DIR` when set and
 * non-blank, else `<model-runway config dir>/overlays`.
 */
export function resolveOverlayDir(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const fromEnv = environment[OVERLAYS_DIR_ENV]?.trim();
  if (fromEnv) return expandHome(fromEnv);
  return join(configDir(environment), "overlays");
}

/**
 * Validate and normalize an untrusted overlay document (REQ-06). Throws a
 * `CliError` with code `VALIDATION_ERROR` naming the file and offending field.
 */
export function validateOverlay(
  raw: unknown,
  sourcePath?: string,
): BenchmarkOverlay {
  const fileLabel = sourcePath ?? "<overlay>";
  if (!isPlainObject(raw)) {
    throw overlayError(fileLabel, "root", "must be a JSON object");
  }
  if (raw.schemaVersion !== 1) {
    throw overlayError(
      fileLabel,
      "schemaVersion",
      `must be 1 (got ${formatValue(raw.schemaVersion)})`,
    );
  }
  const name = requireNonEmptyString(raw.name, fileLabel, "name");
  const source = requireNonEmptyString(raw.source, fileLabel, "source");
  let updated: string | undefined;
  if (raw.updated !== undefined) {
    updated = requireNonEmptyString(raw.updated, fileLabel, "updated");
  }

  let axes: Record<string, OverlayAxisMetadata> | undefined;
  if (raw.axes !== undefined) {
    if (!isPlainObject(raw.axes)) {
      throw overlayError(
        fileLabel,
        "axes",
        "must be an object keyed by axis name",
      );
    }
    axes = {};
    const shortCodeOwners = new Map<string, string>();
    for (const [rawAxisId, rawMeta] of Object.entries(raw.axes)) {
      const axisId = normalizeAxisKey(rawAxisId, fileLabel, `axes`);
      const field = `axes.${axisId}`;
      if (!isPlainObject(rawMeta)) {
        throw overlayError(fileLabel, field, "must be an object");
      }
      const meta: OverlayAxisMetadata = {};
      if (rawMeta.title !== undefined) {
        meta.title = requireNonEmptyString(
          rawMeta.title,
          fileLabel,
          `${field}.title`,
        );
      }
      if (rawMeta.description !== undefined) {
        if (typeof rawMeta.description !== "string") {
          throw overlayError(
            fileLabel,
            `${field}.description`,
            "must be a string",
          );
        }
        meta.description = rawMeta.description;
      }
      if (rawMeta.shortCode !== undefined) {
        const shortCode = requireNonEmptyString(
          rawMeta.shortCode,
          fileLabel,
          `${field}.shortCode`,
        ).toLowerCase();
        if (!/^[a-z0-9_-]+$/.test(shortCode)) {
          throw overlayError(
            fileLabel,
            `${field}.shortCode`,
            "must contain only letters, digits, hyphens, or underscores",
          );
        }
        const otherAxis = shortCodeOwners.get(shortCode);
        if (otherAxis !== undefined && otherAxis !== axisId) {
          throw overlayError(
            fileLabel,
            `${field}.shortCode`,
            `short code "${shortCode}" is already used by axis "${otherAxis}"`,
          );
        }
        const builtinTarget = Object.hasOwn(AXIS_SHORT_TO_CANONICAL, shortCode)
          ? AXIS_SHORT_TO_CANONICAL[shortCode]
          : undefined;
        if (builtinTarget !== undefined && builtinTarget !== axisId) {
          throw overlayError(
            fileLabel,
            `${field}.shortCode`,
            `short code "${shortCode}" is already used by axis "${builtinTarget}"`,
          );
        }
        shortCodeOwners.set(shortCode, axisId);
        meta.shortCode = shortCode;
      }
      if (axes[axisId] && Object.keys(axes[axisId]).length > 0) {
        // Same axis listed twice after normalization in `axes`: merge fields.
        axes[axisId] = { ...axes[axisId], ...meta };
      } else {
        axes[axisId] = meta;
      }
    }
  }

  if (!Array.isArray(raw.entries)) {
    throw overlayError(fileLabel, "entries", "must be an array");
  }
  const entries: OverlayEntry[] = [];
  const seenCells = new Set<string>();
  raw.entries.forEach((rawEntry, index) => {
    const baseField = `entries[${index}]`;
    if (!isPlainObject(rawEntry)) {
      throw overlayError(fileLabel, baseField, "must be an object");
    }
    const slug = requireNonEmptyString(
      rawEntry.slug,
      fileLabel,
      `${baseField}.slug`,
    );
    assertCanonicalSlug(slug, fileLabel, `${baseField}.slug`);
    const effort =
      typeof rawEntry.effort === "string"
        ? parseEffort(rawEntry.effort)
        : undefined;
    if (effort === undefined) {
      throw overlayError(
        fileLabel,
        `${baseField}.effort`,
        "must be one of none, minimal, low, medium, high, xhigh, max",
      );
    }
    if (!isPlainObject(rawEntry.ratings)) {
      throw overlayError(
        fileLabel,
        `${baseField}.ratings`,
        "must be an object keyed by axis",
      );
    }
    const ratings: Record<string, OverlayRating> = {};
    for (const [rawAxis, rawRating] of Object.entries(rawEntry.ratings)) {
      const axis = normalizeAxisKey(rawAxis, fileLabel, `${baseField}.ratings`);
      const ratingField = `${baseField}.ratings.${axis}`;
      if (Object.hasOwn(ratings, axis)) {
        throw overlayError(
          fileLabel,
          ratingField,
          `duplicates axis "${axis}" in the same entry`,
        );
      }
      if (!isPlainObject(rawRating)) {
        throw overlayError(fileLabel, ratingField, "must be a rating object");
      }
      if (!isCapabilityTier(rawRating.tier)) {
        throw overlayError(
          fileLabel,
          `${ratingField}.tier`,
          "must be S, A, B, or C",
        );
      }
      if (
        typeof rawRating.score !== "number" ||
        !Number.isFinite(rawRating.score)
      ) {
        throw overlayError(
          fileLabel,
          `${ratingField}.score`,
          "must be a finite number",
        );
      }
      let provisional: boolean | undefined;
      if (rawRating.provisional !== undefined) {
        if (typeof rawRating.provisional !== "boolean") {
          throw overlayError(
            fileLabel,
            `${ratingField}.provisional`,
            "must be a boolean",
          );
        }
        provisional = rawRating.provisional;
      }
      ratings[axis] = {
        tier: rawRating.tier,
        score: rawRating.score,
        ...(provisional !== undefined ? { provisional } : {}),
      };
    }

    let axisAverageTaskCost: Record<string, number> | undefined;
    if (rawEntry.axisAverageTaskCost !== undefined) {
      if (!isPlainObject(rawEntry.axisAverageTaskCost)) {
        throw overlayError(
          fileLabel,
          `${baseField}.axisAverageTaskCost`,
          "must be an object mapping axis names to non-negative costs",
        );
      }
      axisAverageTaskCost = {};
      for (const [rawAxis, rawCost] of Object.entries(
        rawEntry.axisAverageTaskCost,
      )) {
        const axis = normalizeAxisKey(
          rawAxis,
          fileLabel,
          `${baseField}.axisAverageTaskCost`,
        );
        if (Object.hasOwn(axisAverageTaskCost, axis)) {
          throw overlayError(
            fileLabel,
            `${baseField}.axisAverageTaskCost.${axis}`,
            `duplicates axis "${axis}"`,
          );
        }
        if (
          typeof rawCost !== "number" ||
          !Number.isFinite(rawCost) ||
          rawCost < 0
        ) {
          throw overlayError(
            fileLabel,
            `${baseField}.axisAverageTaskCost.${axis}`,
            "must be a finite non-negative number",
          );
        }
        axisAverageTaskCost[axis] = rawCost;
      }
    }

    for (const axis of Object.keys(axisAverageTaskCost ?? {})) {
      if (!Object.hasOwn(ratings, axis)) {
        throw overlayError(
          fileLabel,
          `${baseField}.axisAverageTaskCost.${axis}`,
          `task cost requires a rating for axis "${axis}" in the same entry`,
        );
      }
    }

    const touchedAxes = new Set([
      ...Object.keys(ratings),
      ...Object.keys(axisAverageTaskCost ?? {}),
    ]);
    for (const axis of touchedAxes) {
      const key = `${slug}\0${effort}\0${axis}`;
      if (seenCells.has(key)) {
        throw overlayError(
          fileLabel,
          `${baseField}.ratings.${axis}`,
          `duplicate measurement for slug "${slug}", effort "${effort}", axis "${axis}"`,
        );
      }
      seenCells.add(key);
    }

    entries.push({
      slug,
      effort,
      ratings,
      ...(axisAverageTaskCost !== undefined ? { axisAverageTaskCost } : {}),
    });
  });

  const documentAxes = new Set<string>();
  for (const axis of Object.keys(axes ?? {})) documentAxes.add(axis);
  for (const item of entries) {
    for (const axis of Object.keys(item.ratings)) documentAxes.add(axis);
    for (const axis of Object.keys(item.axisAverageTaskCost ?? {}))
      documentAxes.add(axis);
  }
  for (const [axisId, meta] of Object.entries(axes ?? {})) {
    if (meta.shortCode) {
      assertShortCodeNotAxisName(
        fileLabel,
        axisId,
        meta.shortCode,
        documentAxes,
      );
    }
  }

  return {
    schemaVersion: 1,
    name,
    source,
    ...(updated !== undefined ? { updated } : {}),
    ...(axes !== undefined ? { axes } : {}),
    entries,
  };
}

/**
 * Load overlay files in REQ-04 precedence order, validate each one, and merge
 * them in memory so later files override earlier ones per `(slug, effort, axis)`.
 */
export function loadOverlays(
  options: LoadOverlaysOptions = {},
): LoadedOverlays {
  if (options.noOverlays) {
    if (options.overlayFiles && options.overlayFiles.length > 0) {
      throw new CliError(
        "--no-overlays cannot be combined with --overlay",
        "VALIDATION_ERROR",
        [
          "Pass --no-overlays to skip all overlays, or --overlay <file> to load files",
        ],
      );
    }
    return emptyLoadedOverlays();
  }

  const environment = options.environment ?? process.env;
  const paths: string[] = directoryOverlayPaths(resolveOverlayDir(environment));
  for (const file of options.configOverlays ?? []) {
    paths.push(resolve(expandHome(file)));
  }
  for (const file of envOverlayPaths(environment[OVERLAYS_ENV])) {
    paths.push(file);
  }
  for (const file of options.overlayFiles ?? []) {
    paths.push(resolve(expandHome(file)));
  }

  const files: LoadedOverlayFile[] = paths.map((path) => ({
    path,
    overlay: readOverlayFile(path),
  }));

  // Merged axis metadata and cross-file short code ownership.
  const axes: Record<string, OverlayAxisMetadata> = {};
  const shortCodeOwners = new Map<string, string>();
  const shortCodeOrigin: Record<string, { file: string; axis: string }> = {};
  const allOverlayAxes = new Set<string>();
  for (const { overlay } of files) {
    for (const axis of Object.keys(overlay.axes ?? {})) {
      allOverlayAxes.add(axis);
    }
    for (const item of overlay.entries) {
      for (const axis of Object.keys(item.ratings)) allOverlayAxes.add(axis);
      for (const axis of Object.keys(item.axisAverageTaskCost ?? {})) {
        allOverlayAxes.add(axis);
      }
    }
  }
  for (const { path, overlay } of files) {
    if (!overlay.axes) continue;
    for (const [axis, meta] of Object.entries(overlay.axes)) {
      if (meta.shortCode) {
        const owner = shortCodeOwners.get(meta.shortCode);
        if (owner !== undefined && owner !== axis) {
          throw overlayError(
            path,
            `axes.${axis}.shortCode`,
            `short code "${meta.shortCode}" is already used by axis "${owner}"`,
          );
        }
        assertShortCodeNotAxisName(path, axis, meta.shortCode, allOverlayAxes);
        shortCodeOwners.set(meta.shortCode, axis);
        shortCodeOrigin[meta.shortCode] = { file: path, axis };
      }
      const merged: OverlayAxisMetadata = { ...axes[axis], ...meta };
      axes[axis] = merged;
    }
  }
  const shortCodes: Record<string, string> = {};
  for (const [code, axis] of shortCodeOwners) {
    shortCodes[code] = axis;
  }

  // Merge per-(slug, effort), overriding each touched axis atomically.
  const bySlugEffort = new Map<
    string,
    {
      slug: string;
      effort: Effort;
      ratings: Record<string, OverlayRating>;
      costs: Record<string, number>;
    }
  >();
  for (const { overlay } of files) {
    // Group disjoint entries for the same (slug, effort) within one file.
    const perFile = new Map<
      string,
      {
        slug: string;
        effort: Effort;
        ratings: Record<string, OverlayRating>;
        costs: Record<string, number>;
        axes: Set<string>;
      }
    >();
    for (const item of overlay.entries) {
      const key = `${item.slug}\0${item.effort}`;
      let bucket = perFile.get(key);
      if (!bucket) {
        bucket = {
          slug: item.slug,
          effort: item.effort,
          ratings: {},
          costs: {},
          axes: new Set(),
        };
        perFile.set(key, bucket);
      }
      for (const [axis, rating] of Object.entries(item.ratings)) {
        bucket.ratings[axis] = rating;
        bucket.axes.add(axis);
      }
      for (const [axis, cost] of Object.entries(
        item.axisAverageTaskCost ?? {},
      )) {
        bucket.costs[axis] = cost;
        bucket.axes.add(axis);
      }
    }

    for (const bucket of perFile.values()) {
      const key = `${bucket.slug}\0${bucket.effort}`;
      let target = bySlugEffort.get(key);
      if (!target) {
        target = {
          slug: bucket.slug,
          effort: bucket.effort,
          ratings: {},
          costs: {},
        };
        bySlugEffort.set(key, target);
      }
      for (const axis of bucket.axes) {
        const hasRating = Object.hasOwn(bucket.ratings, axis);
        const hasCost = Object.hasOwn(bucket.costs, axis);
        if (hasRating) target.ratings[axis] = bucket.ratings[axis]!;
        if (hasCost) target.costs[axis] = bucket.costs[axis]!;
        else if (hasRating) delete target.costs[axis];
      }
    }
  }

  const entries: MergedOverlayEntry[] = [...bySlugEffort.values()]
    .sort(
      (left, right) =>
        compareStrings(left.slug, right.slug) ||
        compareEffortRank(left.effort, right.effort),
    )
    .map((item) => ({
      slug: item.slug,
      effort: item.effort,
      ratings: sortRecord(item.ratings),
      axisAverageTaskCost: sortRecord(item.costs),
    }));

  return {
    files,
    axes,
    shortCodes,
    shortCodeOrigin,
    entries,
    summaries: files.map(({ overlay }) => ({
      name: overlay.name,
      source: overlay.source,
      ...(overlay.updated !== undefined ? { updated: overlay.updated } : {}),
    })),
  };
}

/**
 * Return a catalog whose models carry overlay measurements per effort in
 * `effortRatings` and `effortAxisTaskCosts` (never overwriting `ratings`), plus
 * overlay-only slugs with no `overall` or `openWeights`. Overlay axes metadata
 * is merged into `catalog.axes`. Non-mutating; returns `catalog` when empty.
 */
export function mergeOverlaysIntoCatalog(
  catalog: CapabilitiesCatalog,
  loaded: LoadedOverlays,
): CapabilitiesCatalog {
  const catalogAxisNames = new Set<string>(Object.keys(catalog.axes));
  for (const model of catalog.models) {
    for (const axis of Object.keys(model.ratings)) {
      catalogAxisNames.add(axis);
    }
  }
  for (const [code, origin] of Object.entries(loaded.shortCodeOrigin)) {
    assertShortCodeNotAxisName(
      origin.file,
      origin.axis,
      code,
      catalogAxisNames,
    );
  }

  if (loaded.entries.length === 0 && Object.keys(loaded.axes).length === 0) {
    return catalog;
  }

  const entriesBySlug = new Map<string, MergedOverlayEntry[]>();
  for (const item of loaded.entries) {
    let list = entriesBySlug.get(item.slug);
    if (!list) {
      list = [];
      entriesBySlug.set(item.slug, list);
    }
    list.push(item);
  }

  const axes = { ...catalog.axes };
  const ensureAxis = (axis: string): void => {
    if (!axes[axis]) axes[axis] = { id: axis, title: axis };
  };
  for (const [axis, meta] of Object.entries(loaded.axes)) {
    const existing = axes[axis];
    axes[axis] = {
      id: axis,
      title: meta.title ?? existing?.title ?? axis,
      ...(meta.description !== undefined
        ? { description: meta.description }
        : existing?.description !== undefined
          ? { description: existing.description }
          : {}),
      ...(meta.shortCode !== undefined
        ? { shortCode: meta.shortCode }
        : existing?.shortCode !== undefined
          ? { shortCode: existing.shortCode }
          : {}),
    };
  }

  const applyToModel = (
    base: CapabilityModel,
    slugEntries: readonly MergedOverlayEntry[],
  ): CapabilityModel => {
    const effortRatings: NonNullable<CapabilityModel["effortRatings"]> = {};
    const effortAxisTaskCosts: NonNullable<
      CapabilityModel["effortAxisTaskCosts"]
    > = {};
    for (const item of slugEntries) {
      const ratingsForEffort: Record<string, CapabilityRating> = {
        ...effortRatings[item.effort],
      };
      for (const [axis, rating] of Object.entries(item.ratings)) {
        ensureAxis(axis);
        ratingsForEffort[axis] = {
          tier: rating.tier,
          provisional: rating.provisional ?? false,
          score: rating.score,
        };
      }
      if (Object.keys(ratingsForEffort).length > 0) {
        effortRatings[item.effort] = ratingsForEffort;
      }
      if (Object.keys(item.axisAverageTaskCost).length > 0) {
        for (const axis of Object.keys(item.axisAverageTaskCost))
          ensureAxis(axis);
        effortAxisTaskCosts[item.effort] = {
          ...effortAxisTaskCosts[item.effort],
          ...item.axisAverageTaskCost,
        };
      }
    }
    const next: CapabilityModel = { ...base };
    if (Object.keys(effortRatings).length > 0) {
      next.effortRatings = {
        ...base.effortRatings,
        ...effortRatings,
      };
    }
    if (Object.keys(effortAxisTaskCosts).length > 0) {
      next.effortAxisTaskCosts = {
        ...base.effortAxisTaskCosts,
        ...effortAxisTaskCosts,
      };
    }
    return next;
  };

  const models: CapabilityModel[] = [];
  const seenSlugs = new Set<string>();
  for (const model of catalog.models) {
    seenSlugs.add(model.slug);
    const slugEntries = entriesBySlug.get(model.slug) ?? [];
    models.push(applyToModel(model, slugEntries));
  }
  for (const [slug, slugEntries] of entriesBySlug) {
    if (seenSlugs.has(slug)) continue;
    const slash = slug.indexOf("/");
    const lab =
      slash > 0 ? slug.slice(0, slash).toLowerCase() : slug.toLowerCase();
    const modelId =
      slash > 0 && slash < slug.length - 1 ? slug.slice(slash + 1) : slug;
    models.push(
      applyToModel({ slug, lab, model: modelId, ratings: {} }, slugEntries),
    );
  }

  return { ...catalog, axes, models };
}

/**
 * Resolve a capability axis name or short code, including short codes defined
 * only by overlays. Built-in short codes still resolve via capabilities.md.
 */
export function resolveOverlayCapabilityAxis(
  axis: string,
  shortCodes?: Readonly<Record<string, string>> | ReadonlyMap<string, string>,
): string {
  const key = axis.trim().toLowerCase();
  if (shortCodes) {
    if (shortCodes instanceof Map) {
      const hit = shortCodes.get(key);
      if (hit !== undefined) return hit;
    } else if (Object.hasOwn(shortCodes, key)) {
      return (shortCodes as Readonly<Record<string, string>>)[key]!;
    }
  }
  return normalizeCapabilityAxis(axis);
}

/**
 * Whether an overlay measured at `effort` can launch on a model supporting
 * `supportedEfforts`. Unknown supported efforts (`undefined`) do not exclude
 * the effort; a known list requires exact membership (never snapping).
 */
export function isEffortSupported(
  effort: Effort,
  supportedEfforts: readonly Effort[] | undefined,
): boolean {
  return supportedEfforts === undefined || supportedEfforts.includes(effort);
}

/**
 * Find merged overlay entries that reach no launchable resolved model for
 * their slug with a supported effort (REQ-09). Includes slugs dropped by
 * `resolveProviderCapabilityModels` because their launch ID was already taken.
 */
export function findUnmatchedOverlayEntries(
  entries: readonly MergedOverlayEntry[],
  resolvedModels: readonly ResolvedCapabilityModel[],
): UnmatchedOverlayEntry[] {
  const bySlug = new Map<string, ResolvedCapabilityModel[]>();
  for (const resolved of resolvedModels) {
    const list = bySlug.get(resolved.slug);
    if (list) list.push(resolved);
    else bySlug.set(resolved.slug, [resolved]);
  }

  const unmatched: UnmatchedOverlayEntry[] = [];
  for (const item of entries) {
    const forSlug = bySlug.get(item.slug) ?? [];
    const reaches = forSlug.some((resolved) =>
      isEffortSupported(item.effort, resolved.efforts),
    );
    if (reaches) continue;
    unmatched.push({
      slug: item.slug,
      effort: item.effort,
      reason:
        forSlug.length === 0
          ? "no launchable model resolved for slug (unmapped or launch ID already taken)"
          : `model does not support effort ${item.effort}`,
    });
  }
  return unmatched.sort(
    (left, right) =>
      compareStrings(left.slug, right.slug) ||
      compareEffortRank(left.effort, right.effort),
  );
}

function emptyLoadedOverlays(): LoadedOverlays {
  return {
    files: [],
    axes: {},
    shortCodes: {},
    shortCodeOrigin: {},
    entries: [],
    summaries: [],
  };
}

/**
 * Whether a directory entry name is picked up by overlay directory discovery
 * (non-hidden `*.json` filenames). Shared with `import-benchmark` advice.
 */
export function isOverlayFileName(name: string): boolean {
  return name.endsWith(".json") && !name.startsWith(".");
}

function directoryOverlayPaths(directory: string): string[] {
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return [];
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(
      `Failed to read overlay directory ${directory}: ${detail}`,
      "VALIDATION_ERROR",
      [
        `Check ${OVERLAYS_DIR_ENV} or remove it to use the default overlay directory`,
      ],
    );
  }
  return names
    .filter(isOverlayFileName)
    .sort()
    .map((name) => join(directory, name));
}

const BUILTIN_AXIS_NAMES: ReadonlySet<string> = new Set(
  Object.values(AXIS_SHORT_TO_CANONICAL),
);

function assertShortCodeNotAxisName(
  fileLabel: string,
  axisId: string,
  shortCode: string,
  otherAxisNames: Iterable<string>,
): void {
  if (shortCode === axisId) return;
  if (BUILTIN_AXIS_NAMES.has(shortCode)) {
    throw overlayError(
      fileLabel,
      `axes.${axisId}.shortCode`,
      `short code "${shortCode}" is the name of built-in axis "${shortCode}"`,
    );
  }
  for (const other of otherAxisNames) {
    if (other !== axisId && other === shortCode) {
      throw overlayError(
        fileLabel,
        `axes.${axisId}.shortCode`,
        `short code "${shortCode}" is the name of another axis "${other}"`,
      );
    }
  }
}

function assertCanonicalSlug(
  slug: string,
  fileLabel: string,
  field: string,
): void {
  const parts = slug.split("/");
  if (
    parts.length !== 2 ||
    !parts[0] ||
    !parts[1] ||
    parts[0].trim() !== parts[0] ||
    parts[1].trim() !== parts[1]
  ) {
    throw overlayError(
      fileLabel,
      field,
      'must be a "lab/model" slug with no leading or trailing whitespace',
    );
  }
  const modelPart = parts[1];
  const colon = modelPart.lastIndexOf(":");
  if (colon !== -1) {
    const suffix = modelPart.slice(colon + 1);
    if (parseEffort(suffix) !== undefined) {
      throw overlayError(
        fileLabel,
        field,
        `slug must not include effort suffix ":${suffix}"`,
      );
    }
  }
}

function envOverlayPaths(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  const sep = delimiter.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return raw
    .split(new RegExp(`[${sep},]`))
    .map((part) => part.trim())
    .filter((part) => part.length > 0)
    .map((part) => resolve(expandHome(part)));
}

function readOverlayFile(path: string): BenchmarkOverlay {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(
      `Failed to read overlay file ${path}: ${detail}`,
      "VALIDATION_ERROR",
      [`Check that overlay file ${path} exists and is readable`],
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new CliError(
      `Invalid JSON in overlay file ${path} (field: JSON root): ${detail}`,
      "VALIDATION_ERROR",
      [`Fix the JSON syntax in ${path}`],
    );
  }
  return validateOverlay(parsed, path);
}

function overlayError(
  fileLabel: string,
  field: string,
  detail: string,
): CliError {
  return new CliError(
    `Invalid overlay file ${fileLabel}: \`${field}\` ${detail}`,
    "VALIDATION_ERROR",
    [
      fileLabel === "<overlay>"
        ? "Fix the overlay document to match schemaVersion 1"
        : `Fix \`${field}\` in ${fileLabel}`,
    ],
  );
}

function normalizeAxisKey(
  raw: string,
  fileLabel: string,
  field: string,
): string {
  if (!raw || !raw.trim()) {
    throw overlayError(
      fileLabel,
      field,
      "axis name must be a non-empty string",
    );
  }
  const axis = normalizeCapabilityAxis(raw);
  if (
    Object.hasOwn(Object.prototype, axis) ||
    Object.hasOwn(Object.prototype, raw.trim())
  ) {
    throw overlayError(
      fileLabel,
      field,
      `axis name "${axis}" is a reserved object property name`,
    );
  }
  return axis;
}

function requireNonEmptyString(
  value: unknown,
  fileLabel: string,
  field: string,
): string {
  if (typeof value !== "string" || !value.trim()) {
    throw overlayError(fileLabel, field, "must be a non-empty string");
  }
  return value.trim();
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

function formatValue(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareEffortRank(left: Effort, right: Effort): number {
  return EFFORT_LADDER.indexOf(left) - EFFORT_LADDER.indexOf(right);
}

function sortRecord<T>(record: Record<string, T>): Record<string, T> {
  const sorted: Record<string, T> = {};
  for (const key of Object.keys(record).sort()) {
    sorted[key] = record[key]!;
  }
  return sorted;
}
