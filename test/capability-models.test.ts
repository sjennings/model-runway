import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseCapabilitiesMarkdown,
  resolveProviderCapabilityModels,
} from "../src/capabilities.js";
import {
  classifyQuotaBand,
  createCapabilityModelsResponse,
  resolveModelAvailability,
} from "../src/capability-models.js";
import { withQuotaSemantics } from "../src/interpretation.js";
import { getActiveProviderManifests } from "../src/providers/manifest.js";
import type { ProviderQuota, QuotaResponse } from "../src/types.js";

const FIXTURE_PATH = resolve(import.meta.dirname, "fixtures/capabilities.md");
const CATALOG = parseCapabilitiesMarkdown(
  readFileSync(FIXTURE_PATH, "utf8"),
  FIXTURE_PATH,
);
const GENERATED_AT = "2026-12-10T12:00:00.000Z";

function freshClaude(
  opts: {
    fiveHourRem?: number;
    fableRem?: number;
    extraModelWindow?: string;
  } = {},
): ProviderQuota {
  const windows: ProviderQuota["windows"] = [
    {
      id: "five_hour",
      label: "session",
      kind: "session",
      percentRemaining: opts.fiveHourRem ?? 80,
      percentUsed: 100 - (opts.fiveHourRem ?? 80),
      windowSeconds: 18_000,
      resetsAt: "2026-12-10T15:00:00.000Z",
    },
  ];
  if (opts.fableRem !== undefined) {
    windows.push({
      id: "model:fable",
      label: "Fable week",
      kind: "model",
      percentRemaining: opts.fableRem,
      percentUsed: 100 - opts.fableRem,
      windowSeconds: 7 * 86_400,
      resetsAt: "2026-12-14T12:00:00.000Z",
    });
  }
  if (opts.extraModelWindow) {
    windows.push({
      id: opts.extraModelWindow,
      label: "Extra model",
      kind: "model",
      percentRemaining: 50,
      percentUsed: 50,
      windowSeconds: 7 * 86_400,
      resetsAt: "2026-12-14T12:00:00.000Z",
    });
  }
  return withQuotaSemantics(
    {
      provider: "claude",
      label: "Claude",
      windows,
      state: { status: "fresh", stale: false },
    },
    GENERATED_AT,
  );
}

function freshAgy(geminiRem = 75): ProviderQuota {
  return withQuotaSemantics(
    {
      provider: "agy",
      label: "Antigravity",
      windows: [
        {
          id: "gemini_5h",
          label: "Gemini 5h",
          kind: "session",
          percentRemaining: geminiRem,
          percentUsed: 100 - geminiRem,
          windowSeconds: 18_000,
          resetsAt: "2026-12-10T15:00:00.000Z",
        },
      ],
      state: { status: "fresh", stale: false },
    },
    GENERATED_AT,
  );
}

function freshCodex(rem = 90): ProviderQuota {
  return withQuotaSemantics(
    {
      provider: "codex",
      label: "Codex",
      windows: [
        {
          id: "five_hour",
          label: "5h",
          kind: "session",
          percentRemaining: rem,
          percentUsed: 100 - rem,
          windowSeconds: 18_000,
          resetsAt: "2026-12-10T15:00:00.000Z",
        },
      ],
      state: { status: "fresh", stale: false },
    },
    GENERATED_AT,
  );
}

function freshMiniMax(rem = 60): ProviderQuota {
  return withQuotaSemantics(
    {
      provider: "minimax",
      label: "MiniMax",
      windows: [
        {
          id: "model:general:5h",
          label: "general 5h",
          kind: "model",
          percentRemaining: rem,
          percentUsed: 100 - rem,
          windowSeconds: 18_000,
          resetsAt: "2026-12-10T15:00:00.000Z",
        },
      ],
      state: { status: "fresh", stale: false },
    },
    GENERATED_AT,
  );
}

describe("resolveModelAvailability", () => {
  it("joins Claude fable models to model:fable when present and falls back to all_models otherwise", () => {
    const resolved = resolveProviderCapabilityModels(
      CATALOG,
      getActiveProviderManifests(),
    );
    const fable = resolved.find(
      (entry) => entry.provider === "claude" && entry.id === "claude-fable-5-2",
    )!;

    const withFableWindow = freshClaude({ fiveHourRem: 80, fableRem: 25 });
    expect(resolveModelAvailability(fable, withFableWindow)?.scope).toBe(
      "model:fable",
    );
    expect(
      resolveModelAvailability(fable, withFableWindow)
        ?.effectivePercentRemaining,
    ).toBe(25);

    const withoutFableWindow = freshClaude({ fiveHourRem: 80 });
    expect(resolveModelAvailability(fable, withoutFableWindow)?.scope).toBe(
      "all_models",
    );
  });

  it("joins Antigravity Gemini models to the gemini scope", () => {
    const resolved = resolveProviderCapabilityModels(
      CATALOG,
      getActiveProviderManifests(),
    );
    const neon = resolved.find(
      (entry) => entry.provider === "agy" && entry.id === "gemini-4-neon",
    )!;
    const lane = freshAgy(75);
    expect(resolveModelAvailability(neon, lane)?.scope).toBe("gemini");
    expect(
      resolveModelAvailability(neon, lane)?.effectivePercentRemaining,
    ).toBe(75);
  });

  it("joins every MiniMax model to the shared model:general window", () => {
    const resolved = resolveProviderCapabilityModels(
      CATALOG,
      getActiveProviderManifests(),
    );
    const minimax = resolved.filter((entry) => entry.provider === "minimax");
    expect(minimax.map((entry) => entry.id).sort()).toEqual([
      "MiniMax-M3.1-Flash",
      "MiniMax-M4",
    ]);
    const lane = freshMiniMax(60);
    for (const entry of minimax) {
      expect(resolveModelAvailability(entry, lane)).toMatchObject({
        scope: "model:general",
        effectivePercentRemaining: 60,
      });
    }

    const response = createCapabilityModelsResponse(
      { generatedAt: GENERATED_AT, schemaVersion: 5, providers: [lane] },
      CATALOG,
      { capability: "software_eng" },
    );
    expect(response.unmatchedWindowIds).toBeUndefined();
    const bands = response.models
      .filter((m) => m.provider === "minimax")
      .map((m) => m.band);
    expect(bands).toHaveLength(2);
    expect(bands).not.toContain("unmeasured_quota");
  });

  it("does not fall back to account scope when an explicit user override scope is unmatched", () => {
    const resolved = resolveProviderCapabilityModels(
      CATALOG,
      getActiveProviderManifests(),
      {
        modelOverrides: [
          {
            provider: "claude",
            slug: "anthropic/claude-opus-5-5",
            scope: "model:nonexistent",
          },
        ],
      },
    );
    const opus = resolved.find(
      (entry) => entry.provider === "claude" && entry.id === "claude-opus-5-5",
    )!;
    expect(resolveModelAvailability(opus, freshClaude())).toBeUndefined();
  });

  it("auto-matches model:<id> case-insensitively (e.g. MiniMax)", () => {
    const resolved = resolveProviderCapabilityModels(
      CATALOG,
      getActiveProviderManifests(),
    );
    const m4 = resolved.find(
      (entry) => entry.provider === "minimax" && entry.id === "MiniMax-M4",
    )!;
    const minimaxLane = withQuotaSemantics(
      {
        provider: "minimax",
        label: "MiniMax",
        windows: [
          {
            id: "model:minimax-m4:5h",
            label: "MiniMax-M4 5h",
            kind: "model",
            percentRemaining: 62,
            percentUsed: 38,
            windowSeconds: 18_000,
            resetsAt: "2026-12-10T15:00:00.000Z",
          },
        ],
        state: { status: "fresh", stale: false },
      },
      GENERATED_AT,
    );
    expect(resolveModelAvailability(m4, minimaxLane)?.scope).toBe(
      "model:minimax-m4",
    );
  });
});

describe("classifyQuotaBand", () => {
  it("classifies stale, unavailable, exhausted, unmeasured, and spendPriority bands", () => {
    expect(classifyQuotaBand({ status: "stale", stale: true }, undefined)).toBe(
      "stale",
    );
    expect(classifyQuotaBand({ status: "fresh", stale: true }, undefined)).toBe(
      "stale",
    );
    expect(
      classifyQuotaBand({ status: "auth_required", stale: false }, undefined),
    ).toBe("unavailable");
    expect(
      classifyQuotaBand(
        { status: "fresh", stale: false },
        {
          scope: "all_models",
          status: "known",
          boundedBy: ["five_hour"],
          effectivePercentRemaining: 0,
          runway: { status: "exhausted_now", usableRunwaySeconds: 0 },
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
          boundedBy: ["five_hour"],
          effectivePercentRemaining: 85,
          runway: { status: "through_reset" },
          selection: { status: "known", spendPriority: 0.6 },
        },
      ),
    ).toBe("surplus");
  });
});

describe("createCapabilityModelsResponse", () => {
  const quota: QuotaResponse = {
    generatedAt: GENERATED_AT,
    schemaVersion: 5,
    providers: [
      freshClaude({ fiveHourRem: 80, extraModelWindow: "model:unknown-model" }),
      freshCodex(90),
      freshAgy(75),
    ],
  };

  it("defaults to global capability, filters by minTier, and surfaces unmatched model windows", () => {
    const response = createCapabilityModelsResponse(quota, CATALOG, {
      minTier: "S",
    });
    expect(response.capability).toBe("global");
    expect(response.minTier).toBe("S");
    expect(response.capabilities).toMatchObject({
      taxonomy: "2026-12",
      updated: "2026-12-09",
    });
    expect(response.models.every((m) => m.tier === "S")).toBe(true);
    expect(response.models.map((m) => `${m.provider}/${m.id}`)).toEqual([
      "agy/gemini-4-neon",
      "claude/claude-fable-5-2",
      "claude/claude-opus-5-5",
      "codex/gpt-6.2-astra",
    ]);
    expect(response.unmatchedWindowIds).toEqual(["claude/model:unknown-model"]);
  });

  it("supports short capability codes and sorts by tier or score with explicit tieGroups", () => {
    const byTier = createCapabilityModelsResponse(quota, CATALOG, {
      capability: "sw",
      minTier: "A",
      sort: "tier",
    });
    expect(byTier.capability).toBe("software_eng");
    expect(byTier.sort?.key).toBe("tier");
    expect(byTier.models[0]).toMatchObject({
      provider: "claude",
      id: "claude-fable-5-2",
      tier: "S",
      score: 159,
      blendedPrice: 16,
      costTier: "xpremium",
    });
    // Both claude-opus-5-5 and gemini-4-neon are S(155) on software_eng
    expect(byTier.sort?.tieGroups).toContainEqual([
      { provider: "agy", id: "gemini-4-neon" },
      { provider: "claude", id: "claude-opus-5-5" },
    ]);
  });

  it("expands across multi-account lanes with schemaVersion 2", () => {
    const multi: QuotaResponse = {
      generatedAt: GENERATED_AT,
      schemaVersion: 6,
      providers: [
        { ...freshClaude(), accountKey: "acct-a" },
        { ...freshClaude({ fiveHourRem: 40 }), accountKey: "acct-b" },
      ],
    };
    const response = createCapabilityModelsResponse(multi, CATALOG, {
      capability: "software_eng",
      minTier: "S",
    });
    expect(response.schemaVersion).toBe(2);
    expect(
      response.models
        .filter((m) => m.id === "claude-fable-5-2")
        .map((m) => m.accountKey),
    ).toEqual(["acct-a", "acct-b"]);
  });
});

describe("launch-ID quota scopes (effortIds)", () => {
  function launchScopeLane(opts: {
    baseRem?: number;
    medRem?: number;
    highRem?: number;
  }) {
    const modelWindow = (id: string, rem: number) => ({
      id,
      label: id,
      kind: "model" as const,
      percentRemaining: rem,
      percentUsed: 100 - rem,
      windowSeconds: 7 * 86_400,
      resetsAt: "2026-12-17T12:00:00.000Z",
    });
    const windows: ProviderQuota["windows"] = [
      {
        id: "five_hour",
        label: "session",
        kind: "session",
        percentRemaining: 90,
        percentUsed: 10,
        windowSeconds: 18_000,
        resetsAt: "2026-12-10T15:00:00.000Z",
      },
      ...(opts.baseRem !== undefined
        ? [modelWindow("model:base-model", opts.baseRem)]
        : []),
      ...(opts.medRem !== undefined
        ? [modelWindow("model:launch-med", opts.medRem)]
        : []),
      ...(opts.highRem !== undefined
        ? [modelWindow("model:launch-high", opts.highRem)]
        : []),
    ];
    return withQuotaSemantics(
      {
        provider: "claude",
        label: "Claude",
        windows,
        state: { status: "fresh", stale: false },
      },
      GENERATED_AT,
    );
  }

  const entry = {
    provider: "claude" as const,
    id: "base-model",
    label: "base-model",
    slug: "anthropic/claude-eff-quota",
    model: {
      slug: "anthropic/claude-eff-quota",
      lab: "anthropic",
      model: "claude-eff-quota",
      ratings: {
        software_eng: { tier: "A" as const, score: 80, provisional: false },
      },
      effortRatings: {
        medium: {
          software_eng: { tier: "A" as const, score: 82, provisional: false },
        },
        high: {
          software_eng: { tier: "A" as const, score: 90, provisional: false },
        },
      },
    },
    effortIds: { medium: "launch-med", high: "launch-high" },
  };

  it("resolveModelAvailability prefers launch scope over base ID and account scope, after explicit joins", () => {
    const lane = launchScopeLane({ baseRem: 80, medRem: 35, highRem: 10 });
    const byLaunch = resolveModelAvailability(entry, lane, "launch-med");
    expect(byLaunch?.scope).toBe("model:launch-med");
    expect(byLaunch?.effectivePercentRemaining).toBe(35);

    const baseFallback = resolveModelAvailability(
      entry,
      launchScopeLane({ baseRem: 80 }),
      "launch-med",
    );
    expect(baseFallback?.scope).toBe("model:base-model");

    const accountFallback = resolveModelAvailability(
      entry,
      launchScopeLane({}),
      "launch-med",
    );
    expect(accountFallback?.scope).toBe("all_models");

    const explicit = {
      ...entry,
      scope: "model:launch-high",
      explicitJoin: true,
    };
    expect(resolveModelAvailability(explicit, lane, "launch-med")?.scope).toBe(
      "model:launch-high",
    );
    const missingExplicit = {
      ...entry,
      scope: "model:missing-explicit",
      explicitJoin: true,
    };
    expect(
      resolveModelAvailability(missingExplicit, lane, "launch-med"),
    ).toBeUndefined();
  });

  it("models rows join effort launch scopes and unmatchedWindowIds knows effort launch IDs", () => {
    const lane = launchScopeLane({ baseRem: 85, medRem: 40, highRem: 0 });
    const response = createCapabilityModelsResponse(
      { generatedAt: GENERATED_AT, schemaVersion: 5, providers: [lane] },
      CATALOG,
      {
        capability: "software_eng",
        resolvedModels: [entry],
      },
    );
    const medRow = response.models.find((row) => row.effort === "medium");
    const highRow = response.models.find((row) => row.effort === "high");
    expect(medRow).toMatchObject({
      id: "launch-med",
      quotaScopes: ["model:launch-med"],
    });
    expect(medRow?.effective?.effectivePercentRemaining).toBe(40);
    expect(highRow).toMatchObject({
      id: "launch-high",
      quotaScopes: ["model:launch-high"],
      band: "exhausted",
    });
    expect(response.unmatchedWindowIds).toBeUndefined();
  });
});
