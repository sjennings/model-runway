import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { parseCapabilitiesMarkdown } from "../src/capabilities.js";
import {
  loadModelRunwayConfig,
  validateSelectionConfig,
} from "../src/config.js";
import {
  blendedPrice,
  costTierForPrice,
  resolveCostTier,
} from "../src/cost-tier.js";
import {
  discoverClaude,
  discoverCodex,
  discoverGrok,
  discoverModels,
} from "../src/discovery.js";
import { parseEffort, snapEffort, targetEffortFor } from "../src/effort.js";
import { withQuotaSemantics } from "../src/interpretation.js";
import {
  activeRejections,
  clearRejections,
  findRejection,
  recordRejection,
} from "../src/rejections.js";
import {
  applyReservations,
  listReservations,
  releaseReservations,
  reservationPoints,
  reservationWindows,
  withReservations,
  type Reservation,
} from "../src/reservations.js";
import { selectModel } from "../src/select.js";
import type { ProviderQuota, QuotaResponse } from "../src/types.js";

const tempDirs: string[] = [];
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "model-runway-dispatch-test-"));
  tempDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const NOW = Date.parse("2026-08-05T12:00:00.000Z");
const generatedAt = new Date(NOW).toISOString();
const iso = (offsetSeconds: number) =>
  new Date(NOW + offsetSeconds * 1000).toISOString();

/** A Claude lane whose weekly window is `used` percent used, halfway through its week. */
function claudeLane(used: number, resetsAt = iso(3.5 * 86_400)): ProviderQuota {
  return withQuotaSemantics(
    {
      provider: "claude",
      label: "Claude",
      windows: [
        {
          id: "seven_day",
          label: "Weekly",
          kind: "weekly",
          windowSeconds: 7 * 86_400,
          percentUsed: used,
          percentRemaining: 100 - used,
          resetsAt,
        },
      ],
      state: { status: "fresh", stale: false },
    },
    generatedAt,
  );
}

function quota(...providers: ProviderQuota[]): QuotaResponse {
  return { generatedAt, schemaVersion: 5, providers };
}

function allModels(lane: ProviderQuota) {
  return lane.quotaSemantics!.effectiveAvailability.find(
    (scope) => scope.scope === "all_models",
  )!;
}

function reservation(overrides: Partial<Reservation> = {}): Reservation {
  return {
    id: "rsv_a",
    provider: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    points: 3,
    windows: [
      { id: "seven_day", baselinePercentUsed: 40, resetsAt: iso(3.5 * 86_400) },
    ],
    createdAt: iso(-60),
    expiresAt: iso(3600),
    ...overrides,
  };
}

describe("effort", () => {
  it("reads provider spellings and refuses Codex's ultra", () => {
    expect(parseEffort("Extra-High")).toBe("xhigh");
    expect(parseEffort(" max ")).toBe("max");
    expect(parseEffort("ultra")).toBeUndefined();
  });

  it("snaps to the target, else the nearest lower, else the lowest higher", () => {
    expect(snapEffort("high", ["low", "medium", "high"])).toBe("high");
    expect(snapEffort("xhigh", ["low", "medium", "high"])).toBe("high");
    expect(snapEffort("low", ["high", "medium"])).toBe("medium");
    expect(snapEffort("medium", [])).toBeNull();
  });

  it("maps tier through each policy", () => {
    expect(targetEffortFor("A", "balanced")).toBe("medium");
    expect(targetEffortFor("B", "efficient")).toBe("low");
    expect(targetEffortFor("S", "quality")).toBe("xhigh");
  });
});

describe("cost tiers", () => {
  it("blends 3:1 input to output and bands the price", () => {
    expect(blendedPrice({ inputPerM: 3, outputPerM: 15 })).toBe(6);
    expect(costTierForPrice(0.99, [1, 5, 12])).toBe("economy");
    expect(costTierForPrice(1, [1, 5, 12])).toBe("standard");
    expect(costTierForPrice(6, [1, 5, 12])).toBe("premium");
    expect(costTierForPrice(12, [1, 5, 12])).toBe("xpremium");
  });

  it("prefers an explicit cost tier but still reports the price", () => {
    expect(
      resolveCostTier(
        { costTier: "economy", pricing: { inputPerM: 15, outputPerM: 75 } },
        [1, 5, 12],
      ),
    ).toEqual({ costTier: "economy", blendedPrice: 30 });
    expect(resolveCostTier({}, [1, 5, 12])).toEqual({});
  });
});

describe("config.json dispatch fields", () => {
  it("accepts selection settings and modelOverrides in config.json", () => {
    const file = join(tempDir(), "config.json");
    writeFileSync(
      file,
      JSON.stringify({
        selection: {
          costBands: [2, 6, 15],
          effortPolicy: "quality",
          reservationTtlSeconds: 600,
          reservationBuffers: { premium: { high: 4 } },
        },
        capabilities: {
          modelOverrides: [
            {
              provider: "claude",
              slug: "anthropic/m",
              costTier: "premium",
              efforts: ["low", "extra-high"],
            },
          ],
        },
      }),
    );
    const config = loadModelRunwayConfig(file);
    expect(config.selection.costBands).toEqual([2, 6, 15]);
    expect(config.selection.effortPolicy).toBe("quality");
    expect(config.capabilities.modelOverrides?.[0]!.efforts).toEqual([
      "low",
      "xhigh",
    ]);
    expect(config.capabilities.modelOverrides?.[0]!.costTier).toBe("premium");
  });

  it.each([
    [{ costBands: [5, 1, 12] }, /costBands/],
    [{ effortPolicy: "fast" }, /effortPolicy/],
    [{ reservationBuffers: { cheap: {} } }, /not a cost tier/],
    [
      { reservationBuffers: { economy: { max: 1 } } },
      /low, medium, high, or xhigh/,
    ],
  ])("rejects an invalid selection setting %#", (selection, message) => {
    expect(() => validateSelectionConfig(selection)).toThrow(message);
  });

  it.each([
    [
      {
        capabilities: {
          modelOverrides: [
            { provider: "claude", slug: "anthropic/m", costTier: "cheap" },
          ],
        },
      },
      /costTier/,
    ],
    [
      {
        capabilities: {
          modelOverrides: [
            { provider: "claude", slug: "anthropic/m", efforts: ["ultra"] },
          ],
        },
      },
      /efforts\[0\]/,
    ],
  ])("rejects an invalid capabilities override %#", (raw, message) => {
    const file = join(tempDir(), "invalid-config.json");
    writeFileSync(file, JSON.stringify(raw));
    expect(() => loadModelRunwayConfig(file)).toThrow(message);
  });

  describe("effortIds model override", () => {
    const writeOverride = (override: Record<string, unknown>) => {
      const file = join(tempDir(), "config.json");
      writeFileSync(
        file,
        JSON.stringify({
          capabilities: {
            modelOverrides: [
              { provider: "claude", slug: "anthropic/m", ...override },
            ],
          },
        }),
      );
      return file;
    };

    it("accepts effortIds with omitted efforts or efforts: [] and validates them", () => {
      for (const efforts of [undefined, []]) {
        const config = loadModelRunwayConfig(
          writeOverride({
            effortIds: { medium: "m-launch-med", high: "m-launch-high" },
            ...(efforts !== undefined ? { efforts } : {}),
          }),
        );
        expect(config.capabilities.modelOverrides?.[0]?.effortIds).toEqual({
          medium: "m-launch-med",
          high: "m-launch-high",
        });
      }
    });

    it.each([
      [
        { effortIds: { medium: "m1" }, efforts: ["low"] },
        /efforts.*effortIds|effortIds.*efforts/,
      ],
      [{ effortIds: {} }, /effortIds/],
      [{ effortIds: { bogus: "m1" } }, /effortIds.*bogus|bogus/],
      [{ effortIds: { medium: "" } }, /effortIds/],
      [{ effortIds: { medium: "   " } }, /effortIds/],
      [{ effortIds: { medium: 7 } }, /effortIds/],
      [{ effortIds: ["medium"] }, /effortIds/],
      [{ effortIds: { low: "same-id", high: "same-id" } }, /effortIds|same-id/],
    ])("rejects invalid effortIds override %#", (override, message) => {
      try {
        loadModelRunwayConfig(writeOverride(override));
        throw new Error("expected loadModelRunwayConfig to throw");
      } catch (error) {
        expect(error).toBeInstanceOf(Error);
        expect((error as { code?: string }).code).toBe("VALIDATION_ERROR");
        expect((error as Error).message).toMatch(message);
      }
    });
  });
});

describe("findRejection", () => {
  it("finds each agent's refusal of the named model", () => {
    expect(
      findRejection("claude-opus-5-5", [
        "starting",
        "■ The 'claude-opus-5-5' model is not supported when using Codex with a ChatGPT account.",
      ]),
    ).toBe(
      "The 'claude-opus-5-5' model is not supported when using Codex with a ChatGPT account.",
    );
    expect(
      findRejection(
        "gpt-6-terra",
        "There's an issue with the selected model (gpt-6-terra). It may not exist or you may not have access to it.",
      ),
    ).toMatch(/^There's an issue with the selected model \(gpt-6-terra\)/);
  });

  it("joins a refusal wrapped across two lines", () => {
    expect(
      findRejection("claude-opus-9-9", [
        "Cannot use this model: claude-",
        "opus-9-9. Available models: auto, gpt-6",
      ]),
    ).toBe("Cannot use this model: claude-opus-9-9.");
  });

  it("ignores refusals of other models and ordinary failures", () => {
    expect(
      findRejection("gpt-6-sol", ["Model unavailable: openrouter/other"]),
    ).toBeUndefined();
    expect(
      findRejection("gpt-6-sol", ["gpt-6-sol: tests failed"]),
    ).toBeUndefined();
  });
});

describe("rejection ledger", () => {
  it("records, replaces, expires and clears refusals", () => {
    const file = join(tempDir(), "rejections.json");
    recordRejection(
      { provider: "codex", model: "a", message: "one", ttlSeconds: 60 },
      NOW,
      file,
    );
    recordRejection(
      { provider: "codex", model: "a", message: "two", ttlSeconds: 60 },
      NOW,
      file,
    );
    recordRejection(
      { provider: "claude", model: "b", message: "x", ttlSeconds: 600 },
      NOW,
      file,
    );
    expect(activeRejections(NOW, file).map((item) => item.message)).toEqual([
      "two",
      "x",
    ]);
    expect(
      activeRejections(NOW + 120_000, file).map((item) => item.model),
    ).toEqual(["b"]);
    expect(clearRejections({ provider: "claude" }, NOW, file)).toBe(1);
    expect(activeRejections(NOW, file).map((item) => item.model)).toEqual([
      "a",
    ]);
  });
});

describe("discovery", () => {
  it("reads Codex's listed models and their efforts", () => {
    const home = tempDir();
    mkdirSync(join(home, ".codex"));
    writeFileSync(
      join(home, ".codex", "models_cache.json"),
      JSON.stringify({
        models: [
          {
            slug: "gpt-6.2-sol",
            visibility: "list",
            default_reasoning_level: "low",
            supported_reasoning_levels: [
              { effort: "high" },
              { effort: "low" },
              { effort: "ultra" },
            ],
          },
          { slug: "hidden", visibility: "hide" },
        ],
      }),
    );
    const found = discoverCodex({ HOME: home });
    expect([...found!.models.keys()]).toEqual(["gpt-6.2-sol"]);
    expect(found!.models.get("gpt-6.2-sol")).toEqual({
      id: "gpt-6.2-sol",
      efforts: ["low", "high"],
      defaultEffort: "low",
    });
  });

  it("reads the newest Claude Code catalog under CLAUDE_CONFIG_DIR", () => {
    const config = tempDir();
    const dir = join(config, "cache", "model-catalog");
    mkdirSync(dir, { recursive: true });
    const catalog = (fetchedAt: number, ids: string[]) =>
      JSON.stringify({
        fetchedAt,
        catalog: {
          config: {
            models: ids.map((id) => ({
              id,
              thinking: { effort_options: [{ id: "low" }, { id: "max" }] },
            })),
          },
        },
      });
    writeFileSync(join(dir, "old-aaa-cc.json"), catalog(1, ["claude-old"]));
    writeFileSync(join(dir, "new-bbb-cc.json"), catalog(2, ["claude-new"]));
    writeFileSync(join(dir, "new-bbb-ccd.json"), catalog(3, ["ignored"]));
    const found = discoverClaude({ CLAUDE_CONFIG_DIR: config });
    expect([...found!.models.keys()]).toEqual(["claude-new"]);
    expect(found!.models.get("claude-new")!.efforts).toEqual(["low", "max"]);
  });

  it("reads grok's cache and passes no effort to multi-agent models", () => {
    const grokHome = tempDir();
    writeFileSync(
      join(grokHome, "models_cache.json"),
      JSON.stringify({
        models: {
          "grok-5": {
            info: { reasoning_efforts: [{ value: "low" }, { value: "high" }] },
          },
          "grok-5-multi-agent": {
            info: { reasoning_efforts: [{ value: "low" }] },
          },
          secret: { info: { hidden: true } },
        },
      }),
    );
    const found = discoverGrok({ GROK_HOME: grokHome });
    expect(found!.models.get("grok-5")!.efforts).toEqual(["low", "high"]);
    expect(found!.models.get("grok-5-multi-agent")!.efforts).toEqual([]);
    expect(found!.models.has("secret")).toBe(false);
  });

  it("discovers nothing for a provider whose CLI has written no cache", () => {
    const home = tempDir();
    expect(
      discoverModels(["codex", "claude", "grok", "zai"], { HOME: home }).size,
    ).toBe(0);
  });
});

describe("select with launch checks, effort and price", () => {
  const catalog = parseCapabilitiesMarkdown(
    [
      "# Model Capabilities Routing Guide (`2026-12`, updated 2026-12-09)",
      "",
      "## 3. Active Model Quick Reference",
      "",
      "- `anthropic/cheap` | $2 | eff:high | overall:S(155) | sw:S",
      "- `anthropic/dear` | $30 | eff:high | overall:S(155) | sw:S",
    ].join("\n"),
    "fixture://dispatch",
  );
  const capabilitiesConfig = {
    modelOverrides: [
      {
        provider: "claude",
        slug: "anthropic/cheap",
        efforts: ["low", "medium", "high"] as ("low" | "medium" | "high")[],
      },
    ],
  };
  const lanes = quota(claudeLane(40));

  it("draws on blended price when no task cost is configured", () => {
    const response = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "S",
      effortPolicy: "quality",
      capabilitiesConfig,
      seed: 1,
    });
    // Both share the all_models scope: the cheaper one represents it.
    expect(response.selected?.id).toBe("cheap");
    expect(response.selected?.costTier).toBe("standard");
    expect(response.selected?.blendedPrice).toBe(2);
    // quality asks xhigh for S-tier work; the model tops out at high.
    expect(response.query.targetEffort).toBe("xhigh");
    expect(response.selected?.effort).toBe("high");
  });

  it("excludes a rejected model and one its CLI does not offer", () => {
    const response = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "A",
      capabilitiesConfig,
      full: true,
      rejections: [
        {
          provider: "claude",
          model: "cheap",
          message: "no",
          at: generatedAt,
          expiresAt: iso(60),
        },
      ],
      discovery: new Map([
        [
          "claude",
          {
            provider: "claude",
            source: "x",
            models: new Map([["cheap", { id: "cheap", efforts: [] }]]),
          },
        ],
      ]),
    });
    expect(response.selected).toBeNull();
    expect(response.excluded).toEqual([
      { provider: "claude", id: "cheap", cause: "rejected" },
      { provider: "claude", id: "dear", cause: "not_offered" },
    ]);
  });

  it("uses discovered efforts when no override lists efforts", () => {
    const response = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "A",
      capabilitiesConfig,
      seed: 3,
      rejections: [
        {
          provider: "claude",
          model: "cheap",
          message: "no",
          at: generatedAt,
          expiresAt: iso(60),
        },
      ],
      discovery: new Map([
        [
          "claude",
          {
            provider: "claude",
            source: "x",
            models: new Map([
              ["cheap", { id: "cheap", efforts: [] }],
              ["dear", { id: "dear", efforts: [] }],
            ]),
          },
        ],
      ]),
    });
    expect(response.selected?.id).toBe("dear");
    // Listed with no effort options: launch without an effort.
    expect(response.selected?.effort).toBeNull();
  });
});

describe("reservations", () => {
  it("sizes a hold by cost tier and effort, xpremium when unpriced", () => {
    expect(reservationPoints("economy", "low")).toBe(0.5);
    expect(reservationPoints("premium", "max")).toBe(3);
    expect(reservationPoints(undefined, "high")).toBe(3);
    expect(reservationPoints("standard", null)).toBe(1.5);
  });

  it("adds an uncovered hold to the window and recomputes the scope", () => {
    const lane = claudeLane(40);
    const { quota: adjusted, held } = applyReservations(
      quota(lane),
      [reservation()],
      NOW,
    );
    expect(held).toEqual([
      {
        provider: "claude",
        windowId: "seven_day",
        heldPercentPoints: 3,
        reservationIds: ["rsv_a"],
      },
    ]);
    const before = allModels(lane);
    const after = allModels(adjusted.providers[0]!);
    expect(after.effectivePercentRemaining).toBe(57);
    expect(after.selection!.spendPriority!).toBeLessThan(
      before.selection!.spendPriority!,
    );
  });

  it("lets reported growth cover holds, oldest first", () => {
    const older = reservation({ id: "rsv_old", createdAt: iso(-120) });
    const newer = reservation({ id: "rsv_new", createdAt: iso(-60) });
    // 4 points of growth since both baselines: the older hold is covered,
    // the newer one only by 1 of its 3 points.
    const { held } = applyReservations(
      quota(claudeLane(44)),
      [older, newer],
      NOW,
    );
    expect(held).toEqual([
      {
        provider: "claude",
        windowId: "seven_day",
        heldPercentPoints: 2,
        reservationIds: ["rsv_new"],
      },
    ]);
  });

  it("rebases to zero after the window resets and ignores expired holds", () => {
    const rolled = claudeLane(1, iso(7 * 86_400));
    expect(
      applyReservations(quota(rolled), [reservation()], NOW).held[0]!
        .heldPercentPoints,
    ).toBe(2);
    expect(
      applyReservations(
        quota(claudeLane(40)),
        [reservation({ expiresAt: iso(-1) })],
        NOW,
      ).held,
    ).toEqual([]);
  });

  it("records under the lock, replaces a dispatch, prunes covered holds, and releases", () => {
    const file = join(tempDir(), "reservations.json");
    const lane = claudeLane(40);
    const take = (dispatchId: string, at = NOW) =>
      withReservations(
        quota(lane),
        () => ({
          result: null,
          reserve: {
            provider: "claude",
            model: "m",
            effort: "medium",
            points: 2,
            windows: reservationWindows(lane, ["seven_day"]),
            dispatchId,
          },
        }),
        at,
        file,
      ).reservation!;
    const first = take("t1");
    take("t1");
    take("t2");
    expect(listReservations(NOW, file).map((item) => item.dispatchId)).toEqual([
      "t1",
      "t2",
    ]);
    expect(first.windows).toEqual([
      { id: "seven_day", baselinePercentUsed: 40, resetsAt: iso(3.5 * 86_400) },
    ]);

    // Usage grew by 4: both 2-point holds are covered and pruned on the next pass.
    withReservations(
      quota(claudeLane(44)),
      () => ({ result: null }),
      NOW,
      file,
    );
    expect(listReservations(NOW, file)).toEqual([]);

    take("t3");
    expect(releaseReservations({ dispatchId: "t3" }, NOW, file)).toHaveLength(
      1,
    );
    expect(listReservations(NOW, file)).toEqual([]);
  });
});
