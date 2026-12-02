import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_SELECTION_CONFIG,
  validateBenchmarks,
} from "../src/benchmarks.js";
import { benchmarkedProvidersFor } from "../src/capability-models.js";
import { renderSelectToon } from "../src/render.js";
import { selectModel } from "../src/select.js";
import {
  SELECTION_SCALAR_KEY,
  type EffectiveAvailability,
  type ProviderId,
  type ProviderQuota,
  type QuotaResponse,
} from "../src/types.js";

const generatedAt = "2026-08-05T12:00:00.000Z";

function scopeAvailability(
  overrides: Partial<EffectiveAvailability> & { scope: string },
): EffectiveAvailability {
  return {
    status: "known",
    effectivePercentRemaining: 70,
    boundedBy: ["weekly"],
    runway: { status: "through_reset" },
    selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.5 },
    ...overrides,
  };
}

function providerLane(
  provider: ProviderId,
  scopes: EffectiveAvailability[],
  options: {
    accountKey?: string;
    status?: ProviderQuota["state"]["status"];
    stale?: boolean;
    error?: string;
  } = {},
): ProviderQuota {
  return {
    provider,
    label: provider,
    ...(options.accountKey ? { accountKey: options.accountKey } : {}),
    windows: [],
    quotaSemantics: {
      status: "known",
      effectiveAvailability: scopes,
    },
    state: {
      status: options.status ?? "fresh",
      stale: options.stale ?? options.status === "stale",
      ...(options.error ? { error: options.error } : {}),
    },
  };
}

function quotaResponse(providers: ProviderQuota[]): QuotaResponse {
  return {
    generatedAt,
    schemaVersion: 5,
    providers,
  };
}

describe("benchmarkedProvidersFor with minScore", () => {
  it("filters providers by difficulty threshold while preserving canonical order", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        { provider: "zai", id: "glm-low", scores: { coding: 70 } },
        { provider: "codex", id: "gpt-mid", scores: { coding: 85 } },
        { provider: "claude", id: "opus-hi", scores: { coding: 95 } },
      ],
    });

    expect(benchmarkedProvidersFor(benchmarks, "coding")).toEqual([
      "claude",
      "codex",
      "zai",
    ]);
    expect(benchmarkedProvidersFor(benchmarks, "coding", 80)).toEqual([
      "claude",
      "codex",
    ]);
    expect(benchmarkedProvidersFor(benchmarks, "coding", 90)).toEqual([
      "claude",
    ]);
    expect(benchmarkedProvidersFor(benchmarks, "coding", 99)).toEqual([]);
  });
});

describe("selectModel — Stage 1 & 2 (capability, health, completion-risk, fail-closed, downgrade)", () => {
  const benchmarks = validateBenchmarks({
    thresholds: { coding: { low: 60, medium: 80, high: 90 } },
    models: [
      {
        provider: "claude",
        id: "claude-opus-4-5",
        scores: { coding: 95 },
        averageTaskCost: 0.4,
      },
      {
        provider: "codex",
        id: "gpt-5.3-codex",
        scores: { coding: 85 },
        averageTaskCost: 0.25,
      },
      {
        provider: "zai",
        id: "glm-fast",
        scores: { coding: 72 },
        averageTaskCost: 0.05,
      },
      {
        provider: "kimi",
        id: "kimi-k2",
        scores: { coding: 72 },
        averageTaskCost: 0.06,
      },
    ],
  });

  it("fails closed when no threshold-clearing model survives Stage 2", () => {
    const quota = quotaResponse([
      providerLane("claude", [
        scopeAvailability({
          scope: "all_models",
          effectivePercentRemaining: 0,
          runway: { status: "exhausted_now", usableRunwaySeconds: 0 },
        }),
      ]),
      providerLane("codex", [scopeAvailability({ scope: "all_models" })], {
        status: "auth_required",
      }),
      providerLane("zai", [scopeAvailability({ scope: "all_models" })]),
    ]);

    const res = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "medium",
      seed: 1,
    });
    expect(res.selected).toBeNull();
    expect(res.reason).toBe("no_eligible_model");
    expect(res.band).toBeNull();
    expect(res.downgraded).toBeUndefined();
    expect(res.pool).toEqual([]);
    expect(res.fallbacks).toEqual([]);
  });

  it("relaxes to highest-scoring Stage 2 survivor(s) with --allow-downgrade", () => {
    const quota = quotaResponse([
      providerLane("claude", [
        scopeAvailability({
          scope: "all_models",
          runway: { status: "exhausted_now", usableRunwaySeconds: 0 },
        }),
      ]),
      providerLane("codex", [scopeAvailability({ scope: "all_models" })], {
        status: "unavailable",
      }),
      providerLane("zai", [scopeAvailability({ scope: "all_models" })]),
      providerLane("kimi", [scopeAvailability({ scope: "all_models" })]),
    ]);

    const res = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "medium",
      allowDowngrade: true,
      seed: 7,
    });
    expect(res.downgraded).toBe(true);
    expect(res.selected).not.toBeNull();
    expect(res.selected!.score).toBe(72);
    expect(res.reason).toBe("through_reset_surplus");
    expect(res.band).toBe("surplus");
    // zai (0.05) and kimi (0.06 <= 0.05 * 1.2 = 0.06) both in draw pool
    expect(res.pool.map((m) => m.id)).toEqual(["kimi-k2", "glm-fast"]);
  });

  it("still returns no_eligible_model under --allow-downgrade when zero candidates survive Stage 2", () => {
    const quota = quotaResponse([
      providerLane("claude", [], { status: "error" }),
      providerLane("codex", [], { status: "rate_limited" }),
      providerLane("zai", [], { status: "stale", stale: true }),
      providerLane("kimi", [], { status: "auth_required" }),
    ]);

    const res = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "medium",
      allowDowngrade: true,
      seed: 1,
    });
    expect(res.selected).toBeNull();
    expect(res.reason).toBe("no_eligible_model");
    expect(res.downgraded).toBeUndefined();
  });

  it("enforces completion-risk floors before spendPriority banding", () => {
    const quota = quotaResponse([
      // High weekly surplus (+0.7) but short 5h runway (600s < 900s) -> excluded
      providerLane("claude", [
        scopeAvailability({
          scope: "all_models",
          effectivePercentRemaining: 40,
          runway: { status: "projected_exhaustion", usableRunwaySeconds: 600 },
          selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.7 },
        }),
      ]),
      // High weekly surplus (+0.7) but low reserve (4% < 5%) -> excluded
      providerLane("codex", [
        scopeAvailability({
          scope: "all_models",
          effectivePercentRemaining: 4,
          runway: { status: "through_reset" },
          selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.7 },
        }),
      ]),
      // Healthy tight candidate -> survives and wins!
      providerLane("zai", [
        scopeAvailability({
          scope: "all_models",
          effectivePercentRemaining: 20,
          runway: { status: "projected_exhaustion", usableRunwaySeconds: 1800 },
          selection: { status: "known", [SELECTION_SCALAR_KEY]: -0.6 },
        }),
      ]),
    ]);

    const res = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "low",
      seed: 1,
    });
    expect(res.selected?.provider).toBe("zai");
    expect(res.reason).toBe("projected_exhaustion_tight");
    expect(res.band).toBe("tight");

    // Relaxing --min-runway to 300s admits claude (600s >= 300s), which beats zai's tight band
    const relaxed = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "low",
      minRunwaySeconds: 300,
      seed: 1,
    });
    expect(relaxed.selected?.provider).toBe("claude");
    expect(relaxed.reason).toBe("projected_exhaustion_surplus");
  });

  it("excludes stale by default, admits with --allow-stale in tier 3 behind fresh lanes", () => {
    const quota = quotaResponse([
      providerLane("claude", [scopeAvailability({ scope: "all_models" })], {
        status: "stale",
        stale: true,
      }),
    ]);

    const blocked = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "high",
      seed: 1,
    });
    expect(blocked.selected).toBeNull();
    expect(blocked.reason).toBe("no_eligible_model");

    const allowed = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "high",
      allowStale: true,
      seed: 1,
    });
    expect(allowed.selected?.provider).toBe("claude");
    expect(allowed.selected?.band).toBe("stale");
    expect(allowed.reason).toBe("stale_quota");
    expect(allowed.band).toBe("stale");

    // Fresh projected_exhaustion still beats stale even with --allow-stale
    const mixed = selectModel(
      quotaResponse([
        providerLane("claude", [scopeAvailability({ scope: "all_models" })], {
          status: "stale",
          stale: true,
        }),
        providerLane("codex", [
          scopeAvailability({
            scope: "all_models",
            effectivePercentRemaining: 25,
            runway: {
              status: "projected_exhaustion",
              usableRunwaySeconds: 1800,
            },
            selection: { status: "known", [SELECTION_SCALAR_KEY]: -0.5 },
          }),
        ]),
      ]),
      benchmarks,
      {
        capability: "coding",
        difficulty: "medium",
        allowStale: true,
        seed: 1,
      },
    );
    expect(mixed.selected?.provider).toBe("codex");
    expect(mixed.reason).toBe("projected_exhaustion_tight");
    expect(mixed.fallbacks.map((m) => m.provider)).toEqual(["claude"]);
  });

  it("orders runway tiers strictly: through_reset > projected_exhaustion > unmeasured_quota", () => {
    const quota = quotaResponse([
      providerLane("claude", [
        scopeAvailability({
          scope: "all_models",
          runway: { status: "unknown" },
          selection: { status: "unknown" },
        }),
      ]),
      providerLane("codex", [
        scopeAvailability({
          scope: "all_models",
          runway: { status: "projected_exhaustion", usableRunwaySeconds: 7200 },
          selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.9 },
        }),
      ]),
      providerLane("zai", [
        scopeAvailability({
          scope: "all_models",
          runway: { status: "through_reset" },
          selection: { status: "known", [SELECTION_SCALAR_KEY]: -0.5 },
        }),
      ]),
    ]);

    const res = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "low",
      seed: 1,
    });
    expect(res.selected?.provider).toBe("zai");
    expect(res.reason).toBe("through_reset_tight");
    expect(res.fallbacks.map((m) => m.provider)).toEqual(["codex", "claude"]);

    // Only unmeasured survives
    const unmeasuredOnly = selectModel(
      quotaResponse([
        providerLane("claude", [
          scopeAvailability({
            scope: "all_models",
            runway: { status: "unknown" },
            selection: { status: "unknown" },
          }),
        ]),
      ]),
      benchmarks,
      { capability: "coding", difficulty: "high", seed: 1 },
    );
    expect(unmeasuredOnly.selected?.provider).toBe("claude");
    expect(unmeasuredOnly.reason).toBe("unmeasured_quota");
    expect(unmeasuredOnly.band).toBe("unmeasured_quota");
  });
});

describe("selectModel — Stage 3 (shared-scope cost deduplication)", () => {
  it("keeps lowest known cost (missing last), tie-breaking by score desc then canonical id, while keeping distinct scopes and accounts separate", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        // All 4 share claude all_models:
        {
          provider: "claude",
          id: "claude-expensive",
          scores: { coding: 95 },
          averageTaskCost: 0.5,
        },
        {
          provider: "claude",
          id: "claude-cheap-z",
          scores: { coding: 88 },
          averageTaskCost: 0.2,
        },
        {
          provider: "claude",
          id: "claude-cheap-a",
          scores: { coding: 88 },
          averageTaskCost: 0.2,
        },
        {
          provider: "claude",
          id: "claude-cheap-lowscore",
          scores: { coding: 82 },
          averageTaskCost: 0.2,
        },
        {
          provider: "claude",
          id: "claude-nocost",
          scores: { coding: 99 },
        },
        // Distinct model scope on same claude account keeps its own ticket:
        {
          provider: "claude",
          id: "claude-dedicated",
          scope: "model:dedicated",
          scores: { coding: 90 },
          averageTaskCost: 0.22,
        },
      ],
    });

    const quota = quotaResponse([
      providerLane(
        "claude",
        [
          scopeAvailability({ scope: "all_models" }),
          scopeAvailability({ scope: "model:dedicated" }),
        ],
        { accountKey: "acct-a" },
      ),
      providerLane("claude", [scopeAvailability({ scope: "all_models" })], {
        accountKey: "acct-b",
      }),
    ]);

    const res = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "medium",
      seed: 42,
    });

    expect(res.schemaVersion).toBe(2);
    // 3 distinct scopes survive Stage 3:
    // (claude, acct-a, all_models) -> claude-cheap-a (0.2, score 88, id < claude-cheap-z)
    // (claude, acct-a, model:dedicated) -> claude-dedicated (0.22 <= 0.2 * 1.2 = 0.24)
    // (claude, acct-b, all_models) -> claude-cheap-a (0.2)
    expect(res.pool.map((m) => `${m.accountKey}:${m.id}`)).toEqual([
      "acct-a:claude-cheap-a",
      "acct-a:claude-dedicated",
      "acct-b:claude-cheap-a",
    ]);
    expect(res.selected?.accountKey).toBeDefined();
    for (const fb of res.fallbacks) {
      expect(fb.accountKey).toBeDefined();
    }
  });
});

describe("selectModel — unjoined candidates (no effective scope)", () => {
  it("keeps two unjoined models on one provider/account as separate candidates", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        {
          provider: "claude",
          id: "claude-unjoined-a",
          windowIds: ["model:missing-a"],
          scores: { coding: 90 },
          averageTaskCost: 0.2,
        },
        {
          provider: "claude",
          id: "claude-unjoined-b",
          scope: "model:missing-b",
          scores: { coding: 88 },
          averageTaskCost: 0.2,
        },
      ],
    });
    const quota = quotaResponse([
      providerLane("claude", [scopeAvailability({ scope: "all_models" })], {
        accountKey: "acct-a",
      }),
    ]);

    const res = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "medium",
      seed: 7,
    });

    expect(res.reason).toBe("unmeasured_quota");
    const ids = [res.selected, ...res.fallbacks]
      .map((m) => m?.id)
      .sort((a, b) => (a ?? "").localeCompare(b ?? ""));
    expect(ids).toEqual(["claude-unjoined-a", "claude-unjoined-b"]);
    for (const m of [res.selected!, ...res.fallbacks]) {
      expect(m.effective).toBeUndefined();
      expect(m.quotaScopes).toEqual([]);
      expect(m.band).toBe("unmeasured_quota");
    }
  });

  it("never reports an unmatched explicit join with account figures, and ranks it below a measured healthy candidate", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        {
          provider: "claude",
          id: "claude-opus-typo",
          windowIds: ["model:opsu"],
          scores: { coding: 95 },
          averageTaskCost: 0.01,
        },
        {
          provider: "codex",
          id: "gpt-healthy",
          scores: { coding: 85 },
          averageTaskCost: 0.5,
        },
      ],
    });
    const quota = quotaResponse([
      providerLane("claude", [
        scopeAvailability({
          scope: "all_models",
          effectivePercentRemaining: 90,
          selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.9 },
        }),
        scopeAvailability({
          scope: "model:opus",
          effectivePercentRemaining: 0,
          runway: { status: "exhausted_now", usableRunwaySeconds: 0 },
        }),
      ]),
      providerLane("codex", [scopeAvailability({ scope: "all_models" })]),
    ]);

    for (let seed = 0; seed < 20; seed++) {
      const res = selectModel(quota, benchmarks, {
        capability: "coding",
        difficulty: "medium",
        seed,
      });
      expect(res.selected?.id).toBe("gpt-healthy");
      const typo = res.fallbacks.find((m) => m.id === "claude-opus-typo");
      expect(typo).toBeDefined();
      expect(typo!.effective).toBeUndefined();
      expect(typo!.quotaScopes).toEqual([]);
      expect(typo!.band).toBe("unmeasured_quota");
    }
  });
});

describe("selectModel — unjoined candidates on an exhausted account", () => {
  const exhaustedAccountLane = (): ProviderQuota =>
    providerLane("claude", [
      scopeAvailability({
        scope: "all_models",
        effectivePercentRemaining: 0,
        runway: { status: "exhausted_now", usableRunwaySeconds: 0 },
      }),
    ]);

  it("never selects an unmatched explicit join when it is the only candidate", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        {
          provider: "claude",
          id: "claude-opus-typo",
          windowIds: ["model:opsu"],
          scores: { coding: 95 },
        },
      ],
    });
    const quota = quotaResponse([exhaustedAccountLane()]);

    for (const allowDowngrade of [false, true]) {
      const res = selectModel(quota, benchmarks, {
        capability: "coding",
        difficulty: "medium",
        allowDowngrade,
        seed: 1,
      });
      expect(res.selected).toBeNull();
      expect(res.reason).toBe("no_eligible_model");
      expect(res.fallbacks).toEqual([]);
    }
  });

  it("never selects or falls back to it when a healthy candidate exists", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        {
          provider: "claude",
          id: "claude-opus-typo",
          windowIds: ["model:opsu"],
          scores: { coding: 95 },
          averageTaskCost: 0.01,
        },
        {
          provider: "codex",
          id: "gpt-healthy",
          scores: { coding: 85 },
          averageTaskCost: 0.5,
        },
      ],
    });
    const quota = quotaResponse([
      exhaustedAccountLane(),
      providerLane("codex", [scopeAvailability({ scope: "all_models" })]),
    ]);

    for (let seed = 0; seed < 10; seed++) {
      const res = selectModel(quota, benchmarks, {
        capability: "coding",
        difficulty: "medium",
        seed,
      });
      expect(res.selected?.id).toBe("gpt-healthy");
      expect(res.fallbacks.map((m) => m.id)).not.toContain("claude-opus-typo");
      expect(res.pool.map((m) => m.id)).not.toContain("claude-opus-typo");
    }
  });
});

describe("selectModel — unjoined candidates gated on the lane's account scope", () => {
  const typoEntry = {
    provider: "claude" as const,
    id: "claude-opus-typo",
    windowIds: ["model:opsu"],
    scores: { coding: 95 },
    averageTaskCost: 0.01,
  };
  const healthyEntry = {
    provider: "codex" as const,
    id: "gpt-healthy",
    scores: { coding: 85 },
    averageTaskCost: 0.5,
  };
  const thresholds = { coding: { low: 60, medium: 80, high: 90 } };

  const cases: {
    name: string;
    lane: () => ProviderQuota;
    allowStale?: boolean;
  }[] = [
    {
      name: "an exhausted_now account scope on a stale lane with allowStale",
      lane: () =>
        providerLane(
          "claude",
          [
            scopeAvailability({
              scope: "all_models",
              effectivePercentRemaining: 0,
              runway: { status: "exhausted_now", usableRunwaySeconds: 0 },
            }),
          ],
          { status: "stale" },
        ),
      allowStale: true,
    },
    {
      name: "an account scope with usable runway below minRunwaySeconds",
      lane: () =>
        providerLane("claude", [
          scopeAvailability({
            scope: "all_models",
            effectivePercentRemaining: 40,
            runway: {
              status: "projected_exhaustion",
              usableRunwaySeconds: 60,
            },
          }),
        ]),
    },
    {
      name: "an account scope below minPercentRemaining",
      lane: () =>
        providerLane("claude", [
          scopeAvailability({
            scope: "all_models",
            effectivePercentRemaining: 1,
          }),
        ]),
    },
  ];

  for (const testCase of cases) {
    it(`never selects an unmatched explicit join on ${testCase.name}, even as the only candidate`, () => {
      const benchmarks = validateBenchmarks({
        thresholds,
        selection: { ...DEFAULT_SELECTION_CONFIG, minPercentRemaining: 5 },
        models: [typoEntry],
      });
      const quota = quotaResponse([testCase.lane()]);
      for (const allowDowngrade of [false, true]) {
        const res = selectModel(quota, benchmarks, {
          capability: "coding",
          difficulty: "medium",
          allowDowngrade,
          allowStale: testCase.allowStale ?? false,
          minRunwaySeconds: 900,
          seed: 3,
        });
        expect(res.selected).toBeNull();
        expect(res.reason).toBe("no_eligible_model");
        expect(res.fallbacks).toEqual([]);
      }
    });

    it(`never selects or falls back to an unmatched explicit join on ${testCase.name} beside a healthy candidate`, () => {
      const benchmarks = validateBenchmarks({
        thresholds,
        selection: { ...DEFAULT_SELECTION_CONFIG, minPercentRemaining: 5 },
        models: [typoEntry, healthyEntry],
      });
      const quota = quotaResponse([
        testCase.lane(),
        providerLane("codex", [scopeAvailability({ scope: "all_models" })]),
      ]);
      for (let seed = 0; seed < 10; seed++) {
        const res = selectModel(quota, benchmarks, {
          capability: "coding",
          difficulty: "medium",
          allowStale: testCase.allowStale ?? false,
          minRunwaySeconds: 900,
          seed,
        });
        expect(res.selected?.id).toBe("gpt-healthy");
        expect(res.fallbacks.map((m) => m.id)).not.toContain(
          "claude-opus-typo",
        );
        expect(res.pool.map((m) => m.id)).not.toContain("claude-opus-typo");
      }
    });
  }

  it("still admits an unmatched explicit join as unmeasured_quota when the account scope is healthy", () => {
    const benchmarks = validateBenchmarks({
      thresholds,
      models: [typoEntry],
    });
    const quota = quotaResponse([
      providerLane("claude", [
        scopeAvailability({
          scope: "all_models",
          effectivePercentRemaining: 80,
          runway: { status: "through_reset", usableRunwaySeconds: 86_400 },
        }),
      ]),
    ]);
    const res = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "medium",
      minRunwaySeconds: 900,
      seed: 3,
    });
    expect(res.selected?.id).toBe("claude-opus-typo");
    expect(res.reason).toBe("unmeasured_quota");
    expect(res.selected?.effective).toBeUndefined();
    expect(res.selected?.quotaScopes).toEqual([]);
    expect(res.selected?.band).toBe("unmeasured_quota");
  });
});

describe("selectModel — Stage 4 & 5 (border margin δ, cost ε, all-missing-cost, --seed, fallbacks)", () => {
  it("pulls near-boundary spendPriority within δ and relative cost within ε into draw pool, and orders fallbacks", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      selection: {
        spendPriorityBands: { surplus: 0.25, tight: -0.25 },
        spendPriorityBorderMargin: 0.1,
        costRelativeTolerance: 0.2,
      },
      models: [
        // Surplus, cheapest (0.20)
        {
          provider: "claude",
          id: "m-surplus-cheap",
          scores: { coding: 90 },
          averageTaskCost: 0.2,
        },
        // Near-boundary on_pace (0.15 == 0.25 - 0.10!), cost 0.24 == 0.20 * 1.20 -> pulled into pool!
        {
          provider: "codex",
          id: "m-border-peer",
          scores: { coding: 85 },
          averageTaskCost: 0.24,
        },
        // Surplus, but cost 0.40 > 0.24 -> excluded from draw pool, first non-pool fallback
        {
          provider: "agy",
          id: "m-surplus-expensive",
          scores: { coding: 95 },
          averageTaskCost: 0.4,
        },
        // Outside border margin (0.10 < 0.15) -> fallback after expensive surplus
        {
          provider: "zai",
          id: "m-onpace-below-border",
          scores: { coding: 88 },
          averageTaskCost: 0.1,
        },
        // Lower tier (projected_exhaustion) -> last fallback
        {
          provider: "kimi",
          id: "m-projected",
          scores: { coding: 92 },
          averageTaskCost: 0.05,
        },
      ],
    });

    const quota = quotaResponse([
      providerLane("claude", [
        scopeAvailability({
          scope: "all_models",
          selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.4 },
        }),
      ]),
      providerLane("codex", [
        scopeAvailability({
          scope: "all_models",
          selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.15 },
        }),
      ]),
      providerLane("agy", [
        scopeAvailability({
          scope: "all_models",
          selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.5 },
        }),
      ]),
      providerLane("zai", [
        scopeAvailability({
          scope: "all_models",
          selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.1 },
        }),
      ]),
      providerLane("kimi", [
        scopeAvailability({
          scope: "all_models",
          runway: { status: "projected_exhaustion", usableRunwaySeconds: 3600 },
          selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.8 },
        }),
      ]),
    ]);

    const first = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "medium",
      seed: 123,
    });
    const second = selectModel(
      quotaResponse([...quota.providers].reverse()),
      benchmarks,
      {
        capability: "coding",
        difficulty: "medium",
        seed: 123,
      },
    );

    // Seed reproducibility is order-independent
    expect(second.selected?.id).toBe(first.selected?.id);
    expect(first.reason).toBe("through_reset_surplus");
    expect(first.band).toBe("surplus");
    expect(first.pool.map((m) => m.id)).toEqual([
      "m-surplus-cheap",
      "m-border-peer",
    ]);

    // Fallbacks: remaining pool member first, then surplus expensive, then on_pace, then projected_exhaustion
    const otherPoolMember = first.pool.find(
      (m) => m.id !== first.selected!.id,
    )!;
    expect(first.fallbacks.map((m) => m.id)).toEqual([
      otherPoolMember.id,
      "m-surplus-expensive",
      "m-onpace-below-border",
      "m-projected",
    ]);
  });

  it("includes all winning-quota-pool candidates when none have averageTaskCost", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        { provider: "claude", id: "a", scores: { coding: 90 } },
        { provider: "codex", id: "b", scores: { coding: 85 } },
      ],
    });
    const quota = quotaResponse([
      providerLane("claude", [scopeAvailability({ scope: "all_models" })]),
      providerLane("codex", [scopeAvailability({ scope: "all_models" })]),
    ]);

    const res = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "medium",
      seed: 5,
    });
    expect(res.pool.map((m) => m.id)).toEqual(["a", "b"]);
    expect(res.selected).not.toBeNull();
  });

  it("passes 100-seed invariant sweep across mixed tiers, short-5h exclusion, shared scopes, and cost bands", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        // Pool member 1 (claude all_models winner; expensive sibling deduped out)
        {
          provider: "claude",
          id: "claude-sonnet",
          scores: { coding: 88 },
          averageTaskCost: 0.2,
        },
        {
          provider: "claude",
          id: "claude-opus",
          scores: { coding: 95 },
          averageTaskCost: 0.45,
        },
        // Pool member 2 (codex near-boundary surplus within δ=0.10 and cost within ε=0.20)
        {
          provider: "codex",
          id: "codex-mid",
          scores: { coding: 86 },
          averageTaskCost: 0.23,
        },
        // Pool member 3 (deepseek surplus, cost 0.21)
        {
          provider: "deepseek",
          id: "cursor-pro",
          scores: { coding: 84 },
          averageTaskCost: 0.21,
        },
        // Excluded in Stage 2: weekly surplus +0.8 but 5h runway 300s < 900s
        {
          provider: "minimax",
          id: "copilot-short5h",
          scores: { coding: 92 },
          averageTaskCost: 0.05,
        },
        // Excluded from draw pool by cost (0.35 > 0.24)
        {
          provider: "grok",
          id: "grok-costly",
          scores: { coding: 91 },
          averageTaskCost: 0.35,
        },
        // Lower tier: projected_exhaustion
        {
          provider: "zai",
          id: "zai-proj",
          scores: { coding: 85 },
          averageTaskCost: 0.05,
        },
        // Lower tier: unmeasured_quota
        {
          provider: "kimi",
          id: "kimi-unmeasured",
          scores: { coding: 85 },
          averageTaskCost: 0.05,
        },
      ],
    });

    const quota = quotaResponse([
      providerLane("claude", [
        scopeAvailability({
          scope: "all_models",
          selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.5 },
        }),
      ]),
      providerLane("codex", [
        scopeAvailability({
          scope: "all_models",
          selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.18 },
        }),
      ]),
      providerLane("deepseek", [
        scopeAvailability({
          scope: "all_models",
          selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.35 },
        }),
      ]),
      providerLane("minimax", [
        scopeAvailability({
          scope: "all_models",
          runway: { status: "projected_exhaustion", usableRunwaySeconds: 300 },
          selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.8 },
        }),
      ]),
      providerLane("grok", [
        scopeAvailability({
          scope: "all_models",
          selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.6 },
        }),
      ]),
      providerLane("zai", [
        scopeAvailability({
          scope: "all_models",
          runway: { status: "projected_exhaustion", usableRunwaySeconds: 3600 },
          selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.7 },
        }),
      ]),
      providerLane("kimi", [
        scopeAvailability({
          scope: "all_models",
          runway: { status: "unknown" },
          selection: { status: "unknown" },
        }),
      ]),
    ]);

    const expectedPool = new Set(["claude-sonnet", "codex-mid", "cursor-pro"]);
    const counts = new Map<string, number>();

    for (let seed = 0; seed < 100; seed++) {
      const res = selectModel(quota, benchmarks, {
        capability: "coding",
        difficulty: "medium",
        seed,
      });
      expect(res.selected).not.toBeNull();
      expect(expectedPool.has(res.selected!.id)).toBe(true);
      expect(new Set(res.pool.map((m) => m.id))).toEqual(expectedPool);
      counts.set(res.selected!.id, (counts.get(res.selected!.id) ?? 0) + 1);
    }

    // Every member of the draw pool is selected at least once across 100 seeds
    for (const id of expectedPool) {
      expect(counts.get(id) ?? 0).toBeGreaterThan(0);
    }
  });
});

describe("renderSelectToon", () => {
  it("renders selected, pool, fallbacks, and --full evidence/providers blocks", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        {
          provider: "claude",
          id: "claude-opus-4-5",
          scores: { coding: 95 },
          averageTaskCost: 0.4,
        },
        {
          provider: "codex",
          id: "gpt-5.3-codex",
          scores: { coding: 88 },
          averageTaskCost: 0.42,
        },
      ],
    });
    const quota = quotaResponse([
      providerLane("claude", [scopeAvailability({ scope: "all_models" })]),
      providerLane("codex", [scopeAvailability({ scope: "all_models" })]),
    ]);

    const res = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "medium",
      seed: 1,
      full: true,
    });
    const toon = renderSelectToon(res, "model-runway", true);
    expect(toon).toContain("capability: coding");
    expect(toon).toContain("difficulty: medium");
    expect(toon).toContain("reason: through_reset_surplus");
    expect(toon).toContain("selected:");
    expect(toon).toContain("pool[2]");
    expect(toon).toContain("fallbacks[1]");
    expect(toon).toContain("evidence[2]");
    expect(toon).toContain("providers[2]");
  });
});

describe("selectModel — excluded[] causes, hints, stale tier, downgrade fallbacks", () => {
  const highBenchmarks = validateBenchmarks({
    thresholds: { coding: { low: 60, medium: 80, high: 90 } },
    models: [
      { provider: "zai", id: "glm-low", scores: { coding: 70 } },
      { provider: "claude", id: "opus", scores: { coding: 95 } },
      { provider: "codex", id: "gpt", scores: { coding: 95 } },
      { provider: "kimi", id: "k2", scores: { coding: 95 } },
      { provider: "deepseek", id: "short", scores: { coding: 95 } },
      { provider: "minimax", id: "thin", scores: { coding: 95 } },
      { provider: "grok", id: "busy", scores: { coding: 95 } },
    ],
  });

  function sevenCauseQuota(): QuotaResponse {
    return quotaResponse([
      providerLane("zai", [scopeAvailability({ scope: "all_models" })]),
      providerLane("claude", [scopeAvailability({ scope: "all_models" })], {
        accountKey: "work",
        status: "auth_required",
      }),
      providerLane("codex", [scopeAvailability({ scope: "all_models" })], {
        status: "stale",
      }),
      providerLane("kimi", [
        scopeAvailability({
          scope: "all_models",
          effectivePercentRemaining: 0,
          runway: { status: "exhausted_now", usableRunwaySeconds: 0 },
        }),
      ]),
      providerLane("deepseek", [
        scopeAvailability({
          scope: "all_models",
          runway: { status: "projected_exhaustion", usableRunwaySeconds: 600 },
        }),
      ]),
      providerLane("minimax", [
        scopeAvailability({
          scope: "all_models",
          effectivePercentRemaining: 3,
        }),
      ]),
      providerLane("grok", [scopeAvailability({ scope: "all_models" })], {
        status: "rate_limited",
      }),
    ]);
  }

  it("lists every excluded candidate once with its cause, in JSON and compact TOON", () => {
    const res = selectModel(sevenCauseQuota(), highBenchmarks, {
      capability: "coding",
      difficulty: "high",
      seed: 1,
    });
    expect(res.selected).toBeNull();
    expect(res.reason).toBe("no_eligible_model");
    expect(res.schemaVersion).toBe(2);
    expect(res.excluded).toEqual([
      {
        provider: "claude",
        accountKey: "work",
        id: "opus",
        cause: "auth_required",
      },
      { provider: "codex", accountKey: "default", id: "gpt", cause: "stale" },
      {
        provider: "deepseek",
        accountKey: "default",
        id: "short",
        cause: "below_runway",
      },
      {
        provider: "grok",
        accountKey: "default",
        id: "busy",
        cause: "rate_limited",
      },
      { provider: "kimi", accountKey: "default", id: "k2", cause: "exhausted" },
      {
        provider: "minimax",
        accountKey: "default",
        id: "thin",
        cause: "below_reserve",
      },
      {
        provider: "zai",
        accountKey: "default",
        id: "glm-low",
        cause: "below_threshold",
      },
    ]);

    const toon = renderSelectToon(res, "model-runway", false);
    expect(toon).toContain("excluded[7]:");
    for (const row of res.excluded!) {
      expect(toon).toMatch(
        new RegExp(
          `${row.provider}\\s+${row.accountKey}\\s+${row.id}\\s+${row.cause}`,
        ),
      );
    }
    // Hints follow the causes: auth, stale, downgrade, runway; none for
    // exhausted, below_reserve, or rate_limited.
    expect(toon).toContain("Run `model-runway auth`");
    expect(toon).toContain("--allow-stale");
    expect(toon).toContain("--allow-downgrade");
    expect(toon).toContain("lower --min-runway (now 900s)");
  });

  it("takes the first cause when several apply", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        { provider: "claude", id: "weak", scores: { coding: 70 } },
        { provider: "codex", id: "old", scores: { coding: 95 } },
      ],
    });
    const res = selectModel(
      quotaResponse([
        providerLane("claude", [scopeAvailability({ scope: "all_models" })], {
          status: "auth_required",
        }),
        providerLane(
          "codex",
          [
            scopeAvailability({
              scope: "all_models",
              runway: { status: "exhausted_now", usableRunwaySeconds: 0 },
            }),
          ],
          { status: "stale" },
        ),
      ]),
      benchmarks,
      { capability: "coding", difficulty: "high", seed: 1 },
    );
    expect(res.excluded).toEqual([
      { provider: "claude", id: "weak", cause: "below_threshold" },
      { provider: "codex", id: "old", cause: "stale" },
    ]);
  });

  it("reports unprobed benchmarked providers as below_threshold without accountKey", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 98 } },
      models: [
        { provider: "claude", id: "opus", scores: { coding: 95 } },
        { provider: "zai", id: "glm", scores: { coding: 70 } },
        { provider: "zai", id: "glm-air", scores: { planning: 70 } },
      ],
    });
    const res = selectModel(quotaResponse([]), benchmarks, {
      capability: "coding",
      difficulty: "high",
      unprobedBenchmarkScope: ["claude", "zai"],
    });
    expect(res.selected).toBeNull();
    expect(res.excluded).toEqual([
      { provider: "claude", id: "opus", cause: "below_threshold" },
      { provider: "zai", id: "glm", cause: "below_threshold" },
    ]);
    const scoped = selectModel(quotaResponse([]), benchmarks, {
      capability: "coding",
      difficulty: "high",
      unprobedBenchmarkScope: ["zai"],
    });
    expect(scoped.excluded).toEqual([
      { provider: "zai", id: "glm", cause: "below_threshold" },
    ]);
  });

  it("suggests only remedies that match a cause and are not already set", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        { provider: "claude", id: "opus", scores: { coding: 95 } },
        { provider: "kimi", id: "k2", scores: { coding: 95 } },
        { provider: "grok", id: "busy", scores: { coding: 95 } },
      ],
    });
    const res = selectModel(
      quotaResponse([
        providerLane("claude", [scopeAvailability({ scope: "all_models" })], {
          status: "auth_required",
        }),
        providerLane("kimi", [
          scopeAvailability({
            scope: "all_models",
            runway: { status: "exhausted_now", usableRunwaySeconds: 0 },
          }),
        ]),
        providerLane("grok", [scopeAvailability({ scope: "all_models" })], {
          status: "rate_limited",
        }),
      ]),
      benchmarks,
      {
        capability: "coding",
        difficulty: "high",
        allowStale: true,
        allowDowngrade: true,
      },
    );
    expect(res.excluded?.map((row) => row.cause)).toEqual([
      "auth_required",
      "rate_limited",
      "exhausted",
    ]);
    const toon = renderSelectToon(res, "model-runway", false);
    expect(toon).toContain("Run `model-runway auth`");
    expect(toon).not.toContain("--allow-stale");
    expect(toon).not.toContain("--allow-downgrade");
    expect(toon).not.toContain("--min-runway");
  });

  it("keeps excluded out of a compact successful pick and lists pre-dedupe drops under --full", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        {
          provider: "claude",
          id: "opus",
          scores: { coding: 95 },
          averageTaskCost: 0.4,
        },
        {
          provider: "claude",
          id: "opus-twin",
          scores: { coding: 94 },
          averageTaskCost: 0.5,
        },
        { provider: "claude", id: "haiku", scores: { coding: 70 } },
        { provider: "codex", id: "gpt", scores: { coding: 95 } },
      ],
    });
    const quota = quotaResponse([
      providerLane("claude", [scopeAvailability({ scope: "all_models" })]),
      providerLane("codex", [scopeAvailability({ scope: "all_models" })], {
        status: "error",
      }),
    ]);
    const compact = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "high",
      seed: 1,
    });
    expect(compact.selected?.id).toBe("opus");
    expect("excluded" in compact).toBe(false);
    expect(renderSelectToon(compact, "model-runway", false)).not.toContain(
      "excluded",
    );

    const full = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "high",
      seed: 1,
      full: true,
    });
    expect(full.selected?.id).toBe("opus");
    // opus-twin is removed by deduplication and never appears.
    expect(full.excluded).toEqual([
      { provider: "claude", id: "haiku", cause: "below_threshold" },
      { provider: "codex", id: "gpt", cause: "error" },
    ]);
    expect(renderSelectToon(full, "model-runway", true)).toContain(
      "excluded[2]:",
    );
  });

  it("ranks a stale lane below a fresh unmeasured lane and reports stale_quota alone", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        { provider: "claude", id: "opus", scores: { coding: 95 } },
        { provider: "codex", id: "gpt", scores: { coding: 92 } },
      ],
    });
    const quota = quotaResponse([
      providerLane("claude", [scopeAvailability({ scope: "all_models" })], {
        status: "stale",
      }),
      providerLane("codex", [
        scopeAvailability({
          scope: "all_models",
          runway: { status: "unknown" },
          selection: { status: "unknown" },
        }),
      ]),
    ]);
    for (let seed = 0; seed < 20; seed++) {
      const res = selectModel(quota, benchmarks, {
        capability: "coding",
        difficulty: "high",
        allowStale: true,
        seed,
      });
      expect(res.selected?.provider).toBe("codex");
      expect(res.reason).toBe("unmeasured_quota");
      expect(res.fallbacks[0]?.provider).toBe("claude");
    }
  });

  it("keeps every healthy sub-threshold fallback by score on a downgraded pick", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        {
          provider: "claude",
          id: "m85",
          scores: { coding: 85 },
          averageTaskCost: 0.9,
        },
        {
          provider: "codex",
          id: "m80",
          scores: { coding: 80 },
          averageTaskCost: 0.8,
        },
        {
          provider: "zai",
          id: "m70",
          scores: { coding: 70 },
          averageTaskCost: 0.01,
        },
        {
          provider: "kimi",
          id: "m82",
          scores: { coding: 82 },
          averageTaskCost: 0.01,
        },
      ],
    });
    const measured = (
      sp: number,
      status: "through_reset" | "projected_exhaustion",
    ) =>
      scopeAvailability({
        scope: "all_models",
        runway:
          status === "through_reset"
            ? { status }
            : { status, usableRunwaySeconds: 7200 },
        selection: { status: "known", [SELECTION_SCALAR_KEY]: sp },
      });
    const quota = quotaResponse([
      providerLane("claude", [measured(-0.5, "projected_exhaustion")]),
      providerLane("codex", [measured(0, "projected_exhaustion")]),
      providerLane("zai", [measured(0.9, "through_reset")]),
      providerLane("kimi", [scopeAvailability({ scope: "all_models" })], {
        status: "auth_required",
      }),
    ]);
    const res = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "high",
      allowDowngrade: true,
      seed: 3,
    });
    expect(res.selected?.id).toBe("m85");
    expect(res.downgraded).toBe(true);
    expect(res.fallbacks.map((m) => m.id)).toEqual(["m80", "m70"]);
    expect("excluded" in res).toBe(false);

    const full = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "high",
      allowDowngrade: true,
      seed: 3,
      full: true,
    });
    expect(full.excluded).toEqual([
      { provider: "kimi", id: "m82", cause: "auth_required" },
    ]);
  });

  it("reports the health cause of sub-threshold candidates when the threshold is relaxed", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        { provider: "claude", id: "weak", scores: { coding: 70 } },
        { provider: "codex", id: "weaker", scores: { coding: 60 } },
      ],
    });
    const quota = quotaResponse([
      providerLane("claude", [scopeAvailability({ scope: "all_models" })], {
        status: "auth_required",
      }),
      providerLane("codex", [scopeAvailability({ scope: "all_models" })], {
        status: "auth_required",
      }),
    ]);
    const relaxed = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "high",
      allowDowngrade: true,
    });
    expect(relaxed.selected).toBeNull();
    expect(relaxed.excluded).toEqual([
      { provider: "claude", id: "weak", cause: "auth_required" },
      { provider: "codex", id: "weaker", cause: "auth_required" },
    ]);
    const toon = renderSelectToon(relaxed, "model-runway", false);
    expect(toon).toContain("Run `model-runway auth`");
    expect(toon).not.toContain("--allow-downgrade");

    const strict = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "high",
    });
    expect(strict.excluded?.map((row) => row.cause)).toEqual([
      "below_threshold",
      "below_threshold",
    ]);
  });

  it("still draws among tied top scores on a downgraded pick", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        { provider: "claude", id: "a85", scores: { coding: 85 } },
        { provider: "codex", id: "b85", scores: { coding: 85 } },
        { provider: "zai", id: "c70", scores: { coding: 70 } },
      ],
    });
    const quota = quotaResponse([
      providerLane("claude", [scopeAvailability({ scope: "all_models" })]),
      providerLane("codex", [scopeAvailability({ scope: "all_models" })]),
      providerLane("zai", [scopeAvailability({ scope: "all_models" })]),
    ]);
    const picks = new Set<string>();
    for (let seed = 0; seed < 20; seed++) {
      const res = selectModel(quota, benchmarks, {
        capability: "coding",
        difficulty: "high",
        allowDowngrade: true,
        seed,
      });
      expect(res.pool.map((m) => m.id)).toEqual(["a85", "b85"]);
      expect(res.fallbacks.map((m) => m.id).at(-1)).toBe("c70");
      picks.add(res.selected!.id);
    }
    expect([...picks].sort()).toEqual(["a85", "b85"]);
  });

  it("rejects a bad minRunwaySeconds or random value with VALIDATION_ERROR", () => {
    const quota = quotaResponse([
      providerLane("claude", [scopeAvailability({ scope: "all_models" })]),
    ]);
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [{ provider: "claude", id: "opus", scores: { coding: 95 } }],
    });
    for (const minRunwaySeconds of [Number.NaN, -1]) {
      expect(() =>
        selectModel(quota, benchmarks, {
          capability: "coding",
          difficulty: "high",
          minRunwaySeconds,
        }),
      ).toThrow(
        expect.objectContaining({
          code: "VALIDATION_ERROR",
          message: expect.stringContaining("minRunwaySeconds"),
        }),
      );
    }
    for (const value of [Number.NaN, -0.1, 1, 1.5]) {
      expect(() =>
        selectModel(quota, benchmarks, {
          capability: "coding",
          difficulty: "high",
          random: () => value,
        }),
      ).toThrow(
        expect.objectContaining({
          code: "VALIDATION_ERROR",
          message: expect.stringContaining("random"),
        }),
      );
    }
    expect(
      selectModel(quota, benchmarks, {
        capability: "coding",
        difficulty: "high",
        random: () => 0.999,
      }).selected?.id,
    ).toBe("opus");
  });

  it("pools free and near-free models under costAbsoluteTolerance", () => {
    const models = [
      {
        provider: "claude",
        id: "free",
        scores: { coding: 95 },
        averageTaskCost: 0,
      },
      {
        provider: "codex",
        id: "cheap",
        scores: { coding: 95 },
        averageTaskCost: 0.04,
      },
      {
        provider: "zai",
        id: "pricey",
        scores: { coding: 95 },
        averageTaskCost: 0.3,
      },
    ];
    const quota = quotaResponse([
      providerLane("claude", [scopeAvailability({ scope: "all_models" })]),
      providerLane("codex", [scopeAvailability({ scope: "all_models" })]),
      providerLane("zai", [scopeAvailability({ scope: "all_models" })]),
    ]);
    const tolerant = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      selection: { costAbsoluteTolerance: 0.05 },
      models,
    });
    const strict = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models,
    });
    expect(strict.selection.costAbsoluteTolerance).toBe(0);
    for (let seed = 0; seed < 20; seed++) {
      const options = {
        capability: "coding",
        difficulty: "high",
        seed,
      } as const;
      expect(
        selectModel(quota, tolerant, options).pool.map((m) => m.id),
      ).toEqual(["free", "cheap"]);
      expect(selectModel(quota, strict, options).pool.map((m) => m.id)).toEqual(
        ["free"],
      );
    }
  });
});

describe("selectModel — every stage pinned deterministically", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const thresholds = { coding: { low: 60, medium: 80, high: 90 } };
  // Every field differs from DEFAULT_SELECTION_CONFIG.
  const customSelection = {
    minRunwaySeconds: 1800,
    minPercentRemaining: 20,
    spendPriorityBands: { surplus: 0.6, tight: -0.6 },
    spendPriorityBorderMargin: 0.3,
    costRelativeTolerance: 0.5,
    costAbsoluteTolerance: 0.35,
  };
  const options = {
    capability: "coding",
    difficulty: "medium",
    seed: 7,
    full: true,
  } as const;

  function pair(models: unknown[]) {
    return {
      custom: validateBenchmarks({
        thresholds,
        selection: customSelection,
        models,
      }),
      defaults: validateBenchmarks({ thresholds, models }),
    };
  }

  function measured(spendPriority: number, percent = 70) {
    return scopeAvailability({
      scope: "all_models",
      effectivePercentRemaining: percent,
      selection: { status: "known", [SELECTION_SCALAR_KEY]: spendPriority },
    });
  }

  const ids = (models: readonly { id: string }[]) => models.map((m) => m.id);

  it("follows a custom runway floor and reserve instead of the defaults", () => {
    const { custom, defaults } = pair([
      { provider: "claude", id: "runway-1200", scores: { coding: 90 } },
      { provider: "codex", id: "reserve-10", scores: { coding: 90 } },
      { provider: "zai", id: "healthy", scores: { coding: 90 } },
    ]);
    const quota = quotaResponse([
      providerLane("claude", [
        scopeAvailability({
          scope: "all_models",
          runway: { status: "projected_exhaustion", usableRunwaySeconds: 1200 },
        }),
      ]),
      providerLane("codex", [measured(0.5, 10)]),
      providerLane("zai", [measured(0.5)]),
    ]);

    const res = selectModel(quota, custom, options);
    expect(res.query).toMatchObject({
      minRunwaySeconds: 1800,
      minPercentRemaining: 20,
    });
    expect(res.selected?.id).toBe("healthy");
    expect(res.excluded).toEqual([
      { provider: "claude", id: "runway-1200", cause: "below_runway" },
      { provider: "codex", id: "reserve-10", cause: "below_reserve" },
    ]);

    const base = selectModel(quota, defaults, options);
    expect(base.excluded).toEqual([]);
    expect(ids(base.pool)).toEqual(["reserve-10", "healthy"]);
  });

  it("follows custom band cutoffs and border margin instead of the defaults", () => {
    const { custom, defaults } = pair([
      { provider: "claude", id: "sp-0.5", scores: { coding: 90 } },
      { provider: "codex", id: "sp-minus-0.85", scores: { coding: 90 } },
      { provider: "zai", id: "sp-minus-1", scores: { coding: 90 } },
    ]);
    const quota = quotaResponse([
      providerLane("claude", [measured(0.5)]),
      providerLane("codex", [measured(-0.85)]),
      providerLane("zai", [measured(-1)]),
    ]);

    // 0.5 is on_pace under surplus 0.6; -0.85 is within 0.3 of -0.6.
    const res = selectModel(quota, custom, options);
    expect(res.reason).toBe("through_reset_on_pace");
    expect(res.band).toBe("on_pace");
    expect(ids(res.pool)).toEqual(["sp-0.5", "sp-minus-0.85"]);
    expect(ids(res.fallbacks)).toContain("sp-minus-1");
    expect(res.pool.find((m) => m.id === "sp-0.5")?.band).toBe("on_pace");

    const base = selectModel(quota, defaults, options);
    expect(base.reason).toBe("through_reset_surplus");
    expect(ids(base.pool)).toEqual(["sp-0.5"]);
  });

  it("follows a custom relative cost tolerance instead of the default", () => {
    const { custom, defaults } = pair([
      {
        provider: "claude",
        id: "cost-1",
        scores: { coding: 90 },
        averageTaskCost: 1,
      },
      {
        provider: "codex",
        id: "cost-1.4",
        scores: { coding: 90 },
        averageTaskCost: 1.4,
      },
      {
        provider: "zai",
        id: "cost-1.6",
        scores: { coding: 90 },
        averageTaskCost: 1.6,
      },
    ]);
    const quota = quotaResponse([
      providerLane("claude", [measured(0.5)]),
      providerLane("codex", [measured(0.5)]),
      providerLane("zai", [measured(0.5)]),
    ]);

    expect(ids(selectModel(quota, custom, options).pool)).toEqual([
      "cost-1",
      "cost-1.4",
    ]);
    expect(ids(selectModel(quota, defaults, options).pool)).toEqual(["cost-1"]);
  });

  it("follows a custom absolute cost tolerance instead of the default", () => {
    const { custom, defaults } = pair([
      {
        provider: "claude",
        id: "cost-0.1",
        scores: { coding: 90 },
        averageTaskCost: 0.1,
      },
      {
        provider: "codex",
        id: "cost-0.3",
        scores: { coding: 90 },
        averageTaskCost: 0.3,
      },
      {
        provider: "zai",
        id: "cost-0.5",
        scores: { coding: 90 },
        averageTaskCost: 0.5,
      },
    ]);
    const quota = quotaResponse([
      providerLane("claude", [measured(0.5)]),
      providerLane("codex", [measured(0.5)]),
      providerLane("zai", [measured(0.5)]),
    ]);

    // Relative ceiling 0.1 * 1.5 = 0.15; the absolute floor 0.35 admits 0.3.
    expect(ids(selectModel(quota, custom, options).pool)).toEqual([
      "cost-0.1",
      "cost-0.3",
    ]);
    expect(ids(selectModel(quota, defaults, options).pool)).toEqual([
      "cost-0.1",
    ]);
  });

  it("keeps a missing-cost peer out of the draw pool and first in fallbacks", () => {
    const benchmarks = validateBenchmarks({
      thresholds,
      models: [
        {
          provider: "claude",
          id: "known-cost",
          scores: { coding: 90 },
          averageTaskCost: 0.3,
        },
        { provider: "codex", id: "missing-cost", scores: { coding: 90 } },
        {
          provider: "zai",
          id: "lower-tier",
          scores: { coding: 90 },
          averageTaskCost: 0.01,
        },
      ],
    });
    const quota = quotaResponse([
      providerLane("claude", [measured(0.5)]),
      providerLane("codex", [measured(0.5)]),
      providerLane("zai", [
        scopeAvailability({
          scope: "all_models",
          runway: { status: "projected_exhaustion", usableRunwaySeconds: 7200 },
        }),
      ]),
    ]);

    for (let seed = 0; seed < 20; seed++) {
      const res = selectModel(quota, benchmarks, { ...options, seed });
      expect(res.reason).toBe("through_reset_surplus");
      expect(ids(res.pool)).toEqual(["known-cost"]);
      expect(res.selected?.id).toBe("known-cost");
      expect(ids(res.fallbacks)).toEqual(["missing-cost", "lower-tier"]);
    }
  });

  it("pulls a near-boundary peer into an on_pace win under the defaults", () => {
    const benchmarks = validateBenchmarks({
      thresholds,
      models: [
        {
          provider: "claude",
          id: "sp-0.1",
          scores: { coding: 90 },
          averageTaskCost: 0.2,
        },
        {
          provider: "codex",
          id: "sp-minus-0.3",
          scores: { coding: 90 },
          averageTaskCost: 0.2,
        },
        {
          provider: "zai",
          id: "sp-minus-0.5",
          scores: { coding: 90 },
          averageTaskCost: 0.2,
        },
      ],
    });
    const quota = quotaResponse([
      providerLane("claude", [measured(0.1)]),
      providerLane("codex", [measured(-0.3)]),
      providerLane("zai", [measured(-0.5)]),
    ]);

    const res = selectModel(quota, benchmarks, options);
    expect(res.reason).toBe("through_reset_on_pace");
    expect(res.band).toBe("on_pace");
    expect(ids(res.pool)).toEqual(["sp-0.1", "sp-minus-0.3"]);
    expect(ids(res.fallbacks)).toContain("sp-minus-0.5");
    expect(ids(res.pool)).not.toContain("sp-minus-0.5");
  });

  describe("seeded draw over a fixed three-member pool", () => {
    const benchmarks = validateBenchmarks({
      thresholds,
      models: [
        { provider: "claude", id: "opus", scores: { coding: 90 } },
        { provider: "codex", id: "gpt", scores: { coding: 90 } },
        { provider: "zai", id: "glm", scores: { coding: 90 } },
      ],
    });
    const quota = quotaResponse([
      providerLane("claude", [measured(0.5)]),
      providerLane("codex", [measured(0.5)]),
      providerLane("zai", [measured(0.5)]),
    ]);

    // Golden picks for Mulberry32 over the identity-sorted pool: changing the
    // generator, the seed reduction, or the pool order changes these.
    it.each([
      [7, "opus"],
      [42, "gpt"],
    ])("seed %i always picks %s", (seed, expected) => {
      const picks = new Set<string>();
      for (let run = 0; run < 20; run++) {
        const res = selectModel(quota, benchmarks, { ...options, seed });
        expect(ids(res.pool)).toEqual(["opus", "gpt", "glm"]);
        picks.add(res.selected!.id);
      }
      expect([...picks]).toEqual([expected]);
    });
  });

  it("orders the draw pool by ordinal identity, so the seeded pick ignores the locale", () => {
    const benchmarks = validateBenchmarks({
      thresholds,
      models: [
        {
          provider: "claude",
          id: "model-a",
          scope: "model:a",
          scores: { coding: 90 },
        },
        {
          provider: "claude",
          id: "Model-b",
          scope: "model:b",
          scores: { coding: 90 },
        },
      ],
    });
    const quota = quotaResponse([
      providerLane("claude", [
        scopeAvailability({ scope: "model:a" }),
        scopeAvailability({ scope: "model:b" }),
      ]),
    ]);

    const run = () => selectModel(quota, benchmarks, options);
    const native = run();
    // Simulate a second locale whose collation reverses every comparison.
    const localeCompare = String.prototype.localeCompare;
    vi.spyOn(String.prototype, "localeCompare").mockImplementation(function (
      this: string,
      that: string,
      locales?: string | string[],
      compareOptions?: Intl.CollatorOptions,
    ) {
      return -localeCompare.call(this, that, locales, compareOptions);
    });
    const reversed = run();

    // Ordinal: "M" (0x4d) sorts before "m" (0x6d).
    expect(ids(native.pool)).toEqual(["Model-b", "model-a"]);
    expect(ids(reversed.pool)).toEqual(["Model-b", "model-a"]);
    expect(native.selected?.id).toBe("Model-b");
    expect(reversed.selected?.id).toBe("Model-b");
  });
});

describe("selectModel — retro B1/B2: locale-independent ordering and fresh-first downgrade", () => {
  const thresholds = { coding: { low: 60, medium: 80, high: 90 } };
  const options = { capability: "coding", difficulty: "high" as const };
  const ids = (rows: readonly { id: string }[]) => rows.map((row) => row.id);

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // Run once with the host collation and once with every localeCompare
  // reversed, simulating a machine with a different locale.
  function underTwoLocales<T>(run: () => T): [T, T] {
    const native = run();
    const localeCompare = String.prototype.localeCompare;
    vi.spyOn(String.prototype, "localeCompare").mockImplementation(function (
      this: string,
      that: string,
      locales?: string | string[],
      compareOptions?: Intl.CollatorOptions,
    ) {
      return -localeCompare.call(this, that, locales, compareOptions);
    });
    const reversed = run();
    vi.restoreAllMocks();
    return [native, reversed];
  }

  it("keeps the same shared-scope representative, and so the same seeded pick, under any locale", () => {
    const benchmarks = validateBenchmarks({
      thresholds,
      models: [
        {
          provider: "claude",
          id: "model-a",
          scope: "model:shared",
          scores: { coding: 92 },
          averageTaskCost: 0.3,
        },
        {
          provider: "claude",
          id: "Model-b",
          scope: "model:shared",
          scores: { coding: 92 },
          averageTaskCost: 0.3,
        },
      ],
    });
    const quota = quotaResponse([
      providerLane("claude", [scopeAvailability({ scope: "model:shared" })]),
    ]);

    const [native, reversed] = underTwoLocales(() =>
      selectModel(quota, benchmarks, { ...options, seed: 7 }),
    );
    // Ordinal: "M" (0x4d) sorts before "m" (0x6d).
    expect(native.selected?.id).toBe("Model-b");
    expect(reversed.selected?.id).toBe("Model-b");
  });

  it("orders excluded rows and tied fallbacks ordinally under any locale", () => {
    const benchmarks = validateBenchmarks({
      thresholds,
      models: [
        {
          provider: "codex",
          id: "winner",
          scores: { coding: 95 },
          averageTaskCost: 0.3,
        },
        {
          provider: "claude",
          id: "model-a",
          scope: "model:a",
          scores: { coding: 92 },
          averageTaskCost: 0.3,
        },
        {
          provider: "claude",
          id: "Model-b",
          scope: "model:b",
          scores: { coding: 92 },
          averageTaskCost: 0.3,
        },
        { provider: "zai", id: "model-a", scores: { coding: 92 } },
        { provider: "zai", id: "Model-b", scores: { coding: 92 } },
      ],
    });
    const tight = { status: "known" as const, [SELECTION_SCALAR_KEY]: -0.6 };
    const quota = quotaResponse([
      providerLane("codex", [scopeAvailability({ scope: "all_models" })]),
      providerLane("claude", [
        scopeAvailability({ scope: "model:a", selection: tight }),
        scopeAvailability({ scope: "model:b", selection: tight }),
      ]),
      providerLane("zai", [scopeAvailability({ scope: "all_models" })], {
        status: "auth_required",
      }),
    ]);

    const [native, reversed] = underTwoLocales(() =>
      selectModel(quota, benchmarks, { ...options, seed: 1, full: true }),
    );
    for (const res of [native, reversed]) {
      expect(res.selected?.id).toBe("winner");
      expect(ids(res.fallbacks)).toEqual(["Model-b", "model-a"]);
      expect(ids(res.excluded ?? [])).toEqual(["Model-b", "model-a"]);
    }
  });

  it("orders lanes whose account keys differ only in case ordinally under any locale", () => {
    const benchmarks = validateBenchmarks({
      thresholds,
      models: [{ provider: "claude", id: "m", scores: { coding: 92 } }],
    });
    const quota = quotaResponse([
      providerLane("claude", [scopeAvailability({ scope: "all_models" })], {
        accountKey: "work",
      }),
      providerLane("claude", [scopeAvailability({ scope: "all_models" })], {
        accountKey: "Work",
      }),
    ]);

    const [native, reversed] = underTwoLocales(() =>
      selectModel(quota, benchmarks, { ...options, seed: 7 }),
    );
    for (const res of [native, reversed]) {
      expect(res.pool.map((row) => row.accountKey)).toEqual(["Work", "work"]);
    }
    expect(reversed.selected?.accountKey).toBe(native.selected?.accountKey);
  });

  it("breaks tied downgraded fallbacks ordinally under any locale", () => {
    const benchmarks = validateBenchmarks({
      thresholds,
      models: [
        { provider: "codex", id: "top", scores: { coding: 85 } },
        {
          provider: "claude",
          id: "model-a",
          scope: "model:a",
          scores: { coding: 80 },
        },
        {
          provider: "claude",
          id: "Model-b",
          scope: "model:b",
          scores: { coding: 80 },
        },
      ],
    });
    const quota = quotaResponse([
      providerLane("codex", [scopeAvailability({ scope: "all_models" })]),
      providerLane("claude", [
        scopeAvailability({ scope: "model:a" }),
        scopeAvailability({ scope: "model:b" }),
      ]),
    ]);

    const [native, reversed] = underTwoLocales(() =>
      selectModel(quota, benchmarks, {
        ...options,
        allowDowngrade: true,
        seed: 1,
      }),
    );
    for (const res of [native, reversed]) {
      expect(res.selected?.id).toBe("top");
      expect(ids(res.fallbacks)).toEqual(["Model-b", "model-a"]);
    }
  });

  it("draws a downgraded pick from fresh survivors before a higher-scoring stale one", () => {
    const benchmarks = validateBenchmarks({
      thresholds,
      models: [
        { provider: "zai", id: "stale-85", scores: { coding: 85 } },
        { provider: "codex", id: "fresh-84", scores: { coding: 84 } },
      ],
    });
    const quota = quotaResponse([
      providerLane("zai", [scopeAvailability({ scope: "all_models" })], {
        status: "stale",
      }),
      providerLane("codex", [scopeAvailability({ scope: "all_models" })]),
    ]);

    for (let seed = 0; seed < 20; seed++) {
      const res = selectModel(quota, benchmarks, {
        ...options,
        allowDowngrade: true,
        allowStale: true,
        seed,
      });
      expect(res.downgraded).toBe(true);
      expect(res.selected?.id).toBe("fresh-84");
      expect(ids(res.fallbacks)).toEqual(["stale-85"]);
    }

    // With no fresh survivor, the stale one is still picked.
    const staleOnly = quotaResponse([
      providerLane("zai", [scopeAvailability({ scope: "all_models" })], {
        status: "stale",
      }),
    ]);
    const res = selectModel(staleOnly, benchmarks, {
      ...options,
      allowDowngrade: true,
      allowStale: true,
      seed: 1,
    });
    expect(res.selected?.id).toBe("stale-85");
    expect(res.reason).toBe("stale_quota");

    // A fresh-status lane carrying a stale reading counts as stale too.
    const staleFlag = quotaResponse([
      providerLane("zai", [scopeAvailability({ scope: "all_models" })], {
        status: "fresh",
        stale: true,
      }),
      providerLane("codex", [scopeAvailability({ scope: "all_models" })]),
    ]);
    const flagged = selectModel(staleFlag, benchmarks, {
      ...options,
      allowDowngrade: true,
      allowStale: true,
      seed: 1,
    });
    expect(flagged.selected?.id).toBe("fresh-84");
    expect(ids(flagged.fallbacks)).toEqual(["stale-85"]);
  });
});
