import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { main, normalizeArgv } from "../src/cli.js";
import { PROVIDERS } from "../src/providers/index.js";
import {
  PROVIDER_IDS,
  type ProviderAdapter,
  type ProviderId,
  type ProviderQuota,
} from "../src/types.js";

const originalProviders = { ...PROVIDERS };
const originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "model-runway-models-cmd-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const id of PROVIDER_IDS) {
    PROVIDERS[id] = originalProviders[id];
  }
  delete process.env.MODEL_RUNWAY_BENCHMARKS;
  if (originalXdgConfigHome === undefined) {
    delete process.env.XDG_CONFIG_HOME;
  } else {
    process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
  process.exitCode = undefined;
});

describe("models command", () => {
  it("emits filtered JSON model evidence and compact TOON", async () => {
    PROVIDERS.claude = adapter({
      provider: "claude",
      label: "Claude",
      source: "oauth",
      windows: [
        {
          id: "model:fable",
          label: "Fable week",
          kind: "model",
          percentUsed: 20,
          percentRemaining: 80,
        },
      ],
      state: { status: "fresh", stale: false, sourcesTried: ["oauth"] },
    });

    const json = JSON.parse(
      await capture([
        "models",
        "--provider",
        "claude",
        "--intelligence",
        "high",
        "--json",
      ]),
    );
    expect(json).toMatchObject({
      schemaVersion: 1,
      catalog: { version: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) },
    });
    expect(json.models).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          provider: "claude",
          id: "claude-opus-4-5",
          intelligence: "high",
          quotaScopes: ["model:fable"],
          state: { status: "fresh", stale: false },
        }),
      ]),
    );
    expect(json.models).toHaveLength(2);

    const sorted = JSON.parse(
      await capture([
        "models",
        "--provider",
        "claude",
        "--sort",
        "runway",
        "--json",
      ]),
    );
    expect(sorted.sort).toMatchObject({ key: "runway" });
    expect(sorted.sort.tieGroups).toContainEqual([
      { provider: "claude", id: "claude-haiku-5-5" },
      { provider: "claude", id: "claude-opus-4-5" },
      { provider: "claude", id: "claude-sonnet-4-5" },
    ]);

    const toon = await capture(["models", "--provider", "claude"]);
    expect(toon).toContain("models[");
    expect(toon).toContain("claude-opus-4-5");
    expect(toon).toContain(
      "Default model order is deterministic and non-preferential",
    );
  });

  it("rejects unsupported model filters and comparators as usage errors", async () => {
    const intelligence = await capture([
      "models",
      "--intelligence",
      "frontier",
    ]);
    expect(intelligence).toContain(
      "--intelligence requires high, medium, or low",
    );
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    const sort = await capture(["models", "--sort", "cost"]);
    expect(sort).toContain("Supported sort keys: runway");
    expect(process.exitCode).toBe(2);
  });

  it("fetches repeated provider scopes once and emits distinct unmatched scopes", async () => {
    let fetches = 0;
    const quota: ProviderQuota = {
      provider: "claude",
      label: "Claude",
      source: "oauth",
      windows: [
        {
          id: "model:unmapped",
          label: "Unmapped",
          kind: "model",
        },
      ],
      state: { status: "fresh", stale: false, sourcesTried: ["oauth"] },
    };
    PROVIDERS.claude = {
      ...adapter(quota),
      async fetchQuota() {
        fetches++;
        return quota;
      },
    };

    const json = JSON.parse(
      await capture(["models", "--provider", "claude,claude", "--json"]),
    );
    expect(fetches).toBe(1);
    expect(json.unmatchedWindowIds).toEqual(["claude/model:unmapped"]);
  });

  it("fails when every catalog provider fails and rejects non-catalog scopes", async () => {
    for (const provider of [
      "claude",
      "codex",
      "grok",
      "kimi",
      "minimax",
      "mimo",
    ] as const) {
      PROVIDERS[provider] = adapter(failedQuota(provider));
    }
    PROVIDERS.deepseek = adapter({
      provider: "deepseek",
      label: "Cursor",
      source: "api",
      windows: [],
      state: { status: "fresh", stale: false, sourcesTried: ["api"] },
    });

    const json = JSON.parse(await capture(["models", "--json"]));
    expect(json.models).toHaveLength(17);
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    const unsupported = await capture(["models", "--provider", "deepseek"]);
    expect(unsupported).toContain("models does not support provider: deepseek");
    expect(process.exitCode).toBe(2);
  });
});

describe("models --capability command", () => {
  it("resolves benchmarks path precedence (--benchmarks > MODEL_RUNWAY_BENCHMARKS > XDG)", async () => {
    const dir = makeTempDir();
    const xdgDir = join(dir, "xdg");
    const xdgBenchDir = join(xdgDir, "model-runway");
    mkdirSync(xdgBenchDir, { recursive: true });
    writeFileSync(
      join(xdgBenchDir, "benchmarks.json"),
      JSON.stringify({
        thresholds: { low: 50, medium: 70, high: 90 },
        models: [{ provider: "zai", id: "from-xdg", scores: { coding: 75 } }],
      }),
    );

    const envBench = join(dir, "env.json");
    writeFileSync(
      envBench,
      JSON.stringify({
        thresholds: { low: 50, medium: 70, high: 90 },
        models: [{ provider: "zai", id: "from-env", scores: { coding: 80 } }],
      }),
    );

    const flagBench = join(dir, "flag.json");
    writeFileSync(
      flagBench,
      JSON.stringify({
        thresholds: { low: 50, medium: 70, high: 90 },
        models: [{ provider: "zai", id: "from-flag", scores: { coding: 95 } }],
      }),
    );

    PROVIDERS.zai = adapter(freshAllModelsQuota("zai", 80));
    process.env.XDG_CONFIG_HOME = xdgDir;

    const fromXdg = JSON.parse(
      await capture(["models", "--capability", "coding", "--json"]),
    );
    expect(fromXdg.models.map((m: { id: string }) => m.id)).toEqual([
      "from-xdg",
    ]);

    process.env.MODEL_RUNWAY_BENCHMARKS = envBench;
    const fromEnv = JSON.parse(
      await capture(["models", "--capability", "coding", "--json"]),
    );
    expect(fromEnv.models.map((m: { id: string }) => m.id)).toEqual([
      "from-env",
    ]);

    const fromFlag = JSON.parse(
      await capture([
        "models",
        "--capability",
        "coding",
        "--benchmarks",
        flagBench,
        "--json",
      ]),
    );
    expect(fromFlag.models.map((m: { id: string }) => m.id)).toEqual([
      "from-flag",
    ]);
  });

  it("probes only benchmarked providers intersected with --provider and fails on empty intersection", async () => {
    const dir = makeTempDir();
    const benchFile = join(dir, "benchmarks.json");
    writeFileSync(
      benchFile,
      JSON.stringify({
        thresholds: { coding: { low: 60, medium: 80, high: 90 } },
        models: [
          {
            provider: "claude",
            id: "claude-opus-4-5",
            scores: { coding: 95 },
            averageTaskCost: 0.4,
          },
          {
            provider: "zai",
            id: "glm-4.7",
            label: "GLM 4.7",
            scores: { coding: 95 },
            averageTaskCost: 0.08,
          },
          {
            provider: "codex",
            id: "gpt-5.3-codex",
            scores: { planning: 92 },
          },
        ],
      }),
    );

    const probed: ProviderId[] = [];
    for (const id of PROVIDER_IDS) {
      PROVIDERS[id] = {
        ...adapter(freshAllModelsQuota(id, 75)),
        async fetchQuota() {
          probed.push(id);
          return freshAllModelsQuota(id, 75);
        },
      };
    }

    const allJson = JSON.parse(
      await capture([
        "models",
        "--capability",
        "coding",
        "--benchmarks",
        benchFile,
        "--sort",
        "score",
        "--json",
      ]),
    );
    expect(probed).toEqual(["claude", "zai"]);
    expect(allJson.providers).toBeUndefined();
    expect(allJson.sort).toEqual({
      key: "score",
      tieGroups: [
        [
          { provider: "claude", id: "claude-opus-4-5" },
          { provider: "zai", id: "glm-4.7" },
        ],
      ],
    });
    expect(allJson.models).toEqual([
      expect.objectContaining({
        provider: "claude",
        id: "claude-opus-4-5",
        label: "Claude Opus 4.5",
        capability: "coding",
        score: 95,
        averageTaskCost: 0.4,
      }),
      expect.objectContaining({
        provider: "zai",
        id: "glm-4.7",
        label: "GLM 4.7",
        capability: "coding",
        score: 95,
        averageTaskCost: 0.08,
      }),
    ]);

    // Deterministic output across repeated runs.
    const repeatJson = JSON.parse(
      await capture([
        "models",
        "--capability",
        "coding",
        "--benchmarks",
        benchFile,
        "--sort",
        "score",
        "--json",
      ]),
    );
    expect(repeatJson.models).toEqual(allJson.models);

    probed.length = 0;
    const blankProvider = JSON.parse(
      await capture([
        "models",
        "--capability",
        "coding",
        "--provider=",
        "--benchmarks",
        benchFile,
        "--json",
      ]),
    );
    expect(probed).toEqual(["claude", "zai"]);
    expect(
      blankProvider.models.map((m: { provider: string }) => m.provider),
    ).toEqual(["claude", "zai"]);

    probed.length = 0;
    const onlyZai = JSON.parse(
      await capture([
        "models",
        "--capability",
        "coding",
        "--provider",
        "zai",
        "--benchmarks",
        benchFile,
        "--json",
      ]),
    );
    expect(probed).toEqual(["zai"]);
    expect(onlyZai.models.map((m: { provider: string }) => m.provider)).toEqual(
      ["zai"],
    );

    probed.length = 0;
    const emptyIntersection = await capture([
      "models",
      "--capability",
      "coding",
      "--provider",
      "codex",
      "--benchmarks",
      benchFile,
    ]);
    expect(probed).toEqual([]);
    expect(emptyIntersection).toContain("No benchmarked models");
    expect(process.exitCode).toBe(2);
  });

  it("renders TOON, --full TOON evidence with accountLocator, and --full --json providers across multi-account lanes", async () => {
    const dir = makeTempDir();
    const benchFile = join(dir, "benchmarks.json");
    writeFileSync(
      benchFile,
      JSON.stringify({
        thresholds: { low: 60, medium: 80, high: 90 },
        models: [
          {
            provider: "claude",
            id: "claude-opus-4-5",
            scores: { coding: 95 },
            averageTaskCost: 0.4,
          },
          {
            provider: "deepseek",
            id: "cursor-composer",
            label: "Cursor Composer",
            scores: { coding: 85 },
          },
        ],
      }),
    );

    PROVIDERS.claude = {
      id: "claude",
      label: "Claude",
      async discoverAccounts() {
        return [
          {
            accountKey: "work",
            locator: { kind: "config-dir", path: "/tmp/claude-work" },
            async fetchQuota() {
              return freshAllModelsQuota("claude", 80);
            },
            async inspectAuth() {
              return { provider: "claude", sources: [] };
            },
          },
          {
            accountKey: "personal",
            locator: { kind: "config-dir", path: "/tmp/claude-personal" },
            async fetchQuota() {
              return freshAllModelsQuota("claude", 20);
            },
            async inspectAuth() {
              return { provider: "claude", sources: [] };
            },
          },
        ];
      },
      async fetchQuota() {
        return freshAllModelsQuota("claude", 80);
      },
      async inspectAuth() {
        return { provider: "claude", sources: [] };
      },
    };
    PROVIDERS.deepseek = adapter(freshAllModelsQuota("deepseek", 70));

    const compactToon = await capture([
      "models",
      "--capability",
      "coding",
      "--benchmarks",
      benchFile,
    ]);
    expect(compactToon).toContain("models[3]:");
    expect(compactToon).toMatch(/claude\s+personal\s+claude-opus-4-5/);
    expect(compactToon).toMatch(/claude\s+work\s+claude-opus-4-5/);
    expect(compactToon).toMatch(/deepseek\s+default\s+cursor-composer/);
    expect(compactToon).not.toContain("evidence[");

    const fullToon = await capture([
      "models",
      "--capability",
      "coding",
      "--benchmarks",
      benchFile,
      "--full",
    ]);
    expect(fullToon).toContain("evidence[3]:");
    expect(fullToon).toContain("spendPriority");
    expect(fullToon).toContain("accountLocator");
    expect(fullToon).toContain("config-dir:/tmp/claude-work");

    const fullJson = JSON.parse(
      await capture([
        "models",
        "--capability",
        "coding",
        "--benchmarks",
        benchFile,
        "--full",
        "--json",
      ]),
    );
    expect(fullJson.schemaVersion).toBe(2);
    expect(fullJson.providers).toHaveLength(3);
    expect(
      fullJson.models.map(
        (m: { provider: string; accountKey?: string; id: string }) =>
          `${m.provider}/${m.accountKey}/${m.id}`,
      ),
    ).toEqual([
      "claude/personal/claude-opus-4-5",
      "claude/work/claude-opus-4-5",
      "deepseek/default/cursor-composer",
    ]);
  });

  it("renders unavailable bands and sets exitCode 1 when all probed providers fail", async () => {
    const dir = makeTempDir();
    const benchFile = join(dir, "benchmarks.json");
    writeFileSync(
      benchFile,
      JSON.stringify({
        thresholds: { low: 60, medium: 80, high: 90 },
        models: [
          { provider: "zai", id: "glm-4.7", scores: { coding: 88 } },
          { provider: "openrouter", id: "or-1", scores: { coding: 84 } },
        ],
      }),
    );

    PROVIDERS.zai = adapter(failedQuota("zai"));
    PROVIDERS.openrouter = adapter(failedQuota("openrouter"));

    const json = JSON.parse(
      await capture([
        "models",
        "--capability",
        "coding",
        "--benchmarks",
        benchFile,
        "--json",
      ]),
    );
    expect(process.exitCode).toBe(1);
    expect(json.models).toHaveLength(2);
    expect(
      json.models.every((m: { band: string }) => m.band === "unavailable"),
    ).toBe(true);
  });

  it("fails loudly with exitCode 2 on missing/invalid benchmarks, unknown capability, missing keyed threshold, and bad flag combinations", async () => {
    const dir = makeTempDir();
    const missing = join(dir, "missing.json");

    const missingOut = await capture([
      "models",
      "--capability",
      "coding",
      "--benchmarks",
      missing,
    ]);
    expect(missingOut).toContain(missing);
    expect(process.exitCode).toBe(2);

    const benchFile = join(dir, "benchmarks.json");
    writeFileSync(
      benchFile,
      JSON.stringify({
        thresholds: { planning: { low: 60, medium: 80, high: 90 } },
        models: [{ provider: "zai", id: "glm-4.7", scores: { coding: 88 } }],
      }),
    );

    process.exitCode = undefined;
    const unknownCap = await capture([
      "models",
      "--capability",
      "vision",
      "--benchmarks",
      benchFile,
    ]);
    expect(unknownCap).toContain("Unknown capability");
    expect(unknownCap).toContain("vision");
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    const missingThreshold = await capture([
      "models",
      "--capability",
      "coding",
      "--difficulty",
      "high",
      "--benchmarks",
      benchFile,
    ]);
    expect(missingThreshold).toContain("coding");
    expect(process.exitCode).toBe(2);

    for (const badArgs of [
      ["models", "--difficulty", "high"],
      ["models", "--min-score", "80"],
      ["models", "--benchmarks", benchFile],
      ["models", "--sort", "score"],
      ["models", "--capability", "coding", "--intelligence", "high"],
      ["--capability", "coding"],
      ["auth", "--capability", "coding"],
    ]) {
      process.exitCode = undefined;
      await capture(badArgs);
      expect(process.exitCode, `expected exit 2 for ${badArgs.join(" ")}`).toBe(
        2,
      );
    }

    // Value-taking flags do not get confused with commands or help flags in normalizeArgv.
    expect(normalizeArgv(["--capability", "auth", "models"])).toEqual([
      "models",
      "--capability",
      "auth",
    ]);
    expect(normalizeArgv(["models", "--benchmarks", "-h"])).toEqual([
      "models",
      "--benchmarks",
      "-h",
    ]);
  });
});

function freshAllModelsQuota(
  provider: ProviderId,
  percentRemaining: number,
): ProviderQuota {
  return {
    provider,
    label: provider,
    source: "api",
    windows: [
      {
        id: "weekly",
        label: "Weekly",
        kind: "weekly",
        percentUsed: 100 - percentRemaining,
        percentRemaining,
      },
    ],
    state: { status: "fresh", stale: false, sourcesTried: ["api"] },
  };
}

async function capture(argv: string[]): Promise<string> {
  const chunks: string[] = [];
  await main({
    argv,
    binPath: "model-runway",
    stdout: { write: (chunk) => chunks.push(String(chunk)) },
  });
  return chunks.join("");
}

function adapter(quota: ProviderQuota): ProviderAdapter {
  return {
    id: quota.provider,
    label: quota.label,
    async fetchQuota() {
      return quota;
    },
    async inspectAuth() {
      return { provider: quota.provider, sources: [] };
    },
  };
}

function failedQuota(provider: ProviderId): ProviderQuota {
  return {
    provider,
    label: provider,
    source: "unavailable",
    windows: [],
    state: {
      status: "unavailable",
      stale: false,
      sourcesTried: ["unavailable"],
    },
  };
}

describe("models --capability pins select-stage config and thresholds", () => {
  function weeklyQuota(
    provider: ProviderId,
    percentRemaining: number,
    resetsInSeconds: number,
  ): ProviderQuota {
    return {
      provider,
      label: provider,
      source: "oauth",
      windows: [
        {
          id: provider === "claude" ? "seven_day" : "weekly",
          label: "Weekly",
          kind: "weekly",
          windowSeconds: 7 * 86_400,
          percentUsed: 100 - percentRemaining,
          percentRemaining,
          resetsAt: new Date(Date.now() + resetsInSeconds * 1000).toISOString(),
        },
      ],
      state: { status: "fresh", stale: false, sourcesTried: ["oauth"] },
    };
  }

  it("bands rows by the configured cutoffs, not the defaults", async () => {
    const dir = makeTempDir();
    const models = [
      {
        provider: "claude",
        id: "ahead-pricey",
        scores: { coding: 90 },
        averageTaskCost: 1.4,
      },
      {
        provider: "codex",
        id: "ahead",
        scores: { coding: 90 },
        averageTaskCost: 1,
      },
      { provider: "zai", id: "behind", scores: { coding: 90 } },
    ];
    const thresholds = { coding: { low: 60, medium: 80, high: 90 } };
    const customPath = join(dir, "custom.json");
    writeFileSync(
      customPath,
      JSON.stringify({
        thresholds,
        // Every field differs from the defaults.
        selection: {
          minRunwaySeconds: 1800,
          minPercentRemaining: 20,
          spendPriorityBands: { surplus: 3.5, tight: -3.5 },
          spendPriorityBorderMargin: 0.3,
          costRelativeTolerance: 0.5,
          costAbsoluteTolerance: 0.35,
        },
        models,
      }),
    );
    const defaultPath = join(dir, "default.json");
    writeFileSync(defaultPath, JSON.stringify({ thresholds, models }));

    // claude, codex: 90% left, two days to reset (spendPriority about +3);
    // zai: 10% left, five days to reset (spendPriority about -3).
    PROVIDERS.claude = adapter(weeklyQuota("claude", 90, 2 * 86_400));
    PROVIDERS.codex = adapter(weeklyQuota("codex", 90, 2 * 86_400));
    PROVIDERS.zai = adapter(weeklyQuota("zai", 10, 5 * 86_400));

    const bands = async (path: string) =>
      (
        JSON.parse(
          await capture([
            "models",
            "--capability",
            "coding",
            "--benchmarks",
            path,
            "--json",
          ]),
        ).models as { id: string; band: string }[]
      ).map(({ id, band }) => [id, band]);

    expect(await bands(defaultPath)).toEqual([
      ["ahead-pricey", "surplus"],
      ["ahead", "surplus"],
      ["behind", "tight"],
    ]);
    expect(await bands(customPath)).toEqual([
      ["ahead-pricey", "on_pace"],
      ["ahead", "on_pace"],
      ["behind", "on_pace"],
    ]);

    // The same file drives select: its band cutoffs make the win on_pace,
    // its cost tolerance (1.4 <= 1 * 1.5) pools the pricier peer, and its
    // reserve (10% < 20%) excludes zai. The defaults answer differently.
    const select = async (path: string) =>
      JSON.parse(
        await capture([
          "select",
          "--capability",
          "coding",
          "--difficulty",
          "medium",
          "--benchmarks",
          path,
          "--seed",
          "1",
          "--json",
          "--full",
        ]),
      );
    const custom = await select(customPath);
    expect(custom.query).toMatchObject({
      minRunwaySeconds: 1800,
      minPercentRemaining: 20,
    });
    expect(custom.reason).toBe("through_reset_on_pace");
    expect(custom.band).toBe("on_pace");
    expect(custom.pool.map((m: { id: string }) => m.id)).toEqual([
      "ahead-pricey",
      "ahead",
    ]);
    expect(custom.excluded).toEqual([
      { provider: "zai", id: "behind", cause: "below_reserve" },
    ]);

    const defaults = await select(defaultPath);
    expect(defaults.reason).toBe("through_reset_surplus");
    expect(defaults.band).toBe("surplus");
    expect(defaults.pool.map((m: { id: string }) => m.id)).toEqual(["ahead"]);
    expect(defaults.excluded).toEqual([]);
    expect(process.exitCode).toBeUndefined();
  });

  it("returns a row whose score equals --min-score", async () => {
    const dir = makeTempDir();
    const benchmarksPath = join(dir, "benchmarks.json");
    writeFileSync(
      benchmarksPath,
      JSON.stringify({
        thresholds: { coding: { low: 60, medium: 80, high: 90 } },
        models: [
          { provider: "zai", id: "glm-at-80", scores: { coding: 80 } },
          { provider: "zai", id: "glm-79", scores: { coding: 79 } },
        ],
      }),
    );
    PROVIDERS.zai = adapter(freshAllModelsQuota("zai", 80));

    const ids = async (...flags: string[]) =>
      (
        JSON.parse(
          await capture([
            "models",
            "--capability",
            "coding",
            "--benchmarks",
            benchmarksPath,
            "--json",
            ...flags,
          ]),
        ).models as { id: string }[]
      ).map(({ id }) => id);

    expect(await ids("--min-score", "80")).toEqual(["glm-at-80"]);
    expect(await ids("--difficulty", "medium")).toEqual(["glm-at-80"]);
  });
});
