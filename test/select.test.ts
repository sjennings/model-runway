import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { parseCapabilitiesMarkdown } from "../src/capabilities.js";
import { DEFAULT_SELECTION_CONFIG } from "../src/config.js";
import { withQuotaSemantics } from "../src/interpretation.js";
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
