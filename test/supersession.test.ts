import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseModelsFlags, parseSelectFlags } from "../src/args.js";
import {
  CAPABILITY_TIERS,
  isCapabilityTier,
  parseCapabilitiesMarkdown,
  parseCapabilityTier,
  resolveProviderCapabilityModels,
  tierRank,
} from "../src/capabilities.js";
import { createCapabilityModelsResponse } from "../src/capability-models.js";
import { modelsCommand, selectCommand } from "../src/commands.js";
import { withQuotaSemantics } from "../src/interpretation.js";
import {
  loadOverlays,
  mergeOverlaysIntoCatalog,
  validateOverlay,
} from "../src/overlays.js";
import type { ProviderManifest } from "../src/providers/manifest.js";
import { PROVIDERS } from "../src/providers/index.js";
import { selectModel } from "../src/select.js";
import {
  compareReleaseDates,
  computeSupersededBy,
  parseModelFamilyVersion,
} from "../src/supersession.js";
import type {
  CapabilitiesCatalog,
  CapabilityModelRecord,
  ProviderAdapter,
  ProviderId,
  ProviderQuota,
  QuotaResponse,
  SelectResponse,
} from "../src/types.js";

const GENERATED_AT = "2026-12-10T12:00:00.000Z";
const originalProviders = { ...PROVIDERS };
const originalEnv = { ...process.env };
let sandboxDir: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  Object.assign(PROVIDERS, originalProviders);
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  if (sandboxDir) rmSync(sandboxDir, { recursive: true, force: true });
  sandboxDir = undefined;
  process.exitCode = undefined;
});

function miniCatalog(
  lines: string[],
  section1Lines?: string[],
): CapabilitiesCatalog {
  return parseCapabilitiesMarkdown(
    [
      "# Model Capabilities Routing Guide (`2026-12`, updated 2026-12-09)",
      "",
      ...(section1Lines
        ? [
            "## 1. Cost-vs-Capability Ladders by Task",
            "",
            "### Software engineering (`software_eng`)",
            "",
            ...section1Lines,
            "",
          ]
        : []),
      "## 3. Active Model Quick Reference",
      "",
      ...lines,
      "",
    ].join("\n"),
    "fixture://supersession",
  );
}

function manifest(
  id: ProviderId,
  capabilities: ProviderManifest["capabilities"],
): ProviderManifest {
  return {
    schemaVersion: 1,
    id,
    label: id,
    adapter: "builtin",
    capabilities,
  };
}

function lane(
  provider: ProviderId,
  rem = 85,
  opts: { stale?: boolean } = {},
): ProviderQuota {
  const stale = opts.stale ?? false;
  return withQuotaSemantics(
    {
      provider,
      label: provider,
      windows: [
        {
          id: "five_hour",
          label: "session",
          kind: "session",
          percentRemaining: rem,
          percentUsed: 100 - rem,
          windowSeconds: 18_000,
          resetsAt: "2026-12-10T17:00:00.000Z",
        },
      ],
      state: { status: stale ? "stale" : "fresh", stale },
    },
    GENERATED_AT,
  );
}

function quota(...lanes: ProviderQuota[]): QuotaResponse {
  return { generatedAt: GENERATED_AT, schemaVersion: 5, providers: lanes };
}

function useSandbox(): string {
  sandboxDir = mkdtempSync(join(tmpdir(), "model-runway-superseded-"));
  process.env.XDG_CACHE_HOME = join(sandboxDir, "cache");
  process.env.XDG_CONFIG_HOME = join(sandboxDir, "config");
  vi.stubEnv("MODEL_RUNWAY_OVERLAYS_DIR", join(sandboxDir, "overlays"));
  delete process.env.MODEL_RUNWAY_OVERLAYS;
  return sandboxDir;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2), "utf8");
}

function stubProvider(
  id: ProviderId,
  quotaLane: ProviderQuota,
  onFetch?: () => void,
): ProviderAdapter {
  return {
    id,
    label: id,
    async fetchQuota() {
      onFetch?.();
      return quotaLane;
    },
    async inspectAuth() {
      return { provider: id, sources: [] };
    },
  };
}

function resolvedStub(provider: ProviderId, slug: string) {
  const catalog = miniCatalog([
    `- \`${slug}\` | $4 | eff:high | overall:A(140) | sw:A`,
  ]);
  const model = catalog.models[0]!;
  return { provider, id: model.model, label: model.model, slug, model };
}

describe("parseModelFamilyVersion", () => {
  const cases: Array<{
    name: string;
    family: string;
    version?: { major: number; minor: number };
    releaseDate?: string;
  }> = [
    {
      name: "claude-opus-5-6",
      family: "claude-opus",
      version: { major: 5, minor: 6 },
    },
    {
      name: "gpt-6.3-astra",
      family: "gpt-astra",
      version: { major: 6, minor: 3 },
    },
    {
      name: "kimi-k3.2-flash",
      family: "kimi-k-flash",
      version: { major: 3, minor: 2 },
    },
    { name: "qwen4-max", family: "qwen-max", version: { major: 4, minor: 0 } },
    { name: "kimi-k3", family: "kimi-k", version: { major: 3, minor: 0 } },
    { name: "glm-5.4", family: "glm", version: { major: 5, minor: 4 } },
    {
      name: "glm-5.3-flash",
      family: "glm-flash",
      version: { major: 5, minor: 3 },
    },
    {
      name: "deepseek-v4.1-flash-1214",
      family: "deepseek-v-flash",
      version: { major: 4, minor: 1 },
      releaseDate: "1214",
    },
    { name: "gemini-helium", family: "gemini-helium" },
    {
      name: "anthropic/claude-opus-5-preview",
      family: "claude-opus",
      version: { major: 5, minor: 0 },
    },
    {
      name: "openai/gpt-5.10",
      family: "gpt",
      version: { major: 5, minor: 10 },
    },
    { name: "local/qwen-27b", family: "qwen-27b" },
    { name: "local/qwen-35b-a3b", family: "qwen-35b-a3b" },
    {
      name: "local/gemma-3-27b",
      family: "gemma-27b",
      version: { major: 3, minor: 0 },
    },
    {
      name: "deepseek/deepseek-v4.1-flash-9999",
      family: "deepseek-v-flash-9999",
      version: { major: 4, minor: 1 },
    },
    {
      name: "deepseek-v4-0324",
      family: "deepseek-v",
      version: { major: 4, minor: 0 },
      releaseDate: "0324",
    },
    {
      name: "deepseek/deepseek-v4-0324",
      family: "deepseek-v",
      version: { major: 4, minor: 0 },
      releaseDate: "0324",
    },
    {
      name: "claude-opus-4-20250514",
      family: "claude-opus",
      version: { major: 4, minor: 0 },
      releaseDate: "20250514",
    },
    {
      name: "claude-haiku-4-5-20251001",
      family: "claude-haiku",
      version: { major: 4, minor: 5 },
      releaseDate: "20251001",
    },
    {
      name: "gpt-6-2026-01-15",
      family: "gpt",
      version: { major: 6, minor: 0 },
      releaseDate: "2026-01-15",
    },
    {
      name: "local/qwen3.8-27b",
      family: "qwen-27b",
      version: { major: 3, minor: 8 },
    },
  ];

  for (const row of cases) {
    it(`parses ${row.name}`, () => {
      const parsed = parseModelFamilyVersion(row.name);
      expect(parsed.family).toBe(row.family);
      if (row.version) {
        expect(parsed.version).toEqual(row.version);
      } else {
        expect(parsed.version).toBeUndefined();
      }
      expect(parsed.releaseDate).toBe(row.releaseDate);
    });
  }

  it("treats family names of kimi-k3 vs k3.2-flash and glm-5.4 vs 5.3-flash as distinct", () => {
    expect(parseModelFamilyVersion("kimi-k3").family).not.toBe(
      parseModelFamilyVersion("kimi-k3.2-flash").family,
    );
    expect(parseModelFamilyVersion("glm-5.4").family).not.toBe(
      parseModelFamilyVersion("glm-5.3-flash").family,
    );
  });

  it("keeps 5 equal to 5.0 and treats 5.10 as newer than 5.9", () => {
    expect(parseModelFamilyVersion("m-5").version).toEqual({
      major: 5,
      minor: 0,
    });
    expect(parseModelFamilyVersion("m-5.0").version).toEqual({
      major: 5,
      minor: 0,
    });
    expect(parseModelFamilyVersion("m-5.10").version?.minor).toBe(10);
    expect(
      computeSupersededBy([
        resolvedStub("claude", "lab/m-5"),
        resolvedStub("claude", "lab/m-5.0"),
      ]).size,
    ).toBe(0);
  });
});

describe("review regressions", () => {
  it("keeps cyclic highest dates current and points lower versions to a current model in every order", () => {
    const entries = ["0101", "0501", "0901"].map((date) =>
      resolvedStub("claude", `lab/m-5-${date}`),
    );
    const old = resolvedStub("claude", "lab/m-4");
    for (const order of [
      entries,
      [...entries].reverse(),
      [entries[1]!, entries[2]!, entries[0]!],
    ]) {
      const result = computeSupersededBy([old, ...order]);
      for (const entry of entries) expect(result.has(entry)).toBe(false);
      expect(entries.map((entry) => entry.slug)).toContain(result.get(old));
    }
  });

  it("keeps mixed-format cycle pointers current regardless of input order", () => {
    const entries = ["20250101", "0501", "2025-09-01", "2024-01-01"].map(
      (date) => resolvedStub("claude", `lab/m-5-${date}`),
    );
    for (const order of [
      entries,
      [...entries].reverse(),
      [entries[2]!, entries[0]!, entries[3]!, entries[1]!],
    ]) {
      const result = computeSupersededBy(order);
      for (const target of result.values()) {
        const targetEntry = entries.find((entry) => entry.slug === target)!;
        expect(result.has(targetEntry)).toBe(false);
      }
      expect(result.size).toBeLessThan(entries.length);
    }
  });

  it("keeps pre-claim supersession when an unrelated current model takes the newest launch ID", () => {
    const catalog = miniCatalog([
      "- `lab/other-1` | $1 | overall:A(140) | sw:A",
      "- `lab/orbit-4` | $1 | overall:S(160) | sw:S",
      "- `lab/orbit-5` | $9 | overall:A(140) | sw:A",
    ]);
    const manifests = [manifest("claude", { labs: ["lab"] })];
    const resolved = resolveProviderCapabilityModels(catalog, manifests, {
      modelOverrides: [
        { provider: "claude", slug: "lab/orbit-5", id: "other-1" },
      ],
    });
    expect(resolved.map((entry) => entry.slug)).toEqual([
      "lab/other-1",
      "lab/orbit-4",
    ]);
    expect(computeSupersededBy(resolved).get(resolved[1]!)).toBe("lab/orbit-5");
  });

  it("accepts leap days only in valid years and compares mixed formats", () => {
    for (const date of ["0229", "20240229", "2024-02-29", "20000229"]) {
      expect(parseModelFamilyVersion(`lab/m-5-${date}`).releaseDate).toBe(date);
    }
    for (const date of ["20230229", "19000229", "2023-02-29"]) {
      expect(
        parseModelFamilyVersion(`lab/m-5-${date}`).releaseDate,
      ).toBeUndefined();
    }
    expect(compareReleaseDates("0301", "0229")).toBeGreaterThan(0);
    expect(compareReleaseDates("0229", "2024-02-28")).toBeGreaterThan(0);
    expect(compareReleaseDates("20250228", "20240229")).toBeGreaterThan(0);
  });

  it.each([false, true])(
    "current model wins launch collisions in either catalog order (efforts=%s)",
    (efforts) => {
      for (const reverse of [false, true]) {
        const lines = [
          "- `lab/orbit-4` | $1 | eff:high | overall:S(160) | sw:S",
          "- `lab/orbit-5` | $9 | eff:high | overall:A(140) | sw:A",
        ];
        const catalog = miniCatalog(reverse ? lines.reverse() : lines);
        const manifests = [manifest("claude", { labs: ["lab"] })];
        const overrides = efforts
          ? [
              {
                provider: "claude" as const,
                slug: "lab/orbit-4",
                effortIds: { high: "shared" },
              },
              {
                provider: "claude" as const,
                slug: "lab/orbit-5",
                effortIds: { high: "shared" },
              },
            ]
          : [
              {
                provider: "claude" as const,
                slug: "lab/orbit-4",
                id: "orbit-5",
              },
            ];
        const resolved = resolveProviderCapabilityModels(catalog, manifests, {
          modelOverrides: overrides,
        });
        expect(resolved.map((entry) => entry.slug)).toEqual(["lab/orbit-5"]);
        const options = {
          capability: "software_eng" as const,
          manifests,
          resolvedModels: resolved,
        };
        expect(
          createCapabilityModelsResponse(
            quota(lane("claude")),
            catalog,
            options,
          ).models.map((m) => m.slug),
        ).toEqual(["lab/orbit-5"]);
        expect(
          selectModel(quota(lane("claude")), catalog, {
            ...options,
            minTier: "C",
            seed: 1,
          }).selected?.slug,
        ).toBe("lab/orbit-5");
      }
    },
  );
});

describe("computeSupersededBy", () => {
  it("compares versions numerically (5.10 > 5.9)", () => {
    const a = resolvedStub("claude", "lab/m-5.9");
    const b = resolvedStub("claude", "lab/m-5.10");
    const map = computeSupersededBy([b, a]);
    expect(map.get(a)).toBe("lab/m-5.10");
    expect(map.has(b)).toBe(false);
  });

  it("compares full dates by year (and month/day within a year), and mixed dates by month/day", () => {
    expect(compareReleaseDates("20251001", "20250101")).toBeGreaterThan(0);
    expect(compareReleaseDates("2024-12-31", "20250514")).toBeLessThan(0);
    expect(compareReleaseDates("2026-01-15", "2026-01-14")).toBeGreaterThan(0);
    expect(compareReleaseDates("2025-01-15", "2025-12-14")).toBeLessThan(0);
    // One yearless date -> existing month-and-day circular rule.
    expect(compareReleaseDates("0115", "2025-12-14")).toBeGreaterThan(0);
    expect(compareReleaseDates("2025-12-14", "0115")).toBeLessThan(0);
  });

  it("does not confuse dates with minors or families, and breaks equal-version date ties", () => {
    const catalog = miniCatalog([
      "- `anthropic/claude-opus-4` | $4 | overall:A(140) | sw:A",
      "- `anthropic/claude-opus-4-6` | $4 | overall:A(145) | sw:A",
      "- `anthropic/claude-opus-4-20250514` | $4 | overall:A(150) | sw:A",
      "- `anthropic/claude-haiku-4-5` | $2 | overall:A(140) | sw:A",
      "- `anthropic/claude-haiku-4-5-20251001` | $2 | overall:A(141) | sw:A",
      "- `anthropic/claude-haiku-4-5-20250101` | $2 | overall:A(142) | sw:A",
      "- `anthropic/claude-haiku-5-5` | $2 | overall:S(155) | sw:S",
    ]);
    const resolved = resolveProviderCapabilityModels(catalog, [
      manifest("claude", { labs: ["anthropic"] }),
    ]);
    const bySlug = (slug: string) => resolved.find((r) => r.slug === slug)!;
    const map = computeSupersededBy(resolved);

    // opus-4-20250514 is version 4, not 4.20250514 -> never supersedes opus-4-6.
    expect(map.get(bySlug("anthropic/claude-opus-4-6"))).toBeUndefined();
    expect(map.get(bySlug("anthropic/claude-opus-4"))).toBe(
      "anthropic/claude-opus-4-6",
    );

    // haiku-4-5-20251001 is family claude-haiku version 4.5 -> superseded by 5.5.
    expect(map.get(bySlug("anthropic/claude-haiku-4-5-20251001"))).toBe(
      "anthropic/claude-haiku-5-5",
    );
    expect(map.get(bySlug("anthropic/claude-haiku-4-5"))).toBe(
      "anthropic/claude-haiku-5-5",
    );

    // Equal versions, both dated: full date picks 20251001 over 20250101.
    // (haiku-5-5 also supersedes both, so isolate 4.5 family entries on codex.)
    const only45 = resolveProviderCapabilityModels(catalog, [
      manifest("codex", {
        slugs: [
          "anthropic/claude-haiku-4-5-20251001",
          "anthropic/claude-haiku-4-5-20250101",
        ],
      }),
    ]);
    const map45 = computeSupersededBy(only45);
    expect(map45.get(only45[1]!)).toBe("anthropic/claude-haiku-4-5-20251001");
    expect(map45.get(only45[0]!)).toBeUndefined();

    // Equal version where only one has a date: neither supersedes the other.
    const mixedDate = resolveProviderCapabilityModels(catalog, [
      manifest("codex", {
        slugs: [
          "anthropic/claude-haiku-4-5",
          "anthropic/claude-haiku-4-5-20251001",
        ],
      }),
    ]);
    expect(computeSupersededBy(mixedDate).size).toBe(0);
  });

  it("breaks equal-version ties by trailing MMDD release date, including year wrap", () => {
    const dec14 = resolvedStub("deepseek", "deepseek/deepseek-v4.1-flash-1214");
    const jan15 = resolvedStub("deepseek", "deepseek/deepseek-v4.1-flash-0115");
    expect(compareReleaseDates("0115", "1214")).toBeGreaterThan(0);
    expect(compareReleaseDates("1214", "0115")).toBeLessThan(0);

    const map = computeSupersededBy([dec14, jan15]);
    expect(map.get(dec14)).toBe("deepseek/deepseek-v4.1-flash-0115");
    expect(map.has(jan15)).toBe(false);

    // Less than six months ahead vs more than six months ahead.
    expect(compareReleaseDates("0630", "1231")).toBeGreaterThan(0);
    expect(compareReleaseDates("1231", "0630")).toBeLessThan(0);
    expect(compareReleaseDates("0101", "0701")).toBeLessThan(0);
  });

  it("never supersedes or is superseded by a model without a version", () => {
    const unversioned = resolvedStub("claude", "google/gemini-helium");
    const sameProviderVersioned = resolvedStub(
      "claude",
      "google/gemini-helium-2",
    );
    const map = computeSupersededBy([unversioned, sameProviderVersioned]);
    expect(map.size).toBe(0);
  });

  it("scopes supersession per provider, lab and family, and picks the newest slug", () => {
    const catalog = miniCatalog([
      "- `lab/tool-5` | $2 | overall:S(160) | sw:S",
      "- `lab/tool-5.5` | $2 | overall:A(150) | sw:A",
      "- `lab/tool-6` | $2 | overall:B(130) | sw:B",
      "- `other/tool-9` | $2 | overall:S(180) | sw:S",
    ]);
    const manifests = [
      manifest("claude", {
        slugs: ["lab/tool-5", "lab/tool-5.5", "lab/tool-6", "other/tool-9"],
      }),
      manifest("codex", { slugs: ["lab/tool-5"] }),
    ];
    const resolved = resolveProviderCapabilityModels(catalog, manifests);
    const map = computeSupersededBy(resolved);
    const byKey = (p: string, slug: string) =>
      resolved.find((r) => r.provider === p && r.slug === slug)!;

    // other/tool-9 is a different lab and never supersedes lab/tool-*.
    expect(map.get(byKey("claude", "lab/tool-5"))).toBe("lab/tool-6");
    expect(map.get(byKey("claude", "lab/tool-5.5"))).toBe("lab/tool-6");
    expect(map.get(byKey("claude", "lab/tool-6"))).toBeUndefined();
    // codex resolves only lab/tool-5: newer version absent on codex.
    expect(map.has(byKey("codex", "lab/tool-5"))).toBe(false);
  });
});

describe("selectModel with superseded models", () => {
  it("marks superseded model F on an axis where the newest version is unrated, strict and downgrade", () => {
    const catalog = miniCatalog(
      [
        "- `lab/orbit-4` | $1 | eff:high | overall:S(158) | sw:S arch:A",
        "- `lab/orbit-5` | $9 | eff:high | overall:S(170) | arch:S",
        "- `lab/other-2` | $5 | eff:high | overall:B(130) | sw:B",
        "- `lab/third-1` | $4 | eff:high | overall:C(120) | sw:C",
      ],
      ["- **S-tier:** `lab/orbit-4` ($1, S 158, high)"],
    );
    const manifests = [
      manifest("claude", { slugs: ["lab/orbit-4", "lab/orbit-5"] }),
      manifest("codex", { slugs: ["lab/other-2"] }),
      manifest("zai", { slugs: ["lab/third-1"] }),
    ];
    const resolved = resolveProviderCapabilityModels(catalog, manifests);
    const threeLanes = quota(lane("claude"), lane("codex"), lane("zai"));

    const modelsResp = createCapabilityModelsResponse(
      quota(lane("claude"), lane("codex"), lane("zai")),
      catalog,
      {
        capability: "software_eng",
        manifests,
        resolvedModels: resolved,
      },
    );
    const orbit4 = modelsResp.models.find((m) => m.slug === "lab/orbit-4")!;
    expect(orbit4.tier).toBe("F");
    expect(orbit4.publishedTier).toBe("S");
    expect(orbit4.supersededBy).toBe("lab/orbit-5");
    expect(orbit4.overallTier).toBe("F");
    expect(orbit4.score).toBe(158);
    expect(orbit4.blendedPrice).toBe(1);
    const other2 = modelsResp.models.find((m) => m.slug === "lab/other-2")!;
    expect(other2.tier).toBe("B");
    expect(other2).not.toHaveProperty("supersededBy");
    expect(other2).not.toHaveProperty("publishedTier");

    const strict = selectModel(threeLanes, catalog, {
      capability: "software_eng",
      minTier: "A",
      full: true,
      seed: 1,
      manifests,
      resolvedModels: resolved,
    });
    expect(strict.selected).toBeNull();
    expect(strict.reason).toBe("no_eligible_model");
    expect(strict.excluded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "orbit-4", cause: "below_tier" }),
      ]),
    );

    const downgraded = selectModel(threeLanes, catalog, {
      capability: "software_eng",
      minTier: "S",
      allowDowngrade: true,
      full: true,
      seed: 1,
      manifests,
      resolvedModels: resolved,
    });
    expect(downgraded.downgraded).toBe(true);
    expect(downgraded.selected?.slug).toBe("lab/other-2");
    expect(downgraded.selected?.tier).toBe("B");
    expect(downgraded.fallbacks.map((m) => [m.slug, m.tier])).toEqual([
      ["lab/third-1", "C"],
      ["lab/orbit-4", "F"],
    ]);
    expect(downgraded.fallbacks[1]).toMatchObject({
      publishedTier: "S",
      supersededBy: "lab/orbit-5",
      score: 158,
    });
  });

  it("lets a lone superseded model be picked only under --allow-downgrade as a last resort", () => {
    const catalog = miniCatalog([
      "- `lab/orbit-4` | $1 | overall:S(158) | sw:S",
      "- `lab/orbit-5` | $9 | overall:S(170) | arch:S",
    ]);
    const manifests = [manifest("claude", { labs: ["lab"] })];
    const q = quota(lane("claude"));
    const strict = selectModel(q, catalog, {
      capability: "software_eng",
      minTier: "C",
      seed: 1,
      manifests,
    });
    expect(strict.selected).toBeNull();

    const down = selectModel(q, catalog, {
      capability: "software_eng",
      minTier: "S",
      allowDowngrade: true,
      seed: 1,
      manifests,
    });
    expect(down.selected).toMatchObject({
      slug: "lab/orbit-4",
      tier: "F",
      publishedTier: "S",
      supersededBy: "lab/orbit-5",
    });
  });

  it("never lets a cheaper, higher-scoring superseded model displace a current one in a shared quota scope", () => {
    const catalog = miniCatalog([
      "- `lab/solar-3` | $1 | overall:S(170) | sw:S",
      "- `lab/solar-4` | $10 | overall:B(130) | sw:B",
    ]);
    const manifests = [manifest("claude", { labs: ["lab"] })];
    const q = quota(lane("claude"));

    const strict = selectModel(q, catalog, {
      capability: "software_eng",
      minTier: "B",
      full: true,
      seed: 1,
      manifests,
    });
    expect(strict.selected?.slug).toBe("lab/solar-4");
    expect(strict.pool).toHaveLength(1);
    expect(strict.fallbacks).toHaveLength(0);
    expect(strict.excluded).toEqual([
      expect.objectContaining({ id: "solar-3", cause: "below_tier" }),
    ]);

    const down = selectModel(q, catalog, {
      capability: "software_eng",
      minTier: "S",
      allowDowngrade: true,
      full: true,
      seed: 1,
      manifests,
    });
    expect(down.selected?.slug).toBe("lab/solar-4");
    expect(down.fallbacks).toEqual([]);
    expect(down.excluded).toEqual([
      expect.objectContaining({ id: "solar-3", cause: "shared_scope" }),
    ]);
  });

  it("with --allow-downgrade --allow-stale, picks a stale S-C model before a fresh F model", () => {
    const catalog = miniCatalog([
      "- `lab/fresh-4` | $1 | overall:S(170) | sw:S",
      "- `lab/fresh-5` | $9 | overall:A(150) | arch:A",
      "- `lab/stale-1` | $5 | overall:B(130) | sw:B",
    ]);
    const manifests = [
      manifest("claude", { slugs: ["lab/fresh-4", "lab/fresh-5"] }),
      manifest("zai", { slugs: ["lab/stale-1"] }),
    ];
    const resolved = resolveProviderCapabilityModels(catalog, manifests);
    const lanes = quota(lane("claude", 85), lane("zai", 85, { stale: true }));

    const response = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "S",
      allowDowngrade: true,
      allowStale: true,
      full: true,
      seed: 1,
      manifests,
      resolvedModels: resolved,
    });
    expect(response.selected).toMatchObject({
      slug: "lab/stale-1",
      tier: "B",
    });
    expect(response.downgraded).toBe(true);
    expect(
      response.fallbacks.every((model) => model.tier !== "F") ||
        response.fallbacks.findIndex((m) => m.tier === "F") ===
          response.fallbacks.length - 1,
    ).toBe(true);

    // Without --allow-stale the stale lane is gated out, so fresh F can be picked.
    const noStale = selectModel(lanes, catalog, {
      capability: "software_eng",
      minTier: "S",
      allowDowngrade: true,
      full: true,
      seed: 1,
      manifests,
      resolvedModels: resolved,
    });
    expect(noStale.selected?.tier).toBe("F");
  });

  it("reports superseded models on unprobed lanes as below_tier (and non-superseded unprobed ones accurately)", () => {
    const catalog = miniCatalog([
      "- `lab/solar-3` | $1 | overall:S(170) | sw:S",
      "- `lab/solar-4` | $10 | overall:B(130) | sw:B",
    ]);
    const manifestsOnlyOld = [
      manifest("claude", { labs: ["lab"] }),
      manifest("zai", { slugs: ["lab/solar-3"] }),
    ];
    const resolvedOnlyOld = resolveProviderCapabilityModels(
      catalog,
      manifestsOnlyOld,
    );
    const responseOnlyOld = selectModel(quota(lane("claude")), catalog, {
      capability: "software_eng",
      minTier: "S",
      full: true,
      seed: 1,
      manifests: manifestsOnlyOld,
      resolvedModels: resolvedOnlyOld,
      unprobedScope: ["claude", "zai"],
    });
    expect(responseOnlyOld.excluded ?? []).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: "zai", cause: "below_tier" }),
      ]),
    );

    const manifestsBoth = [
      manifest("claude", { labs: ["lab"] }),
      manifest("zai", { slugs: ["lab/solar-3", "lab/solar-4"] }),
    ];
    const resolvedBoth = resolveProviderCapabilityModels(
      catalog,
      manifestsBoth,
    );
    const responseBoth = selectModel(quota(lane("claude")), catalog, {
      capability: "software_eng",
      minTier: "C",
      full: true,
      seed: 1,
      manifests: manifestsBoth,
      resolvedModels: resolvedBoth,
      unprobedScope: ["zai"],
    });
    expect(responseBoth.excluded).toEqual(
      expect.arrayContaining([
        { provider: "zai", id: "solar-3", cause: "below_tier" },
      ]),
    );
  });
});

describe("supersession with overlays", () => {
  function overlayLoaded(entries: unknown[]) {
    const dir = mkdtempSync(join(tmpdir(), "mr-sup-overlay-"));
    try {
      const file = join(dir, "ov.json");
      writeFileSync(
        file,
        JSON.stringify({
          schemaVersion: 1,
          name: "synthetic",
          source: "synthetic",
          entries,
        }),
      );
      return loadOverlays({
        noOverlays: false,
        overlayFiles: [file],
        environment: { MODEL_RUNWAY_OVERLAYS_DIR: dir },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("applies F to overlay-measured rows of superseded models, lets overlay-only models be superseded but not supersede catalog models", () => {
    const base = miniCatalog([
      "- `foo/alpha-5` | $4 | overall:A(145) | sw:A",
      "- `foo/beta-5` | $4 | overall:B(140) | sw:B",
      "- `foo/beta-6` | $4 | overall:C(130) | sw:C",
      "- `foo/gamma-9` | $4 | overall:S(150) | sw:S",
    ]);
    const loaded = overlayLoaded([
      {
        slug: "foo/alpha-6",
        effort: "high",
        ratings: { software_eng: { tier: "S", score: 190 } },
      },
      {
        slug: "foo/beta-5",
        effort: "high",
        ratings: { software_eng: { tier: "S", score: 175 } },
        axisAverageTaskCost: { software_eng: 0.2 },
      },
      {
        slug: "foo/gamma-8",
        effort: "high",
        ratings: { software_eng: { tier: "S", score: 180 } },
      },
    ]);
    const catalog = mergeOverlaysIntoCatalog(base, loaded);
    const manifests = [manifest("claude", { labs: ["foo"] })];
    const resolved = resolveProviderCapabilityModels(catalog, manifests);
    const superseded = computeSupersededBy(resolved);
    const entryFor = (slug: string) =>
      resolved.find((r) => r.slug === slug && r.provider === "claude")!;

    expect(superseded.has(entryFor("foo/alpha-5"))).toBe(false);
    expect(superseded.get(entryFor("foo/beta-5"))).toBe("foo/beta-6");
    expect(superseded.get(entryFor("foo/gamma-8"))).toBe("foo/gamma-9");

    const resp = createCapabilityModelsResponse(
      quota(lane("claude")),
      catalog,
      {
        capability: "software_eng",
        manifests,
        resolvedModels: resolved,
      },
    );
    const betaPublished = resp.models.find(
      (m) => m.slug === "foo/beta-5" && m.effort === undefined,
    )!;
    const betaMeasured = resp.models.find(
      (m) => m.slug === "foo/beta-5" && m.effort === "high",
    )!;
    expect(betaPublished).toMatchObject({
      tier: "F",
      publishedTier: "B",
      supersededBy: "foo/beta-6",
    });
    expect(betaMeasured).toMatchObject({
      tier: "F",
      publishedTier: "S",
      supersededBy: "foo/beta-6",
      score: 175,
      averageTaskCost: 0.2,
      overallTier: "F",
    });
    const gammaMeasured = resp.models.find((m) => m.slug === "foo/gamma-8")!;
    expect(gammaMeasured).toMatchObject({
      tier: "F",
      publishedTier: "S",
      supersededBy: "foo/gamma-9",
    });
    expect(gammaMeasured).not.toHaveProperty("overallTier");
    const alphaRow = resp.models.find((m) => m.slug === "foo/alpha-5")!;
    expect(alphaRow.tier).toBe("A");
    expect(alphaRow).not.toHaveProperty("supersededBy");

    const filtered = createCapabilityModelsResponse(
      quota(lane("claude")),
      catalog,
      {
        capability: "software_eng",
        minTier: "S",
        manifests,
        resolvedModels: resolved,
      },
    );
    const filteredKeys = filtered.models.map(
      (m) => `${m.slug}:${m.effort ?? "pub"}`,
    );
    expect(filteredKeys).not.toContain("foo/beta-5:pub");
    expect(filteredKeys).not.toContain("foo/beta-5:high");
    expect(filteredKeys).not.toContain("foo/gamma-8:high");
    // alpha-5 is published A (below S); overlay-only alpha-6 is not superseded.
    expect(filteredKeys).not.toContain("foo/alpha-5:pub");
    expect(filteredKeys).toContain("foo/alpha-6:high");
    expect(filteredKeys).toContain("foo/gamma-9:pub");

    const sel = selectModel(quota(lane("claude")), catalog, {
      capability: "software_eng",
      minTier: "S",
      full: true,
      seed: 1,
      manifests,
      resolvedModels: resolved,
    });
    const excludedIds = (sel.excluded ?? []).map((e) => e.id);
    expect(excludedIds).toContain("beta-5");
    expect(excludedIds).toContain("gamma-8");
    expect(sel.selected?.slug).toBe("foo/gamma-9");
  });
});

describe("tier F is output-only", () => {
  it("keeps CAPABILITY_TIERS, isCapabilityTier and parseCapabilityTier restricted to S..C", () => {
    expect(CAPABILITY_TIERS).toEqual(["S", "A", "B", "C"]);
    expect(isCapabilityTier("F")).toBe(false);
    expect(parseCapabilityTier("F")).toBeUndefined();
    expect(parseCapabilityTier("f")).toBeUndefined();
    expect(tierRank("F")).toBeLessThan(tierRank("C"));
  });

  it("rejects --tier F and --min-tier F on models and select", () => {
    expect(() => parseModelsFlags(["--tier", "F"])).toThrow(
      /--tier requires S, A, B, or C/,
    );
    expect(() => parseModelsFlags(["--min-tier", "f"])).toThrow(
      /--min-tier requires S, A, B, or C/,
    );
    expect(() =>
      parseSelectFlags(["--capability", "sw", "--tier", "F"]),
    ).toThrow(/--tier requires S, A, B, or C/);
  });

  it("rejects overlay tier F and ignores catalog tier F tokens", () => {
    expect(() =>
      validateOverlay({
        schemaVersion: 1,
        name: "bad",
        source: "test",
        entries: [
          {
            slug: "lab/model-5",
            effort: "high",
            ratings: { software_eng: { tier: "F", score: 10 } },
          },
        ],
      }),
    ).toThrow(/must be S, A, B, or C/);

    expect(() =>
      parseCapabilitiesMarkdown(
        [
          "# Model Capabilities Routing Guide (`2026-12`, updated 2026-12-09)",
          "## 3. Active Model Quick Reference",
          "- `lab/model-5` | $4 | overall:F(100) | sw:F",
        ].join("\n"),
      ),
    ).toThrow(/No models found/);

    const withSwF = miniCatalog([
      "- `lab/model-5` | $4 | overall:B(120) | sw:F",
    ]);
    expect(withSwF.models[0]!.ratings.software_eng).toBeUndefined();
  });
});

describe("models and select commands with supersession", () => {
  function writeCmdCatalog(dir: string): string {
    const path = join(dir, "capabilities.md");
    writeFileSync(
      path,
      [
        "# Model Capabilities Routing Guide (`2026-12`, updated 2026-12-09)",
        "",
        "## 3. Active Model Quick Reference",
        "",
        "- `anthropic/claude-quartz-5` | $2 | eff:high | overall:S(165) | sw:S arch:A",
        "- `anthropic/claude-quartz-6` | $8 | eff:high | overall:C(130) | arch:C",
        "",
      ].join("\n"),
      "utf8",
    );
    return path;
  }

  it("lists superseded rows last, filters them with --tier C, emits JSON fields and TOON F/supersededBy, and leaves capabilities.md untouched", async () => {
    const dir = useSandbox();
    const capPath = writeCmdCatalog(dir);
    const before = readFileSync(capPath, "utf8");
    PROVIDERS.claude = stubProvider("claude", lane("claude", 85));

    const sorted = JSON.parse(
      await modelsCommand(
        [
          "--provider",
          "claude",
          "--capabilities",
          capPath,
          "--sort",
          "tier",
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    );
    expect(sorted.models.map((m: CapabilityModelRecord) => m.id)).toEqual([
      "claude-quartz-6",
      "claude-quartz-5",
    ]);
    const q5 = sorted.models.find(
      (m: CapabilityModelRecord) => m.id === "claude-quartz-5",
    );
    expect(q5).toMatchObject({
      tier: "F",
      publishedTier: "S",
      supersededBy: "anthropic/claude-quartz-6",
      overallTier: "F",
      overallScore: 165,
      score: 165,
      blendedPrice: 2,
    });
    const q6 = sorted.models.find(
      (m: CapabilityModelRecord) => m.id === "claude-quartz-6",
    );
    expect(q6.tier).toBe("C");
    expect(q6).not.toHaveProperty("supersededBy");
    expect(q6).not.toHaveProperty("publishedTier");

    const defaultOrder = JSON.parse(
      await modelsCommand(
        ["--provider", "claude", "--capabilities", capPath, "--json"],
        { binPath: "model-runway" },
      ),
    );
    expect(defaultOrder.models.map((m: CapabilityModelRecord) => m.id)).toEqual(
      ["claude-quartz-6", "claude-quartz-5"],
    );

    const tierC = JSON.parse(
      await modelsCommand(
        [
          "--provider",
          "claude",
          "--capabilities",
          capPath,
          "--tier",
          "C",
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    );
    expect(tierC.models.map((m: CapabilityModelRecord) => m.id)).toEqual([
      "claude-quartz-6",
    ]);

    // quartz-6 has no software_eng rating, yet still supersedes quartz-5 on it.
    const swModels = JSON.parse(
      await modelsCommand(
        [
          "--provider",
          "claude",
          "--capabilities",
          capPath,
          "--capability",
          "software_eng",
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    );
    expect(swModels.models).toHaveLength(1);
    expect(swModels.models[0]).toMatchObject({
      id: "claude-quartz-5",
      tier: "F",
      publishedTier: "S",
      supersededBy: "anthropic/claude-quartz-6",
    });

    const toon = await modelsCommand(
      ["--provider", "claude", "--capabilities", capPath, "--sort", "tier"],
      { binPath: "model-runway" },
    );
    expect(toon).toContain("supersededBy");
    const q5Line = toon
      .split("\n")
      .find((line) => line.includes("claude-quartz-5"))!;
    expect(q5Line).toContain("F");
    expect(q5Line).toContain("anthropic/claude-quartz-6");

    expect(readFileSync(capPath, "utf8")).toBe(before);
  });

  it("two providers where only one serves the newer version: older wins on the other provider", async () => {
    const dir = useSandbox();
    const capPath = join(dir, "capabilities.md");
    writeFileSync(
      capPath,
      [
        "# Model Capabilities Routing Guide (`2026-12`, updated 2026-12-09)",
        "",
        "## 3. Active Model Quick Reference",
        "",
        "- `anthropic/claude-quartz-5` | $2 | overall:S(165) | sw:S",
        "- `anthropic/claude-quartz-6` | $8 | overall:B(130) | sw:B",
        "",
      ].join("\n"),
      "utf8",
    );
    writeJson(join(dir, "config/model-runway/config.json"), {
      capabilities: {
        providers: {
          codex: { labs: [], slugs: ["anthropic/claude-quartz-5"] },
        },
      },
    });
    PROVIDERS.claude = stubProvider("claude", lane("claude", 85));
    PROVIDERS.codex = stubProvider("codex", lane("codex", 85));

    const out = JSON.parse(
      await selectCommand(
        [
          "--provider",
          "claude,codex",
          "--capability",
          "software_eng",
          "--tier",
          "S",
          "--capabilities",
          capPath,
          "--no-overlays",
          "--full",
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    ) as SelectResponse;
    expect(out.selected).toMatchObject({
      provider: "codex",
      slug: "anthropic/claude-quartz-5",
      tier: "S",
    });
    expect(out.excluded).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider: "claude",
          id: "claude-quartz-5",
          cause: "below_tier",
        }),
      ]),
    );
    expect(
      out.excluded?.some(
        (e) => e.provider === "codex" && e.id === "claude-quartz-5",
      ),
    ).toBe(false);
  });

  it("does not probe a provider whose only tier-eligible models are superseded in strict select, reporting below_tier, and probes it under --allow-downgrade", async () => {
    const dir = useSandbox();
    const capPath = writeCmdCatalog(dir);
    let claudeFetches = 0;
    PROVIDERS.claude = stubProvider("claude", lane("claude", 85), () => {
      claudeFetches++;
    });

    const strictOut = JSON.parse(
      await selectCommand(
        [
          "--provider",
          "claude",
          "--capability",
          "software_eng",
          "--tier",
          "C",
          "--capabilities",
          capPath,
          "--no-overlays",
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    ) as SelectResponse;
    expect(claudeFetches).toBe(0);
    expect(strictOut.selected).toBeNull();
    expect(strictOut.reason).toBe("no_eligible_model");
    expect(strictOut.excluded).toEqual([
      { provider: "claude", id: "claude-quartz-5", cause: "below_tier" },
    ]);

    const downOut = JSON.parse(
      await selectCommand(
        [
          "--provider",
          "claude",
          "--capability",
          "software_eng",
          "--tier",
          "S",
          "--allow-downgrade",
          "--capabilities",
          capPath,
          "--no-overlays",
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    ) as SelectResponse;
    expect(claudeFetches).toBe(1);
    expect(downOut.selected).toMatchObject({
      id: "claude-quartz-5",
      tier: "F",
      publishedTier: "S",
      supersededBy: "anthropic/claude-quartz-6",
    });
    expect(downOut.downgraded).toBe(true);
  });

  it.each([false, true])(
    "resolves collision consistently in models and select commands (efforts=%s)",
    async (efforts) => {
      for (const reverse of [false, true]) {
        const dir = useSandbox();
        const capPath = join(dir, "capabilities.md");
        const lines = [
          "- `anthropic/claude-quartz-5` | $2 | eff:high | overall:S(165) | sw:S",
          "- `anthropic/claude-quartz-6` | $8 | eff:high | overall:A(140) | sw:A",
        ];
        writeFileSync(
          capPath,
          [
            "# Model Capabilities Routing Guide (`2026-12`, updated 2026-12-09)",
            "## 3. Active Model Quick Reference",
            ...(reverse ? lines.reverse() : lines),
          ].join("\n"),
        );
        const modelOverrides = efforts
          ? [
              {
                provider: "claude",
                slug: "anthropic/claude-quartz-5",
                effortIds: { high: "shared" },
              },
              {
                provider: "claude",
                slug: "anthropic/claude-quartz-6",
                effortIds: { high: "shared" },
              },
            ]
          : [
              {
                provider: "claude",
                slug: "anthropic/claude-quartz-5",
                id: "claude-quartz-6",
              },
            ];
        writeJson(join(dir, "config/model-runway/config.json"), {
          capabilities: { modelOverrides },
        });
        const overlay = join(dir, "overlay.json");
        writeJson(overlay, {
          schemaVersion: 1,
          name: "synthetic",
          source: "test",
          entries: [
            {
              slug: "anthropic/claude-quartz-5",
              effort: "high",
              ratings: { software_eng: { tier: "S", score: 180 } },
            },
          ],
        });
        PROVIDERS.claude = stubProvider("claude", lane("claude"));
        const args = [
          "--provider",
          "claude",
          "--capabilities",
          capPath,
          "--capability",
          "software_eng",
          "--overlay",
          overlay,
          "--full",
          "--json",
        ];
        const models = JSON.parse(
          await modelsCommand(args, { binPath: "model-runway" }),
        );
        expect(models.models.map((m: CapabilityModelRecord) => m.slug)).toEqual(
          ["anthropic/claude-quartz-6"],
        );
        expect(models.unmatchedOverlays).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ slug: "anthropic/claude-quartz-5" }),
          ]),
        );
        const selected = JSON.parse(
          await selectCommand([...args, "--tier", "C"], {
            binPath: "model-runway",
          }),
        ) as SelectResponse;
        expect(selected.selected).toMatchObject({
          slug: "anthropic/claude-quartz-6",
          tier: "A",
        });
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("rejects --tier F through the commands", async () => {
    await expect(
      modelsCommand(["--tier", "F"], { binPath: "model-runway" }),
    ).rejects.toThrow(/--tier requires S, A, B, or C/);
    await expect(
      selectCommand(["--capability", "sw", "--tier", "F"], {
        binPath: "model-runway",
      }),
    ).rejects.toThrow(/--tier requires S, A, B, or C/);
  });
});
