import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseSelectFlags } from "../src/args.js";
import { main } from "../src/cli.js";
import { execFileText } from "../src/lib/process.js";
import { PROVIDERS } from "../src/providers/index.js";
import type {
  ProviderAdapter,
  ProviderId,
  ProviderQuota,
  SelectResponse,
} from "../src/types.js";

vi.mock("../src/lib/process.js", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("../src/lib/process.js")>();
  return { ...original, execFileText: vi.fn() };
});

const FIXTURE_PATH = resolve(import.meta.dirname, "fixtures/capabilities.md");
const originalProviders = { ...PROVIDERS };
const originalCacheHome = process.env.XDG_CACHE_HOME;
const originalConfigHome = process.env.XDG_CONFIG_HOME;

let tempDir: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(execFileText).mockReset();
  Object.assign(PROVIDERS, originalProviders);
  if (originalCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = originalCacheHome;
  if (originalConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = originalConfigHome;
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = undefined;
  process.exitCode = undefined;
});

function useSandbox(): string {
  tempDir = mkdtempSync(join(tmpdir(), "model-runway-select-cmd-"));
  process.env.XDG_CACHE_HOME = join(tempDir, "cache");
  process.env.XDG_CONFIG_HOME = join(tempDir, "config");
  return tempDir;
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

function freshSurplus(provider: ProviderId, rem = 85): ProviderQuota {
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
        resetsAt: new Date(Date.now() + 9_000 * 1000).toISOString(),
      },
    ],
    state: { status: "fresh", stale: false },
  };
}

async function capture(argv: string[]): Promise<string> {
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

describe("parseSelectFlags", () => {
  it("parses --capability, --tier / --min-tier, --capabilities, and dispatch flags", () => {
    expect(
      parseSelectFlags([
        "--capability",
        "software_eng",
        "--tier",
        "S",
        "--capabilities",
        FIXTURE_PATH,
        "--dispatch",
        "task-42",
        "--effort",
        "high",
        "--seed",
        "7",
        "--allow-downgrade",
        "--allow-stale",
        "--min-runway",
        "10m",
        "--no-discovery",
      ]),
    ).toMatchObject({
      capability: "software_eng",
      minTier: "S",
      capabilities: FIXTURE_PATH,
      dispatchId: "task-42",
      reserve: true,
      effort: "high",
      seed: 7,
      allowDowngrade: true,
      allowStale: true,
      minRunwaySeconds: 600,
      discovery: false,
    });

    expect(
      parseSelectFlags(["--capability", "arch", "--min-tier=a"]).minTier,
    ).toBe("A");
  });

  it("requires --capability and --tier/--min-tier and rejects removed --difficulty/--benchmarks", () => {
    expect(() => parseSelectFlags(["--tier", "S"])).toThrow(
      /select requires --capability/,
    );
    expect(() => parseSelectFlags(["--capability", "sw"])).toThrow(
      /select requires --tier/,
    );
    expect(() =>
      parseSelectFlags(["--capability", "sw", "--difficulty", "high"]),
    ).toThrow(/unknown argument: --difficulty/);
    expect(() =>
      parseSelectFlags([
        "--capability",
        "sw",
        "--tier",
        "S",
        "--benchmarks",
        "b.json",
      ]),
    ).toThrow(/unknown argument: --benchmarks/);
  });
});

describe("select CLI end-to-end", () => {
  it("selects from capabilities.md, avoids probing sub-tier providers, and renders TOON/JSON", async () => {
    useSandbox();
    let claudeProbed = 0;
    let codexProbed = 0;
    let agyProbed = 0;
    let zaiProbed = 0;

    PROVIDERS.claude = stubProvider(
      "claude",
      freshSurplus("claude", 85),
      () => {
        claudeProbed++;
      },
    );
    PROVIDERS.codex = stubProvider("codex", freshSurplus("codex", 85), () => {
      codexProbed++;
    });
    PROVIDERS.agy = stubProvider("agy", freshSurplus("agy", 85), () => {
      agyProbed++;
    });
    PROVIDERS.zai = stubProvider("zai", freshSurplus("zai", 85), () => {
      zaiProbed++;
    });

    const json = JSON.parse(
      await capture([
        "select",
        "--capability",
        "software_eng",
        "--tier",
        "S",
        "--capabilities",
        FIXTURE_PATH,
        "--seed",
        "1",
        "--json",
      ]),
    ) as SelectResponse;

    expect(claudeProbed).toBe(1);
    expect(codexProbed).toBe(1);
    expect(agyProbed).toBe(1);
    // Z.AI has no S-tier software_eng model, so it is never probed.
    expect(zaiProbed).toBe(0);

    expect(json.capabilities.taxonomy).toBe("2026-12");
    expect(json.query.capability).toBe("software_eng");
    expect(json.query.minTier).toBe("S");
    // claude-sonnet-5-5 ($4) and gpt-6.2-sol ($4) tie on price in the surplus band
    expect(json.pool.map((m) => `${m.provider}/${m.id}`)).toEqual([
      "claude/claude-sonnet-5-5",
      "codex/gpt-6.2-sol",
    ]);
    expect(json.selected).not.toBeNull();

    const toon = await capture([
      "select",
      "--capability",
      "sw",
      "--tier",
      "S",
      "--provider",
      "claude",
      "--capabilities",
      FIXTURE_PATH,
      "--seed",
      "1",
    ]);
    expect(toon).toContain("capabilitiesTaxonomy: 2026-12");
    expect(toon).toContain("capability: software_eng");
    expect(toon).toContain("minTier: S");
    expect(toon).toContain("claude-sonnet-5-5");
  });

  it("reports the collapsed Gemini model in full JSON and text", async () => {
    useSandbox();
    vi.stubEnv("MODEL_RUNWAY_ORCA_MODELS", "0");
    PROVIDERS.agy = stubProvider("agy", freshSurplus("agy"));
    const args = [
      "select",
      "--capability",
      "software_eng",
      "--tier",
      "A",
      "--provider",
      "agy",
      "--capabilities",
      FIXTURE_PATH,
      "--seed",
      "1",
      "--no-discovery",
    ];
    const response = JSON.parse(
      await capture([...args, "--json", "--full"]),
    ) as SelectResponse;

    expect(response.selected?.id).toBe("gemini-4-hydrogen");
    expect(response.pool.map((model) => model.id)).toEqual([
      "gemini-4-hydrogen",
    ]);
    expect(response.fallbacks).toEqual([]);
    expect(response.reason).toBe("through_reset_surplus");
    expect(response.band).toBe("surplus");
    expect(response.excluded).toEqual([
      {
        provider: "agy",
        id: "gemini-4-neon",
        cause: "shared_scope",
        reason: "Quota scope represented by gemini-4-hydrogen",
      },
    ]);

    const text = await capture([...args, "--full"]);
    expect(text).toMatch(
      /^ {2}agy\s+gemini-4-neon\s+shared_scope\s+Quota scope represented by gemini-4-hydrogen$/m,
    );
    const compact = JSON.parse(
      await capture([...args, "--json"]),
    ) as SelectResponse;
    expect(compact.excluded).toBeUndefined();
  });

  it("short-circuits without probing when explicit --provider has no model meeting --tier", async () => {
    useSandbox();
    let zaiProbed = 0;
    PROVIDERS.zai = stubProvider("zai", freshSurplus("zai", 85), () => {
      zaiProbed++;
    });

    const json = JSON.parse(
      await capture([
        "select",
        "--provider",
        "zai",
        "--capability",
        "software_eng",
        "--tier",
        "S",
        "--capabilities",
        FIXTURE_PATH,
        "--json",
      ]),
    ) as SelectResponse;

    expect(zaiProbed).toBe(0);
    expect(json.selected).toBeNull();
    expect(json.reason).toBe("no_eligible_model");
    expect(json.excluded).toEqual([
      { provider: "zai", id: "glm-5.3-flash", cause: "below_tier" },
      { provider: "zai", id: "glm-5.4", cause: "below_tier" },
    ]);
    expect(process.exitCode).toBeUndefined();
  });

  it("holds quota for --dispatch, reflects held points on the next select, and releases it", async () => {
    useSandbox();
    PROVIDERS.claude = stubProvider("claude", freshSurplus("claude", 85));

    const first = JSON.parse(
      await capture([
        "select",
        "--provider",
        "claude",
        "--capability",
        "software_eng",
        "--tier",
        "S",
        "--capabilities",
        FIXTURE_PATH,
        "--dispatch",
        "task-42",
        "--seed",
        "1",
        "--json",
      ]),
    ) as SelectResponse;

    expect(first.selected?.id).toBe("claude-sonnet-5-5");
    expect(first.reservation).toMatchObject({
      dispatchId: "task-42",
      provider: "claude",
      model: "claude-sonnet-5-5",
      costTier: "standard",
      effort: "high",
      points: 1.75,
    });

    const second = JSON.parse(
      await capture([
        "select",
        "--provider",
        "claude",
        "--capability",
        "software_eng",
        "--tier",
        "S",
        "--capabilities",
        FIXTURE_PATH,
        "--seed",
        "1",
        "--json",
      ]),
    ) as SelectResponse;

    expect(second.held).toEqual([
      expect.objectContaining({
        provider: "claude",
        windowId: "five_hour",
        heldPercentPoints: 1.75,
      }),
    ]);

    const released = JSON.parse(
      await capture(["release", "--dispatch", "task-42", "--json"]),
    ) as { released: unknown[] };
    expect(released.released).toHaveLength(1);
  });

  it("records a refusal from agent output and excludes that model on the next select", async () => {
    const dir = useSandbox();
    PROVIDERS.claude = stubProvider("claude", freshSurplus("claude", 85));
    const logFile = join(dir, "worker.log");
    writeFileSync(
      logFile,
      "There's an issue with the selected model (claude-sonnet-5-5). It may not exist or you may not have access to it.\n",
    );

    const rejected = JSON.parse(
      await capture([
        "reject",
        "--provider",
        "claude",
        "--model",
        "claude-sonnet-5-5",
        "--from-output",
        logFile,
        "--json",
      ]),
    );
    expect(rejected.rejected?.model).toBe("claude-sonnet-5-5");

    const response = JSON.parse(
      await capture([
        "select",
        "--provider",
        "claude",
        "--capability",
        "software_eng",
        "--tier",
        "S",
        "--capabilities",
        FIXTURE_PATH,
        "--full",
        "--seed",
        "1",
        "--json",
      ]),
    ) as SelectResponse;

    expect(response.selected?.id).toBe("claude-opus-5-5");
    expect(response.excluded).toContainEqual({
      provider: "claude",
      id: "claude-sonnet-5-5",
      cause: "rejected",
    });
  });
});

describe("select CLI with per-effort overlays and effortIds (REQ-11..REQ-16)", () => {
  function setupOverlayScenario(
    entries: unknown[],
    overrides: Record<string, unknown>[] = [],
    extraSelection: Record<string, unknown> = {},
  ): { dir: string; capabilitiesPath: string; overlayPath: string } {
    const dir = useSandbox();
    vi.stubEnv("MODEL_RUNWAY_OVERLAYS_DIR", join(dir, "overlay-dir"));
    delete process.env.MODEL_RUNWAY_OVERLAYS;
    vi.stubEnv("MODEL_RUNWAY_DISCOVERY", "0");
    vi.stubEnv("MODEL_RUNWAY_ORCA_MODELS", "0");

    const capabilitiesPath = join(dir, "capabilities.md");
    writeFileSync(
      capabilitiesPath,
      [
        "# Model Capabilities Routing Guide (`2026-12`, updated 2026-12-09)",
        "",
        "## 3. Active Model Quick Reference",
        "",
        "- `anthropic/claude-eff-one` | $4 | eff:high | overall:A(140) | sw:A",
        "- `anthropic/claude-eff-two` | $6 | eff:high | overall:A(140) | sw:A",
        "- `anthropic/claude-eff-only` | - | eff:high | overall:B(110)",
        "",
      ].join("\n"),
      "utf8",
    );
    const overlayPath = join(dir, "overlay.json");
    mkdirSync(join(overlayPath, ".."), { recursive: true });
    writeFileSync(
      overlayPath,
      JSON.stringify({
        schemaVersion: 1,
        name: "select effort overlay",
        source: "synthetic-bench",
        updated: "2026-12-10",
        entries,
      }),
      "utf8",
    );
    const configDir = join(dir, "config", "model-runway");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, "config.json"),
      JSON.stringify({
        selection: extraSelection,
        capabilities: { modelOverrides: overrides },
      }),
      "utf8",
    );
    PROVIDERS.claude = stubProvider("claude", freshSurplus("claude", 85));
    return { dir, capabilitiesPath, overlayPath };
  }

  const swEntry = (
    slug: string,
    effort: string,
    tier: string,
    score: number,
    cost?: number,
  ) => ({
    slug,
    effort,
    ratings: { software_eng: { tier, score } },
    ...(cost !== undefined
      ? { axisAverageTaskCost: { software_eng: cost } }
      : {}),
  });

  it("REQ-11 & REQ-13: tier A picks cheaper medium, tier S picks high, and --effort pins launch effort", async () => {
    const { capabilitiesPath, overlayPath } = setupOverlayScenario([
      swEntry("anthropic/claude-eff-one", "medium", "A", 83, 0.5),
      swEntry("anthropic/claude-eff-one", "high", "S", 94, 3),
    ]);
    const baseArgs = [
      "select",
      "--provider",
      "claude",
      "--capability",
      "software_eng",
      "--capabilities",
      capabilitiesPath,
      "--overlay",
      overlayPath,
      "--seed",
      "1",
    ];

    const tierA = JSON.parse(
      await capture([...baseArgs, "--tier", "A", "--json"]),
    ) as SelectResponse;
    expect(tierA.selected).toMatchObject({
      id: "claude-eff-one",
      effort: "medium",
      averageTaskCost: 0.5,
    });
    expect(tierA.overlays).toEqual([
      expect.objectContaining({ name: "select effort overlay" }),
    ]);

    const tierS = JSON.parse(
      await capture([...baseArgs, "--tier", "S", "--json"]),
    ) as SelectResponse;
    expect(tierS.selected).toMatchObject({
      effort: "high",
      tier: "S",
      averageTaskCost: 3,
    });

    const pinnedMedium = JSON.parse(
      await capture([
        ...baseArgs,
        "--tier",
        "A",
        "--effort",
        "medium",
        "--json",
      ]),
    ) as SelectResponse;
    expect(pinnedMedium.selected?.effort).toBe("medium");

    // --effort high on tier A selects measured high even though tier S measurement.
    const pinnedHigh = JSON.parse(
      await capture([...baseArgs, "--tier", "A", "--effort", "high", "--json"]),
    ) as SelectResponse;
    expect(pinnedHigh.selected).toMatchObject({ effort: "high", score: 94 });
  });

  it("REQ-14 & REQ-26 behavior: --effort-policy flag and config.json effortPolicy turn off REQ-11 comparison", async () => {
    const entries = [
      swEntry("anthropic/claude-eff-one", "medium", "A", 90, 3),
      swEntry("anthropic/claude-eff-one", "high", "A", 82, 0.2),
    ];
    // Without policy: cheapest measured `high` ($0.2) wins at tier A.
    const noPolicy = setupOverlayScenario(entries);
    const free = JSON.parse(
      await capture([
        "select",
        "--provider",
        "claude",
        "--capability",
        "software_eng",
        "--tier",
        "A",
        "--capabilities",
        noPolicy.capabilitiesPath,
        "--overlay",
        noPolicy.overlayPath,
        "--seed",
        "1",
        "--json",
      ]),
    ) as SelectResponse;
    expect(free.selected).toMatchObject({
      effort: "high",
      averageTaskCost: 0.2,
    });

    // Flag policy balanced at tier A targets medium -> measured medium ($3) used.
    const byFlag = JSON.parse(
      await capture([
        "select",
        "--provider",
        "claude",
        "--capability",
        "software_eng",
        "--tier",
        "A",
        "--capabilities",
        noPolicy.capabilitiesPath,
        "--overlay",
        noPolicy.overlayPath,
        "--effort-policy",
        "balanced",
        "--seed",
        "1",
        "--json",
      ]),
    ) as SelectResponse;
    expect(byFlag.selected).toMatchObject({
      effort: "medium",
      averageTaskCost: 3,
    });

    // Config selection.effortPolicy also turns off REQ-11 comparison.
    setupOverlayScenario(entries, [], { effortPolicy: "balanced" });
    const byConfig = JSON.parse(
      await capture([
        "select",
        "--provider",
        "claude",
        "--capability",
        "software_eng",
        "--tier",
        "A",
        "--capabilities",
        noPolicy.capabilitiesPath,
        "--overlay",
        noPolicy.overlayPath,
        "--seed",
        "1",
        "--json",
      ]),
    ) as SelectResponse;
    expect(byConfig.selected).toMatchObject({
      effort: "medium",
      averageTaskCost: 3,
    });
  });

  it("REQ-13: --effort without measured or published rating on axis returns no_eligible_model with not_measured", async () => {
    const { dir, overlayPath } = setupOverlayScenario([
      swEntry("anthropic/claude-eff-only", "medium", "A", 85, 0.4),
    ]);
    const soloCapabilities = join(dir, "solo-capabilities.md");
    writeFileSync(
      soloCapabilities,
      [
        "# Model Capabilities Routing Guide (`2026-12`, updated 2026-12-09)",
        "",
        "## 3. Active Model Quick Reference",
        "",
        "- `anthropic/claude-eff-only` | - | eff:high | overall:B(110)",
        "",
      ].join("\n"),
      "utf8",
    );
    const response = JSON.parse(
      await capture([
        "select",
        "--provider",
        "claude",
        "--capability",
        "software_eng",
        "--tier",
        "A",
        "--effort",
        "high",
        "--capabilities",
        soloCapabilities,
        "--overlay",
        overlayPath,
        "--json",
      ]),
    ) as SelectResponse;
    expect(response.selected).toBeNull();
    expect(response.reason).toBe("no_eligible_model");
    expect(response.excluded).toEqual([
      { provider: "claude", id: "claude-eff-only", cause: "not_measured" },
    ]);
  });

  it("REQ-15: excluded rows for different efforts of one model are distinguishable in JSON and TOON", async () => {
    const { capabilitiesPath, overlayPath } = setupOverlayScenario(
      [
        // Two sub-tier measured efforts on claude-eff-two (tier C) plus a strong
        // measured effort on claude-eff-one (tier S) which wins.
        swEntry("anthropic/claude-eff-two", "low", "C", 40, 0.1),
        swEntry("anthropic/claude-eff-two", "medium", "C", 45, 0.2),
        swEntry("anthropic/claude-eff-one", "high", "S", 96, 1),
      ],
      [
        {
          provider: "claude",
          slug: "anthropic/claude-eff-two",
          efforts: ["low", "medium"],
        },
        {
          provider: "claude",
          slug: "anthropic/claude-eff-one",
          efforts: ["high"],
        },
      ],
    );
    const args = [
      "select",
      "--provider",
      "claude",
      "--capability",
      "software_eng",
      "--tier",
      "S",
      "--capabilities",
      capabilitiesPath,
      "--overlay",
      overlayPath,
      "--seed",
      "1",
      "--full",
    ];
    const json = JSON.parse(
      await capture([...args, "--json"]),
    ) as SelectResponse;
    const lowRows = (json.excluded ?? []).filter((row) => row.effort === "low");
    const mediumRows = (json.excluded ?? []).filter(
      (row) => row.effort === "medium",
    );
    expect(lowRows).toHaveLength(1);
    expect(mediumRows).toHaveLength(1);
    expect(lowRows[0]?.id).toBe(mediumRows[0]?.id);
    expect(lowRows[0]).not.toEqual(mediumRows[0]);

    const toon = await capture(args);
    const excludedSection = toon.slice(toon.indexOf("excluded["));
    expect(excludedSection).toContain("effort");
    const lines = excludedSection
      .split("\n")
      .filter(
        (line) =>
          line.includes("claude-eff-two") && line.includes("below_tier"),
      );
    expect(lines).toHaveLength(2);
    expect(lines.some((l) => /\blow\b/.test(l))).toBe(true);
    expect(lines.some((l) => /\bmedium\b/.test(l))).toBe(true);
    expect(lines[0]).not.toBe(lines[1]);
  });

  it("REQ-16 & Ruling 8: effortIds launches selected effort under its own ID and reserves that ID and effort", async () => {
    const { dir, capabilitiesPath, overlayPath } = setupOverlayScenario(
      [
        swEntry("anthropic/claude-eff-one", "medium", "A", 86, 0.4),
        swEntry("anthropic/claude-eff-one", "high", "S", 96, 2.5),
      ],
      [
        {
          provider: "claude",
          slug: "anthropic/claude-eff-one",
          effortIds: { medium: "launch-m-med", high: "launch-m-high" },
        },
      ],
    );
    const baseArgs = [
      "select",
      "--provider",
      "claude",
      "--capability",
      "software_eng",
      "--tier",
      "S",
      "--capabilities",
      capabilitiesPath,
      "--overlay",
      overlayPath,
      "--seed",
      "1",
    ];

    // Reservation uses selected effort, not query.targetEffort: tier B target is
    // low, but measured medium is selected -> reservation.effort is medium.
    const tierBReserved = JSON.parse(
      await capture([
        "select",
        "--provider",
        "claude",
        "--capability",
        "software_eng",
        "--tier",
        "B",
        "--capabilities",
        capabilitiesPath,
        "--overlay",
        overlayPath,
        "--seed",
        "1",
        "--dispatch",
        "task-eff-b",
        "--json",
      ]),
    ) as SelectResponse;
    expect(tierBReserved.query.targetEffort).toBe("low");
    expect(tierBReserved.selected).toMatchObject({
      id: "launch-m-med",
      effort: "medium",
    });
    expect(tierBReserved.reservation).toMatchObject({
      model: "launch-m-med",
      effort: "medium",
    });
    await capture(["release", "--dispatch", "task-eff-b"]);

    const reserved = JSON.parse(
      await capture([...baseArgs, "--dispatch", "task-eff-1", "--json"]),
    ) as SelectResponse;
    expect(reserved.selected).toMatchObject({
      id: "launch-m-high",
      effort: "high",
    });
    expect(reserved.reservation).toMatchObject({
      model: "launch-m-high",
      effort: "high",
    });

    // Refuse launch ID launch-m-high via agent output: next select excludes that
    // effort under its launch ID and falls back to medium under launch-m-med.
    const logFile = join(dir, "worker.log");
    writeFileSync(
      logFile,
      "There's an issue with the selected model (launch-m-high). It may not exist or you may not have access to it.\n",
    );
    await capture([
      "reject",
      "--provider",
      "claude",
      "--model",
      "launch-m-high",
      "--from-output",
      logFile,
    ]);

    const afterReject = JSON.parse(
      await capture([
        "select",
        "--provider",
        "claude",
        "--capability",
        "software_eng",
        "--tier",
        "A",
        "--capabilities",
        capabilitiesPath,
        "--overlay",
        overlayPath,
        "--seed",
        "1",
        "--full",
        "--json",
      ]),
    ) as SelectResponse;
    expect(afterReject.selected).toMatchObject({
      id: "launch-m-med",
      effort: "medium",
    });
    expect(afterReject.excluded).toContainEqual(
      expect.objectContaining({
        id: "launch-m-high",
        cause: "rejected",
      }),
    );
  });

  it("REQ-16: selectCommand checks Orca against measured launch IDs including measured-only models", async () => {
    const { capabilitiesPath, overlayPath } = setupOverlayScenario(
      [
        swEntry("anthropic/claude-eff-one", "medium", "A", 85, 0.5),
        swEntry("anthropic/claude-eff-one", "high", "S", 95, 2),
        swEntry("anthropic/claude-eff-only", "medium", "A", 88, 0.4),
      ],
      [
        {
          provider: "claude",
          slug: "anthropic/claude-eff-one",
          effortIds: { medium: "orca-one-med", high: "orca-one-high" },
        },
        {
          provider: "claude",
          slug: "anthropic/claude-eff-only",
          effortIds: { medium: "orca-only-med" },
        },
      ],
    );
    vi.stubEnv("MODEL_RUNWAY_ORCA_MODELS", "1");
    vi.mocked(execFileText).mockResolvedValue(
      JSON.stringify({
        ok: true,
        result: { models: [{ id: "orca-one-med" }] },
      }),
    );

    const response = JSON.parse(
      await capture([
        "select",
        "--provider",
        "claude",
        "--capability",
        "software_eng",
        "--tier",
        "A",
        "--capabilities",
        capabilitiesPath,
        "--overlay",
        overlayPath,
        "--seed",
        "1",
        "--full",
        "--json",
      ]),
    ) as SelectResponse & {
      orcaModels?: { skipped: Array<{ provider: string; id: string }> };
    };

    expect(execFileText).toHaveBeenCalled();
    // Only orca-one-med is listed by Orca, so it wins.
    expect(response.selected).toMatchObject({
      id: "orca-one-med",
      effort: "medium",
    });
    const skippedIds = (response.orcaModels?.skipped ?? []).map((s) => s.id);
    expect(skippedIds).toContain("orca-one-high");
    expect(skippedIds).toContain("orca-only-med");
    expect(skippedIds).not.toContain("orca-one-med");
    expect(response.excluded).toContainEqual(
      expect.objectContaining({
        id: "orca-one-high",
        cause: "not_listed",
        effort: "high",
      }),
    );
    expect(response.excluded).toContainEqual(
      expect.objectContaining({
        id: "orca-only-med",
        cause: "not_listed",
      }),
    );
  });

  it("config.json effortIds may share override id so tier S selects that measured effort (select)", async () => {
    const dir = useSandbox();
    vi.stubEnv("MODEL_RUNWAY_OVERLAYS_DIR", join(dir, "overlay-dir"));
    delete process.env.MODEL_RUNWAY_OVERLAYS;
    vi.stubEnv("MODEL_RUNWAY_DISCOVERY", "0");
    vi.stubEnv("MODEL_RUNWAY_ORCA_MODELS", "0");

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
    const configDir = join(dir, "config", "model-runway");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, "config.json"),
      JSON.stringify({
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
      }),
      "utf8",
    );
    const overlayPath = join(dir, "overlay.json");
    writeFileSync(
      overlayPath,
      JSON.stringify({
        schemaVersion: 1,
        name: "gemini overlay",
        source: "synthetic",
        entries: [
          {
            slug: "google/gemini-q",
            effort: "medium",
            ratings: { software_eng: { tier: "A", score: 82 } },
            axisAverageTaskCost: { software_eng: 0.4 },
          },
          {
            slug: "google/gemini-q",
            effort: "high",
            ratings: { software_eng: { tier: "S", score: 95 } },
            axisAverageTaskCost: { software_eng: 2 },
          },
        ],
      }),
      "utf8",
    );
    PROVIDERS.agy = stubProvider("agy", freshSurplus("agy", 85));

    const response = JSON.parse(
      await capture([
        "select",
        "--provider",
        "agy",
        "--capability",
        "software_eng",
        "--tier",
        "S",
        "--capabilities",
        capabilitiesPath,
        "--overlay",
        overlayPath,
        "--seed",
        "1",
        "--json",
      ]),
    ) as SelectResponse;

    expect(response.selected).toMatchObject({
      id: "gemini-q-high",
      slug: "google/gemini-q",
      effort: "high",
      tier: "S",
      score: 95,
      averageTaskCost: 2,
    });
  });

  it("reserves the quota windows of the launched effort ID scope", async () => {
    const { capabilitiesPath, overlayPath } = setupOverlayScenario(
      [
        swEntry("anthropic/claude-eff-one", "medium", "A", 86, 0.4),
        swEntry("anthropic/claude-eff-one", "high", "S", 96, 2.5),
      ],
      [
        {
          provider: "claude",
          slug: "anthropic/claude-eff-one",
          effortIds: { medium: "res-med", high: "res-high" },
        },
      ],
    );
    const baseLane = freshSurplus("claude", 85);
    PROVIDERS.claude = stubProvider("claude", {
      ...baseLane,
      windows: [
        ...baseLane.windows,
        {
          id: "model:res-high",
          label: "res-high weekly",
          kind: "model",
          percentUsed: 40,
          percentRemaining: 60,
          windowSeconds: 7 * 86_400,
          resetsAt: new Date(Date.now() + 4 * 86_400 * 1000).toISOString(),
        },
      ],
    });

    const reserved = JSON.parse(
      await capture([
        "select",
        "--provider",
        "claude",
        "--capability",
        "software_eng",
        "--tier",
        "S",
        "--capabilities",
        capabilitiesPath,
        "--overlay",
        overlayPath,
        "--seed",
        "1",
        "--dispatch",
        "task-launch-quota",
        "--json",
      ]),
    ) as SelectResponse;
    await capture(["release", "--dispatch", "task-launch-quota"]);

    expect(reserved.selected).toMatchObject({
      id: "res-high",
      effort: "high",
    });
    expect(reserved.selected?.quotaScopes).toEqual(["model:res-high"]);
    expect(reserved.reservation?.model).toBe("res-high");
    expect(
      reserved.reservation?.windows.map((window) => window.id).sort(),
    ).toEqual(["five_hour", "model:res-high"]);
  });
});
