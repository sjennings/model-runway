import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseSelectFlags } from "../src/args.js";
import { main } from "../src/cli.js";
import { PROVIDERS } from "../src/providers/index.js";
import type {
  ProviderAdapter,
  ProviderId,
  ProviderQuota,
  SelectResponse,
} from "../src/types.js";

const FIXTURE_PATH = resolve(import.meta.dirname, "fixtures/capabilities.md");
const originalProviders = { ...PROVIDERS };
const originalCacheHome = process.env.XDG_CACHE_HOME;
const originalConfigHome = process.env.XDG_CONFIG_HOME;

let tempDir: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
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
