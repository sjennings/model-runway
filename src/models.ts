import type {
  EffectiveAvailability,
  ModelReference,
  ProviderQuota,
  ProviderStateSummary,
} from "./types.js";

/**
 * Sort by observable usable runway only. It does not assess model capability,
 * task fit, credentials, prices, or a route. Unknown evidence remains last.
 */
export function compareModelsByRunway(
  left: { effective?: EffectiveAvailability },
  right: { effective?: EffectiveAvailability },
): number {
  const leftRank = runwayRank(left);
  const rightRank = runwayRank(right);
  if (leftRank !== rightRank) return leftRank - rightRank;
  if (leftRank !== 0) return 0;
  return (
    (right.effective?.runway?.usableRunwaySeconds ?? 0) -
    (left.effective?.runway?.usableRunwaySeconds ?? 0)
  );
}

export function normalizedModelScope(windowId: string): string {
  return windowId.replace(/_\d+$/, "").replace(/:(?:5h|7d|window:[^:]+)$/, "");
}

export function stateSummary(provider: ProviderQuota): ProviderStateSummary {
  const { status, stale, authStatus, reason, remedyCommand } = provider.state;
  return {
    status,
    stale,
    ...(authStatus ? { authStatus } : {}),
    ...(reason ? { reason } : {}),
    ...(remedyCommand ? { remedyCommand } : {}),
  };
}

export function compareModelIdentity(
  left: ModelReference,
  right: ModelReference,
): number {
  return (
    left.provider.localeCompare(right.provider) ||
    (left.accountKey ?? "").localeCompare(right.accountKey ?? "") ||
    left.id.localeCompare(right.id)
  );
}

function runwayRank(model: { effective?: EffectiveAvailability }): number {
  const runway = model.effective?.runway;
  if (
    runway?.status === "projected_exhaustion" &&
    runway.usableRunwaySeconds !== undefined
  )
    return 0;
  if (runway?.status === "through_reset") return 1;
  if (runway?.status === "exhausted_now") return 2;
  return 3;
}

export function runwayTieKey(model: {
  effective?: EffectiveAvailability;
}): string {
  const rank = runwayRank(model);
  return rank === 0
    ? `finite:${model.effective?.runway?.usableRunwaySeconds}`
    : ["through_reset", "exhausted_now", "unknown"][rank - 1]!;
}

export function tieGroups<T extends ModelReference>(
  models: readonly T[],
  comparator: { tieKey: (model: T) => string },
): ModelReference[][] {
  const groups: ModelReference[][] = [];
  for (let index = 0; index < models.length; ) {
    const key = comparator.tieKey(models[index]!);
    const group: ModelReference[] = [];
    while (index < models.length && comparator.tieKey(models[index]!) === key) {
      const model = models[index++]!;
      group.push({
        provider: model.provider,
        ...(model.accountKey ? { accountKey: model.accountKey } : {}),
        id: model.id,
      });
    }
    if (group.length > 1) groups.push(group);
  }
  return groups;
}
