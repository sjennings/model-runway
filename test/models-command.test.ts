import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseModelsFlags } from "../src/args.js";
import { main } from "../src/cli.js";
import { modelsCommand } from "../src/commands.js";
import { PROVIDERS } from "../src/providers/index.js";
import type {
  CapabilityModelsResponse,
  ProviderAdapter,
  ProviderId,
  ProviderQuota,
} from "../src/types.js";

const FIXTURE_PATH = resolve(import.meta.dirname, "fixtures/capabilities.md");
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

function useModelsSandbox(): string {
  sandboxDir = mkdtempSync(join(tmpdir(), "model-runway-models-ids-"));
  process.env.XDG_CACHE_HOME = join(sandboxDir, "cache");
  process.env.XDG_CONFIG_HOME = join(sandboxDir, "config");
  vi.stubEnv("MODEL_RUNWAY_OVERLAYS_DIR", join(sandboxDir, "overlay-dir"));
  delete process.env.MODEL_RUNWAY_OVERLAYS;
  return sandboxDir;
}

function writeSandboxJson(path: string, value: unknown): void {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2), "utf8");
}

function stubProvider(
  id: ProviderId,
  quota: ProviderQuota,
  onFetch?: () => void,
): ProviderAdapter {
  return {
    id,
    label: id,
    async fetchQuota() {
      onFetch?.();
      return quota;
    },
    async inspectAuth() {
      return { provider: id, sources: [] };
    },
  };
}

function freshLane(provider: ProviderId, rem = 80): ProviderQuota {
  return {
    provider,
    label: provider,
    windows: [
      {
        id: provider === "agy" ? "gemini_5h" : "five_hour",
        label: "session",
        kind: "session",
        percentRemaining: rem,
        percentUsed: 100 - rem,
        windowSeconds: 18_000,
        resetsAt: new Date(Date.now() + 3 * 3600 * 1000).toISOString(),
      },
    ],
    state: { status: "fresh", stale: false },
  };
}

function failedLane(provider: ProviderId): ProviderQuota {
  return {
    provider,
    label: provider,
    windows: [],
    state: { status: "auth_required", stale: false, error: "not logged in" },
  };
}

async function captureCli(argv: string[]): Promise<string> {
  const chunks: string[] = [];
  await main({
    argv,
    binPath: "model-runway",
    stdout: {
      write(chunk) {
        chunks.push(String(chunk));
        return true;
      },
    },
  });
  return chunks.join("");
}

describe("parseModelsFlags", () => {
  it("parses --capability, --tier, --min-tier, --capabilities, and --sort", () => {
    expect(
      parseModelsFlags([
        "--capability",
        "software_eng",
        "--tier",
        "A",
        "--capabilities",
        "/tmp/cap.md",
        "--sort",
        "tier",
      ]),
    ).toMatchObject({
      capability: "software_eng",
      minTier: "A",
      capabilities: "/tmp/cap.md",
      sort: "tier",
    });
    expect(parseModelsFlags(["--min-tier=s"]).minTier).toBe("S");
    expect(parseModelsFlags(["--sort=score"]).sort).toBe("score");
    expect(parseModelsFlags(["--sort=runway"]).sort).toBe("runway");
  });

  it("rejects removed flags (--intelligence, --difficulty, --min-score, --benchmarks)", () => {
    for (const flag of [
      ["--intelligence", "high"],
      ["--difficulty", "medium"],
      ["--min-score", "50"],
      ["--benchmarks", "b.json"],
    ]) {
      expect(() => parseModelsFlags(flag)).toThrow(/unknown argument/);
    }
  });

  it("rejects invalid --tier / --min-tier and --sort values", () => {
    expect(() => parseModelsFlags(["--tier", "high"])).toThrow(
      /--tier requires S, A, B, or C/,
    );
    expect(() => parseModelsFlags(["--min-tier", "D"])).toThrow(
      /--min-tier requires S, A, B, or C/,
    );
    expect(() => parseModelsFlags(["--sort", "cost"])).toThrow(
      /--sort requires a supported comparator/,
    );
  });
});

describe("modelsCommand with capabilities.md", () => {
  it("evaluates global models with --tier and renders JSON and TOON", async () => {
    let claudeFetched = 0;
    let codexFetched = 0;
    PROVIDERS.claude = stubProvider("claude", freshLane("claude", 85), () => {
      claudeFetched++;
    });
    PROVIDERS.codex = stubProvider("codex", freshLane("codex", 90), () => {
      codexFetched++;
    });

    const jsonRaw = await modelsCommand(
      [
        "--provider",
        "claude,codex",
        "--tier",
        "S",
        "--capabilities",
        FIXTURE_PATH,
        "--sort",
        "tier",
        "--json",
      ],
      { binPath: "model-runway" },
    );
    expect(claudeFetched).toBe(1);
    expect(codexFetched).toBe(1);

    const parsed = JSON.parse(jsonRaw) as CapabilityModelsResponse;
    expect(parsed.capability).toBe("global");
    expect(parsed.minTier).toBe("S");
    expect(parsed.capabilities.taxonomy).toBe("2026-12");
    expect(parsed.models.map((m) => m.id)).toEqual([
      "claude-fable-5-2",
      "claude-opus-5-5",
      "gpt-6.2-astra",
    ]);

    const toon = await modelsCommand(
      [
        "--provider",
        "claude",
        "--capability",
        "sw",
        "--min-tier",
        "S",
        "--capabilities",
        FIXTURE_PATH,
      ],
      { binPath: "model-runway" },
    );
    expect(toon).toContain("capabilitiesTaxonomy: 2026-12");
    expect(toon).toContain("capability: software_eng");
    expect(toon).toContain("minTier: S");
    expect(toon).toContain("claude-fable-5-2");
    expect(toon).toContain("claude-sonnet-5-5");
  });

  it("reports unknown and uncalibrated capabilities with helpful hints", async () => {
    await expect(
      modelsCommand(
        ["--capability", "code_review", "--capabilities", FIXTURE_PATH],
        { binPath: "model-runway" },
      ),
    ).rejects.toThrow(/Unknown or unmapped capability "code_review"/);
  });

  it("errors when --provider has no mapped models for the capability", async () => {
    await expect(
      modelsCommand(
        [
          "--provider",
          "openrouter",
          "--capability",
          "software_eng",
          "--capabilities",
          FIXTURE_PATH,
        ],
        { binPath: "model-runway" },
      ),
    ).rejects.toThrow(/No mapped models for capability "software_eng"/);
  });

  it("sets exitCode 1 when every probed provider failed", async () => {
    PROVIDERS.claude = stubProvider("claude", failedLane("claude"));
    const out = await captureCli([
      "models",
      "--provider",
      "claude",
      "--capabilities",
      FIXTURE_PATH,
      "--json",
    ]);
    expect(JSON.parse(out).models.length).toBeGreaterThan(0);
    expect(process.exitCode).toBe(1);
  });
});

describe("models with effortIds overrides", () => {
  const writeCatalog = (dir: string): string => {
    const path = join(dir, "capabilities.md");
    writeFileSync(
      path,
      [
        "# Model Capabilities Routing Guide (`2026-12`, updated 2026-12-09)",
        "",
        "## 3. Active Model Quick Reference",
        "",
        "- `anthropic/claude-alpha` | $4 | eff:high | overall:A(140) | sw:A",
        "- `anthropic/claude-beta` | $8 | eff:high | overall:B(120) | sw:B",
        "- `anthropic/claude-gamma` | $8 | eff:high | overall:B(120) | sw:B",
        "",
      ].join("\n"),
      "utf8",
    );
    return path;
  };

  it("shows each measured row under its effort launch ID in ladder order and reports taken IDs unmatched", async () => {
    const dir = useModelsSandbox();
    const capabilitiesPath = writeCatalog(dir);
    writeSandboxJson(join(dir, "config/model-runway/config.json"), {
      capabilities: {
        modelOverrides: [
          {
            provider: "claude",
            slug: "anthropic/claude-alpha",
            effortIds: { medium: "zz-alpha-med", high: "aa-alpha-high" },
            efforts: [],
          },
          {
            provider: "claude",
            slug: "anthropic/claude-beta",
            // zz-alpha-med belongs to alpha's medium effort; gamma's primary id
            // belongs to beta's low effort. Alpha and beta come first.
            effortIds: { low: "beta-low", medium: "zz-alpha-med" },
          },
          {
            provider: "claude",
            slug: "anthropic/claude-gamma",
            effortIds: { high: "beta-low" },
          },
        ],
      },
    });
    const overlayPath = join(dir, "overlay.json");
    writeSandboxJson(overlayPath, {
      schemaVersion: 1,
      name: "effort-id overlay",
      source: "synthetic",
      entries: [
        {
          slug: "anthropic/claude-alpha",
          effort: "medium",
          ratings: { software_eng: { tier: "A", score: 81 } },
          axisAverageTaskCost: { software_eng: 0.4 },
        },
        {
          slug: "anthropic/claude-alpha",
          effort: "high",
          ratings: { software_eng: { tier: "S", score: 91 } },
          axisAverageTaskCost: { software_eng: 1.2 },
        },
        {
          slug: "anthropic/claude-alpha",
          effort: "low",
          ratings: { software_eng: { tier: "C", score: 40 } },
        },
        {
          slug: "anthropic/claude-beta",
          effort: "medium",
          ratings: { software_eng: { tier: "A", score: 75 } },
        },
        {
          slug: "anthropic/claude-beta",
          effort: "low",
          ratings: { software_eng: { tier: "B", score: 66 } },
        },
        {
          slug: "anthropic/claude-gamma",
          effort: "high",
          ratings: { software_eng: { tier: "S", score: 93 } },
        },
      ],
    });
    PROVIDERS.claude = stubProvider("claude", freshLane("claude", 85));

    const response = JSON.parse(
      await modelsCommand(
        [
          "--provider",
          "claude",
          "--capability",
          "software_eng",
          "--capabilities",
          capabilitiesPath,
          "--overlay",
          overlayPath,
          "--full",
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    ) as CapabilityModelsResponse & {
      unmatchedOverlays?: Array<{ slug: string; effort: string }>;
    };

    const alphaRows = response.models.filter(
      (m) => m.slug === "anthropic/claude-alpha",
    );
    expect(alphaRows.map((m) => [m.id, m.effort])).toEqual([
      ["claude-alpha", undefined],
      ["zz-alpha-med", "medium"],
      ["aa-alpha-high", "high"],
    ]);

    // Beta keeps `low` (beta-low); its `medium` effort's ID was already taken
    // by alpha, so beta cannot offer `zz-alpha-med`.
    const betaRows = response.models.filter(
      (m) => m.slug === "anthropic/claude-beta",
    );
    expect(betaRows.map((m) => [m.id, m.effort])).toEqual([
      ["claude-beta", undefined],
      ["beta-low", "low"],
    ]);

    // Gamma's only effort ID (`beta-low`) was already taken by beta, so gamma's
    // measured effort is never offered under it.
    const gammaMeasured = response.models.filter(
      (m) => m.slug === "anthropic/claude-gamma" && m.effort !== undefined,
    );
    expect(gammaMeasured).toEqual([]);

    const allIds = response.models.map((m) => m.id);
    expect(allIds.filter((id) => id === "zz-alpha-med")).toHaveLength(1);
    expect(allIds.filter((id) => id === "beta-low")).toHaveLength(1);

    const unmatched = response.unmatchedOverlays ?? [];
    expect(unmatched).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          slug: "anthropic/claude-alpha",
          effort: "low",
        }),
        expect.objectContaining({
          slug: "anthropic/claude-beta",
          effort: "medium",
        }),
        expect.objectContaining({
          slug: "anthropic/claude-gamma",
          effort: "high",
        }),
      ]),
    );
    expect(unmatched).toHaveLength(3);
  });

  it("allows a measured effort to launch under the override's own config.json id (models)", async () => {
    const dir = useModelsSandbox();
    const capabilitiesPath = join(dir, "capabilities.md");
    writeFileSync(
      capabilitiesPath,
      [
        "# Model Capabilities Routing Guide (`2026-12`, updated 2026-12-09)",
        "",
        "## 3. Active Model Quick Reference",
        "",
        "- `google/gemini-q` | $4 | eff:high | overall:A(140) | sw:A",
        "",
      ].join("\n"),
      "utf8",
    );
    writeSandboxJson(join(dir, "config/model-runway/config.json"), {
      capabilities: {
        modelOverrides: [
          {
            provider: "agy",
            slug: "google/gemini-q",
            id: "gemini-q-high",
            efforts: [],
            effortIds: {
              medium: "gemini-q-medium",
              high: "gemini-q-high",
            },
          },
        ],
      },
    });
    const overlayPath = join(dir, "overlay.json");
    writeSandboxJson(overlayPath, {
      schemaVersion: 1,
      name: "shared id overlay",
      source: "synthetic",
      entries: [
        {
          slug: "google/gemini-q",
          effort: "medium",
          ratings: { software_eng: { tier: "A", score: 82 } },
        },
        {
          slug: "google/gemini-q",
          effort: "high",
          ratings: { software_eng: { tier: "S", score: 95 } },
        },
      ],
    });
    PROVIDERS.agy = stubProvider("agy", freshLane("agy", 85));

    const response = JSON.parse(
      await modelsCommand(
        [
          "--provider",
          "agy",
          "--capability",
          "software_eng",
          "--capabilities",
          capabilitiesPath,
          "--overlay",
          overlayPath,
          "--full",
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    ) as CapabilityModelsResponse & {
      unmatchedOverlays?: Array<{ slug: string; effort: string }>;
    };

    expect(response.models.map((m) => [m.id, m.effort, m.tier])).toEqual([
      ["gemini-q-high", undefined, "A"],
      ["gemini-q-medium", "medium", "A"],
      ["gemini-q-high", "high", "S"],
    ]);
    expect(response.unmatchedOverlays).toBeUndefined();
  });
});
