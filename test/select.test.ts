import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseCapabilitiesMarkdown,
  resolveProviderCapabilityModels,
} from "../src/capabilities.js";
import { DEFAULT_SELECTION_CONFIG } from "../src/config.js";
import type { Effort } from "../src/effort.js";
import { withQuotaSemantics } from "../src/interpretation.js";
import { findUnmatchedOverlayEntries } from "../src/overlays.js";
import { getActiveProviderManifests } from "../src/providers/manifest.js";
import { selectModel } from "../src/select.js";
import type {
  CapabilitiesCatalog,
  CapabilityTier,
  ProviderId,
  ProviderQuota,
  QuotaResponse,
  SelectionConfig,
} from "../src/types.js";

const FIXTURE_PATH = resolve(import.meta.dirname, "fixtures/capabilities.md");
const FIXTURE_CATALOG = parseCapabilitiesMarkdown(
  readFileSync(FIXTURE_PATH, "utf8"),
  FIXTURE_PATH,
);

const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const GENERATED_AT = new Date(NOW).toISOString();
const iso = (offsetSeconds: number) =>
  new Date(NOW + offsetSeconds * 1000).toISOString();

function laneWithRemaining(
  provider: ProviderId,
  percentRemaining: number,
  options: {
    accountKey?: string;
    windowId?: string;
    windowSeconds?: number;
    resetsInSeconds?: number;
    stale?: boolean;
    status?: ProviderQuota["state"]["status"];
    extraWindows?: ProviderQuota["windows"];
  } = {},
): ProviderQuota {
  const windowSeconds = options.windowSeconds ?? 18_000;
  const resetsInSeconds = options.resetsInSeconds ?? 9_000;
  const id =
    options.windowId ?? (provider === "agy" ? "gemini_5h" : "five_hour");
  const status = options.status ?? (options.stale ? "stale" : "fresh");
  const stale = options.stale ?? status === "stale";
  const windows: ProviderQuota["windows"] =
    status === "fresh" || status === "stale"
      ? [
          {
            id,
            label: "session",
            kind: "session",
            percentRemaining,
            percentUsed: 100 - percentRemaining,
            windowSeconds,
            resetsAt: iso(resetsInSeconds),
          },
          ...(options.extraWindows ?? []),
        ]
      : [];
  return withQuotaSemantics(
    {
      provider,
      ...(options.accountKey ? { accountKey: options.accountKey } : {}),
      label: provider,
      windows,
      state: { status, stale },
    },
    GENERATED_AT,
  );
}

function quota(...providers: ProviderQuota[]): QuotaResponse {
  return {
    generatedAt: GENERATED_AT,
    schemaVersion: providers.some((p) => p.accountKey) ? 6 : 5,
    providers,
  };
}

function miniCatalog(lines: string[]): CapabilitiesCatalog {
  return parseCapabilitiesMarkdown(
    [
      "# Model Capabilities Routing Guide (`2026-12`, updated 2026-12-09)",
      "",
      "## 3. Active Model Quick Reference",
      "",
      ...lines,
    ].join("\n"),
    "fixture://mini",
  );
}

describe("selectModel 5-stage pipeline with capabilities.md", () => {
  it("Stage 1 & 2: gates on minTier and reports below_tier in excluded", () => {
    const response = selectModel(
      quota(laneWithRemaining("claude", 85), laneWithRemaining("zai", 85)),
      FIXTURE_CATALOG,
      {
        capability: "software_eng",
        minTier: "S",
        full: true,
        seed: 1,
      },
    );
    // On Claude all_models, claude-sonnet-5-5 ($4), claude-opus-5-5 ($8),
    // claude-fable-5-2 ($16) are S-tier; sonnet wins shared-scope cost dedup.
    expect(response.selected).toMatchObject({
      provider: "claude",
      id: "claude-sonnet-5-5",
      tier: "S",
      blendedPrice: 4,
    });
    expect(response.excluded).toContainEqual({
      provider: "claude",
      id: "claude-haiku-5-5",
      cause: "below_tier",
    });
    expect(response.excluded).toContainEqual({
      provider: "zai",
      id: "glm-5.4",
      cause: "below_tier",
    });
  });

  it("Stage 2: respects completion risk (exhausted, below_runway, below_reserve, stale, unavailable)", () => {
    const catalog = miniCatalog([
      "- `anthropic/claude-a` | $4 | eff:high | overall:S(155) | sw:S",
      "- `openai/gpt-b` | $4 | eff:high | overall:S(155) | sw:S",
      "- `xai/grok-c` | $4 | eff:high | overall:S(155) | sw:S",
      "- `moonshotai/kimi-d` | $4 | eff:high | overall:S(155) | sw:S",
      "- `zhipuai/glm-e` | $4 | eff:high | overall:S(155) | sw:S",
    ]);
    const q = quota(
      laneWithRemaining("claude", 0), // exhausted
      laneWithRemaining("codex", 3, {
        // 3% remaining with 2% time remaining => through_reset (plenty of runway),
        // so `below_reserve` (< 5%) is the active cause.
        windowSeconds: 18_000,
        resetsInSeconds: 360,
      }),
      laneWithRemaining("grok", 10, {
        windowId: "credits",
        // projected exhaustion in ~500s < default 900s
        windowSeconds: 18_000,
        resetsInSeconds: 13_500, // 25% elapsed, 90% used => runway = 4500 * 10/90 = 500s
      }),
      laneWithRemaining("kimi", 90, { stale: true }), // stale
      laneWithRemaining("zai", 0, { status: "auth_required" }), // auth_required
    );

    const closed = selectModel(q, catalog, {
      capability: "sw",
      minTier: "S",
    });
    expect(closed.selected).toBeNull();
    expect(closed.reason).toBe("no_eligible_model");
    expect(closed.excluded).toEqual([
      { provider: "claude", id: "claude-a", cause: "exhausted" },
      { provider: "codex", id: "gpt-b", cause: "below_reserve" },
      { provider: "grok", id: "grok-c", cause: "below_runway" },
      { provider: "kimi", id: "kimi-d", cause: "stale" },
      { provider: "zai", id: "glm-e", cause: "auth_required" },
    ]);

    const withStale = selectModel(q, catalog, {
      capability: "sw",
      minTier: "S",
      allowStale: true,
      seed: 1,
    });
    expect(withStale.selected?.id).toBe("kimi-d");
    expect(withStale.reason).toBe("stale_quota");
    expect(withStale.band).toBe("stale");
  });

  it("Stage 2: --allow-downgrade picks the highest healthy tier + score below minTier and places others in fallbacks", () => {
    const q = quota(
      laneWithRemaining("zai", 85), // glm-5.4 is sw:A (146), glm-5.3-flash is sw:B (140)
      laneWithRemaining("kimi", 85), // kimi-k3.1-pro is sw:A (149)
    );
    const closed = selectModel(q, FIXTURE_CATALOG, {
      capability: "software_eng",
      minTier: "S",
    });
    expect(closed.selected).toBeNull();

    const downgraded = selectModel(q, FIXTURE_CATALOG, {
      capability: "software_eng",
      minTier: "S",
      allowDowngrade: true,
      seed: 1,
    });
    expect(downgraded.downgraded).toBe(true);
    // kimi-k3.1-pro has sw:A with Section 1 score 149 > glm-5.4 (sw:A, overall 146)
    expect(downgraded.selected).toMatchObject({
      provider: "kimi",
      id: "kimi-k3.1-pro",
      tier: "A",
      score: 149,
    });
    expect(downgraded.fallbacks.map((m) => m.id)).toContain("glm-5.4");
  });

  it("reports the retained representative for each shared scope during downgrade", () => {
    const catalog = miniCatalog([
      "- `anthropic/claude-a` | $4 | overall:A(155) | sw:A",
      "- `anthropic/claude-b` | $8 | overall:A(155) | sw:A",
      "- `anthropic/claude-c` | $2 | overall:A(149) | sw:A",
      "- `anthropic/claude-d` | $1 | overall:B(140) | sw:B",
      "- `google/gemini-a` | $2 | overall:B(140) | sw:B",
      "- `google/gemini-b` | $6 | overall:A(151) | sw:A",
      "- `openai/gpt-a` | $4 | overall:B(145) | sw:B",
    ]);
    const result = selectModel(
      quota(
        laneWithRemaining("claude", 85, { accountKey: "work" }),
        laneWithRemaining("agy", 85, { accountKey: "work" }),
        laneWithRemaining("codex", 85, { accountKey: "work" }),
      ),
      catalog,
      {
        capability: "software_eng",
        minTier: "S",
        allowDowngrade: true,
        full: true,
        seed: 1,
      },
    );

    expect(result.downgraded).toBe(true);
    expect(result.selected?.id).toBe("claude-a");
    expect(result.pool.map((model) => model.id)).toEqual(["claude-a"]);
    expect(result.fallbacks.map((model) => model.id)).toEqual([
      "gemini-b",
      "gpt-a",
    ]);
    expect(result.excluded).toEqual([
      {
        provider: "agy",
        accountKey: "work",
        id: "gemini-a",
        cause: "shared_scope",
        reason: "Quota scope represented by gemini-b",
      },
      ...["claude-b", "claude-c", "claude-d"].map((id) => ({
        provider: "claude",
        accountKey: "work",
        id,
        cause: "shared_scope",
        reason: "Quota scope represented by claude-a",
      })),
    ]);
  });

  it("Stage 3: deduplicates models sharing a quota scope by lowest blendedPrice, then tier/score", () => {
    // Claude has claude-sonnet-5-5 ($4, S), claude-opus-5-5 ($8, S), claude-fable-5-2 ($16, S)
    // all on all_models when no model-specific windows are reported.
    const response = selectModel(
      quota(laneWithRemaining("claude", 85)),
      FIXTURE_CATALOG,
      {
        capability: "software_eng",
        minTier: "S",
        seed: 1,
      },
    );
    expect(response.selected?.id).toBe("claude-sonnet-5-5");
    expect(response.pool).toHaveLength(1);
    expect(response.fallbacks).toHaveLength(0);
  });

  it("Stage 4 & 5: bands by runway/spendPriority, applies border pull-in, and draws across cost-tolerant peers", () => {
    const catalog = miniCatalog([
      "- `anthropic/claude-a` | $4 | eff:high | overall:S(155) | sw:S",
      "- `openai/gpt-b` | $4.50 | eff:high | overall:S(155) | sw:S",
      "- `google/gemini-c` | $16 | eff:high | overall:S(155) | sw:S",
    ]);
    // All three are surplus (85% remaining with 50% time remaining => high spendPriority).
    // Cheapest is $4; with 20% relative tolerance ceiling is $4.80 -> claude-a and gpt-b pool; gemini-c ($16) is fallback.
    const q = quota(
      laneWithRemaining("claude", 85),
      laneWithRemaining("codex", 85),
      laneWithRemaining("agy", 85),
    );
    const selection: SelectionConfig = {
      ...DEFAULT_SELECTION_CONFIG,
      costRelativeTolerance: 0.2,
    };
    const draw0 = selectModel(q, catalog, {
      capability: "software_eng",
      minTier: "S",
      selection,
      random: () => 0.1,
    });
    const draw1 = selectModel(q, catalog, {
      capability: "software_eng",
      minTier: "S",
      selection,
      random: () => 0.9,
    });
    expect(draw0.reason).toBe("through_reset_surplus");
    expect(draw0.pool.map((m) => m.id)).toEqual(["claude-a", "gpt-b"]);
    expect(draw0.selected?.id).toBe("claude-a");
    expect(draw1.selected?.id).toBe("gpt-b");
    expect(draw0.fallbacks.map((m) => m.id)).toEqual(["gpt-b", "gemini-c"]);
  });

  it("applies capabilities.md per-axis effort recommendations under default balanced policy, and lets --effort / --effort-policy override", () => {
    // In fixture: openai/gpt-6.2-astra has `eff:max (rec def=medium,arch=high,term=high)`
    const q = quota(laneWithRemaining("codex", 85));

    const arch = selectModel(q, FIXTURE_CATALOG, {
      capability: "architecture",
      minTier: "S",
      seed: 1,
    });
    expect(arch.selected?.id).toBe("gpt-6.2-astra");
    expect(arch.selected?.effort).toBe("high");

    const sw = selectModel(q, FIXTURE_CATALOG, {
      capability: "software_eng",
      minTier: "S",
      // Exclude gpt-6.2-sol so gpt-6.2-astra is picked
      rejections: [
        {
          provider: "codex",
          model: "gpt-6.2-sol",
          message: "nope",
          at: GENERATED_AT,
          expiresAt: iso(3600),
        },
      ],
      seed: 1,
    });
    expect(sw.selected?.id).toBe("gpt-6.2-astra");
    // Falls back to rec def=medium from capabilities.md
    expect(sw.selected?.effort).toBe("medium");

    // Explicit --effort overrides capabilities.md recommendation
    const explicit = selectModel(q, FIXTURE_CATALOG, {
      capability: "architecture",
      minTier: "S",
      effort: "max",
      discovery: new Map([
        [
          "codex",
          {
            provider: "codex",
            source: "test",
            models: new Map([
              [
                "gpt-6.2-astra",
                {
                  id: "gpt-6.2-astra",
                  efforts: ["low", "medium", "high", "xhigh"],
                },
              ],
            ]),
          },
        ],
      ]),
      seed: 1,
    });
    expect(explicit.query.targetEffort).toBe("max");
    // Snaps max -> xhigh
    expect(explicit.selected?.effort).toBe("xhigh");
  });

  it("compares mixed task and blended costs by blendedPrice so a cheap blended-only model beats a pricier task-cost model", () => {
    const catalog = miniCatalog([
      "- `anthropic/claude-cheap` | $1 | eff:high | overall:S(155) | sw:S",
      "- `openai/gpt-pricey` | $10 | eff:high | overall:S(155) | sw:S",
    ]);
    const q = quota(
      laneWithRemaining("claude", 85),
      laneWithRemaining("codex", 85),
    );
    const result = selectModel(q, catalog, {
      capability: "software_eng",
      minTier: "S",
      seed: 1,
      capabilitiesConfig: {
        modelOverrides: [
          {
            provider: "codex",
            slug: "openai/gpt-pricey",
            averageTaskCost: 0.5,
          },
        ],
      },
    });

    expect(result.pool.map((model) => model.id)).toEqual(["claude-cheap"]);
    expect(result.selected?.id).toBe("claude-cheap");
    expect(result.fallbacks.map((model) => model.id)).toEqual(["gpt-pricey"]);
  });

  it("uses averageTaskCost for the whole set when every candidate has one, even if blendedPrice disagrees", () => {
    const catalog = miniCatalog([
      "- `anthropic/claude-a` | $1 | eff:high | overall:S(155) | sw:S",
      "- `openai/gpt-b` | $50 | eff:high | overall:S(155) | sw:S",
    ]);
    const result = selectModel(
      quota(laneWithRemaining("claude", 85), laneWithRemaining("codex", 85)),
      catalog,
      {
        capability: "software_eng",
        minTier: "S",
        seed: 1,
        capabilitiesConfig: {
          modelOverrides: [
            {
              provider: "claude",
              slug: "anthropic/claude-a",
              averageTaskCost: 5,
            },
            { provider: "codex", slug: "openai/gpt-b", averageTaskCost: 1 },
          ],
        },
      },
    );

    expect(result.pool.map((model) => model.id)).toEqual(["gpt-b"]);
    expect(result.selected?.id).toBe("gpt-b");
    expect(result.fallbacks.map((model) => model.id)).toEqual(["claude-a"]);
  });

  it("orders candidates lacking the chosen measure after those that have it and keeps them as fallbacks", () => {
    const catalog = miniCatalog([
      "- `anthropic/claude-a` | $1 | eff:high | overall:S(155) | sw:S",
      "- `openai/gpt-b` | $10 | eff:high | overall:S(155) | sw:S",
      "- `zhipuai/glm-c` | - | eff:high | overall:S(155) | sw:S",
    ]);
    // Pool chooses blendedPrice ($1 cheapest, $10 outside tolerance); glm-c has
    // no blendedPrice. Fallback list is {gpt-b ($10), glm-c (no price)}, which
    // also chooses blendedPrice, so glm-c ranks after gpt-b but stays a fallback.
    const result = selectModel(
      quota(
        laneWithRemaining("claude", 85),
        laneWithRemaining("codex", 85),
        laneWithRemaining("zai", 85),
      ),
      catalog,
      {
        capability: "software_eng",
        minTier: "S",
        seed: 1,
        capabilitiesConfig: {
          modelOverrides: [
            {
              provider: "zai",
              slug: "zhipuai/glm-c",
              averageTaskCost: 0.05,
            },
          ],
        },
      },
    );

    expect(result.pool.map((model) => model.id)).toEqual(["claude-a"]);
    expect(result.selected?.id).toBe("claude-a");
    expect(result.fallbacks.map((model) => model.id)).toEqual([
      "gpt-b",
      "glm-c",
    ]);
  });

  it("falls back to averageTaskCost when no candidate has blendedPrice, even if only some have task cost", () => {
    const catalog = miniCatalog([
      "- `anthropic/claude-a` | - | eff:high | overall:S(155) | sw:S",
      "- `openai/gpt-b` | - | eff:high | overall:S(155) | sw:S",
      "- `zhipuai/glm-c` | - | eff:high | overall:S(155) | sw:S",
    ]);
    const result = selectModel(
      quota(
        laneWithRemaining("claude", 85),
        laneWithRemaining("codex", 85),
        laneWithRemaining("zai", 85),
      ),
      catalog,
      {
        capability: "software_eng",
        minTier: "S",
        seed: 1,
        capabilitiesConfig: {
          modelOverrides: [
            {
              provider: "claude",
              slug: "anthropic/claude-a",
              averageTaskCost: 2,
            },
            { provider: "codex", slug: "openai/gpt-b", averageTaskCost: 1 },
          ],
        },
      },
    );

    expect(result.pool.map((model) => model.id)).toEqual(["gpt-b"]);
    expect(result.selected?.id).toBe("gpt-b");
    expect(result.fallbacks.map((model) => model.id)).toEqual([
      "claude-a",
      "glm-c",
    ]);
  });

  it("keeps every candidate in the draw pool when no candidate has any cost measure", () => {
    const catalog = miniCatalog([
      "- `anthropic/claude-a` | - | eff:high | overall:S(155) | sw:S",
      "- `openai/gpt-b` | - | eff:high | overall:S(155) | sw:S",
      "- `zhipuai/glm-c` | - | eff:high | overall:S(155) | sw:S",
    ]);
    const result = selectModel(
      quota(
        laneWithRemaining("claude", 85),
        laneWithRemaining("codex", 85),
        laneWithRemaining("zai", 85),
      ),
      catalog,
      {
        capability: "software_eng",
        minTier: "S",
        seed: 1,
      },
    );

    expect(result.pool.map((model) => model.id)).toEqual([
      "claude-a",
      "gpt-b",
      "glm-c",
    ]);
    expect(result.fallbacks).toHaveLength(2);
    expect(
      [
        result.selected!.id,
        ...result.fallbacks.map((model) => model.id),
      ].sort(),
    ).toEqual(["claude-a", "glm-c", "gpt-b"]);
  });

  it("chooses the cost measure separately for each shared quota scope", () => {
    const catalog = miniCatalog([
      "- `anthropic/claude-a` | $1 | eff:high | overall:S(155) | sw:S",
      "- `anthropic/claude-b` | $50 | eff:high | overall:S(155) | sw:S",
      "- `openai/gpt-a` | $5 | eff:high | overall:S(155) | sw:S",
      "- `openai/gpt-b` | $1 | eff:high | overall:S(155) | sw:S",
    ]);
    const result = selectModel(
      quota(laneWithRemaining("claude", 85), laneWithRemaining("codex", 85)),
      catalog,
      {
        capability: "software_eng",
        minTier: "S",
        seed: 1,
        full: true,
        capabilitiesConfig: {
          modelOverrides: [
            {
              provider: "claude",
              slug: "anthropic/claude-a",
              averageTaskCost: 5,
            },
            {
              provider: "claude",
              slug: "anthropic/claude-b",
              averageTaskCost: 1,
            },
            { provider: "codex", slug: "openai/gpt-a", averageTaskCost: 1 },
          ],
        },
      },
    );

    // Claude scope has task costs on both models -> claude-b (task $1, blended
    // $50) represents it. Codex scope mixes task and blended -> gpt-b (blended
    // $1, no task cost) represents it over gpt-a ($5 blended, task $1).
    // Winning pool is {claude-b, gpt-b} -> blendedPrice -> gpt-b alone.
    expect(result.selected?.id).toBe("gpt-b");
    expect(result.pool.map((model) => model.id)).toEqual(["gpt-b"]);
    expect(result.fallbacks.map((model) => model.id)).toEqual(["claude-b"]);
    expect(result.excluded).toEqual([
      {
        provider: "claude",
        id: "claude-a",
        cause: "shared_scope",
        reason: "Quota scope represented by claude-b",
      },
      {
        provider: "codex",
        id: "gpt-a",
        cause: "shared_scope",
        reason: "Quota scope represented by gpt-b",
      },
    ]);
  });

  it("chooses the cost measure of a fallback list independently of the draw pool measure", () => {
    const catalog = miniCatalog([
      "- `anthropic/claude-a` | $1 | eff:high | overall:S(155) | sw:S",
      "- `openai/gpt-b` | $50 | eff:high | overall:S(155) | sw:S",
      "- `zhipuai/glm-c` | - | eff:high | overall:S(155) | sw:S",
    ]);
    // Pool chooses blendedPrice ($1 only). The remaining fallback list has
    // task costs on both models ($0.2 and $0.05), so it orders by task cost
    // even though glm-c has no blendedPrice.
    const result = selectModel(
      quota(
        laneWithRemaining("claude", 85),
        laneWithRemaining("codex", 85),
        laneWithRemaining("zai", 85),
      ),
      catalog,
      {
        capability: "software_eng",
        minTier: "S",
        seed: 1,
        capabilitiesConfig: {
          modelOverrides: [
            {
              provider: "codex",
              slug: "openai/gpt-b",
              averageTaskCost: 0.2,
            },
            {
              provider: "zai",
              slug: "zhipuai/glm-c",
              averageTaskCost: 0.05,
            },
          ],
        },
      },
    );

    expect(result.pool.map((model) => model.id)).toEqual(["claude-a"]);
    expect(result.selected?.id).toBe("claude-a");
    expect(result.fallbacks.map((model) => model.id)).toEqual([
      "glm-c",
      "gpt-b",
    ]);
  });

  it("uses one cost measure per scope and per fallback list during downgrade", () => {
    const catalog = miniCatalog([
      "- `openai/gpt-top` | $4 | eff:high | overall:A(160) | sw:A",
      "- `anthropic/claude-a` | $5 | eff:high | overall:A(150) | sw:A",
      "- `anthropic/claude-b` | $2 | eff:high | overall:A(150) | sw:A",
      "- `google/gemini-a` | $8 | eff:high | overall:A(150) | sw:A",
      "- `zhipuai/glm-c` | - | eff:high | overall:A(150) | sw:A",
    ]);
    const result = selectModel(
      quota(
        laneWithRemaining("codex", 85),
        laneWithRemaining("claude", 85),
        laneWithRemaining("agy", 85),
        laneWithRemaining("zai", 85),
      ),
      catalog,
      {
        capability: "software_eng",
        minTier: "S",
        allowDowngrade: true,
        seed: 1,
        capabilitiesConfig: {
          modelOverrides: [
            {
              provider: "claude",
              slug: "anthropic/claude-a",
              averageTaskCost: 1,
            },
            { provider: "zai", slug: "zhipuai/glm-c", averageTaskCost: 0.1 },
          ],
        },
      },
    );

    expect(result.downgraded).toBe(true);
    expect(result.selected?.id).toBe("gpt-top");
    // Claude shared scope under downgrade picks claude-b ($2 blended) over
    // claude-a ($5 blended, task $1). Downgraded fallbacks then choose
    // blendedPrice, so priced peers precede glm-c (no blended price, cheap task).
    expect(result.fallbacks.map((model) => model.id)).toEqual([
      "claude-b",
      "gemini-a",
      "glm-c",
    ]);
  });

  it("returns identical results for every input order of a mixed-cost set", () => {
    const catalog = miniCatalog([
      "- `anthropic/claude-a` | $1 | eff:high | overall:S(155) | sw:S",
      "- `anthropic/claude-b` | $6 | eff:high | overall:S(155) | sw:S",
      "- `openai/gpt-b` | $1.05 | eff:high | overall:S(155) | sw:S",
      "- `zhipuai/glm-c` | - | eff:high | overall:A(150) | sw:A",
    ]);
    const capabilitiesConfig = {
      modelOverrides: [
        {
          provider: "claude" as const,
          slug: "anthropic/claude-b",
          averageTaskCost: 0.5,
        },
        {
          provider: "zai" as const,
          slug: "zhipuai/glm-c",
          averageTaskCost: 0.1,
        },
      ],
    };
    const resolvedModels = resolveProviderCapabilityModels(
      catalog,
      getActiveProviderManifests(),
      capabilitiesConfig,
    );
    const lanes = [
      laneWithRemaining("claude", 85),
      laneWithRemaining("codex", 85),
      laneWithRemaining("zai", 85),
    ];

    const permutations = <T>(items: readonly T[]): T[][] => {
      if (items.length <= 1) return [items.slice()];
      return items.flatMap((item, index) =>
        permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(
          (rest) => [item, ...rest],
        ),
      );
    };

    for (const allowDowngrade of [false, true]) {
      const baseline = selectModel(quota(...lanes), catalog, {
        capability: "software_eng",
        minTier: "S",
        allowDowngrade,
        seed: 7,
        full: true,
        capabilitiesConfig,
      });
      const expected = {
        selected: baseline.selected?.id,
        pool: baseline.pool.map((model) => model.id),
        fallbacks: baseline.fallbacks.map((model) => model.id),
        excluded: baseline.excluded,
        reason: baseline.reason,
        band: baseline.band,
      };

      for (const permutedModels of permutations(resolvedModels)) {
        for (const permutedLanes of permutations(lanes)) {
          const result = selectModel(quota(...permutedLanes), catalog, {
            capability: "software_eng",
            minTier: "S",
            allowDowngrade,
            seed: 7,
            full: true,
            capabilitiesConfig,
            resolvedModels: permutedModels,
          });
          expect({
            selected: result.selected?.id,
            pool: result.pool.map((model) => model.id),
            fallbacks: result.fallbacks.map((model) => model.id),
            excluded: result.excluded,
            reason: result.reason,
            band: result.band,
          }).toEqual(expected);
        }
      }
    }
  });

  it("returns identical pool, deduplicated representatives and fallbacks across input orders when scopes mix measures", () => {
    const catalog = miniCatalog([
      "- `anthropic/claude-a` | $1 | eff:high | overall:S(155) | sw:S",
      "- `anthropic/claude-b` | $6 | eff:high | overall:S(155) | sw:S",
      "- `openai/gpt-b` | $1.10 | eff:high | overall:S(155) | sw:S",
      "- `zhipuai/glm-c` | - | eff:high | overall:S(155) | sw:S",
    ]);
    const capabilitiesConfig = {
      modelOverrides: [
        {
          provider: "claude" as const,
          slug: "anthropic/claude-b",
          averageTaskCost: 0.4,
        },
        {
          provider: "zai" as const,
          slug: "zhipuai/glm-c",
          averageTaskCost: 0.05,
        },
      ],
    };
    const resolvedModels = resolveProviderCapabilityModels(
      catalog,
      getActiveProviderManifests(),
      capabilitiesConfig,
    );
    const lanes = [
      laneWithRemaining("claude", 85),
      laneWithRemaining("codex", 85),
      laneWithRemaining("zai", 85),
    ];
    const permutations = <T>(items: readonly T[]): T[][] => {
      if (items.length <= 1) return [items.slice()];
      return items.flatMap((item, index) =>
        permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(
          (rest) => [item, ...rest],
        ),
      );
    };

    const first = selectModel(quota(...lanes), catalog, {
      capability: "software_eng",
      minTier: "S",
      seed: 3,
      full: true,
      resolvedModels,
    });
    const snapshot = (response: ReturnType<typeof selectModel>) => ({
      selected: response.selected?.id,
      pool: response.pool.map((model) => model.id),
      fallbacks: response.fallbacks.map((model) => model.id),
      excluded: response.excluded,
    });

    for (const permutedModels of permutations(resolvedModels)) {
      for (const permutedLanes of permutations(lanes)) {
        const result = selectModel(quota(...permutedLanes), catalog, {
          capability: "software_eng",
          minTier: "S",
          seed: 3,
          full: true,
          resolvedModels: permutedModels,
        });
        expect(snapshot(result)).toEqual(snapshot(first));
      }
    }
  });

  it("orders every permutation of a mixed pair consistently in shared-scope dedup and fallbacks", () => {
    // X and Z have task costs, Y only has a blended price. Choosing task cost
    // when both sides have one and blended price otherwise would be
    // non-transitive on {X, Y, Z}: X < Z by task cost, Y < X and Z < Y by
    // blended price.
    const catalog = miniCatalog([
      "- `anthropic/claude-x` | $100 | eff:high | overall:S(155) | sw:S",
      "- `anthropic/claude-y` | $50 | eff:high | overall:S(155) | sw:S",
      "- `anthropic/claude-z` | $10 | eff:high | overall:S(155) | sw:S",
    ]);
    const capabilitiesConfig = {
      modelOverrides: [
        {
          provider: "claude" as const,
          slug: "anthropic/claude-x",
          averageTaskCost: 1,
        },
        {
          provider: "claude" as const,
          slug: "anthropic/claude-z",
          averageTaskCost: 2,
        },
      ],
    };
    const resolvedModels = resolveProviderCapabilityModels(
      catalog,
      getActiveProviderManifests(),
      capabilitiesConfig,
    );
    const permutations = <T>(items: readonly T[]): T[][] => {
      if (items.length <= 1) return [items.slice()];
      return items.flatMap((item, index) =>
        permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(
          (rest) => [item, ...rest],
        ),
      );
    };

    // Shared scope on one claude lane: claude-z (blended $10) wins every order.
    for (const permutedModels of permutations(resolvedModels)) {
      const result = selectModel(
        quota(laneWithRemaining("claude", 85)),
        catalog,
        {
          capability: "software_eng",
          minTier: "S",
          seed: 1,
          full: true,
          resolvedModels: permutedModels,
        },
      );
      expect(result.selected?.id).toBe("claude-z");
      expect(result.excluded?.map((entry) => entry.id)).toEqual([
        "claude-x",
        "claude-y",
      ]);
    }

    // Same three candidates in the fallback list after a $1 draw-pool winner.
    const fallbackCatalog = miniCatalog([
      "- `openai/gpt-pool` | $1 | eff:high | overall:S(155) | sw:S",
      "- `anthropic/claude-x` | $100 | eff:high | overall:S(155) | sw:S",
      "- `zhipuai/glm-y` | $50 | eff:high | overall:S(155) | sw:S",
      "- `google/gemini-z` | $10 | eff:high | overall:S(155) | sw:S",
    ]);
    const fallbackConfig = {
      modelOverrides: [
        {
          provider: "claude" as const,
          slug: "anthropic/claude-x",
          averageTaskCost: 1,
        },
        {
          provider: "agy" as const,
          slug: "google/gemini-z",
          averageTaskCost: 2,
        },
      ],
    };
    const fallbackModels = resolveProviderCapabilityModels(
      fallbackCatalog,
      getActiveProviderManifests(),
      fallbackConfig,
    );
    const lanes = [
      laneWithRemaining("codex", 85),
      laneWithRemaining("claude", 85),
      laneWithRemaining("zai", 85),
      laneWithRemaining("agy", 85),
    ];
    for (const permutedModels of permutations(fallbackModels)) {
      for (const permutedLanes of permutations(lanes)) {
        const result = selectModel(quota(...permutedLanes), fallbackCatalog, {
          capability: "software_eng",
          minTier: "S",
          seed: 1,
          resolvedModels: permutedModels,
        });
        expect(result.pool.map((model) => model.id)).toEqual(["gpt-pool"]);
        expect(result.fallbacks.map((model) => model.id)).toEqual([
          "gemini-z",
          "glm-y",
          "claude-x",
        ]);
      }
    }
  });

  it("reports unprobed providers' sub-tier models as below_tier in excluded", () => {
    const response = selectModel(quota(), FIXTURE_CATALOG, {
      capability: "software_eng",
      minTier: "S",
      unprobedScope: ["zai"],
    });
    expect(response.selected).toBeNull();
    expect(response.excluded).toEqual([
      { provider: "zai", id: "glm-5.3-flash", cause: "below_tier" },
      { provider: "zai", id: "glm-5.4", cause: "below_tier" },
    ]);
  });
});

type EffortSpec = {
  tier: CapabilityTier;
  score?: number;
  taskCost?: number;
};

describe("selectModel per-effort overlay selection (REQ-11..REQ-16)", () => {
  const ZERO_TOLERANCE: SelectionConfig = {
    ...DEFAULT_SELECTION_CONFIG,
    costRelativeTolerance: 0,
    costAbsoluteTolerance: 0,
  };

  const effortCatalog = (
    lines: string[],
    measurements: Record<string, Partial<Record<Effort, EffortSpec>>>,
    extra?: Record<string, { recommended?: Effort; noPublishedSw?: boolean }>,
  ): CapabilitiesCatalog => {
    const catalog = miniCatalog(lines);
    for (const model of catalog.models) {
      const modelExtra = extra?.[model.slug];
      if (modelExtra?.recommended !== undefined) {
        model.recommendedDefaultEffort = modelExtra.recommended;
      }
      if (modelExtra?.noPublishedSw) {
        delete model.ratings.software_eng;
      }
      const forSlug = measurements[model.slug];
      if (!forSlug) continue;
      const effortRatings: NonNullable<
        CapabilitiesCatalog["models"][number]["effortRatings"]
      > = {};
      const effortAxisTaskCosts: NonNullable<
        CapabilitiesCatalog["models"][number]["effortAxisTaskCosts"]
      > = {};
      for (const [effortKey, spec] of Object.entries(forSlug)) {
        if (!spec) continue;
        const effort = effortKey as Effort;
        effortRatings[effort] = {
          software_eng: {
            tier: spec.tier,
            provisional: false,
            ...(spec.score !== undefined ? { score: spec.score } : {}),
          },
        };
        if (spec.taskCost !== undefined) {
          effortAxisTaskCosts[effort] = { software_eng: spec.taskCost };
        }
      }
      model.effortRatings = effortRatings;
      model.effortAxisTaskCosts = effortAxisTaskCosts;
    }
    return catalog;
  };

  it("REQ-11: compares supported measured efforts as candidates (tier A picks cheaper medium, tier S picks high)", () => {
    const catalog = effortCatalog(
      ["- `anthropic/claude-m` | $4 | eff:high | overall:S(150) | sw:A"],
      {
        "anthropic/claude-m": {
          medium: { tier: "A", score: 84, taskCost: 0.4 },
          high: { tier: "S", score: 93, taskCost: 1.5 },
        },
      },
    );
    const capabilitiesConfig = {
      modelOverrides: [
        {
          provider: "claude" as const,
          slug: "anthropic/claude-m",
          efforts: ["medium", "high"] as Effort[],
        },
      ],
    };
    const lanes = quota(laneWithRemaining("claude", 85));

    const tierA = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "A",
      seed: 1,
      selection: ZERO_TOLERANCE,
      capabilitiesConfig,
    });
    expect(tierA.selected).toMatchObject({
      slug: "anthropic/claude-m",
      effort: "medium",
      tier: "A",
      score: 84,
      averageTaskCost: 0.4,
    });

    const tierS = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "S",
      seed: 1,
      full: true,
      selection: ZERO_TOLERANCE,
      capabilitiesConfig,
    });
    expect(tierS.selected).toMatchObject({
      slug: "anthropic/claude-m",
      effort: "high",
      tier: "S",
      score: 93,
      averageTaskCost: 1.5,
    });
    // Below-tier measured medium is excluded and distinguishable by effort.
    expect(tierS.excluded).toContainEqual(
      expect.objectContaining({
        provider: "claude",
        cause: "below_tier",
        effort: "medium",
      }),
    );
  });

  it("REQ-11 / Ruling 1: considers every measured effort supported when supported efforts are unknown and offers overlay-only slugs", () => {
    const catalog = effortCatalog(
      ["- `anthropic/claude-overlay-only` | - | eff:high | overall:S(150)"],
      {
        "anthropic/claude-overlay-only": {
          medium: { tier: "A", score: 80, taskCost: 0.2 },
          xhigh: { tier: "S", score: 95, taskCost: 2 },
        },
      },
      { "anthropic/claude-overlay-only": { noPublishedSw: true } },
    );
    // Strip blendedPrice for an overlay-only style entry and give no efforts.
    delete catalog.models[0]!.blendedPrice;

    const response = selectModel(
      quota(laneWithRemaining("claude", 85)),
      catalog,
      {
        capability: "software_eng",
        minTier: "A",
        seed: 1,
        selection: ZERO_TOLERANCE,
      },
    );
    // xhigh is the only S candidate (medium is A, below minTier? no minTier A
    // admits both; task costs 0.2 vs 2 differ by more than 20% with zero tol).
    expect(response.selected).toMatchObject({
      effort: "medium",
      averageTaskCost: 0.2,
    });

    const sResponse = selectModel(
      quota(laneWithRemaining("claude", 85)),
      catalog,
      {
        capability: "software_eng",
        minTier: "S",
        seed: 1,
        selection: ZERO_TOLERANCE,
      },
    );
    expect(sResponse.selected).toMatchObject({
      effort: "xhigh",
      score: 95,
      averageTaskCost: 2,
    });
    expect(sResponse.selected?.overallScore).toBe(150);
  });

  it("REQ-11 / Ruling 2: keeps published candidate unless its launch effort was measured", () => {
    const catalog = effortCatalog(
      ["- `anthropic/claude-pub` | $4 | eff:high | overall:A(140) | sw:A"],
      {
        "anthropic/claude-pub": {
          medium: { tier: "B", score: 70, taskCost: 0.1 },
        },
      },
      { "anthropic/claude-pub": { recommended: "high" } },
    );
    // Recommended launch effort `high` was NOT measured -> published kept.
    const kept = selectModel(quota(laneWithRemaining("claude", 85)), catalog, {
      capability: "software_eng",
      minTier: "A",
      seed: 1,
      full: true,
      selection: ZERO_TOLERANCE,
      capabilitiesConfig: {
        modelOverrides: [
          {
            provider: "claude",
            slug: "anthropic/claude-pub",
            efforts: ["medium", "high"],
          },
        ],
      },
    });
    expect(kept.selected?.tier).toBe("A");
    expect(kept.selected?.effort).toBe("high");
    // Published row has no measured-only obligation, measured medium is below_tier.
    expect(kept.excluded).toContainEqual(
      expect.objectContaining({ cause: "below_tier", effort: "medium" }),
    );

    // Launch effort `medium` WAS measured -> measured medium replaces published.
    const replacedCatalog = effortCatalog(
      ["- `anthropic/claude-pub` | $4 | eff:high | overall:A(140) | sw:A"],
      {
        "anthropic/claude-pub": {
          medium: { tier: "A", score: 79, taskCost: 0.3 },
        },
      },
    );
    replacedCatalog.models[0]!.ratings.software_eng!.score = 99;
    const replaced = selectModel(
      quota(laneWithRemaining("claude", 85)),
      replacedCatalog,
      {
        capability: "software_eng",
        minTier: "A",
        seed: 1,
        full: true,
        selection: ZERO_TOLERANCE,
        capabilitiesConfig: {
          modelOverrides: [
            {
              provider: "claude",
              slug: "anthropic/claude-pub",
              efforts: ["medium", "high"],
            },
          ],
        },
      },
    );
    // Only one candidate survives for the model: measured medium (score 79, cost 0.3),
    // NOT published score 99.
    expect(replaced.selected).toMatchObject({
      effort: "medium",
      score: 79,
      averageTaskCost: 0.3,
    });
    expect(replaced.pool).toHaveLength(1);
    expect(replaced.fallbacks).toEqual([]);
    expect(replaced.excluded).toEqual([]);

    // Supported efforts unknown (no config/discovery): published launch effort is
    // the query's targetEffort (medium for tier A balanced) -> measured medium
    // replaces published.
    const unknownSupported = selectModel(
      quota(laneWithRemaining("claude", 85)),
      replacedCatalog,
      {
        capability: "software_eng",
        minTier: "A",
        seed: 1,
        selection: ZERO_TOLERANCE,
      },
    );
    expect(unknownSupported.query.targetEffort).toBe("medium");
    expect(unknownSupported.selected).toMatchObject({
      effort: "medium",
      score: 79,
    });
  });

  it("Ruling 1: configured efforts beat discovered efforts, discovered stand in when configured absent, empty list disables measured", () => {
    const catalog = effortCatalog(
      ["- `anthropic/claude-eff` | $4 | eff:high | overall:S(150) | sw:A"],
      {
        "anthropic/claude-eff": {
          medium: { tier: "A", score: 80, taskCost: 0.2 },
          high: { tier: "S", score: 95, taskCost: 0.1 },
        },
      },
    );
    const discoveryFor = (efforts: Effort[]) =>
      new Map([
        [
          "claude" as const,
          {
            provider: "claude" as const,
            source: "synthetic",
            models: new Map([["claude-eff", { id: "claude-eff", efforts }]]),
          },
        ],
      ]);

    // Configured list ["medium"] wins over discovered ["medium", "high"].
    const configured = selectModel(
      quota(laneWithRemaining("claude", 85)),
      catalog,
      {
        capability: "software_eng",
        minTier: "A",
        seed: 1,
        selection: ZERO_TOLERANCE,
        capabilitiesConfig: {
          modelOverrides: [
            {
              provider: "claude",
              slug: "anthropic/claude-eff",
              efforts: ["medium"],
            },
          ],
        },
        discovery: discoveryFor(["medium", "high"]),
      },
    );
    expect(configured.selected).toMatchObject({
      effort: "medium",
      averageTaskCost: 0.2,
    });

    // Discovered list ["high"] used when configured list absent: medium is not supported.
    const resolved = resolveProviderCapabilityModels(
      catalog,
      getActiveProviderManifests(),
    ).map((entry) => {
      const copy = { ...entry };
      delete copy.efforts;
      return copy;
    });
    const discovered = selectModel(
      quota(laneWithRemaining("claude", 85)),
      catalog,
      {
        capability: "software_eng",
        minTier: "A",
        seed: 1,
        selection: ZERO_TOLERANCE,
        resolvedModels: resolved,
        discovery: discoveryFor(["high"]),
      },
    );
    expect(discovered.selected).toMatchObject({
      effort: "high",
      averageTaskCost: 0.1,
    });

    // Empty configured list: no measured effort usable -> published rating used.
    const emptyConfigured = selectModel(
      quota(laneWithRemaining("claude", 85)),
      catalog,
      {
        capability: "software_eng",
        minTier: "A",
        seed: 1,
        selection: ZERO_TOLERANCE,
        capabilitiesConfig: {
          modelOverrides: [
            {
              provider: "claude",
              slug: "anthropic/claude-eff",
              efforts: [],
            },
          ],
        },
      },
    );
    expect(emptyConfigured.selected?.tier).toBe("A");
    expect(emptyConfigured.selected?.averageTaskCost).toBeUndefined();
  });

  it("Ruling 4 & REQ-13: not_measured when measurements exist on axis but none usable and no published, in every mode", () => {
    const catalog = effortCatalog(
      ["- `anthropic/claude-np` | $4 | eff:high | overall:S(150)"],
      {
        "anthropic/claude-np": {
          medium: { tier: "S", score: 92, taskCost: 0.5 },
        },
      },
      { "anthropic/claude-np": { noPublishedSw: true } },
    );
    const lanes = quota(laneWithRemaining("claude", 85));
    const effortsOnlyHigh = {
      modelOverrides: [
        {
          provider: "claude" as const,
          slug: "anthropic/claude-np",
          efforts: ["high"] as Effort[],
        },
      ],
    };

    const defaultMode = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "A",
      seed: 1,
      capabilitiesConfig: effortsOnlyHigh,
    });
    expect(defaultMode.selected).toBeNull();
    expect(defaultMode.reason).toBe("no_eligible_model");
    expect(defaultMode.excluded).toContainEqual({
      provider: "claude",
      id: "claude-np",
      cause: "not_measured",
    });

    const policyMode = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "A",
      effortPolicy: "balanced", // target medium, supported only high -> not_measured
      seed: 1,
      capabilitiesConfig: effortsOnlyHigh,
    });
    expect(policyMode.excluded).toContainEqual({
      provider: "claude",
      id: "claude-np",
      cause: "not_measured",
    });

    // REQ-13: medium measured (and supported), --effort high, no published -> not_measured
    // even though supported efforts include both medium and high.
    const explicitHigh = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "A",
      effort: "high",
      seed: 1,
      capabilitiesConfig: {
        modelOverrides: [
          {
            provider: "claude",
            slug: "anthropic/claude-np",
            efforts: ["medium", "high"],
          },
        ],
      },
    });
    expect(explicitHigh.selected).toBeNull();
    expect(explicitHigh.excluded).toContainEqual({
      provider: "claude",
      id: "claude-np",
      cause: "not_measured",
    });
  });

  it("REQ-13: --effort uses rating measured at launch effort (snapped) or else published", () => {
    const catalog = effortCatalog(
      ["- `anthropic/claude-e` | $6 | eff:high | overall:A(140) | sw:A"],
      {
        "anthropic/claude-e": {
          low: { tier: "A", score: 71, taskCost: 0.1 },
          medium: { tier: "A", score: 82, taskCost: 0.6 },
        },
      },
    );
    catalog.models[0]!.ratings.software_eng!.score = 86;
    const lanes = quota(laneWithRemaining("claude", 85));
    const capabilitiesConfig = {
      modelOverrides: [
        {
          provider: "claude" as const,
          slug: "anthropic/claude-e",
          efforts: ["low", "medium"] as Effort[],
        },
      ],
    };

    // --effort high snaps to medium on supported [low, medium] -> measured medium.
    const snapped = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "A",
      effort: "high",
      seed: 1,
      selection: ZERO_TOLERANCE,
      capabilitiesConfig,
    });
    expect(snapped.selected).toMatchObject({
      effort: "medium",
      score: 82,
      averageTaskCost: 0.6,
    });

    // --effort low -> measured low (even though medium has higher score).
    const low = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "A",
      effort: "low",
      seed: 1,
      selection: ZERO_TOLERANCE,
      capabilitiesConfig,
    });
    expect(low.selected).toMatchObject({
      effort: "low",
      score: 71,
      averageTaskCost: 0.1,
    });

    // --effort max with supported efforts unknown (no override/discovery) launches at
    // max; max was not measured -> published rating used.
    const published = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "A",
      effort: "max",
      seed: 1,
      selection: ZERO_TOLERANCE,
    });
    expect(published.selected).toMatchObject({
      tier: "A",
      score: 86,
    });
    expect(published.selected?.averageTaskCost).toBeUndefined();
  });

  it("REQ-14: effort policy flag or config uses launch-effort measurement, else published, else nearest measured to target", () => {
    const catalog = effortCatalog(
      ["- `anthropic/claude-pol` | $6 | eff:high | overall:S(150) | sw:S"],
      {
        "anthropic/claude-pol": {
          low: { tier: "B", score: 60, taskCost: 0.1 },
          high: { tier: "S", score: 90, taskCost: 5 },
          xhigh: { tier: "S", score: 95, taskCost: 9 },
        },
      },
    );
    catalog.models[0]!.ratings.software_eng!.score = 88;
    const lanes = quota(laneWithRemaining("claude", 85));

    // Policy balanced, minTier A -> target medium (not measured), published exists
    // -> published used (NOT nearest measured high/low).
    const flagPublished = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "A",
      effortPolicy: "balanced",
      seed: 1,
      selection: ZERO_TOLERANCE,
    });
    expect(flagPublished.selected).toMatchObject({
      tier: "S",
      score: 88,
    });
    expect(flagPublished.selected?.averageTaskCost).toBeUndefined();

    // Config effortPolicy quality, minTier S -> target xhigh (measured) -> measured xhigh.
    const configPolicy = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "S",
      seed: 1,
      selection: { ...ZERO_TOLERANCE, effortPolicy: "quality" },
    });
    expect(configPolicy.selected).toMatchObject({
      effort: "xhigh",
      score: 95,
      averageTaskCost: 9,
    });
    expect(configPolicy.query.targetEffort).toBe("xhigh");

    // Policy target xhigh not measured when xhigh removed -> snaps to supported
    // measured? REQ-13 uses launch effort: supported [medium, high] target xhigh
    // from quality/S snaps to high (measured high) -> measured high.
    const snapMeasuredCatalog = effortCatalog(
      ["- `anthropic/claude-pol` | $6 | eff:high | overall:S(150) | sw:S"],
      {
        "anthropic/claude-pol": {
          low: { tier: "B", score: 60, taskCost: 0.1 },
          high: { tier: "S", score: 90, taskCost: 5 },
        },
      },
      { "anthropic/claude-pol": { noPublishedSw: true } },
    );
    // Remove published rating -> no published on axis: nearest supported measured
    // to target xhigh (measured [low, high]) by snapEffort -> high (lower neighbor).
    const nearestLower = selectModel(lanes, snapMeasuredCatalog, {
      capability: "software_eng",
      minTier: "S",
      effortPolicy: "quality",
      seed: 1,
      selection: ZERO_TOLERANCE,
    });
    expect(nearestLower.selected).toMatchObject({
      effort: "high",
      score: 90,
      averageTaskCost: 5,
    });

    // Target lower than all measured -> lowest higher one (existing snapping rule).
    const lowTargetCatalog = effortCatalog(
      ["- `anthropic/claude-pol` | $6 | eff:high | overall:S(150)"],
      {
        "anthropic/claude-pol": {
          medium: { tier: "A", score: 80, taskCost: 0.5 },
          high: { tier: "S", score: 90, taskCost: 5 },
        },
      },
      { "anthropic/claude-pol": { noPublishedSw: true } },
    );
    const nearestHigher = selectModel(lanes, lowTargetCatalog, {
      capability: "software_eng",
      minTier: "C",
      effortPolicy: "efficient", // C -> low target; measured [medium, high] -> medium
      seed: 1,
      selection: ZERO_TOLERANCE,
    });
    expect(nearestHigher.selected).toMatchObject({
      effort: "medium",
      averageTaskCost: 0.5,
    });

    // Policy turns off REQ-11 cross-effort comparison: with cheap low measured and
    // quality policy xhigh measured, policy picks xhigh not cheapest low.
    const offComparison = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "S",
      effortPolicy: "quality",
      seed: 1,
      selection: ZERO_TOLERANCE,
    });
    expect(offComparison.selected?.effort).toBe("xhigh");
  });

  it("REQ-12: keeps cheapest effort meeting tier in scope, else stronger rating when costs equal or unknown", () => {
    const catalog = effortCatalog(
      ["- `anthropic/claude-c` | $4 | eff:high | overall:A(140) | sw:A"],
      {
        "anthropic/claude-c": {
          medium: { tier: "A", score: 90, taskCost: 2 },
          high: { tier: "A", score: 82, taskCost: 2 },
        },
      },
    );
    // Equal task costs -> stronger rating wins (medium score 90 over high 82).
    const equalCost = selectModel(
      quota(laneWithRemaining("claude", 85)),
      catalog,
      {
        capability: "software_eng",
        minTier: "A",
        seed: 1,
        selection: ZERO_TOLERANCE,
        capabilitiesConfig: {
          modelOverrides: [
            {
              provider: "claude",
              slug: "anthropic/claude-c",
              efforts: ["medium", "high"],
            },
          ],
        },
      },
    );
    expect(equalCost.selected).toMatchObject({ effort: "medium", score: 90 });

    // Unknown costs (no task cost on either, no blendedPrice on model) -> stronger rating.
    const noCostCatalog = effortCatalog(
      ["- `anthropic/claude-c` | - | eff:high | overall:A(140) | sw:A"],
      {
        "anthropic/claude-c": {
          medium: { tier: "A", score: 91 },
          high: { tier: "A", score: 85 },
        },
      },
    );
    const unknownCost = selectModel(
      quota(laneWithRemaining("claude", 85)),
      noCostCatalog,
      {
        capability: "software_eng",
        minTier: "A",
        seed: 1,
        selection: ZERO_TOLERANCE,
        capabilitiesConfig: {
          modelOverrides: [
            {
              provider: "claude",
              slug: "anthropic/claude-c",
              efforts: ["medium", "high"],
            },
          ],
        },
      },
    );
    expect(unknownCost.selected).toMatchObject({ effort: "medium", score: 91 });
    expect(unknownCost.selected?.averageTaskCost).toBeUndefined();

    // Equal cost and equal score -> effort tie-break is deterministic across input orders.
    const tieCatalog = effortCatalog(
      ["- `anthropic/claude-c` | $4 | eff:high | overall:A(140) | sw:A"],
      {
        "anthropic/claude-c": {
          high: { tier: "A", score: 85, taskCost: 1 },
          medium: { tier: "A", score: 85, taskCost: 1 },
        },
      },
    );
    const tieWinners = new Set<string | null | undefined>();
    for (const seed of [1, 2, 3, 4]) {
      const tied = selectModel(
        quota(laneWithRemaining("claude", 85)),
        tieCatalog,
        {
          capability: "software_eng",
          minTier: "A",
          seed,
          selection: ZERO_TOLERANCE,
          capabilitiesConfig: {
            modelOverrides: [
              {
                provider: "claude",
                slug: "anthropic/claude-c",
                efforts: ["high", "medium"],
              },
            ],
          },
        },
      );
      tieWinners.add(`${tied.selected?.id}:${String(tied.selected?.effort)}`);
    }
    expect(tieWinners).toEqual(new Set(["claude-c:medium"]));
  });

  it("Ruling 5: reduces each model's efforts on that model's cost measure BEFORE comparing different models in scope", () => {
    // M has task costs on both efforts (medium $1 vs high $10) and blendedPrice $4;
    // N has NO task cost and blendedPrice $5. Without per-model reduction first,
    // scope cost key switches to blendedPrice, tying M's efforts at $4 and picking
    // dearer high on tier S.
    const build = (nPrice: number) =>
      effortCatalog(
        [
          `- \`anthropic/claude-eff-model\` | $4 | eff:high | overall:A(140) | sw:A`,
          `- \`anthropic/claude-plain\` | $${nPrice} | eff:high | overall:S(150) | sw:S`,
        ],
        {
          "anthropic/claude-eff-model": {
            medium: { tier: "A", score: 85, taskCost: 1 },
            high: { tier: "S", score: 95, taskCost: 10 },
          },
        },
      );
    const capabilitiesConfig = {
      modelOverrides: [
        {
          provider: "claude" as const,
          slug: "anthropic/claude-eff-model",
          efforts: ["medium", "high"] as Effort[],
        },
      ],
    };

    const cheapPlain = build(5);
    const first = selectModel(
      quota(laneWithRemaining("claude", 85)),
      cheapPlain,
      {
        capability: "software_eng",
        minTier: "A",
        seed: 1,
        full: true,
        selection: ZERO_TOLERANCE,
        capabilitiesConfig,
      },
    );
    expect(first.selected).toMatchObject({
      slug: "anthropic/claude-eff-model",
      id: "claude-eff-model",
      effort: "medium",
      averageTaskCost: 1,
    });
    expect(first.pool).toHaveLength(1);
    expect(first.fallbacks).toEqual([]);
    // Both dearer high effort and other model excluded via shared_scope.
    const sharedRows = (first.excluded ?? []).filter(
      (row) => row.cause === "shared_scope",
    );
    expect(sharedRows.map((row) => [row.id, row.effort])).toEqual([
      ["claude-eff-model", "high"],
      ["claude-plain", undefined],
    ]);
    for (const row of sharedRows.filter((r) => r.id === "claude-eff-model")) {
      expect(row.reason).toBe(
        "Quota scope represented by claude-eff-model at effort medium",
      );
    }

    // Cross-model comparison then uses slice-1 measure on reduced models: when N
    // has blendedPrice $3 (< M's $4), N wins scope over M's medium representative.
    const cheaperPlain = build(3);
    const second = selectModel(
      quota(laneWithRemaining("claude", 85)),
      cheaperPlain,
      {
        capability: "software_eng",
        minTier: "A",
        seed: 1,
        selection: ZERO_TOLERANCE,
        capabilitiesConfig,
      },
    );
    expect(second.selected?.id).toBe("claude-plain");
  });

  it("Ruling 6: downgrade reduces a model's efforts strongest capability first, then cost", () => {
    const catalog = effortCatalog(
      [
        "- `anthropic/claude-down` | $4 | eff:high | overall:B(120)",
        "- `openai/gpt-up` | $4 | eff:high | overall:A(140) | sw:A",
      ],
      {
        "anthropic/claude-down": {
          low: { tier: "C", score: 60, taskCost: 0.2 },
          medium: { tier: "B", score: 75, taskCost: 4 },
        },
        "openai/gpt-up": {
          high: { tier: "A", score: 90, taskCost: 1 },
        },
      },
      { "anthropic/claude-down": { noPublishedSw: true } },
    );
    const response = selectModel(
      quota(laneWithRemaining("claude", 85), laneWithRemaining("codex", 85)),
      catalog,
      {
        capability: "software_eng",
        minTier: "S",
        allowDowngrade: true,
        seed: 1,
        selection: ZERO_TOLERANCE,
        capabilitiesConfig: {
          modelOverrides: [
            {
              provider: "claude",
              slug: "anthropic/claude-down",
              efforts: ["low", "medium"],
            },
            {
              provider: "codex",
              slug: "openai/gpt-up",
              efforts: ["high"],
            },
          ],
        },
      },
    );
    expect(response.downgraded).toBe(true);
    expect(response.selected).toMatchObject({
      provider: "codex",
      effort: "high",
      tier: "A",
    });
    // Downgraded fallback representative from claude scope is stronger medium (B),
    // never cheaper weaker low (C).
    const downFallbacks = response.fallbacks.filter(
      (m) => m.provider === "claude",
    );
    expect(downFallbacks.map((m) => m.effort)).toEqual(["medium"]);
  });

  it("Ruling 7: efforts of one unjoined model with effortIds share one quota scope", () => {
    const catalog = effortCatalog(
      ["- `anthropic/claude-unj` | $4 | eff:high | overall:A(140) | sw:A"],
      {
        "anthropic/claude-unj": {
          medium: { tier: "A", score: 82, taskCost: 0.3 },
          high: { tier: "A", score: 90, taskCost: 3 },
        },
      },
    );
    const lane = laneWithRemaining("claude", 85);
    // Remove quotaSemantics so neither candidate joins an effective scope.
    delete (lane as { quotaSemantics?: unknown }).quotaSemantics;

    const response = selectModel(quota(lane), catalog, {
      capability: "software_eng",
      minTier: "A",
      seed: 1,
      full: true,
      selection: ZERO_TOLERANCE,
      capabilitiesConfig: {
        modelOverrides: [
          {
            provider: "claude",
            slug: "anthropic/claude-unj",
            effortIds: { medium: "m-launch-med", high: "m-launch-high" },
          },
        ],
      },
    });
    expect(response.selected).toMatchObject({
      id: "m-launch-med",
      effort: "medium",
    });
    // Only one candidate from this model across pool + fallbacks (selected is in pool).
    const modelRows = [...response.pool, ...response.fallbacks];
    expect(modelRows).toHaveLength(1);
    expect(response.excluded).toContainEqual(
      expect.objectContaining({
        id: "m-launch-high",
        cause: "shared_scope",
        effort: "high",
      }),
    );
  });

  it("Ruling 8 & REQ-16: effortIds launches measured and published candidates under mapped IDs and supported efforts are keys", () => {
    const catalog = effortCatalog(
      ["- `anthropic/claude-mapped` | $4 | eff:high | overall:S(150) | sw:A"],
      {
        "anthropic/claude-mapped": {
          medium: { tier: "A", score: 80, taskCost: 0.5 },
          high: { tier: "S", score: 94, taskCost: 2 },
          max: { tier: "S", score: 99, taskCost: 0.01 }, // not in effortIds keys
        },
      },
    );
    const capabilitiesConfig = {
      modelOverrides: [
        {
          provider: "claude" as const,
          slug: "anthropic/claude-mapped",
          effortIds: {
            low: "map-low",
            medium: "map-med",
            high: "map-high",
          },
        },
      ],
    };
    const lanes = quota(laneWithRemaining("claude", 85));

    const sResult = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "S",
      seed: 1,
      selection: ZERO_TOLERANCE,
      capabilitiesConfig,
    });
    // max is not a key of effortIds -> unsupported -> not offered. high measured
    // is the only S measured effort.
    expect(sResult.selected).toMatchObject({
      id: "map-high",
      effort: "high",
      score: 94,
    });

    const aResult = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "A",
      seed: 1,
      selection: ZERO_TOLERANCE,
      capabilitiesConfig,
    });
    expect(aResult.selected).toMatchObject({
      id: "map-med",
      effort: "medium",
      averageTaskCost: 0.5,
    });

    // Published candidate snaps to one of effortIds keys and launches under that ID:
    // published S, measured at low only; --effort low -> measured low under map-low;
    // --effort medium (measured? use model without medium measurement below).
    const publishedCatalog = effortCatalog(
      ["- `anthropic/claude-mapped` | $4 | eff:high | overall:S(150) | sw:S"],
      {
        "anthropic/claude-mapped": {
          minimal: { tier: "C", score: 30, taskCost: 0.01 },
        },
      },
    );
    const pubSnapped = selectModel(lanes, publishedCatalog, {
      capability: "software_eng",
      minTier: "S",
      effort: "medium", // snaps to low on effortIds keys [low, high]? medium not in {low, high}
      seed: 1,
      selection: ZERO_TOLERANCE,
      capabilitiesConfig: {
        modelOverrides: [
          {
            provider: "claude",
            slug: "anthropic/claude-mapped",
            effortIds: { low: "map-low", high: "map-high" },
          },
        ],
      },
    });
    // target medium snaps on [low, high] to lower neighbor `low`; measured at low?
    // Here measured is `minimal` (not `low`), so launch effort `low` is unmeasured
    // -> published used under effortIds.low = map-low.
    expect(pubSnapped.selected).toMatchObject({
      id: "map-low",
      effort: "low",
      tier: "S",
    });
    expect(pubSnapped.selected?.tier).toBe("S");
    expect(pubSnapped.selected?.averageTaskCost).toBeUndefined();
  });

  it("REQ-16: rejection, discovery and Orca checks run against per-effort launch IDs", () => {
    const catalog = effortCatalog(
      ["- `anthropic/claude-ids` | $4 | eff:high | overall:S(150) | sw:A"],
      {
        "anthropic/claude-ids": {
          medium: { tier: "S", score: 86, taskCost: 0.3 },
          high: { tier: "S", score: 95, taskCost: 2 },
        },
      },
    );
    const capabilitiesConfig = {
      modelOverrides: [
        {
          provider: "claude" as const,
          slug: "anthropic/claude-ids",
          effortIds: { medium: "ids-med", high: "ids-high" },
        },
      ],
    };
    const lanes = quota(laneWithRemaining("claude", 85));

    // Reject ids-high -> medium (ids-med) still selected; high excluded under ids-high.
    const rejected = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "S",
      seed: 1,
      full: true,
      selection: ZERO_TOLERANCE,
      capabilitiesConfig,
      rejections: [
        {
          provider: "claude",
          model: "ids-high",
          message: "synthetic refusal",
          at: GENERATED_AT,
          expiresAt: iso(3600),
        },
      ],
    });
    expect(rejected.selected).toMatchObject({
      id: "ids-med",
      effort: "medium",
    });
    expect(rejected.excluded).toContainEqual(
      expect.objectContaining({
        id: "ids-high",
        cause: "rejected",
        effort: "high",
      }),
    );

    // Discovery lists ids-med only (not base id claude-ids, not ids-high) -> high not_offered.
    const discovered = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "S",
      seed: 1,
      full: true,
      selection: ZERO_TOLERANCE,
      capabilitiesConfig,
      discovery: new Map([
        [
          "claude",
          {
            provider: "claude" as const,
            source: "synthetic",
            models: new Map([
              ["ids-med", { id: "ids-med", efforts: ["medium"] as Effort[] }],
            ]),
          },
        ],
      ]),
    });
    expect(discovered.selected).toMatchObject({
      id: "ids-med",
      effort: "medium",
    });
    expect(discovered.excluded).toContainEqual(
      expect.objectContaining({
        id: "ids-high",
        cause: "not_offered",
        effort: "high",
      }),
    );

    // Orca lists ids-med but not ids-high -> high excluded not_listed with reason.
    const orca = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "S",
      seed: 1,
      full: true,
      selection: ZERO_TOLERANCE,
      capabilitiesConfig,
      orcaUnlisted: new Map([
        ["claude\0ids-high", "Orca does not list ids-high"],
      ]),
    });
    expect(orca.selected).toMatchObject({ id: "ids-med", effort: "medium" });
    expect(orca.excluded).toContainEqual(
      expect.objectContaining({
        id: "ids-high",
        cause: "not_listed",
        effort: "high",
        reason: "Orca does not list ids-high",
      }),
    );
  });

  it("REQ-07 / INV-4: effort task costs apply only to their own axis and missing cost stays absent", () => {
    const catalog = miniCatalog([
      "- `anthropic/claude-ax` | - | eff:high | overall:S(150) | sw:A",
    ]);
    const model = catalog.models[0]!;
    model.effortRatings = {
      high: {
        architecture: { tier: "S", score: 99, provisional: false },
      },
    };
    model.effortAxisTaskCosts = {
      high: { architecture: 0.01 },
    };
    // Model has measured ratings on architecture, none on software_eng and no
    // published software_eng: on software_eng it is not a measured candidate.
    delete model.ratings.software_eng;
    const noLeak = selectModel(
      quota(laneWithRemaining("claude", 85)),
      catalog,
      {
        capability: "software_eng",
        minTier: "A",
        seed: 1,
      },
    );
    expect(noLeak.selected).toBeNull();

    // Now add software_eng measured rating at high WITHOUT task cost: averageTaskCost
    // must stay absent (never 0 and never borrowed from architecture).
    model.effortRatings!.high!.software_eng = {
      tier: "S",
      score: 90,
      provisional: false,
    };
    const onAxis = selectModel(
      quota(laneWithRemaining("claude", 85)),
      catalog,
      {
        capability: "software_eng",
        minTier: "S",
        seed: 1,
      },
    );
    expect(onAxis.selected).toMatchObject({ effort: "high", score: 90 });
    expect(onAxis.selected?.averageTaskCost).toBeUndefined();
    expect("averageTaskCost" in onAxis.selected!).toBe(false);
  });

  it("Ruling 10: unprobed provider model is below_tier only if no published or measured rating meets tier", () => {
    const catalog = effortCatalog(
      [
        "- `zhipuai/glm-up-measured` | $4 | eff:high | overall:B(120) | sw:B",
        "- `zhipuai/glm-all-below` | $4 | eff:high | overall:B(120) | sw:B",
        "- `zhipuai/glm-measured-only-below` | $4 | eff:high | overall:B(120)",
        "- `zhipuai/glm-measured-only-ok` | $4 | eff:high | overall:B(120)",
      ],
      {
        "zhipuai/glm-up-measured": {
          high: { tier: "S", score: 95 },
        },
        "zhipuai/glm-all-below": {
          medium: { tier: "A", score: 85 },
        },
        "zhipuai/glm-measured-only-below": {
          medium: { tier: "B", score: 70 },
        },
        "zhipuai/glm-measured-only-ok": {
          high: { tier: "S", score: 92 },
        },
      },
      {
        "zhipuai/glm-measured-only-below": { noPublishedSw: true },
        "zhipuai/glm-measured-only-ok": { noPublishedSw: true },
      },
    );
    const response = selectModel(quota(), catalog, {
      capability: "software_eng",
      minTier: "S",
      unprobedScope: ["zai"],
    });
    expect(response.excluded).toEqual([
      { provider: "zai", id: "glm-all-below", cause: "below_tier" },
      {
        provider: "zai",
        id: "glm-measured-only-below",
        cause: "below_tier",
      },
    ]);
  });

  it("REQ-15 & INV-5: excluded effort rows are stable and ordered, and results are permutation independent with several efforts", () => {
    const catalog = effortCatalog(
      [
        "- `anthropic/claude-perm-a` | $4 | eff:high | overall:A(140) | sw:A",
        "- `anthropic/claude-perm-b` | $4 | eff:high | overall:A(140) | sw:A",
      ],
      {
        "anthropic/claude-perm-a": {
          low: { tier: "B", score: 70, taskCost: 0.1 },
          medium: { tier: "B", score: 74, taskCost: 0.2 },
          high: { tier: "S", score: 92, taskCost: 3 },
        },
        "anthropic/claude-perm-b": {
          medium: { tier: "A", score: 84, taskCost: 1 },
          high: { tier: "S", score: 94, taskCost: 2 },
        },
      },
    );
    const capabilitiesConfig = {
      modelOverrides: [
        {
          provider: "claude" as const,
          slug: "anthropic/claude-perm-a",
          efforts: ["low", "medium", "high"] as Effort[],
        },
        {
          provider: "claude" as const,
          slug: "anthropic/claude-perm-b",
          efforts: ["medium", "high"] as Effort[],
        },
      ],
    };
    const resolved = resolveProviderCapabilityModels(
      catalog,
      getActiveProviderManifests(),
      capabilitiesConfig,
    );
    const lanes = [laneWithRemaining("claude", 85)];

    const permutations = <T>(items: readonly T[]): T[][] => {
      if (items.length <= 1) return [items.slice()];
      return items.flatMap((item, index) =>
        permutations([...items.slice(0, index), ...items.slice(index + 1)]).map(
          (rest) => [item, ...rest],
        ),
      );
    };

    for (const allowDowngrade of [false, true]) {
      const base = selectModel(quota(...lanes), catalog, {
        capability: "software_eng",
        minTier: "A",
        allowDowngrade,
        seed: 11,
        full: true,
        selection: ZERO_TOLERANCE,
        resolvedModels: resolved,
      });
      const snapshot = (r: typeof base) => ({
        selected: r.selected ? [r.selected.id, r.selected.effort] : null,
        pool: r.pool.map((m) => [m.id, m.effort]),
        fallbacks: r.fallbacks.map((m) => [m.id, m.effort]),
        excluded: r.excluded,
        reason: r.reason,
      });
      const expected = snapshot(base);
      for (const perm of permutations(resolved)) {
        const got = selectModel(quota(...lanes), catalog, {
          capability: "software_eng",
          minTier: "A",
          allowDowngrade,
          seed: 11,
          full: true,
          selection: ZERO_TOLERANCE,
          resolvedModels: perm,
        });
        expect(snapshot(got)).toEqual(expected);
      }
    }

    // Two below_tier excluded rows of the same model share id -> distinguishable by
    // effort and stably ordered along the ladder.
    const below = selectModel(
      quota(laneWithRemaining("claude", 85), laneWithRemaining("codex", 85)),
      effortCatalog(
        [
          "- `anthropic/claude-perm-a` | $4 | eff:high | overall:A(140) | sw:A",
          "- `openai/gpt-winner` | $2 | eff:high | overall:S(150) | sw:S",
        ],
        {
          "anthropic/claude-perm-a": {
            low: { tier: "B", score: 70 },
            medium: { tier: "B", score: 75 },
          },
        },
      ),
      {
        capability: "software_eng",
        minTier: "A",
        seed: 1,
        full: true,
        capabilitiesConfig: {
          modelOverrides: [
            {
              provider: "claude" as const,
              slug: "anthropic/claude-perm-a",
              efforts: ["medium", "low"] as Effort[],
            },
          ],
        },
      },
    );
    const belowRows = (below.excluded ?? []).filter(
      (row) => row.provider === "claude" && row.cause === "below_tier",
    );
    expect(belowRows.map((row) => [row.id, row.cause, row.effort])).toEqual([
      ["claude-perm-a", "below_tier", "low"],
      ["claude-perm-a", "below_tier", "medium"],
    ]);
  });

  describe("effortIds launch ID ownership fix", () => {
    it("point 1: an effort may use the override's own id and launches under it via selectModel", () => {
      const catalog = effortCatalog(
        ["- `google/gemini-q` | $4 | eff:high | overall:A(140)"],
        {
          "google/gemini-q": {
            medium: { tier: "A", score: 82, taskCost: 0.4 },
            high: { tier: "S", score: 95, taskCost: 2 },
          },
        },
        { "google/gemini-q": { noPublishedSw: true } },
      );
      const capabilitiesConfig = {
        modelOverrides: [
          {
            provider: "agy" as const,
            slug: "google/gemini-q",
            id: "gemini-q-high",
            efforts: [] as Effort[],
            effortIds: {
              medium: "gemini-q-medium",
              high: "gemini-q-high",
            },
          },
        ],
      };
      const resolved = resolveProviderCapabilityModels(
        catalog,
        getActiveProviderManifests(),
        capabilitiesConfig,
      ).filter((entry) => entry.provider === "agy");
      expect(resolved).toHaveLength(1);
      expect(resolved[0]?.efforts).toEqual(["medium", "high"]);
      expect(resolved[0]?.effortIds).toEqual({
        medium: "gemini-q-medium",
        high: "gemini-q-high",
      });

      const response = selectModel(
        quota(laneWithRemaining("agy", 85)),
        catalog,
        {
          capability: "software_eng",
          minTier: "S",
          seed: 1,
          selection: ZERO_TOLERANCE,
          capabilitiesConfig,
        },
      );
      expect(response.selected).toMatchObject({
        id: "gemini-q-high",
        effort: "high",
        tier: "S",
        score: 95,
        averageTaskCost: 2,
      });

      const explicit = selectModel(
        quota(laneWithRemaining("agy", 85)),
        catalog,
        {
          capability: "software_eng",
          minTier: "S",
          effort: "high",
          seed: 1,
          selection: ZERO_TOLERANCE,
          capabilitiesConfig,
        },
      );
      expect(explicit.selected).toMatchObject({
        id: "gemini-q-high",
        effort: "high",
      });
    });

    it("point 2: base id neither claims an ID a later model needs nor causes this model to be skipped", () => {
      // (a) Later model's base id equals first model's unused base id; and (b)
      // later model's effort ID equals first model's unused base id. Neither may
      // be blocked by first model's unlaunched base id.
      const catalog = effortCatalog(
        [
          "- `anthropic/claude-owner-a` | $4 | eff:high | overall:A(140) | sw:B",
          "- `anthropic/claude-owner-b` | $4 | eff:high | overall:A(140) | sw:A",
          "- `anthropic/claude-owner-c` | $4 | eff:high | overall:A(140) | sw:A",
        ],
        {
          "anthropic/claude-owner-a": {
            medium: { tier: "B", score: 70, taskCost: 0.5 },
          },
          "anthropic/claude-owner-b": {
            high: { tier: "S", score: 93, taskCost: 1 },
          },
          "anthropic/claude-owner-c": {
            high: { tier: "S", score: 95, taskCost: 2 },
          },
        },
      );

      // A's base id is `unused-base`; A's effortIds use only `a-med`.
      // B's base id is ALSO `unused-base` (not claimed by A, not claimed by B's effort);
      // B's effort uses `b-high`, so B must not be skipped over base-id collision.
      const caseB = selectModel(
        quota(laneWithRemaining("claude", 85)),
        catalog,
        {
          capability: "software_eng",
          minTier: "S",
          seed: 1,
          selection: ZERO_TOLERANCE,
          capabilitiesConfig: {
            modelOverrides: [
              {
                provider: "claude",
                slug: "anthropic/claude-owner-a",
                id: "unused-base",
                effortIds: { medium: "a-med" },
              },
              {
                provider: "claude",
                slug: "anthropic/claude-owner-b",
                id: "unused-base",
                effortIds: { high: "b-high" },
              },
            ],
          },
        },
      );
      expect(caseB.selected).toMatchObject({
        slug: "anthropic/claude-owner-b",
        id: "b-high",
        effort: "high",
      });

      // C's effort ID IS `unused-base` (A's unlaunched base id): C may claim and
      // launch under it.
      const caseCCatalog = effortCatalog(
        [
          "- `anthropic/claude-owner-a` | $4 | eff:high | overall:A(140) | sw:B",
          "- `anthropic/claude-owner-c` | $4 | eff:high | overall:A(140) | sw:A",
        ],
        {
          "anthropic/claude-owner-a": {
            medium: { tier: "B", score: 70, taskCost: 0.5 },
          },
          "anthropic/claude-owner-c": {
            high: { tier: "S", score: 95, taskCost: 2 },
          },
        },
      );
      const caseC = selectModel(
        quota(laneWithRemaining("claude", 85)),
        caseCCatalog,
        {
          capability: "software_eng",
          minTier: "S",
          seed: 1,
          selection: ZERO_TOLERANCE,
          capabilitiesConfig: {
            modelOverrides: [
              {
                provider: "claude",
                slug: "anthropic/claude-owner-a",
                id: "unused-base",
                effortIds: { medium: "a-med" },
              },
              {
                provider: "claude",
                slug: "anthropic/claude-owner-c",
                effortIds: { high: "unused-base" },
              },
            ],
          },
        },
      );
      expect(caseC.selected).toMatchObject({
        slug: "anthropic/claude-owner-c",
        id: "unused-base",
        effort: "high",
      });

      // Contrast (Ruling 9 still applies when A's effort actually uses an ID):
      // when A's effortIds claims `used-launch` for `low`, a later model's effort
      // cannot claim `used-launch`.
      const claimedCatalog = effortCatalog(
        [
          "- `anthropic/claude-owner-a` | $4 | eff:high | overall:A(140) | sw:A",
          "- `anthropic/claude-owner-c` | $4 | eff:high | overall:A(140) | sw:A",
        ],
        {
          "anthropic/claude-owner-a": {
            low: { tier: "C", score: 40, taskCost: 0.1 },
          },
          "anthropic/claude-owner-c": {
            high: { tier: "S", score: 95, taskCost: 1 },
          },
        },
      );
      const contrast = selectModel(
        quota(laneWithRemaining("claude", 85)),
        claimedCatalog,
        {
          capability: "software_eng",
          minTier: "S",
          seed: 1,
          full: true,
          selection: ZERO_TOLERANCE,
          capabilitiesConfig: {
            modelOverrides: [
              {
                provider: "claude",
                slug: "anthropic/claude-owner-a",
                effortIds: { low: "used-launch" },
              },
              {
                provider: "claude",
                slug: "anthropic/claude-owner-c",
                effortIds: { high: "used-launch" },
              },
            ],
          },
        },
      );
      expect(contrast.selected).toBeNull();
      // A still owns `used-launch` for `low`; C never offers `high` under it.
      expect(contrast.excluded).toContainEqual(
        expect.objectContaining({ id: "used-launch", effort: "low" }),
      );
      expect(
        contrast.excluded?.some(
          (row) => row.id === "used-launch" && row.effort === "high",
        ),
      ).toBe(false);
    });

    it("point 2b: base id colliding with an earlier model's claimed launch ID does not skip this model", () => {
      const catalog = effortCatalog(
        [
          "- `anthropic/claude-earlier` | $4 | eff:high | overall:A(140) | sw:A",
          "- `anthropic/claude-later` | $4 | eff:high | overall:A(140) | sw:A",
        ],
        {
          "anthropic/claude-earlier": {
            medium: { tier: "B", score: 60, taskCost: 0.2 },
          },
          "anthropic/claude-later": {
            high: { tier: "S", score: 96, taskCost: 1 },
          },
        },
      );
      const response = selectModel(
        quota(laneWithRemaining("claude", 85)),
        catalog,
        {
          capability: "software_eng",
          minTier: "S",
          seed: 1,
          selection: ZERO_TOLERANCE,
          capabilitiesConfig: {
            modelOverrides: [
              {
                provider: "claude",
                slug: "anthropic/claude-earlier",
                id: "shared-base-id",
                efforts: ["medium"],
              },
              {
                provider: "claude",
                slug: "anthropic/claude-later",
                id: "shared-base-id",
                effortIds: { high: "later-free-high" },
              },
            ],
          },
        },
      );
      expect(response.selected).toMatchObject({
        slug: "anthropic/claude-later",
        id: "later-free-high",
        effort: "high",
      });
    });

    it("point 3: Ruling 9 stays — effort whose ID belongs to an earlier model is dropped and unmatched", () => {
      const catalog = effortCatalog(
        [
          "- `anthropic/claude-first-model` | $4 | eff:high | overall:A(140) | sw:A",
          "- `anthropic/claude-second-model` | $4 | eff:high | overall:A(140) | sw:A",
        ],
        {
          "anthropic/claude-first-model": {
            low: { tier: "C", score: 50, taskCost: 0.1 },
          },
          "anthropic/claude-second-model": {
            high: { tier: "S", score: 95, taskCost: 1 },
            medium: { tier: "A", score: 80, taskCost: 0.4 },
          },
        },
      );
      const capabilitiesConfig = {
        modelOverrides: [
          {
            provider: "claude" as const,
            slug: "anthropic/claude-first-model",
            effortIds: { low: "first-owned-launch" },
          },
          {
            provider: "claude" as const,
            slug: "anthropic/claude-second-model",
            id: "second-base-id",
            effortIds: {
              high: "first-owned-launch",
              medium: "second-own-med",
            },
          },
        ],
      };
      const lanes = quota(laneWithRemaining("claude", 85));
      // Tier S: second model's high was dropped (stolen launch ID), so nothing
      // offers S; second model's `high` effort also has no published to fall back
      // on when filtered by supported efforts -> not offered at all.
      const sTier = selectModel(lanes, catalog, {
        capability: "software_eng",
        minTier: "S",
        seed: 1,
        full: true,
        selection: ZERO_TOLERANCE,
        capabilitiesConfig,
      });
      const allOfferedIds = [
        ...(sTier.selected ? [sTier.selected.id] : []),
        ...sTier.pool.map((m) => m.id),
        ...sTier.fallbacks.map((m) => m.id),
      ];
      expect(allOfferedIds).not.toContain("first-owned-launch");

      // Tier A: second model is still offered for its own effort `medium` under
      // `second-own-med`, never under `high` or `first-owned-launch`.
      const aTier = selectModel(lanes, catalog, {
        capability: "software_eng",
        minTier: "A",
        seed: 1,
        selection: ZERO_TOLERANCE,
        capabilitiesConfig,
      });
      expect(aTier.selected).toMatchObject({
        slug: "anthropic/claude-second-model",
        id: "second-own-med",
        effort: "medium",
      });

      const resolved = resolveProviderCapabilityModels(
        catalog,
        getActiveProviderManifests(),
        capabilitiesConfig,
      );
      const unmatched = findUnmatchedOverlayEntries(
        [
          {
            slug: "anthropic/claude-second-model",
            effort: "high",
            ratings: {},
            axisAverageTaskCost: {},
          },
          {
            slug: "anthropic/claude-second-model",
            effort: "medium",
            ratings: {},
            axisAverageTaskCost: {},
          },
        ],
        resolved,
      );
      expect(unmatched.map((u) => [u.slug, u.effort])).toEqual([
        ["anthropic/claude-second-model", "high"],
      ]);
    });
  });
});

describe("selectModel launch-ID quota scopes", () => {
  const ZERO_TOLERANCE: SelectionConfig = {
    ...DEFAULT_SELECTION_CONFIG,
    costRelativeTolerance: 0,
    costAbsoluteTolerance: 0,
  };

  function modelWindow(
    id: string,
    rem: number,
  ): ProviderQuota["windows"][number] {
    return {
      id,
      label: id,
      kind: "model",
      percentRemaining: rem,
      percentUsed: 100 - rem,
      windowSeconds: 7 * 86_400,
      resetsAt: iso(7 * 86_400),
    };
  }

  function laneWithWindows(extra: ProviderQuota["windows"]): ProviderQuota {
    return withQuotaSemantics(
      {
        provider: "claude",
        label: "claude",
        windows: [
          {
            id: "five_hour",
            label: "session",
            kind: "session",
            percentRemaining: 90,
            percentUsed: 10,
            windowSeconds: 18_000,
            resetsAt: iso(9_000),
          },
          ...extra,
        ],
        state: { status: "fresh", stale: false },
      },
      GENERATED_AT,
    );
  }

  function measuredCatalog(
    ratings: Record<
      string,
      { tier: CapabilityTier; score: number; cost: number }
    >,
  ): CapabilitiesCatalog {
    const catalog = miniCatalog([
      "- `anthropic/claude-launch-q` | $4 | eff:high | overall:A(140) | sw:A",
    ]);
    const model = catalog.models[0]!;
    model.effortRatings = {};
    model.effortAxisTaskCosts = {};
    for (const [effort, spec] of Object.entries(ratings)) {
      model.effortRatings[effort as Effort] = {
        software_eng: {
          tier: spec.tier,
          score: spec.score,
          provisional: false,
        },
      };
      model.effortAxisTaskCosts[effort as Effort] = {
        software_eng: spec.cost,
      };
    }
    return catalog;
  }

  it("gates measured candidates on an exhausted model:<launch id> scope before model:<base id>", () => {
    const catalog = measuredCatalog({
      medium: { tier: "A", score: 85, cost: 0.5 },
      high: { tier: "A", score: 90, cost: 0.05 },
    });
    const lane = laneWithWindows([
      modelWindow("model:base-quota", 85),
      modelWindow("model:map-high", 0),
    ]);
    const response = selectModel(quota(lane), catalog, {
      capability: "software_eng",
      minTier: "A",
      seed: 1,
      full: true,
      selection: ZERO_TOLERANCE,
      capabilitiesConfig: {
        modelOverrides: [
          {
            provider: "claude",
            slug: "anthropic/claude-launch-q",
            id: "base-quota",
            effortIds: { medium: "map-med", high: "map-high" },
          },
        ],
      },
    });
    expect(response.selected).toMatchObject({
      id: "map-med",
      effort: "medium",
    });
    expect(response.excluded).toContainEqual(
      expect.objectContaining({
        id: "map-high",
        effort: "high",
        cause: "exhausted",
      }),
    );
  });

  it("gates the published candidate in select on its launch ID scope", () => {
    const catalog = measuredCatalog({
      medium: { tier: "A", score: 85, cost: 0.5 },
    });
    const lane = laneWithWindows([
      modelWindow("model:base-quota", 85),
      modelWindow("model:map-pub", 0),
    ]);
    const response = selectModel(quota(lane), catalog, {
      capability: "software_eng",
      minTier: "A",
      effort: "low",
      seed: 1,
      full: true,
      selection: ZERO_TOLERANCE,
      capabilitiesConfig: {
        modelOverrides: [
          {
            provider: "claude",
            slug: "anthropic/claude-launch-q",
            id: "base-quota",
            effortIds: { low: "map-pub", medium: "map-med" },
          },
        ],
      },
    });
    expect(response.selected).toBeNull();
    expect(response.reason).toBe("no_eligible_model");
    expect(response.excluded).toContainEqual(
      expect.objectContaining({ id: "map-pub", cause: "exhausted" }),
    );
  });

  it("keeps efforts separate candidates when their launch-ID quota scopes differ", () => {
    const catalog = measuredCatalog({
      medium: { tier: "A", score: 85, cost: 0.2 },
      high: { tier: "A", score: 90, cost: 0.3 },
    });
    const lane = laneWithWindows([
      modelWindow("model:base-quota", 85),
      modelWindow("model:map-med", 70),
      modelWindow("model:map-high", 65),
    ]);
    const response = selectModel(quota(lane), catalog, {
      capability: "software_eng",
      minTier: "A",
      seed: 1,
      full: true,
      selection: ZERO_TOLERANCE,
      capabilitiesConfig: {
        modelOverrides: [
          {
            provider: "claude",
            slug: "anthropic/claude-launch-q",
            id: "base-quota",
            effortIds: { medium: "map-med", high: "map-high" },
          },
        ],
      },
    });
    const offeredIds = new Set([
      response.selected?.id,
      ...response.pool.map((m) => m.id),
      ...response.fallbacks.map((m) => m.id),
    ]);
    expect(offeredIds.has("map-med")).toBe(true);
    expect(offeredIds.has("map-high")).toBe(true);
    expect(
      (response.excluded ?? []).filter((row) => row.cause === "shared_scope"),
    ).toEqual([]);
  });
});
