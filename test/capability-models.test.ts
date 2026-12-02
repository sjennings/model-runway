import { describe, expect, it } from "vitest";

import { validateBenchmarks } from "../src/benchmarks.js";
import {
  benchmarkedProvidersFor,
  classifyQuotaBand,
  createCapabilityModelsResponse,
  resolveBenchmarkAvailability,
} from "../src/capability-models.js";
import { renderCapabilityModelsToon } from "../src/render.js";
import { selectModel } from "../src/select.js";
import {
  SELECTION_SCALAR_KEY,
  type EffectiveAvailability,
  type ProviderQuota,
  type QuotaResponse,
} from "../src/types.js";

const generatedAt = "2026-08-05T12:00:00.000Z";

describe("classifyQuotaBand", () => {
  it("classifies stale, unavailable, exhausted, unmeasured, surplus, on_pace, and tight accurately", () => {
    const measurable = (spendPriority: number): EffectiveAvailability => ({
      scope: "all_models",
      status: "known",
      effectivePercentRemaining: 60,
      boundedBy: ["weekly"],
      runway: { status: "through_reset" },
      selection: { status: "known", [SELECTION_SCALAR_KEY]: spendPriority },
    });

    expect(
      classifyQuotaBand({ status: "stale", stale: true }, measurable(1.0)),
    ).toBe("stale");
    expect(
      classifyQuotaBand({ status: "fresh", stale: true }, measurable(1.0)),
    ).toBe("stale");
    expect(
      classifyQuotaBand(
        { status: "unavailable", stale: false },
        measurable(1.0),
      ),
    ).toBe("unavailable");
    expect(
      classifyQuotaBand(
        { status: "auth_required", stale: false },
        measurable(1.0),
      ),
    ).toBe("unavailable");
    expect(
      classifyQuotaBand(
        { status: "fresh", stale: false },
        {
          scope: "all_models",
          status: "known",
          effectivePercentRemaining: 0,
          boundedBy: ["weekly"],
          runway: { status: "exhausted_now", usableRunwaySeconds: 0 },
          selection: { status: "known", [SELECTION_SCALAR_KEY]: -10 },
        },
      ),
    ).toBe("exhausted");

    expect(
      classifyQuotaBand({ status: "fresh", stale: false }, undefined),
    ).toBe("unmeasured_quota");
    expect(
      classifyQuotaBand(
        { status: "fresh", stale: false },
        {
          scope: "all_models",
          status: "known",
          effectivePercentRemaining: 50,
          boundedBy: ["weekly"],
          runway: { status: "unknown" },
          selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.5 },
        },
      ),
    ).toBe("unmeasured_quota");
    expect(
      classifyQuotaBand(
        { status: "fresh", stale: false },
        {
          scope: "all_models",
          status: "known",
          effectivePercentRemaining: 50,
          boundedBy: ["weekly"],
          runway: { status: "through_reset" },
          selection: { status: "unknown" },
        },
      ),
    ).toBe("unmeasured_quota");

    // Default cutoffs: surplus > 0.25, tight < -0.25, inclusive on_pace in [-0.25, 0.25].
    expect(
      classifyQuotaBand({ status: "fresh", stale: false }, measurable(0.26)),
    ).toBe("surplus");
    expect(
      classifyQuotaBand({ status: "fresh", stale: false }, measurable(0.25)),
    ).toBe("on_pace");
    expect(
      classifyQuotaBand({ status: "fresh", stale: false }, measurable(0)),
    ).toBe("on_pace");
    expect(
      classifyQuotaBand({ status: "fresh", stale: false }, measurable(-0.25)),
    ).toBe("on_pace");
    expect(
      classifyQuotaBand({ status: "fresh", stale: false }, measurable(-0.26)),
    ).toBe("tight");

    // Custom band cutoffs apply cleanly.
    expect(
      classifyQuotaBand({ status: "fresh", stale: false }, measurable(0.2), {
        surplus: 0.1,
        tight: -0.1,
      }),
    ).toBe("surplus");
  });
});

describe("stale rule shared with select", () => {
  const measurable: EffectiveAvailability = {
    scope: "all_models",
    status: "known",
    effectivePercentRemaining: 60,
    boundedBy: ["weekly"],
    runway: { status: "through_reset" },
    selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.5 },
  };

  it("bands a non-fresh lane carrying stale: true by its status, not stale", () => {
    expect(
      classifyQuotaBand({ status: "unavailable", stale: true }, measurable),
    ).toBe("unavailable");
    expect(
      classifyQuotaBand({ status: "auth_required", stale: true }, measurable),
    ).toBe("unavailable");
  });

  it("reports band unavailable in models --capability and cause unavailable in select", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [{ provider: "claude", id: "opus", scores: { coding: 95 } }],
    });
    const quota: QuotaResponse = {
      generatedAt,
      schemaVersion: 5,
      providers: [
        {
          provider: "claude",
          label: "Claude",
          windows: [],
          quotaSemantics: {
            status: "known",
            effectiveAvailability: [measurable],
          },
          state: { status: "unavailable", stale: true },
        },
      ],
    };
    const discovery = createCapabilityModelsResponse(quota, benchmarks, {
      capability: "coding",
    });
    expect(discovery.models[0]?.band).toBe("unavailable");
    const selection = selectModel(quota, benchmarks, {
      capability: "coding",
      difficulty: "medium",
      seed: 1,
    });
    expect(selection.selected).toBeNull();
    expect(selection.excluded).toEqual([
      { provider: "claude", id: "opus", cause: "unavailable" },
    ]);
  });
});

describe("models --capability and select agree on bands", () => {
  const cases: Array<{
    sp: number;
    bands?: { surplus: number; tight: number };
    band: string;
  }> = [
    { sp: 0.25, band: "on_pace" },
    { sp: -0.25, band: "on_pace" },
    { sp: 0.2500001, band: "surplus" },
    { sp: -0.2500001, band: "tight" },
    { sp: 0, band: "on_pace" },
    { sp: 0.6, bands: { surplus: 0.6, tight: -0.6 }, band: "on_pace" },
    { sp: -0.6, bands: { surplus: 0.6, tight: -0.6 }, band: "on_pace" },
    { sp: 0.61, bands: { surplus: 0.6, tight: -0.6 }, band: "surplus" },
    { sp: -0.61, bands: { surplus: 0.6, tight: -0.6 }, band: "tight" },
  ];

  for (const testCase of cases) {
    it(`bands spendPriority ${testCase.sp} as ${testCase.band} in both commands`, () => {
      const benchmarks = validateBenchmarks({
        thresholds: { coding: { low: 60, medium: 80, high: 90 } },
        ...(testCase.bands
          ? { selection: { spendPriorityBands: testCase.bands } }
          : {}),
        models: [{ provider: "claude", id: "opus", scores: { coding: 95 } }],
      });
      const quota: QuotaResponse = {
        generatedAt,
        schemaVersion: 5,
        providers: [
          {
            provider: "claude",
            label: "Claude",
            windows: [],
            quotaSemantics: {
              status: "known",
              effectiveAvailability: [
                {
                  scope: "all_models",
                  status: "known",
                  effectivePercentRemaining: 60,
                  boundedBy: ["weekly"],
                  runway: { status: "through_reset" },
                  selection: {
                    status: "known",
                    [SELECTION_SCALAR_KEY]: testCase.sp,
                  },
                },
              ],
            },
            state: { status: "fresh", stale: false },
          },
        ],
      };
      const discovery = createCapabilityModelsResponse(quota, benchmarks, {
        capability: "coding",
      });
      const selection = selectModel(quota, benchmarks, {
        capability: "coding",
        difficulty: "medium",
        seed: 1,
      });
      expect(discovery.models[0]?.band).toBe(testCase.band);
      expect(selection.band).toBe(testCase.band);
      expect(selection.selected?.band).toBe(testCase.band);
    });
  }
});

describe("resolveBenchmarkAvailability", () => {
  const claudeProvider: ProviderQuota = {
    provider: "claude",
    label: "Claude",
    source: "oauth",
    windows: [],
    quotaSemantics: {
      status: "known",
      effectiveAvailability: [
        {
          scope: "all_models",
          status: "known",
          effectivePercentRemaining: 70,
          boundedBy: ["five_hour"],
        },
        {
          scope: "model:fable",
          status: "known",
          effectivePercentRemaining: 30,
          boundedBy: ["model:fable"],
        },
        {
          scope: "model:override",
          status: "known",
          effectivePercentRemaining: 55,
          boundedBy: ["model:override"],
        },
      ],
    },
    state: { status: "fresh", stale: false },
  };

  it("follows join precedence: explicit scope -> explicit windowIds -> MODEL_CATALOG -> all_models/all_products", () => {
    // 1. Explicit scope overrides windowIds and catalog match.
    expect(
      resolveBenchmarkAvailability(
        {
          provider: "claude",
          id: "claude-opus-4-5",
          scope: "all_models",
          windowIds: ["model:override"],
          scores: { coding: 95 },
        },
        claudeProvider,
      )?.scope,
    ).toBe("all_models");

    // 2. Explicit windowIds overrides catalog match (normalizing period suffix).
    expect(
      resolveBenchmarkAvailability(
        {
          provider: "claude",
          id: "claude-opus-4-5",
          windowIds: ["model:override:5h"],
          scores: { coding: 95 },
        },
        claudeProvider,
      )?.scope,
    ).toBe("model:override");

    // 3. Catalog match (claude + claude-opus-4-5) enriches model:fable.
    expect(
      resolveBenchmarkAvailability(
        {
          provider: "claude",
          id: "claude-opus-4-5",
          scores: { coding: 95 },
        },
        claudeProvider,
      )?.scope,
    ).toBe("model:fable");

    // 4. Falls back to all_products when all_models is absent (e.g. non-catalog providers).
    const cursorProvider: ProviderQuota = {
      provider: "deepseek",
      label: "Cursor",
      source: "api",
      windows: [],
      quotaSemantics: {
        status: "known",
        effectiveAvailability: [
          {
            scope: "all_products",
            status: "known",
            effectivePercentRemaining: 85,
            boundedBy: ["monthly"],
          },
        ],
      },
      state: { status: "fresh", stale: false },
    };
    expect(
      resolveBenchmarkAvailability(
        {
          provider: "deepseek",
          id: "cursor-fast",
          scores: { coding: 80 },
        },
        cursorProvider,
      )?.scope,
    ).toBe("all_products");
  });

  it("returns no availability when an explicit windowIds or scope matches nothing, never the account scope", () => {
    const exhaustedModelProvider: ProviderQuota = {
      provider: "claude",
      label: "Claude",
      source: "oauth",
      windows: [],
      quotaSemantics: {
        status: "known",
        effectiveAvailability: [
          {
            scope: "all_models",
            status: "known",
            effectivePercentRemaining: 80,
            boundedBy: ["weekly"],
          },
          {
            scope: "model:opus",
            status: "known",
            effectivePercentRemaining: 0,
            boundedBy: ["model:opus"],
            runway: { status: "exhausted_now", usableRunwaySeconds: 0 },
          },
        ],
      },
      state: { status: "fresh", stale: false },
    };

    // Typo in explicit windowIds: no fallback to all_models.
    expect(
      resolveBenchmarkAvailability(
        {
          provider: "claude",
          id: "claude-opus-4-5",
          windowIds: ["model:opsu"],
          scores: { coding: 95 },
        },
        exhaustedModelProvider,
      ),
    ).toBeUndefined();

    // Explicit scope absent from a provider that reports only all_products.
    const cursorProvider = providerWithScope("deepseek", "all_products", {
      effectivePercentRemaining: 85,
    });
    expect(
      resolveBenchmarkAvailability(
        {
          provider: "deepseek",
          id: "cursor-fast",
          scope: "all_models",
          scores: { coding: 80 },
        },
        cursorProvider,
      ),
    ).toBeUndefined();

    // Catalog join with its model window absent still falls back to the account scope.
    expect(
      resolveBenchmarkAvailability(
        {
          provider: "claude",
          id: "claude-opus-4-5",
          scores: { coding: 95 },
        },
        exhaustedModelProvider,
      )?.scope,
    ).toBe("all_models");
  });

  it("reports an unmatched explicit join as unmeasured with no quota scopes", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        {
          provider: "claude",
          id: "claude-opus-4-5",
          windowIds: ["model:opsu"],
          scores: { coding: 95 },
        },
      ],
    });
    const quota: QuotaResponse = {
      generatedAt,
      schemaVersion: 5,
      providers: [
        {
          provider: "claude",
          label: "Claude",
          source: "oauth",
          windows: [],
          quotaSemantics: {
            status: "known",
            effectiveAvailability: [
              {
                scope: "all_models",
                status: "known",
                effectivePercentRemaining: 80,
                boundedBy: ["weekly"],
                runway: { status: "through_reset" },
                selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.6 },
              },
              {
                scope: "model:opus",
                status: "known",
                effectivePercentRemaining: 0,
                boundedBy: ["model:opus"],
                runway: { status: "exhausted_now", usableRunwaySeconds: 0 },
              },
            ],
          },
          state: { status: "fresh", stale: false },
        },
      ],
    };

    const response = createCapabilityModelsResponse(quota, benchmarks, {
      capability: "coding",
    });
    expect(response.models).toHaveLength(1);
    expect(response.models[0]).toMatchObject({
      id: "claude-opus-4-5",
      band: "unmeasured_quota",
      quotaScopes: [],
    });
    expect(response.models[0]!.effective).toBeUndefined();
  });

  it("reports an explicit scope absent from the provider as unmeasured with no quota scopes", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        {
          provider: "deepseek",
          id: "cursor-fast",
          scope: "all_models",
          scores: { coding: 80 },
        },
      ],
    });
    const quota: QuotaResponse = {
      generatedAt,
      schemaVersion: 5,
      providers: [
        providerWithScope("deepseek", "all_products", {
          effectivePercentRemaining: 85,
          runway: { status: "through_reset" },
          selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.6 },
        }),
      ],
    };

    const response = createCapabilityModelsResponse(quota, benchmarks, {
      capability: "coding",
    });
    expect(response.models).toHaveLength(1);
    expect(response.models[0]).toMatchObject({
      id: "cursor-fast",
      band: "unmeasured_quota",
      quotaScopes: [],
    });
    expect(response.models[0]!.effective).toBeUndefined();
  });

  it("reports an unmatched explicit join as exhausted when the lane's account scope is exhausted, without account figures", () => {
    const benchmarks = validateBenchmarks({
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        {
          provider: "claude",
          id: "claude-opus-4-5",
          windowIds: ["model:opsu"],
          scores: { coding: 95 },
        },
      ],
    });
    const exhaustedAccount = (
      state: ProviderQuota["state"],
    ): QuotaResponse => ({
      generatedAt,
      schemaVersion: 5,
      providers: [
        {
          provider: "claude",
          label: "Claude",
          source: "oauth",
          windows: [],
          quotaSemantics: {
            status: "known",
            effectiveAvailability: [
              {
                scope: "all_models",
                status: "known",
                effectivePercentRemaining: 0,
                boundedBy: ["weekly"],
                runway: { status: "exhausted_now", usableRunwaySeconds: 0 },
              },
            ],
          },
          state,
        },
      ],
    });

    const fresh = createCapabilityModelsResponse(
      exhaustedAccount({ status: "fresh", stale: false }),
      benchmarks,
      { capability: "coding" },
    );
    expect(fresh.models[0]).toMatchObject({
      id: "claude-opus-4-5",
      band: "exhausted",
      quotaScopes: [],
    });
    expect(fresh.models[0]!.effective).toBeUndefined();

    // Stale keeps precedence over the account-exhaustion override.
    const stale = createCapabilityModelsResponse(
      exhaustedAccount({ status: "stale", stale: true }),
      benchmarks,
      { capability: "coding" },
    );
    expect(stale.models[0]).toMatchObject({ band: "stale", quotaScopes: [] });
  });

  it("matches verbatim windowIds with trailing _<digits> before normalized fallback", () => {
    const alibabaProvider: ProviderQuota = {
      provider: "minimax",
      label: "Alibaba",
      source: "api",
      windows: [],
      quotaSemantics: {
        status: "known",
        effectiveAvailability: [
          {
            scope: "all_models",
            status: "known",
            effectivePercentRemaining: 90,
            boundedBy: ["weekly"],
          },
          {
            scope: "model:qwen3_5",
            status: "known",
            effectivePercentRemaining: 42,
            boundedBy: ["model:qwen3_5"],
          },
        ],
      },
      state: { status: "fresh", stale: false },
    };

    expect(
      resolveBenchmarkAvailability(
        {
          provider: "minimax",
          id: "qwen3.5",
          windowIds: ["model:qwen3_5"],
          scores: { coding: 88 },
        },
        alibabaProvider,
      ),
    ).toMatchObject({
      scope: "model:qwen3_5",
      effectivePercentRemaining: 42,
    });
  });
});

describe("createCapabilityModelsResponse", () => {
  const benchmarks = validateBenchmarks({
    thresholds: {
      coding: { low: 60, medium: 80, high: 90 },
      planning: { low: 60, medium: 80, high: 90 },
    },
    models: [
      {
        provider: "claude",
        id: "claude-opus-4-5",
        scores: { coding: 95, planning: 96 },
        averageTaskCost: 0.4,
      },
      {
        provider: "codex",
        id: "gpt-5.3-codex",
        scores: { coding: 90 },
        averageTaskCost: 0.25,
      },
      {
        provider: "deepseek",
        id: "cursor-composer",
        label: "Cursor Composer",
        scores: { coding: 85 },
      },
      {
        provider: "zai",
        id: "glm-4.7",
        scores: { coding: 90, planning: 70 },
        averageTaskCost: 0.08,
      },
      {
        provider: "deepseek",
        id: "or-planner-only",
        scores: { planning: 92 },
      },
    ],
  });

  const quota: QuotaResponse = {
    generatedAt,
    schemaVersion: 5,
    providers: [
      providerWithScope("zai", "all_models", {
        effectivePercentRemaining: 80,
        runway: { status: "through_reset" },
        selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.6 },
      }),
      providerWithScope("claude", "model:fable", {
        effectivePercentRemaining: 25,
        runway: { status: "projected_exhaustion", usableRunwaySeconds: 1800 },
        selection: { status: "known", [SELECTION_SCALAR_KEY]: -0.5 },
      }),
      providerWithScope("codex", "model:codex_bengalfox", {
        effectivePercentRemaining: 50,
        runway: { status: "projected_exhaustion", usableRunwaySeconds: 3600 },
        selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.0 },
      }),
      providerWithScope("deepseek", "all_products", {
        effectivePercentRemaining: 90,
        runway: { status: "unknown" },
        selection: { status: "unknown" },
      }),
    ],
  };

  it("identifies benchmarked providers for a capability in canonical PROVIDER_IDS order", () => {
    expect(benchmarkedProvidersFor(benchmarks, "coding")).toEqual([
      "claude",
      "codex",
      "zai",
      "deepseek",
    ]);
    expect(benchmarkedProvidersFor(benchmarks, "planning")).toEqual([
      "claude",
      "zai",
      "deepseek",
    ]);
    expect(benchmarkedProvidersFor(benchmarks, "unknown")).toEqual([]);
  });

  it("joins catalog and non-catalog providers deterministically, enriching catalog labels", () => {
    const response = createCapabilityModelsResponse(quota, benchmarks, {
      capability: "coding",
    });

    expect(response.schemaVersion).toBe(1);
    expect(response.providers).toBeUndefined();
    expect(response.models.map((m) => `${m.provider}/${m.id}`)).toEqual([
      "claude/claude-opus-4-5",
      "codex/gpt-5.3-codex",
      "deepseek/cursor-composer",
      "zai/glm-4.7",
    ]);
    expect(response.models[0]).toMatchObject({
      provider: "claude",
      id: "claude-opus-4-5",
      label: "Claude Opus 4.5",
      capability: "coding",
      score: 95,
      averageTaskCost: 0.4,
      band: "tight",
      quotaScopes: ["model:fable"],
    });
    expect(response.models[1]).toMatchObject({
      label: "GPT-5.3-Codex",
      band: "on_pace",
      quotaScopes: ["model:codex_bengalfox"],
    });
    expect(response.models[2]).toMatchObject({
      label: "Cursor Composer",
      band: "unmeasured_quota",
      quotaScopes: ["all_products"],
    });
    expect(response.models[2]!.averageTaskCost).toBeUndefined();
    expect(response.models[3]).toMatchObject({
      label: "glm-4.7",
      band: "surplus",
      quotaScopes: ["all_models"],
    });
  });

  it("filters strictly with >= for --difficulty and --min-score and sorts by score or runway with tieGroups", () => {
    const byDifficulty = createCapabilityModelsResponse(quota, benchmarks, {
      capability: "coding",
      difficulty: "high",
      sort: "score",
    });
    expect(byDifficulty.threshold).toBe(90);
    expect(byDifficulty.models.map((m) => `${m.provider}/${m.id}`)).toEqual([
      "claude/claude-opus-4-5",
      "codex/gpt-5.3-codex",
      "zai/glm-4.7",
    ]);
    expect(byDifficulty.sort).toEqual({
      key: "score",
      tieGroups: [
        [
          { provider: "codex", id: "gpt-5.3-codex" },
          { provider: "zai", id: "glm-4.7" },
        ],
      ],
    });

    const byMinScore = createCapabilityModelsResponse(quota, benchmarks, {
      capability: "coding",
      minScore: 91,
    });
    expect(byMinScore.models.map((m) => m.id)).toEqual(["claude-opus-4-5"]);

    const byRunway = createCapabilityModelsResponse(quota, benchmarks, {
      capability: "coding",
      sort: "runway",
    });
    expect(byRunway.models.map((m) => `${m.provider}/${m.id}`)).toEqual([
      "codex/gpt-5.3-codex",
      "claude/claude-opus-4-5",
      "zai/glm-4.7",
      "deepseek/cursor-composer",
    ]);
    expect(byRunway.sort).toEqual({ key: "runway", tieGroups: [] });
  });

  it("expands multi-account lanes with accountKey, schemaVersion 2, and full providers diagnostics", () => {
    const expandedQuota: QuotaResponse = {
      generatedAt,
      schemaVersion: 6,
      providers: [
        {
          ...providerWithScope("claude", "model:fable", {
            effectivePercentRemaining: 80,
            runway: { status: "through_reset" },
            selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.8 },
          }),
          accountKey: "work",
          accountLocator: {
            kind: "config-dir",
            path: "/Users/test/.claude-work",
          },
        },
        {
          ...providerWithScope("claude", "model:fable", {
            effectivePercentRemaining: 0,
            runway: { status: "exhausted_now", usableRunwaySeconds: 0 },
            selection: { status: "known", [SELECTION_SCALAR_KEY]: -5 },
          }),
          accountKey: "personal",
          accountLocator: { kind: "config-dir", path: "/Users/test/.claude" },
        },
        {
          ...providerWithScope("zai", "all_models", {
            effectivePercentRemaining: 60,
            runway: { status: "through_reset" },
            selection: { status: "known", [SELECTION_SCALAR_KEY]: 0.0 },
          }),
          accountLocator: { kind: "config-dir", path: "/tmp/zai-default" },
        },
      ],
    };

    const response = createCapabilityModelsResponse(expandedQuota, benchmarks, {
      capability: "coding",
      full: true,
    });

    expect(response.schemaVersion).toBe(2);
    expect(response.providers).toHaveLength(3);
    expect(
      response.providers?.find((p) => p.provider === "zai")?.accountKey,
    ).toBe("default");
    expect(
      response.models.map(
        (m) => `${m.provider}/${m.accountKey}/${m.id}:${m.band}`,
      ),
    ).toEqual([
      "claude/personal/claude-opus-4-5:exhausted",
      "claude/work/claude-opus-4-5:surplus",
      "zai/default/glm-4.7:on_pace",
    ]);

    const fullToon = renderCapabilityModelsToon(response, "model-runway", true);
    expect(fullToon).toContain("config-dir:/tmp/zai-default");
  });
});

function providerWithScope(
  provider: ProviderQuota["provider"],
  scope: string,
  availability: Omit<EffectiveAvailability, "scope" | "status" | "boundedBy">,
): ProviderQuota {
  return {
    provider,
    label: provider,
    source: "api",
    windows: [],
    quotaSemantics: {
      status: "known",
      effectiveAvailability: [
        {
          scope,
          status: "known",
          boundedBy: [scope],
          ...availability,
        },
      ],
    },
    state: { status: "fresh", stale: false },
  };
}
