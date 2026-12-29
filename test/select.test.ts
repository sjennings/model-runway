import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  parseCapabilitiesMarkdown,
  resolveProviderCapabilityModels,
} from "../src/capabilities.js";
import { DEFAULT_SELECTION_CONFIG } from "../src/config.js";
import { withQuotaSemantics } from "../src/interpretation.js";
import { getActiveProviderManifests } from "../src/providers/manifest.js";
import { selectModel } from "../src/select.js";
import type {
  CapabilitiesCatalog,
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
          provider: "google" as const,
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
