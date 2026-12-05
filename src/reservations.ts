import { randomBytes } from "node:crypto";
import type { CostTier } from "./cost-tier.js";
import type { Effort } from "./effort.js";
import { withQuotaSemantics } from "./interpretation.js";
import { stateFilePath } from "./lib/fs.js";
import { readStateFile, updateStateFile } from "./lib/state-file.js";
import type {
  ProviderId,
  ProviderQuota,
  QuotaResponse,
  QuotaWindow,
} from "./types.js";

/**
 * Dispatch reservations. `select --reserve` records a small hold, in
 * percentage points, on every quota window the selected model draws on. Until
 * the vendor's reported usage grows enough to cover it, the hold is added to
 * those windows' usage before any later `select` ranks or gates candidates, so
 * parallel dispatches cannot all pile onto the same nearly full window.
 *
 * Nothing here remembers an adjusted figure: each `select` rebuilds the held
 * points from the records and the current reading, so a hold can never
 * accumulate across refreshes. A record ends when its usage is covered, when
 * it expires, or on `release`.
 *
 * The buffer table and the covered-by-reported-usage rule are adapted from
 * OrcaCompass (Apache-2.0), `src/routing/quota.ts` and `reservations.ts`.
 */

export type BufferEffort = "low" | "medium" | "high" | "xhigh";
export type BufferRow = Record<BufferEffort, number>;
export type BufferTable = Record<CostTier, BufferRow>;

/**
 * Starting heuristics in percentage points per worker and window, not
 * measured token costs: a model that costs more, at more effort, holds more.
 * A model with no cost tier holds the `xpremium` row.
 */
export const DEFAULT_RESERVATION_BUFFERS: Readonly<BufferTable> = {
  economy: { low: 0.5, medium: 1, high: 1.25, xhigh: 1.5 },
  standard: { low: 1, medium: 1.5, high: 1.75, xhigh: 2 },
  premium: { low: 1.5, medium: 2, high: 2.5, xhigh: 3 },
  xpremium: { low: 2, medium: 2.5, high: 3, xhigh: 3.5 },
};

export const DEFAULT_RESERVATION_TTL_SECONDS = 2 * 3600;
export const RESERVATIONS_FILE = "reservations.json";

export type ReservationWindow = {
  id: string;
  /** The window's reported `percentUsed` when the hold was taken. */
  baselinePercentUsed: number;
  /** The window's reset when the hold was taken; a new cycle rebases to 0. */
  resetsAt?: string;
};

export type Reservation = {
  id: string;
  dispatchId?: string;
  provider: ProviderId;
  accountKey?: string;
  model: string;
  costTier?: CostTier;
  effort: Effort | null;
  /** Hold per window, in percentage points. */
  points: number;
  windows: ReservationWindow[];
  createdAt: string;
  expiresAt: string;
};

/** Points one active reservation still holds on one window. */
export type HeldWindow = {
  provider: ProviderId;
  accountKey?: string;
  windowId: string;
  heldPercentPoints: number;
  reservationIds: string[];
};

type ReservationLedger = { version: 1; reservations: Reservation[] };

export function reservationsFile(): string {
  return stateFilePath(RESERVATIONS_FILE);
}

/** The buffer column for an effort: below `low` reads `low`, `max` reads `xhigh`. */
export function bufferEffortOf(effort: Effort | null): BufferEffort {
  switch (effort) {
    case "medium":
    case "high":
    case "xhigh":
      return effort;
    case "max":
      return "xhigh";
    case null:
      return "medium";
    default:
      return "low";
  }
}

export function reservationPoints(
  costTier: CostTier | undefined,
  effort: Effort | null,
  buffers: Readonly<BufferTable> = DEFAULT_RESERVATION_BUFFERS,
): number {
  return buffers[costTier ?? "xpremium"][bufferEffortOf(effort)];
}

/** Merge a partial override (`selection.reservationBuffers`) onto the defaults. */
export function mergeBuffers(
  override: Partial<Record<CostTier, Partial<BufferRow>>> | undefined,
): BufferTable {
  const merged = structuredClone(DEFAULT_RESERVATION_BUFFERS) as BufferTable;
  for (const [tier, row] of Object.entries(override ?? {})) {
    Object.assign(merged[tier as CostTier], row);
  }
  return merged;
}

/** Windows a hold can be measured against: an independent allowance with a reported `percentUsed`. */
function reservable(window: QuotaWindow): boolean {
  return (
    window.shareOf === undefined &&
    typeof window.percentUsed === "number" &&
    Number.isFinite(window.percentUsed)
  );
}

export function reservationWindows(
  provider: ProviderQuota,
  windowIds: readonly string[],
): ReservationWindow[] {
  const ids = new Set(windowIds);
  return provider.windows
    .filter((window) => ids.has(window.id) && reservable(window))
    .map((window) => ({
      id: window.id,
      baselinePercentUsed: window.percentUsed!,
      ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
    }));
}

const laneKey = (provider: ProviderId, accountKey: string | undefined) =>
  `${provider}\0${accountKey ?? "default"}`;

const isLive = (reservation: Reservation, now: number) =>
  Date.parse(reservation.expiresAt) > now;

/**
 * What each live reservation still holds on each window of `lane`. Reported
 * growth since a reservation's baseline covers it, oldest reservation first,
 * so two workers routed at the same baseline are not both settled by one
 * worker's usage. After a reset the baseline is 0.
 */
function heldOnLane(
  lane: ProviderQuota,
  reservations: readonly Reservation[],
): Map<string, { held: number; ids: string[] }> {
  const held = new Map<string, { held: number; ids: string[] }>();
  const byWindow = new Map<string, Reservation[]>();
  for (const reservation of reservations) {
    for (const window of reservation.windows) {
      const list = byWindow.get(window.id) ?? [];
      list.push(reservation);
      byWindow.set(window.id, list);
    }
  }
  for (const window of lane.windows) {
    const holders = byWindow.get(window.id);
    if (!holders || !reservable(window)) continue;
    const current = window.percentUsed!;
    let consumed = 0;
    let total = 0;
    const ids: string[] = [];
    for (const reservation of [...holders].sort(
      (left, right) =>
        Date.parse(left.createdAt) - Date.parse(right.createdAt) ||
        (left.id < right.id ? -1 : 1),
    )) {
      const recorded = reservation.windows.find(({ id }) => id === window.id)!;
      const sameCycle =
        recorded.resetsAt === undefined ||
        window.resetsAt === undefined ||
        recorded.resetsAt === window.resetsAt;
      const baseline =
        sameCycle && current >= recorded.baselinePercentUsed
          ? recorded.baselinePercentUsed
          : 0;
      const available = Math.max(0, current - baseline - consumed);
      const covered = Math.min(reservation.points, available);
      consumed += covered;
      const remaining = reservation.points - covered;
      if (remaining > 1e-9) {
        total += remaining;
        ids.push(reservation.id);
      }
    }
    if (total > 0) held.set(window.id, { held: total, ids });
  }
  return held;
}

/**
 * The report with every live reservation's remaining hold added to the
 * windows it was taken on, and each touched lane's pace, runway and
 * `spendPriority` recomputed from the adjusted windows.
 */
export function applyReservations(
  quota: QuotaResponse,
  reservations: readonly Reservation[],
  now: number = Date.now(),
): { quota: QuotaResponse; held: HeldWindow[] } {
  const byLane = new Map<string, Reservation[]>();
  for (const reservation of reservations) {
    if (!isLive(reservation, now)) continue;
    const key = laneKey(reservation.provider, reservation.accountKey);
    const list = byLane.get(key) ?? [];
    list.push(reservation);
    byLane.set(key, list);
  }
  if (byLane.size === 0) return { quota, held: [] };

  const held: HeldWindow[] = [];
  const providers = quota.providers.map((lane) => {
    const laneReservations = byLane.get(
      laneKey(lane.provider, lane.accountKey),
    );
    if (!laneReservations) return lane;
    const holds = heldOnLane(lane, laneReservations);
    if (holds.size === 0) return lane;
    for (const [windowId, { held: points, ids }] of holds) {
      held.push({
        provider: lane.provider,
        ...(lane.accountKey ? { accountKey: lane.accountKey } : {}),
        windowId,
        heldPercentPoints: Math.round(points * 100) / 100,
        reservationIds: ids,
      });
    }
    const windows = lane.windows.map((window) => {
      const hold = holds.get(window.id);
      if (!hold) return window;
      const percentUsed = Math.min(100, window.percentUsed! + hold.held);
      return {
        ...window,
        percentUsed,
        ...(window.percentRemaining !== undefined
          ? {
              percentRemaining: Math.max(
                0,
                window.percentRemaining - hold.held,
              ),
            }
          : {}),
      };
    });
    return withQuotaSemantics({ ...lane, windows }, quota.generatedAt);
  });
  return { quota: { ...quota, providers }, held };
}

/**
 * Drop reservations that have expired, and those whose every window is now
 * fully covered by reported usage on a lane present in `quota`.
 */
function prune(
  reservations: readonly Reservation[],
  quota: QuotaResponse | undefined,
  now: number,
): Reservation[] {
  const live = reservations.filter((reservation) => isLive(reservation, now));
  if (!quota) return live;
  const stillHeld = new Set<string>();
  const seenLanes = new Set<string>();
  for (const lane of quota.providers) {
    const key = laneKey(lane.provider, lane.accountKey);
    seenLanes.add(key);
    const laneReservations = live.filter(
      (reservation) =>
        laneKey(reservation.provider, reservation.accountKey) === key,
    );
    for (const { ids } of heldOnLane(lane, laneReservations).values()) {
      for (const id of ids) stillHeld.add(id);
    }
  }
  return live.filter(
    (reservation) =>
      stillHeld.has(reservation.id) ||
      !seenLanes.has(laneKey(reservation.provider, reservation.accountKey)) ||
      // A hold on no measurable window is kept until it expires or is released.
      reservation.windows.length === 0,
  );
}

function parseLedger(raw: unknown): ReservationLedger {
  const list =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as { reservations?: unknown }).reservations
      : undefined;
  if (!Array.isArray(list)) return { version: 1 as const, reservations: [] };
  return {
    version: 1 as const,
    reservations: list.filter(
      (item): item is Reservation =>
        typeof item?.id === "string" &&
        typeof item?.provider === "string" &&
        typeof item?.model === "string" &&
        typeof item?.points === "number" &&
        Number.isFinite(item.points) &&
        Array.isArray(item?.windows) &&
        item.windows.every(
          (window: unknown) =>
            typeof (window as ReservationWindow)?.id === "string" &&
            Number.isFinite((window as ReservationWindow)?.baselinePercentUsed),
        ) &&
        Number.isFinite(Date.parse(item?.createdAt)) &&
        Number.isFinite(Date.parse(item?.expiresAt)),
    ),
  };
}

export function listReservations(
  now: number = Date.now(),
  file: string = reservationsFile(),
): Reservation[] {
  return readStateFile(file, parseLedger).reservations.filter((reservation) =>
    isLive(reservation, now),
  );
}

export type NewReservation = Omit<
  Reservation,
  "id" | "createdAt" | "expiresAt"
> & { ttlSeconds?: number };

/**
 * Under the ledger lock: read the live reservations, let `decide` route with
 * them, and record the reservation it returns (replacing an earlier one with
 * the same `dispatchId`). Holding the lock across the decision is what keeps
 * two parallel `select --reserve` calls from both taking the last headroom.
 */
export function withReservations<R>(
  quota: QuotaResponse,
  decide: (
    adjusted: QuotaResponse,
    held: HeldWindow[],
  ) => { result: R; reserve?: NewReservation },
  now: number = Date.now(),
  file: string = reservationsFile(),
): { result: R; reservation?: Reservation } {
  return updateStateFile<
    ReservationLedger,
    { result: R; reservation?: Reservation }
  >(file, parseLedger, (ledger) => {
    const kept = prune(ledger.reservations, quota, now);
    const { quota: adjusted, held } = applyReservations(quota, kept, now);
    const { result, reserve } = decide(adjusted, held);
    if (!reserve) {
      return {
        result: { result },
        ...(kept.length !== ledger.reservations.length
          ? { state: { version: 1 as const, reservations: kept } }
          : {}),
      };
    }
    const { ttlSeconds, ...fields } = reserve;
    const reservation: Reservation = {
      id: `rsv_${randomBytes(6).toString("hex")}`,
      ...fields,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(
        now + (ttlSeconds ?? DEFAULT_RESERVATION_TTL_SECONDS) * 1000,
      ).toISOString(),
    };
    const others = reservation.dispatchId
      ? kept.filter((item) => item.dispatchId !== reservation.dispatchId)
      : kept;
    return {
      state: { version: 1 as const, reservations: [...others, reservation] },
      result: { result, reservation },
    };
  });
}

/** Read the live reservations without taking the lock (no reservation is written). */
export function readReservations(
  quota: QuotaResponse,
  now: number = Date.now(),
  file: string = reservationsFile(),
): { quota: QuotaResponse; held: HeldWindow[] } {
  return applyReservations(quota, listReservations(now, file), now);
}

/**
 * End reservations by id, by dispatch id, or all of them. Returns the
 * released records.
 */
export function releaseReservations(
  filter: { id?: string; dispatchId?: string; all?: boolean },
  now: number = Date.now(),
  file: string = reservationsFile(),
): Reservation[] {
  return updateStateFile(file, parseLedger, (ledger) => {
    const live = ledger.reservations.filter((item) => isLive(item, now));
    const matches = (item: Reservation) =>
      filter.all === true ||
      (filter.id !== undefined && item.id === filter.id) ||
      (filter.dispatchId !== undefined &&
        item.dispatchId === filter.dispatchId);
    return {
      state: {
        version: 1 as const,
        reservations: live.filter((item) => !matches(item)),
      },
      result: live.filter(matches),
    };
  });
}
