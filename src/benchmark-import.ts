import { randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  readlinkSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { AXIS_SHORT_TO_CANONICAL, loadCapabilities } from "./capabilities.js";
import { EFFORT_LADDER, parseEffort, type Effort } from "./effort.js";
import { CliError } from "./errors.js";
import { expandHome } from "./lib/user-config.js";
import {
  isOverlayFileName,
  loadOverlays,
  resolveOverlayDir,
  validateOverlay,
} from "./overlays.js";
import type { CapabilitiesCatalog, CapabilityTier } from "./types.js";

/** Default S, A, and B score cutoffs (`S >= 85`, `A >= 70`, `B >= 50`, else `C`). */
export const DEFAULT_TIER_CUTOFFS: readonly [number, number, number] = [
  85, 70, 50,
];
/** Default minimum distinct tasks before a rating is not marked provisional. */
export const DEFAULT_MIN_TASKS = 10;
/** Only supported `--format` value. */
export const IMPORT_BENCHMARK_FORMAT = "local";

const AXIS_NAME_PATTERN = /^[A-Za-z0-9_-]+$/;

export type ImportTierCutoffs = readonly [number, number, number];

/** One imported `(slug, effort)` row reported to the caller. */
export type ImportedModelSummary = {
  slug: string;
  effort: Effort;
  tier: CapabilityTier;
  score: number;
  /** Mean USD/task across all trials, only when every trial reported `costUsd`. */
  taskCostUsd?: number;
  distinctTasks: number;
  provisional: boolean;
};

/** Result of an `import-benchmark` run. */
export type BenchmarkImportResult = {
  file: string;
  axis: string;
  name: string;
  source: string;
  updated: string;
  models: ImportedModelSummary[];
  /**
   * Present when the written file is not loaded automatically from the overlay
   * directory by `models` and `select` (outside that folder, or a filename the
   * overlay loader skips).
   */
  note?: string;
};

export type ImportBenchmarkOptions = {
  /** Path to the local benchmark results JSON file. */
  file: string;
  /** Input format; only `local` is supported. */
  format?: string;
  /** Output overlay file path (defaults to `<overlayDir>/<axis>.json`). */
  output?: string;
  /** S, A, B cutoffs (three strictly descending numbers from 0 to 100). */
  tierCutoffs?: readonly number[];
  /** Minimum distinct task count to avoid the provisional mark. */
  minTasks?: number;
  /** Overlay directory override; defaults to `resolveOverlayDir(environment)`. */
  overlayDir?: string;
  /** `--capabilities` source path or URL (same resolution as `models`). */
  capabilities?: string;
  /** `capabilities.source` / `capabilities.ttlSeconds` from `config.json`. */
  capabilitiesConfig?: {
    source?: string;
    ttlSeconds?: number;
  };
  /** `capabilities.overlays` from `config.json` (for short-code checks). */
  configOverlays?: readonly string[];
  /** Preloaded capabilities catalog (skips loading from disk/URL when given). */
  catalog?: CapabilitiesCatalog;
  environment?: Readonly<Record<string, string | undefined>>;
  now?: () => Date;
};

type ParsedTrial = {
  slug: string;
  effort: Effort;
  taskId: string;
  passed: boolean;
  score?: number;
  costUsd?: number;
};

type AggregatedGroup = {
  slug: string;
  effort: Effort;
  rating: { tier: CapabilityTier; score: number; provisional: boolean };
  taskCostUsd?: number;
  distinctTasks: number;
};

/**
 * Validate S, A, B cutoffs: three finite numbers from 0 to 100 in strictly
 * descending order. Shared by flag parsing and the library entry point.
 */
export function validateTierCutoffs(
  values: readonly number[],
): [number, number, number] {
  if (values.length !== 3) {
    throw new CliError(
      `--tier-cutoffs requires exactly three numbers (got ${values.length})`,
      "VALIDATION_ERROR",
      ["Example: --tier-cutoffs 85,70,50"],
    );
  }
  const [s, a, b] = values as [number, number, number];
  for (const value of values) {
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value < 0 ||
      value > 100
    ) {
      throw new CliError(
        `--tier-cutoffs values must be finite numbers from 0 to 100 (got ${String(value)})`,
        "VALIDATION_ERROR",
        ["Example: --tier-cutoffs 85,70,50"],
      );
    }
  }
  if (!(s > a && a > b)) {
    throw new CliError(
      `--tier-cutoffs must be strictly descending (S > A > B; got ${s}, ${a}, ${b})`,
      "VALIDATION_ERROR",
      ["Example: --tier-cutoffs 85,70,50"],
    );
  }
  return [s, a, b];
}

/** Validate `--min-tasks`: an integer of at least 1. */
export function validateMinTasks(value: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw new CliError(
      `--min-tasks requires an integer of at least 1 (got ${String(value)})`,
      "VALIDATION_ERROR",
      ["Example: --min-tasks 10"],
    );
  }
  return value;
}

/**
 * Read, validate, aggregate, and merge local benchmark results into an overlay
 * file (REQ-17..25 and rulings 1-9). The write is atomic; every failure before
 * the rename leaves any existing file untouched.
 */
export async function importBenchmark(
  options: ImportBenchmarkOptions,
): Promise<BenchmarkImportResult> {
  const format = options.format ?? IMPORT_BENCHMARK_FORMAT;
  if (format !== IMPORT_BENCHMARK_FORMAT) {
    throw new CliError(
      `Unsupported --format "${format}": only "local" is supported (pass --format local)`,
      "VALIDATION_ERROR",
      ["Pass --format local or omit --format"],
    );
  }
  const cutoffs = validateTierCutoffs(
    options.tierCutoffs ?? DEFAULT_TIER_CUTOFFS,
  );
  const minTasks = validateMinTasks(options.minTasks ?? DEFAULT_MIN_TASKS);
  const environment = options.environment ?? process.env;

  const inputPath = resolve(expandHome(options.file));
  const { axis, runId, trials } = readLocalResults(inputPath);
  const axisKey = axis.toLowerCase();

  const catalog =
    options.catalog ??
    (await loadCapabilities({
      ...(options.capabilities !== undefined
        ? { source: options.capabilities }
        : {}),
      ...(options.capabilitiesConfig?.source !== undefined
        ? { configSource: options.capabilitiesConfig.source }
        : {}),
      ...(options.capabilitiesConfig?.ttlSeconds !== undefined
        ? { ttlSeconds: options.capabilitiesConfig.ttlSeconds }
        : {}),
    }));

  const loadedOverlays = loadOverlays({
    ...(options.configOverlays !== undefined
      ? { configOverlays: options.configOverlays }
      : {}),
    environment,
  });
  assertAxisAvailable(axis, axisKey, catalog, loadedOverlays.shortCodes);

  const groups = aggregateTrials(trials, cutoffs, minTasks);
  const overlayDir = resolve(
    expandHome(options.overlayDir ?? resolveOverlayDir(environment)),
  );
  const targetPath =
    options.output !== undefined
      ? resolve(expandHome(options.output))
      : join(overlayDir, `${axis}.json`);

  const updated = (options.now?.() ?? new Date()).toISOString().slice(0, 10);
  const source = `local:${runId}`;

  // Merge on the raw parsed JSON of the existing file so unmodified fields,
  // metadata, and entries survive untouched (ruling 7, 8).
  const writeTargetPath = prepareExistingTarget(targetPath);
  let outgoing: Record<string, unknown>;
  if (writeTargetPath.existing !== undefined) {
    const existing = writeTargetPath.existing;
    const entries = (existing.entries as Record<string, unknown>[]).map(
      cloneEntry,
    );
    for (const group of groups) {
      mergeGroupIntoEntries(entries, group, axisKey);
    }
    outgoing = {
      ...existing,
      schemaVersion: 1,
      name: existing.name,
      source,
      updated,
      entries,
    };
  } else {
    const entries: Record<string, unknown>[] = [];
    for (const group of groups) {
      mergeGroupIntoEntries(entries, group, axisKey);
    }
    outgoing = {
      schemaVersion: 1,
      name: axis,
      source,
      updated,
      entries,
    };
  }

  // Final pre-write validation of the complete document.
  validateOverlay(outgoing, targetPath);

  writeAtomically(
    writeTargetPath.path,
    targetPath,
    outgoing,
    writeTargetPath.mode,
  );

  const canonicalDir = (dir: string): string => {
    try {
      return realpathSync(dir);
    } catch {
      return resolve(dir);
    }
  };
  const outsideOverlayDir =
    canonicalDir(dirname(targetPath)) !== canonicalDir(overlayDir);
  const autoLoaded =
    !outsideOverlayDir && isOverlayFileName(basename(targetPath));
  const note = !autoLoaded
    ? `${targetPath} is not loaded automatically from the overlay directory (${overlayDir}); pass it to models and select with --overlay ${targetPath}, or list it in capabilities.overlays in config.json so it is loaded`
    : undefined;

  return {
    file: targetPath,
    axis,
    name: String(outgoing.name),
    source,
    updated,
    models: groups.map((group) => ({
      slug: group.slug,
      effort: group.effort,
      tier: group.rating.tier,
      score: group.rating.score,
      ...(group.taskCostUsd !== undefined
        ? { taskCostUsd: group.taskCostUsd }
        : {}),
      distinctTasks: group.distinctTasks,
      provisional: group.rating.provisional,
    })),
    ...(note !== undefined ? { note } : {}),
  };
}

function readLocalResults(inputPath: string): {
  axis: string;
  runId: string;
  trials: ParsedTrial[];
} {
  let text: string;
  try {
    text = readFileSync(inputPath, "utf8");
  } catch (error) {
    throw new CliError(
      `Failed to read benchmark results file ${inputPath}: ${errorDetail(error)}`,
      "VALIDATION_ERROR",
      ["Pass a readable JSON results file to import-benchmark"],
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CliError(
      `Invalid JSON in benchmark results file ${inputPath} (field: root): ${errorDetail(error)}`,
      "VALIDATION_ERROR",
      [`Fix the JSON syntax in ${inputPath}`],
    );
  }
  if (!isPlainObject(parsed)) {
    throw resultsError(inputPath, "root", "must be a JSON object");
  }
  if (parsed.schemaVersion !== 1) {
    throw resultsError(
      inputPath,
      "schemaVersion",
      `must be 1 (got ${formatValue(parsed.schemaVersion)})`,
    );
  }
  const rawAxis = requireString(parsed.axis, inputPath, "axis");
  const trimmedAxis = rawAxis.trim();
  if (!AXIS_NAME_PATTERN.test(trimmedAxis)) {
    throw resultsError(
      inputPath,
      "axis",
      "must contain only letters, digits, underscores, or hyphens (it becomes the overlay file name)",
    );
  }
  if (
    Object.hasOwn(Object.prototype, trimmedAxis) ||
    Object.hasOwn(Object.prototype, trimmedAxis.toLowerCase())
  ) {
    throw resultsError(
      inputPath,
      "axis",
      `must not be a reserved object property name (got "${trimmedAxis}")`,
    );
  }
  const runId = requireString(parsed.runId, inputPath, "runId");
  if (!Array.isArray(parsed.results) || parsed.results.length === 0) {
    throw resultsError(
      inputPath,
      "results",
      "must be a non-empty array of result objects",
    );
  }

  const trials: ParsedTrial[] = parsed.results.map((item, index) => {
    const field = `results[${index}]`;
    if (!isPlainObject(item)) {
      throw resultsError(inputPath, field, "must be an object");
    }
    const rawModel = requireString(item.model, inputPath, `${field}.model`);
    const colon = rawModel.lastIndexOf(":");
    if (colon <= 0 || colon === rawModel.length - 1) {
      throw resultsError(
        inputPath,
        `${field}.model`,
        `must be in "lab/model:effort" form (got "${rawModel}")`,
      );
    }
    const slug = rawModel.slice(0, colon);
    assertImportSlug(slug, inputPath, `${field}.model`);
    const effort = parseEffort(rawModel.slice(colon + 1));
    if (effort === undefined) {
      throw resultsError(
        inputPath,
        `${field}.model`,
        `has an invalid effort name in "${rawModel}" (expected none, minimal, low, medium, high, xhigh, or max)`,
      );
    }
    const taskId = requireString(item.taskId, inputPath, `${field}.taskId`);
    if (typeof item.passed !== "boolean") {
      throw resultsError(
        inputPath,
        `${field}.passed`,
        "is required and must be a boolean",
      );
    }
    let score: number | undefined;
    if (item.score !== undefined) {
      if (
        typeof item.score !== "number" ||
        !Number.isFinite(item.score) ||
        item.score < 0 ||
        item.score > 1
      ) {
        throw resultsError(
          inputPath,
          `${field}.score`,
          "must be a number from 0 to 1 when present",
        );
      }
      score = item.score;
    }
    let costUsd: number | undefined;
    if (item.costUsd !== undefined) {
      if (
        typeof item.costUsd !== "number" ||
        !Number.isFinite(item.costUsd) ||
        item.costUsd < 0
      ) {
        throw resultsError(
          inputPath,
          `${field}.costUsd`,
          "must be a non-negative finite number when present",
        );
      }
      costUsd = item.costUsd;
    }
    for (const optionalField of ["durationMs", "turns"] as const) {
      const value = item[optionalField];
      if (
        value !== undefined &&
        (typeof value !== "number" || !Number.isFinite(value) || value < 0)
      ) {
        throw resultsError(
          inputPath,
          `${field}.${optionalField}`,
          "must be a non-negative finite number when present",
        );
      }
    }
    return {
      slug,
      effort,
      taskId,
      passed: item.passed,
      ...(score !== undefined ? { score } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
    };
  });

  return { axis: trimmedAxis, runId, trials };
}

function aggregateTrials(
  trials: readonly ParsedTrial[],
  cutoffs: ImportTierCutoffs,
  minTasks: number,
): AggregatedGroup[] {
  const byCell = new Map<
    string,
    { slug: string; effort: Effort; items: ParsedTrial[] }
  >();
  for (const trial of trials) {
    const key = `${trial.slug}\0${trial.effort}`;
    let bucket = byCell.get(key);
    if (!bucket) {
      bucket = { slug: trial.slug, effort: trial.effort, items: [] };
      byCell.set(key, bucket);
    }
    bucket.items.push(trial);
  }

  const groups: AggregatedGroup[] = [];
  for (const bucket of byCell.values()) {
    const count = bucket.items.length;
    const sumScore = bucket.items.reduce(
      (acc, item) => acc + (item.score ?? (item.passed ? 1 : 0)),
      0,
    );
    // 100 times the mean, rounded to 2 decimals; tier comes from stored score.
    const score = Math.round((sumScore / count) * 100 * 100) / 100;
    const tier: CapabilityTier =
      score >= cutoffs[0]
        ? "S"
        : score >= cutoffs[1]
          ? "A"
          : score >= cutoffs[2]
            ? "B"
            : "C";
    const distinctTasks = new Set(bucket.items.map((item) => item.taskId)).size;
    const provisional = distinctTasks < minTasks;

    let taskCostUsd: number | undefined;
    if (bucket.items.every((item) => item.costUsd !== undefined)) {
      const sumCost = bucket.items.reduce(
        (acc, item) => acc + item.costUsd!,
        0,
      );
      taskCostUsd = Math.round((sumCost / count) * 1e6) / 1e6;
    }

    groups.push({
      slug: bucket.slug,
      effort: bucket.effort,
      rating: { tier, score, provisional },
      ...(taskCostUsd !== undefined ? { taskCostUsd } : {}),
      distinctTasks,
    });
  }

  return groups.sort(
    (left, right) =>
      compareStrings(left.slug, right.slug) ||
      EFFORT_LADDER.indexOf(left.effort) - EFFORT_LADDER.indexOf(right.effort),
  );
}

function assertAxisAvailable(
  axis: string,
  axisKey: string,
  catalog: CapabilitiesCatalog,
  overlayShortCodes: Readonly<Record<string, string>>,
): void {
  const builtinShort = Object.hasOwn(AXIS_SHORT_TO_CANONICAL, axisKey)
    ? AXIS_SHORT_TO_CANONICAL[axisKey]
    : undefined;
  if (builtinShort !== undefined) {
    throw new CliError(
      `Cannot import axis "${axis}": "${axisKey}" is a built-in capability axis name or short code (for "${builtinShort}")`,
      "VALIDATION_ERROR",
      ["Choose an axis name that is not defined by capabilities.md"],
    );
  }
  const catalogAxis = Object.keys(catalog.axes).find(
    (name) => name.toLowerCase() === axisKey,
  );
  if (catalogAxis !== undefined) {
    throw new CliError(
      `Cannot import axis "${axis}": axis "${catalogAxis}" is already defined by capabilities.md`,
      "VALIDATION_ERROR",
      ["Choose an axis name not listed in capabilities.md"],
    );
  }
  for (const model of catalog.models) {
    const ratedAxis = Object.keys(model.ratings).find(
      (name) => name.toLowerCase() === axisKey,
    );
    if (ratedAxis !== undefined) {
      throw new CliError(
        `Cannot import axis "${axis}": axis "${ratedAxis}" is already rated on models in capabilities.md`,
        "VALIDATION_ERROR",
        ["Choose an axis name not listed in capabilities.md"],
      );
    }
  }
  const catalogShort = Object.values(catalog.axes).find(
    (meta) => meta.shortCode?.toLowerCase() === axisKey,
  );
  if (catalogShort !== undefined) {
    throw new CliError(
      `Cannot import axis "${axis}": it is the short code of axis "${catalogShort.id}" in capabilities.md`,
      "VALIDATION_ERROR",
      ["Choose an axis name that does not collide with a capabilities.md axis"],
    );
  }
  const uncalibrated = (catalog.uncalibratedAxes ?? []).find(
    (name) => name.toLowerCase() === axisKey,
  );
  if (uncalibrated !== undefined) {
    throw new CliError(
      `Cannot import axis "${axis}": axis "${uncalibrated}" is listed in capabilities.md`,
      "VALIDATION_ERROR",
      ["Choose an axis name not listed in capabilities.md"],
    );
  }
  if (Object.hasOwn(overlayShortCodes, axisKey)) {
    const owner = overlayShortCodes[axisKey];
    if (owner !== axisKey) {
      throw new CliError(
        `Cannot import axis "${axis}": "${axisKey}" is used as a short code by another loaded overlay (for axis "${owner}"), which would break later select and models runs`,
        "VALIDATION_ERROR",
        ["Choose a different axis name"],
      );
    }
  }
}

function cloneEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const ratings: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(
    (entry.ratings as Record<string, unknown>) ?? {},
  )) {
    ratings[key] = isPlainObject(value) ? { ...value } : value;
  }
  const clone: Record<string, unknown> = { ...entry, ratings };
  if (isPlainObject(entry.axisAverageTaskCost)) {
    clone.axisAverageTaskCost = { ...entry.axisAverageTaskCost };
  }
  return clone;
}

function mergeGroupIntoEntries(
  entries: Record<string, unknown>[],
  group: AggregatedGroup,
  axisKey: string,
): void {
  const matches = (entry: Record<string, unknown>): boolean =>
    typeof entry.slug === "string" &&
    entry.slug.trim() === group.slug &&
    typeof entry.effort === "string" &&
    parseEffort(entry.effort) === group.effort;
  const touchesAxis = (entry: Record<string, unknown>): boolean => {
    const hasRating =
      isPlainObject(entry.ratings) &&
      Object.keys(entry.ratings).some(
        (key) => key.trim().toLowerCase() === axisKey,
      );
    const hasCost =
      isPlainObject(entry.axisAverageTaskCost) &&
      Object.keys(entry.axisAverageTaskCost).some(
        (key) => key.trim().toLowerCase() === axisKey,
      );
    return hasRating || hasCost;
  };

  // Prefer the entry that already holds this axis when one (slug, effort) pair
  // is spread across disjoint entries; otherwise update the first match.
  const matching = entries.filter(matches);
  let entry = matching.find(touchesAxis) ?? matching[0];
  if (!entry) {
    entry = { slug: group.slug, effort: group.effort, ratings: {} };
    entries.push(entry);
  }
  for (const other of matching) {
    if (other === entry) continue;
    if (isPlainObject(other.ratings)) {
      for (const key of Object.keys(other.ratings)) {
        if (key.trim().toLowerCase() === axisKey) delete other.ratings[key];
      }
    }
    if (isPlainObject(other.axisAverageTaskCost)) {
      for (const key of Object.keys(other.axisAverageTaskCost)) {
        if (key.trim().toLowerCase() === axisKey) {
          delete other.axisAverageTaskCost[key];
        }
      }
    }
  }

  const ratings: Record<string, unknown> = {
    ...(entry.ratings as Record<string, unknown>),
  };
  for (const key of Object.keys(ratings)) {
    if (key.trim().toLowerCase() === axisKey) delete ratings[key];
  }
  ratings[axisKey] = group.rating;
  entry.ratings = ratings;

  const costs: Record<string, number> = {};
  if (isPlainObject(entry.axisAverageTaskCost)) {
    for (const [key, value] of Object.entries(entry.axisAverageTaskCost)) {
      if (key.trim().toLowerCase() !== axisKey) costs[key] = value as number;
    }
  }
  if (group.taskCostUsd !== undefined) {
    costs[axisKey] = group.taskCostUsd;
  }
  if (Object.keys(costs).length > 0) {
    entry.axisAverageTaskCost = costs;
  } else {
    delete entry.axisAverageTaskCost;
  }
}

/**
 * Validate the existing overlay (when present) and return the real file path
 * that an atomic rename must replace so symlinks stay intact.
 */
function prepareExistingTarget(targetPath: string): {
  path: string;
  existing?: Record<string, unknown>;
  mode?: number;
} {
  // Follow the whole link chain (without a hop cap, detecting cycles) so
  // renaming replaces the final pointed-to file and never replaces a link.
  const realPath = resolveSymlinkChain(targetPath);
  const stat = lstatOrUndefined(realPath);
  if (stat === undefined) {
    // Pointed-to file does not exist yet; nothing to merge.
    return { path: realPath };
  }

  let text: string;
  try {
    text = readFileSync(realPath, "utf8");
  } catch (error) {
    throw new CliError(
      `Failed to read existing overlay file ${targetPath}: ${errorDetail(error)}`,
      "VALIDATION_ERROR",
      ["Fix or remove the existing file before importing"],
    );
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new CliError(
      `Invalid JSON in existing overlay file ${targetPath}: ${errorDetail(error)}`,
      "VALIDATION_ERROR",
      [`Fix or remove ${targetPath} before importing`],
    );
  }
  const validated = validateOverlay(raw, targetPath);
  // Keep the raw parsed object (not the normalized copy) so extra fields survive.
  void validated;
  return {
    path: realPath,
    existing: raw as Record<string, unknown>,
    mode: Number(stat.mode) & 0o777,
  };
}

function resolveSymlinkChain(targetPath: string): string {
  let current = resolve(targetPath);
  const seen = new Set<string>();
  for (;;) {
    // Resolve the containing folder first so a relative link is interpreted
    // from the real folder holding the link, never from a symlinked alias.
    let realDir: string;
    try {
      realDir = realpathSync(dirname(current));
    } catch {
      realDir = dirname(current);
    }
    const candidate = join(realDir, basename(current));
    const stat = lstatOrUndefined(candidate);
    if (!stat) return candidate;
    if (!stat.isSymbolicLink()) {
      try {
        return realpathSync(candidate);
      } catch {
        return candidate;
      }
    }
    if (seen.has(candidate)) {
      throw new CliError(
        `Symlink loop detected for overlay target ${targetPath}`,
        "VALIDATION_ERROR",
        [
          "Point the overlay target at a file or a symlink chain without a loop",
        ],
      );
    }
    seen.add(candidate);
    current = resolve(realDir, readlinkSync(candidate));
  }
}

function writeAtomically(
  writeTargetPath: string,
  displayTargetPath: string,
  document: Record<string, unknown>,
  mode?: number,
): void {
  const directory = dirname(writeTargetPath);
  // Temp name starts with `.` and does not end with `.json`, so the overlay
  // loader never picks it up even while the write is in progress.
  const tempPath = join(
    directory,
    `.${basename(writeTargetPath)}.tmp-${process.pid}-${randomUUID()}`,
  );
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(tempPath, `${JSON.stringify(document, null, 2)}\n`, "utf8");
    if (mode !== undefined) chmodSync(tempPath, mode);
    renameSync(tempPath, writeTargetPath);
  } catch (error) {
    try {
      unlinkSync(tempPath);
    } catch {
      // Temp file may never have been created; ignore cleanup errors.
    }
    throw new CliError(
      `Failed to write overlay file ${displayTargetPath}: ${errorDetail(error)}`,
      "RUNTIME_ERROR",
      [`Check that ${directory} is writable`],
    );
  }
}

function assertImportSlug(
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
    throw resultsError(
      fileLabel,
      field,
      'must start with a "lab/model" slug with no extra slashes or surrounding whitespace',
    );
  }
  const modelPart = parts[1]!;
  const colon = modelPart.lastIndexOf(":");
  if (colon !== -1 && parseEffort(modelPart.slice(colon + 1)) !== undefined) {
    throw resultsError(
      fileLabel,
      field,
      `slug must not include an extra effort suffix ("${slug}")`,
    );
  }
}

function lstatOrUndefined(
  path: string,
): ReturnType<typeof lstatSync> | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return undefined;
    throw error;
  }
}

function resultsError(
  fileLabel: string,
  field: string,
  detail: string,
): CliError {
  return new CliError(
    `Invalid benchmark results file ${fileLabel}: \`${field}\` ${detail}`,
    "VALIDATION_ERROR",
    [
      fileLabel
        ? `Fix \`${field}\` in ${fileLabel} to match local results schemaVersion 1`
        : "Fix the results document",
    ],
  );
}

function requireString(
  value: unknown,
  fileLabel: string,
  field: string,
): string {
  if (typeof value !== "string" || !value.trim()) {
    throw resultsError(fileLabel, field, "must be a non-empty string");
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorDetail(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
