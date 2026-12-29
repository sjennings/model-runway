import type { ResolvedCapabilityModel } from "./capabilities.js";

/** Numeric model version; `5` and `5.0` are both `{ major: 5, minor: 0 }`. */
export type ModelVersion = {
  major: number;
  minor: number;
};

/** Family, optional version and optional release date parsed from a slug. */
export type ModelFamilyVersion = {
  family: string;
  version?: ModelVersion;
  /** Valid trailing release date (`MMDD`, `YYYYMMDD` or `YYYY-MM-DD`), when present. */
  releaseDate?: string;
};

type DateParts = { year?: number; month: number; day: number };

// Preserve the pre-deduplication provider result for resolved entries.
const resolvedSupersession = new WeakMap<
  ResolvedCapabilityModel,
  string | null
>();

export function rememberResolvedSupersession(
  entry: ResolvedCapabilityModel,
  supersededBy: string | undefined,
): void {
  resolvedSupersession.set(entry, supersededBy ?? null);
}

function isValidMonthDay(month: number, day: number, year?: number): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const leap =
    year === undefined ||
    (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0));
  return day <= DAYS_IN_MONTH[month - 1]! + (month === 2 && leap ? 1 : 0);
}

function dayOfYear(parts: { month: number; day: number }): number {
  return DAYS_BEFORE_MONTH[parts.month - 1]! + parts.day;
}

function parseDateParts(value: string): DateParts | undefined {
  const mmdd = /^(\d{2})(\d{2})$/.exec(value);
  if (mmdd) {
    const month = Number(mmdd[1]);
    const day = Number(mmdd[2]);
    return isValidMonthDay(month, day) ? { month, day } : undefined;
  }
  const full = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(value);
  if (full) {
    const year = Number(full[1]);
    const month = Number(full[2]);
    const day = Number(full[3]);
    if (year < 1 || !isValidMonthDay(month, day, year)) return undefined;
    return { year, month, day };
  }
  return undefined;
}

const DAYS_BEFORE_MONTH = [
  0, 31, 60, 91, 121, 152, 182, 213, 244, 274, 305, 335,
];
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
/** Use a leap-year circle so February 29 has its own ordinal. */
const YEAR_DAYS = 366;

/** Numeric version comparison (`5.10` > `5.9`, `5` == `5.0`). */
export function compareModelVersions(
  left: ModelVersion,
  right: ModelVersion,
): number {
  return left.major - right.major || left.minor - right.minor;
}

/**
 * Compare two release dates (`MMDD`, `YYYYMMDD` or `YYYY-MM-DD`). Returns
 * positive when `left` is newer than `right`, negative when older, `0` when
 * equal or invalid. When both dates carry a year they are compared
 * chronologically by (year, month, day); otherwise by month and day, treating
 * the one less than six months ahead as newer.
 */
export function compareReleaseDates(left: string, right: string): number {
  const leftParts = parseDateParts(left);
  const rightParts = parseDateParts(right);
  if (leftParts === undefined || rightParts === undefined) return 0;
  if (leftParts.year !== undefined && rightParts.year !== undefined) {
    return (
      leftParts.year - rightParts.year ||
      leftParts.month - rightParts.month ||
      leftParts.day - rightParts.day
    );
  }
  const delta =
    (dayOfYear(leftParts) - dayOfYear(rightParts) + YEAR_DAYS) % YEAR_DAYS;
  if (delta === 0 || delta === YEAR_DAYS / 2) return 0;
  return delta < YEAR_DAYS / 2 ? 1 : -1;
}

/**
 * Derive a model's family and version from its `lab/model` slug (or bare model
 * name). The version is the first number with an optional 1–2 digit `.`/`-` minor
 * part; parameter sizes (`27b`, `35b-a3b`) belong to the family, never the
 * version. Trailing `-preview` and trailing `MMDD`, `YYYYMMDD` or `YYYY-MM-DD`
 * release dates are excluded from family.
 */
export function parseModelFamilyVersion(
  slugOrModel: string,
): ModelFamilyVersion {
  const slash = slugOrModel.indexOf("/");
  const name = slash >= 0 ? slugOrModel.slice(slash + 1) : slugOrModel;
  const pattern = /(\d+)(?:[.-](\d{1,2})(?!\d))?/g;

  let version: ModelVersion | undefined;
  let spanStart = -1;
  let spanEnd = -1;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(name)) !== null) {
    const majorText = match[1]!;
    const minorText = match[2];
    const fullLength = match[0].length;
    if (isParamSizeSuffix(name[match.index + fullLength])) {
      // `-27b` after `3` in `gemma-3-27b` is a parameter size, not minor `27`.
      const afterMajor = name[match.index + majorText.length];
      if (!isParamSizeSuffix(afterMajor)) {
        version = { major: Number(majorText), minor: 0 };
        spanStart = match.index;
        spanEnd = match.index + majorText.length;
        break;
      }
      // `27b` (or `3b` in `a3b`) itself: parameter size, keep searching.
      continue;
    }
    version = {
      major: Number(majorText),
      minor: minorText !== undefined ? Number(minorText) : 0,
    };
    spanStart = match.index;
    spanEnd = match.index + fullLength;
    break;
  }

  let rest: string;
  if (spanStart < 0) {
    rest = name;
  } else {
    const before = name.slice(0, spanStart).replace(/-+$/, "");
    const after = name.slice(spanEnd).replace(/^-+/, "");
    rest = before && after ? `${before}-${after}` : before || after || name;
  }

  let family = rest;
  let releaseDate: string | undefined;
  for (let pass = 0; pass < 4; pass++) {
    const previewMatch = /-preview$/i.exec(family);
    if (previewMatch) {
      family = family.slice(0, previewMatch.index);
      continue;
    }
    const dateMatch =
      /-(\d{4}-\d{2}-\d{2})$/.exec(family) ??
      /-(\d{8})$/.exec(family) ??
      /-(\d{4})$/.exec(family);
    if (dateMatch && parseDateParts(dateMatch[1]!) !== undefined) {
      releaseDate ??= dateMatch[1];
      family = family.slice(0, dateMatch.index);
      continue;
    }
    break;
  }

  family = family.toLowerCase().replace(/^-+|-+$/g, "") || rest.toLowerCase();
  return {
    family,
    ...(version ? { version } : {}),
    ...(releaseDate !== undefined ? { releaseDate } : {}),
  };
}

function isParamSizeSuffix(char: string | undefined): boolean {
  return char === "b" || char === "B";
}

function isCatalogModel(model: ResolvedCapabilityModel["model"]): boolean {
  // `overall` comes from `capabilities.md` (`overall:T(N)`); models merged from
  // overlays alone never have it.
  return model.overall !== undefined;
}

function isStrictlyNewer(
  candidate: ModelFamilyVersion,
  target: ModelFamilyVersion,
): boolean {
  if (!candidate.version || !target.version) return false;
  const byVersion = compareModelVersions(candidate.version, target.version);
  if (byVersion !== 0) return byVersion > 0;
  if (candidate.releaseDate !== undefined && target.releaseDate !== undefined) {
    return compareReleaseDates(candidate.releaseDate, target.releaseDate) > 0;
  }
  return false;
}

/**
 * Map each resolved model entry that is superseded to the slug of the newest
 * version that supersedes it. Supersession is computed per provider (and lab
 * plus family), on every axis. Only models from `capabilities.md` supersede;
 * overlay-only models can be superseded but never supersede.
 */
export function computeSupersededBy(
  resolvedModels: readonly ResolvedCapabilityModel[],
): Map<ResolvedCapabilityModel, string> {
  const parsedByEntry = new Map<ResolvedCapabilityModel, ModelFamilyVersion>();
  const catalogPoolByKey = new Map<
    string,
    Array<{ entry: ResolvedCapabilityModel; parsed: ModelFamilyVersion }>
  >();

  const keyFor = (provider: string, slug: string, family: string): string => {
    const slash = slug.indexOf("/");
    const lab = slash >= 0 ? slug.slice(0, slash) : "";
    return `${provider}\0${lab.toLowerCase()}\0${family}`;
  };

  for (const entry of resolvedModels) {
    const parsed = parseModelFamilyVersion(entry.slug);
    parsedByEntry.set(entry, parsed);
    if (!isCatalogModel(entry.model) || !parsed.version) continue;
    const key = keyFor(entry.provider, entry.slug, parsed.family);
    const list = catalogPoolByKey.get(key);
    const item = { entry, parsed };
    if (list) list.push(item);
    else catalogPoolByKey.set(key, [item]);
  }

  const supersededBy = new Map<ResolvedCapabilityModel, string>();
  for (const entry of resolvedModels) {
    const parsed = parsedByEntry.get(entry)!;
    if (!parsed.version) continue;
    const key = keyFor(entry.provider, entry.slug, parsed.family);
    const pool = catalogPoolByKey.get(key) ?? [];
    if (pool.length === 0) continue;
    const highest = pool.reduce(
      (best, candidate) =>
        compareModelVersions(candidate.parsed.version!, best) > 0
          ? candidate.parsed.version!
          : best,
      pool[0]!.parsed.version!,
    );
    const top = pool.filter(
      (candidate) =>
        compareModelVersions(candidate.parsed.version!, highest) === 0,
    );
    const unbeaten = top.filter(
      (candidate) =>
        !top.some(
          (other) =>
            other.entry.slug !== candidate.entry.slug &&
            isStrictlyNewer(other.parsed, candidate.parsed),
        ),
    );
    const current = unbeaten.length > 0 ? unbeaten : top;
    const newer = current.filter(
      (candidate) =>
        candidate.entry.slug !== entry.slug &&
        isStrictlyNewer(candidate.parsed, parsed),
    );
    // If dates at the highest version form a cycle, none of them is demoted.
    if (
      unbeaten.length === 0 &&
      compareModelVersions(parsed.version, highest) === 0
    )
      continue;
    newer.sort((a, b) =>
      a.entry.slug < b.entry.slug ? -1 : a.entry.slug > b.entry.slug ? 1 : 0,
    );
    if (newer.length > 0) supersededBy.set(entry, newer[0]!.entry.slug);
  }
  for (const entry of resolvedModels) {
    if (!resolvedSupersession.has(entry)) continue;
    const remembered = resolvedSupersession.get(entry);
    if (remembered) supersededBy.set(entry, remembered);
    else supersededBy.delete(entry);
  }
  return supersededBy;
}
