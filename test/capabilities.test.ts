import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CAPABILITIES_ENV,
  CAPABILITIES_URL,
  availableCapabilityAxes,
  capabilityProvidersFor,
  loadCapabilities,
  meetsTier,
  normalizeCapabilityAxis,
  parseCapabilitiesMarkdown,
  parseCapabilityTier,
  resolveCapabilitiesSource,
  resolveProviderCapabilityModels,
  tierRank,
} from "../src/capabilities.js";
import {
  DEFAULT_SELECTION_CONFIG,
  loadModelRunwayConfig,
  validateSelectionConfig,
} from "../src/config.js";
import { getActiveProviderManifests } from "../src/providers/manifest.js";

const FIXTURE_PATH = resolve(import.meta.dirname, "fixtures/capabilities.md");
const FIXTURE_MD = readFileSync(FIXTURE_PATH, "utf8");

let tempDir: string | undefined;

afterEach(() => {
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = undefined;
});

function makeTempDir(): string {
  tempDir = mkdtempSync(join(tmpdir(), "model-runway-capabilities-"));
  return tempDir;
}

describe("tier and axis helpers", () => {
  it("ranks tiers S > A > B > C and checks meetsTier", () => {
    expect(tierRank("S")).toBeGreaterThan(tierRank("A"));
    expect(tierRank("A")).toBeGreaterThan(tierRank("B"));
    expect(tierRank("B")).toBeGreaterThan(tierRank("C"));

    expect(meetsTier("S", "S")).toBe(true);
    expect(meetsTier("A", "S")).toBe(false);
    expect(meetsTier("S", "A")).toBe(true);
    expect(meetsTier("B", "B")).toBe(true);
    expect(meetsTier("C", "B")).toBe(false);
  });

  it("parses tiers case-insensitively and rejects invalid strings", () => {
    expect(parseCapabilityTier("s")).toBe("S");
    expect(parseCapabilityTier(" A ")).toBe("A");
    expect(parseCapabilityTier("b")).toBe("B");
    expect(parseCapabilityTier("C")).toBe("C");
    expect(parseCapabilityTier("D")).toBeUndefined();
    expect(parseCapabilityTier("high")).toBeUndefined();
    expect(parseCapabilityTier("")).toBeUndefined();
  });

  it("normalizes short codes and canonical axis names", () => {
    expect(normalizeCapabilityAxis("sw")).toBe("software_eng");
    expect(normalizeCapabilityAxis("SOFTWARE_ENG")).toBe("software_eng");
    expect(normalizeCapabilityAxis("arch")).toBe("architecture");
    expect(normalizeCapabilityAxis("term")).toBe("terminal_ops");
    expect(normalizeCapabilityAxis("overall")).toBe("global");
    expect(normalizeCapabilityAxis("fg")).toBe("fast_grunt");
    expect(normalizeCapabilityAxis("hor")).toBe("long_horizon");
    expect(normalizeCapabilityAxis("custom_axis")).toBe("custom_axis");
  });
});

describe("parseCapabilitiesMarkdown", () => {
  it("parses header, axes, Section 1 scores, Section 3 quick reference, effort notes, and uncalibrated axes", () => {
    const catalog = parseCapabilitiesMarkdown(FIXTURE_MD, FIXTURE_PATH);
    expect(catalog.taxonomy).toBe("2026-12");
    expect(catalog.updated).toBe("2026-12-09");
    expect(catalog.source).toBe(FIXTURE_PATH);
    expect(catalog.uncalibratedAxes).toEqual(["code_review", "long_context"]);
    expect(catalog.axes.software_eng).toEqual({
      id: "software_eng",
      title: "Software engineering",
      description:
        "Implementation, debugging, refactoring, multi-file repo maintenance",
    });

    const fable = catalog.models.find(
      (m) => m.slug === "anthropic/claude-fable-5-2",
    );
    expect(fable).toMatchObject({
      slug: "anthropic/claude-fable-5-2",
      lab: "anthropic",
      model: "claude-fable-5-2",
      blendedPrice: 16,
      evaluatedEffort: "max",
      openWeights: false,
      overall: { tier: "S", provisional: false, score: 157 },
    });
    expect(fable?.ratings.global).toEqual({
      tier: "S",
      provisional: false,
      score: 157,
    });
    expect(fable?.ratings.software_eng).toEqual({
      tier: "S",
      provisional: false,
      score: 159,
    });
    expect(fable?.ratings.architecture).toEqual({
      tier: "S",
      provisional: false,
      score: 155,
    });

    const astra = catalog.models.find((m) => m.slug === "openai/gpt-6.2-astra");
    expect(astra).toMatchObject({
      evaluatedEffort: "max",
      recommendedDefaultEffort: "medium",
      recommendedEfforts: { architecture: "high", terminal_ops: "high" },
    });
    expect(astra?.effortNote).toContain("Medium captures nearly all");

    // Provisional markers and open-weights flags are preserved, and fast_grunt
    // keeps its Section 3 `fg:S` tier instead of Section 1's `overall A 145`.
    const ember = catalog.models.find((m) => m.slug === "meta/muse-ember-1.1");
    expect(ember?.ratings.software_eng).toEqual({
      tier: "A",
      provisional: true,
      score: 144,
    });
    expect(ember?.ratings.fast_grunt).toEqual({
      tier: "S",
      provisional: false,
    });

    const kimi = catalog.models.find(
      (m) => m.slug === "moonshotai/kimi-k3.1-pro",
    );
    expect(kimi?.openWeights).toBe(true);
    expect(kimi?.ratings.terminal_ops).toEqual({
      tier: "A",
      provisional: true,
    });
    expect(kimi?.ratings.software_eng).toEqual({
      tier: "A",
      provisional: false,
      score: 149,
    });

    expect(availableCapabilityAxes(catalog)[0]).toBe("global");
    expect(availableCapabilityAxes(catalog)).toContain("software_eng");
  });

  it("fails loudly when no models are present", () => {
    expect(() =>
      parseCapabilitiesMarkdown("# Empty doc\nNothing here.", "empty.md"),
    ).toThrow(/No models found/);
  });
});

describe("resolveCapabilitiesSource and loadCapabilities", () => {
  it("resolves source in precedence order: explicit > env > config > default URL", () => {
    expect(resolveCapabilitiesSource(undefined, undefined, {})).toBe(
      CAPABILITIES_URL,
    );
    expect(resolveCapabilitiesSource(undefined, "/cfg/cap.md", {})).toBe(
      "/cfg/cap.md",
    );
    expect(
      resolveCapabilitiesSource(undefined, "/cfg/cap.md", {
        [CAPABILITIES_ENV]: "/env/cap.md",
      }),
    ).toBe("/env/cap.md");
    expect(
      resolveCapabilitiesSource("/flag/cap.md", "/cfg/cap.md", {
        [CAPABILITIES_ENV]: "/env/cap.md",
      }),
    ).toBe("/flag/cap.md");
  });

  it("loads a local capabilities.md file without network access", async () => {
    const fetchMock = vi.fn();
    const catalog = await loadCapabilities({
      source: FIXTURE_PATH,
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(catalog.models.length).toBeGreaterThan(10);
    expect(catalog.stale).toBeUndefined();
  });

  it("fetches remote capabilities.md, caches on disk, reuses within TTL, revalidates with 304, and falls back to stale cache when offline", async () => {
    const dir = makeTempDir();
    const cachePath = join(dir, "capabilities-cache.json");
    const url = "https://primeradiant.com/model-capabilities/capabilities.md";
    let nowMs = Date.parse("2026-12-10T00:00:00.000Z");

    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(FIXTURE_MD, {
          status: 200,
          headers: {
            etag: '"v1"',
            "last-modified": "Wed, 09 Dec 2026 22:01:37 GMT",
          },
        }),
      )
      .mockImplementationOnce(async (_url: unknown, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        expect(headers.get("if-none-match")).toBe('"v1"');
        return new Response(null, { status: 304 });
      })
      .mockRejectedValueOnce(new Error("network offline"));

    // 1. Initial fetch populates cache
    const first = await loadCapabilities({
      source: url,
      cachePath,
      ttlSeconds: 3600,
      fetchFn: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(first.taxonomy).toBe("2026-12");
    expect(first.stale).toBeUndefined();

    // 2. Within TTL: served directly from cache, zero network calls
    nowMs += 1800 * 1000;
    const second = await loadCapabilities({
      source: url,
      cachePath,
      ttlSeconds: 3600,
      fetchFn: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(second.models.length).toBe(first.models.length);

    // 3. Past TTL: sends If-None-Match and handles 304 Not Modified
    nowMs += 3600 * 1000;
    const third = await loadCapabilities({
      source: url,
      cachePath,
      ttlSeconds: 3600,
      fetchFn: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(third.stale).toBeUndefined();

    // 4. Past TTL again while offline: falls back to cached copy marked stale
    nowMs += 7200 * 1000;
    const fourth = await loadCapabilities({
      source: url,
      cachePath,
      ttlSeconds: 3600,
      fetchFn: fetchMock as unknown as typeof fetch,
      now: () => nowMs,
    });
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fourth.stale).toBe(true);
    expect(fourth.models.length).toBe(first.models.length);
  });

  it("rejects insecure non-localhost HTTP URLs", async () => {
    await expect(
      loadCapabilities({ source: "http://example.com/capabilities.md" }),
    ).rejects.toThrow(/https:\/\//);
  });
});

describe("resolveProviderCapabilityModels", () => {
  it("maps labs from bundled manifests and applies modelRules and config overrides", () => {
    const catalog = parseCapabilitiesMarkdown(FIXTURE_MD, FIXTURE_PATH);
    const manifests = getActiveProviderManifests();
    const resolved = resolveProviderCapabilityModels(catalog, manifests, {
      providers: {
        openrouter: { labs: ["meta"], idFormat: "slug" },
      },
      modelOverrides: [
        {
          provider: "agy",
          slug: "google/gemini-4-neon",
          id: "gemini-neon",
          scope: "gemini",
        },
      ],
    });

    const fable = resolved.find(
      (m) => m.provider === "claude" && m.id === "claude-fable-5-2",
    );
    expect(fable?.windowIds).toEqual(["model:fable"]);

    const neon = resolved.find(
      (m) => m.provider === "agy" && m.id === "gemini-neon",
    );
    expect(neon?.scope).toBe("gemini");
    expect(neon?.explicitJoin).toBe(true);

    const hydrogen = resolved.find(
      (m) => m.provider === "agy" && m.id === "gemini-4-hydrogen",
    );
    expect(hydrogen?.scope).toBe("gemini");
    expect(hydrogen?.explicitJoin).toBeUndefined();

    const emberOnOpenRouter = resolved.find(
      (m) => m.provider === "openrouter" && m.id === "meta/muse-ember-1.1",
    );
    expect(emberOnOpenRouter).toBeDefined();

    // Providers for software_eng tier S in manifest order: claude, codex, agy
    expect(
      capabilityProvidersFor(resolved, "software_eng", manifests, "S"),
    ).toEqual(["claude", "codex", "agy"]);
  });
});

describe("loadModelRunwayConfig and validateSelectionConfig", () => {
  it("returns defaults when config.json does not exist", () => {
    const dir = makeTempDir();
    const cfg = loadModelRunwayConfig(join(dir, "missing.json"));
    expect(cfg.selection).toEqual(DEFAULT_SELECTION_CONFIG);
    expect(cfg.capabilities).toEqual({});
  });

  it("loads selection and capabilities settings from config.json", () => {
    const dir = makeTempDir();
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "config.json");
    writeFileSync(
      file,
      JSON.stringify({
        tui: { show: "used" },
        selection: {
          minRunwaySeconds: 1800,
          minPercentRemaining: 10,
          spendPriorityBands: { surplus: 0.4, tight: -0.1 },
          costRelativeTolerance: 0.15,
        },
        capabilities: {
          source: "/local/capabilities.md",
          ttlSeconds: 300,
          providers: {
            openrouter: { labs: ["*"], idFormat: "slug" },
          },
        },
      }),
    );
    const cfg = loadModelRunwayConfig(file);
    expect(cfg.selection.minRunwaySeconds).toBe(1800);
    expect(cfg.selection.minPercentRemaining).toBe(10);
    expect(cfg.selection.spendPriorityBands).toEqual({
      surplus: 0.4,
      tight: -0.1,
    });
    expect(cfg.capabilities.source).toBe("/local/capabilities.md");
    expect(cfg.capabilities.ttlSeconds).toBe(300);
    expect(cfg.capabilities.providers?.openrouter?.idFormat).toBe("slug");
  });

  it("rejects invalid selection values", () => {
    expect(() => validateSelectionConfig({ minPercentRemaining: 120 })).toThrow(
      /minPercentRemaining/,
    );
    expect(() =>
      validateSelectionConfig({
        spendPriorityBands: { surplus: -0.5, tight: 0.5 },
      }),
    ).toThrow(/tight <= surplus/);
    expect(() => validateSelectionConfig({ unknownKey: 1 })).toThrow(
      /not a supported selection setting/,
    );
  });
});
