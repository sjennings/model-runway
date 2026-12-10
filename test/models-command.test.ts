import { resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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

afterEach(() => {
  Object.assign(PROVIDERS, originalProviders);
  process.exitCode = undefined;
});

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
