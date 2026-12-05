import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  const dir = mkdtempSync(join(tmpdir(), "model-runway-select-cmd-test-"));
  tempDirs.push(dir);
  return dir;
}

function writeBenchmarks(dir: string, payload: unknown): string {
  const filePath = join(dir, "benchmarks.json");
  writeFileSync(filePath, JSON.stringify(payload, null, 2), "utf8");
  return filePath;
}

function futureIso(secondsFromNow: number): string {
  return new Date(Date.now() + secondsFromNow * 1000).toISOString();
}

function primaryWindowId(provider: ProviderId): string {
  return provider === "claude" ? "seven_day" : "weekly";
}

function freshSurplusQuota(
  provider: ProviderId,
  options: { accountKey?: string; percentRemaining?: number } = {},
): ProviderQuota {
  const percentRemaining = options.percentRemaining ?? 90;
  return {
    provider,
    label: provider,
    ...(options.accountKey ? { accountKey: options.accountKey } : {}),
    source: "oauth",
    windows: [
      {
        id: primaryWindowId(provider),
        label: "Weekly",
        kind: "weekly",
        windowSeconds: 7 * 86_400,
        percentUsed: 100 - percentRemaining,
        percentRemaining,
        resetsAt: futureIso(2 * 86_400),
      },
    ],
    state: { status: "fresh", stale: false, sourcesTried: ["oauth"] },
  };
}

function exhaustedQuota(
  provider: ProviderId,
  options: { accountKey?: string } = {},
): ProviderQuota {
  return {
    provider,
    label: provider,
    ...(options.accountKey ? { accountKey: options.accountKey } : {}),
    source: "oauth",
    windows: [
      {
        id: primaryWindowId(provider),
        label: "Weekly",
        kind: "weekly",
        windowSeconds: 7 * 86_400,
        percentUsed: 100,
        percentRemaining: 0,
        resetsAt: futureIso(2 * 86_400),
      },
    ],
    state: { status: "fresh", stale: false, sourcesTried: ["oauth"] },
  };
}

function failedQuota(
  provider: ProviderId,
  status: ProviderQuota["state"]["status"] = "unavailable",
): ProviderQuota {
  return {
    provider,
    label: provider,
    windows: [],
    state: {
      status,
      stale: false,
      error: `${provider}_${status}`,
      sourcesTried: ["oauth"],
    },
  };
}

function adapter(quota: ProviderQuota, onFetch?: () => void): ProviderAdapter {
  return {
    id: quota.provider,
    label: quota.label,
    async fetchQuota() {
      onFetch?.();
      return quota;
    },
    async inspectAuth() {
      return {
        provider: quota.provider,
        label: quota.label,
        sources: [{ source: "oauth", status: "available" }],
      };
    },
  };
}

function multiAccountAdapter(
  provider: ProviderId,
  lanes: ProviderQuota[],
  onFetch?: () => void,
): ProviderAdapter {
  return {
    id: provider,
    label: provider,
    async fetchQuota() {
      onFetch?.();
      return lanes[0]!;
    },
    async discoverAccounts() {
      return lanes.map((lane, index) => ({
        accountKey: lane.accountKey ?? `acct-${index}`,
        async fetchQuota() {
          onFetch?.();
          return lane;
        },
        async inspectAuth() {
          return {
            provider,
            label: provider,
            accountKey: lane.accountKey ?? `acct-${index}`,
            sources: [{ source: "oauth", status: "available" as const }],
          };
        },
      }));
    },
    async inspectAuth() {
      return {
        provider,
        label: provider,
        sources: [{ source: "oauth", status: "available" }],
      };
    },
  };
}

async function capture(argv: string[]): Promise<string> {
  let out = "";
  await main({
    argv,
    binPath: "model-runway",
    stdout: {
      write(chunk: string) {
        out += chunk;
        return true;
      },
    },
  });
  return out;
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

describe("select CLI routing", () => {
  it("normalizes select argv with leading flags and value-taking select flags", () => {
    expect(
      normalizeArgv([
        "--seed",
        "42",
        "--min-runway",
        "15m",
        "select",
        "--capability",
        "coding",
        "--difficulty",
        "medium",
      ]),
    ).toEqual([
      "select",
      "--seed",
      "42",
      "--min-runway",
      "15m",
      "--capability",
      "coding",
      "--difficulty",
      "medium",
    ]);
  });
});

describe("select command", () => {
  it("emits happy-path TOON, --json, and --full diagnostics with exit 0", async () => {
    const dir = makeTempDir();
    const benchmarksPath = writeBenchmarks(dir, {
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        {
          provider: "claude",
          id: "claude-opus-4-5",
          scores: { coding: 95 },
          averageTaskCost: 0.4,
        },
        {
          provider: "codex",
          id: "gpt-5.3-codex",
          scores: { coding: 86 },
          averageTaskCost: 0.42,
        },
      ],
    });

    PROVIDERS.claude = adapter(freshSurplusQuota("claude"));
    PROVIDERS.codex = adapter(freshSurplusQuota("codex"));

    const json = JSON.parse(
      await capture([
        "select",
        "--capability",
        "coding",
        "--difficulty",
        "medium",
        "--benchmarks",
        benchmarksPath,
        "--seed",
        "7",
        "--json",
      ]),
    );
    expect(process.exitCode).toBeUndefined();
    expect(json).toMatchObject({
      schemaVersion: 1,
      query: {
        capability: "coding",
        difficulty: "medium",
        threshold: 80,
        seed: 7,
      },
      reason: "through_reset_surplus",
      band: "surplus",
    });
    expect(json.selected).not.toBeNull();
    expect(json.pool).toHaveLength(2);
    expect(json.fallbacks).toHaveLength(1);
    expect(json.providers).toBeUndefined();

    const fullJson = JSON.parse(
      await capture([
        "select",
        "--capability",
        "coding",
        "--difficulty",
        "medium",
        "--benchmarks",
        benchmarksPath,
        "--seed",
        "7",
        "--json",
        "--full",
      ]),
    );
    expect(fullJson.providers).toHaveLength(2);
    expect(fullJson.selected.id).toBe(json.selected.id);

    const toon = await capture([
      "select",
      "--capability",
      "coding",
      "--difficulty",
      "medium",
      "--benchmarks",
      benchmarksPath,
      "--seed",
      "7",
      "--full",
    ]);
    expect(toon).toContain("capability: coding");
    expect(toon).toContain("difficulty: medium");
    expect(toon).toContain("selected:");
    expect(toon).toContain("pool[2]");
    expect(toon).toContain("fallbacks[1]");
    expect(toon).toContain("evidence[2]");
    expect(toon).toContain("providers[2]");
  });

  it("probes only difficulty-eligible providers and expands under --allow-downgrade", async () => {
    const dir = makeTempDir();
    const benchmarksPath = writeBenchmarks(dir, {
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
          id: "glm-low",
          scores: { coding: 70 },
          averageTaskCost: 0.05,
        },
        {
          provider: "kimi",
          id: "kimi-plan",
          scores: { planning: 95 },
          averageTaskCost: 0.1,
        },
      ],
    });

    const probed: ProviderId[] = [];
    PROVIDERS.claude = adapter(freshSurplusQuota("claude"), () =>
      probed.push("claude"),
    );
    PROVIDERS.zai = adapter(freshSurplusQuota("zai"), () => probed.push("zai"));
    PROVIDERS.kimi = adapter(freshSurplusQuota("kimi"), () =>
      probed.push("kimi"),
    );

    await capture([
      "select",
      "--capability",
      "coding",
      "--difficulty",
      "high",
      "--benchmarks",
      benchmarksPath,
      "--json",
    ]);
    expect(probed).toEqual(["claude"]);

    // With --allow-downgrade, all coding-benchmarked providers are probed (not kimi)
    probed.length = 0;
    PROVIDERS.claude = adapter(exhaustedQuota("claude"), () =>
      probed.push("claude"),
    );
    const downgraded = JSON.parse(
      await capture([
        "select",
        "--capability",
        "coding",
        "--difficulty",
        "high",
        "--allow-downgrade",
        "--benchmarks",
        benchmarksPath,
        "--json",
      ]),
    );
    expect(probed).toEqual(["claude", "zai"]);
    expect(downgraded.downgraded).toBe(true);
    expect(downgraded.selected.provider).toBe("zai");
    expect(process.exitCode).toBeUndefined();
  });

  it("short-circuits zero-eligible without probing when --provider is omitted, returns no_eligible_model for a below-threshold explicit --provider, and fails loudly (exit 2) only for an unbenchmarked explicit --provider", async () => {
    const dir = makeTempDir();
    const benchmarksPath = writeBenchmarks(dir, {
      thresholds: { coding: { low: 60, medium: 80, high: 98 } },
      models: [
        {
          provider: "claude",
          id: "claude-opus-4-5",
          scores: { coding: 95 },
          averageTaskCost: 0.4,
        },
      ],
    });

    let probed = 0;
    PROVIDERS.claude = adapter(freshSurplusQuota("claude"), () => {
      probed++;
    });
    PROVIDERS.deepseek = adapter(freshSurplusQuota("deepseek"), () => {
      probed++;
    });

    // No model clears threshold 98; without --provider -> exit 0, no_eligible_model, 0 probes
    const empty = JSON.parse(
      await capture([
        "select",
        "--capability",
        "coding",
        "--difficulty",
        "high",
        "--benchmarks",
        benchmarksPath,
        "--json",
      ]),
    );
    expect(probed).toBe(0);
    expect(process.exitCode).toBeUndefined();
    expect(empty.selected).toBeNull();
    expect(empty.reason).toBe("no_eligible_model");

    // Explicit --provider benchmarked but below threshold -> exit 0, no_eligible_model, 0 probes
    const belowThreshold = JSON.parse(
      await capture([
        "select",
        "--capability",
        "coding",
        "--difficulty",
        "high",
        "--provider",
        "claude",
        "--benchmarks",
        benchmarksPath,
        "--json",
      ]),
    );
    expect(probed).toBe(0);
    expect(process.exitCode).toBeUndefined();
    expect(belowThreshold.selected).toBeNull();
    expect(belowThreshold.reason).toBe("no_eligible_model");

    // Explicit --provider with no benchmark entry for the capability -> exit 2, 0 probes
    const errOut = await capture([
      "select",
      "--capability",
      "coding",
      "--difficulty",
      "high",
      "--provider",
      "deepseek",
      "--benchmarks",
      benchmarksPath,
    ]);
    expect(probed).toBe(0);
    expect(process.exitCode).toBe(2);
    expect(errOut).toContain("VALIDATION_ERROR");
    expect(errOut).toContain("Benchmarked providers");
  });

  it("exits 0 with no_eligible_model when every probed provider fails", async () => {
    const dir = makeTempDir();
    const benchmarksPath = writeBenchmarks(dir, {
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        { provider: "claude", id: "claude-opus-4-5", scores: { coding: 95 } },
      ],
    });

    PROVIDERS.claude = adapter(failedQuota("claude", "auth_required"));

    const res = JSON.parse(
      await capture([
        "select",
        "--capability",
        "coding",
        "--difficulty",
        "high",
        "--benchmarks",
        benchmarksPath,
        "--json",
      ]),
    );
    expect(process.exitCode).toBeUndefined();
    expect(res.selected).toBeNull();
    expect(res.reason).toBe("no_eligible_model");
  });

  it("expands multi-account lanes independently and emits accountKey on selected, pool, and fallbacks (schemaVersion 2)", async () => {
    const dir = makeTempDir();
    const benchmarksPath = writeBenchmarks(dir, {
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        {
          provider: "claude",
          id: "claude-opus-4-5",
          scores: { coding: 95 },
          averageTaskCost: 0.4,
        },
        {
          provider: "codex",
          id: "gpt-5.3-codex",
          scores: { coding: 92 },
          averageTaskCost: 0.42,
        },
      ],
    });

    PROVIDERS.claude = multiAccountAdapter("claude", [
      exhaustedQuota("claude", { accountKey: "acct-exhausted" }),
      freshSurplusQuota("claude", { accountKey: "acct-healthy" }),
    ]);
    PROVIDERS.codex = adapter(freshSurplusQuota("codex"));

    const res = JSON.parse(
      await capture([
        "select",
        "--capability",
        "coding",
        "--difficulty",
        "high",
        "--benchmarks",
        benchmarksPath,
        "--seed",
        "3",
        "--json",
      ]),
    );
    expect(res.schemaVersion).toBe(2);
    expect(res.selected.accountKey).toBeDefined();
    expect(res.pool.map((m: { accountKey?: string }) => m.accountKey)).toEqual([
      "acct-healthy",
      "default",
    ]);
    expect(
      res.fallbacks.every((m: { accountKey?: string }) =>
        Boolean(m.accountKey),
      ),
    ).toBe(true);
  });

  it("exits 2 on usage errors, bad flag values, disallowed flags, and missing/invalid benchmarks.json", async () => {
    const dir = makeTempDir();
    const validPath = writeBenchmarks(dir, {
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [{ provider: "claude", id: "opus", scores: { coding: 95 } }],
    });

    const cases: Array<{ argv: string[]; match: string }> = [
      {
        argv: ["select", "--difficulty", "medium"],
        match: "select requires --capability",
      },
      {
        argv: ["select", "--capability", "coding"],
        match: "select requires --difficulty",
      },
      {
        argv: ["select", "--capability", "coding", "--difficulty", "extreme"],
        match: "--difficulty requires low, medium, or high",
      },
      {
        argv: [
          "select",
          "--capability",
          "coding",
          "--difficulty",
          "medium",
          "--min-runway",
          "abc",
        ],
        match: "--min-runway requires",
      },
      {
        argv: [
          "select",
          "--capability",
          "coding",
          "--difficulty",
          "medium",
          "--seed",
          "-5",
        ],
        match: "--seed requires",
      },
      {
        argv: [
          "select",
          "--capability",
          "coding",
          "--difficulty",
          "medium",
          "--seed",
          "1.5",
        ],
        match: "--seed requires",
      },
      {
        argv: [
          "select",
          "--capability",
          "coding",
          "--difficulty",
          "medium",
          "--sort",
          "score",
        ],
        match: "only supported by the models command",
      },
      {
        argv: ["models", "--seed", "1"],
        match: "only supported by the select command",
      },
      {
        argv: ["--allow-downgrade"],
        match: "only supported by the select command",
      },
      {
        argv: [
          "select",
          "--capability",
          "coding",
          "--difficulty",
          "medium",
          "--benchmarks",
          join(dir, "missing.json"),
        ],
        match: "Benchmarks file not found",
      },
      {
        argv: [
          "select",
          "--capability",
          "unknown_cap",
          "--difficulty",
          "medium",
          "--benchmarks",
          validPath,
        ],
        match: "unknown_cap",
      },
    ];

    for (const testCase of cases) {
      process.exitCode = undefined;
      const out = await capture(testCase.argv);
      expect(process.exitCode).toBe(2);
      expect(out).toContain(testCase.match);
    }
  });
});

describe("--difficulty value errors", () => {
  it("gives a command-neutral hint on select and models", async () => {
    for (const command of ["select", "models"]) {
      process.exitCode = undefined;
      const out = await capture([
        command,
        "--capability",
        "coding",
        "--difficulty",
        "extreme",
      ]);
      expect(process.exitCode).toBe(2);
      expect(out).toContain("--difficulty requires low, medium, or high");
      expect(out).toContain("Example: --difficulty medium");
      expect(out).not.toContain("supported models flags");
    }
  });
});

describe("select rejects quota-only flags like models", () => {
  const cases = [
    {
      flag: "--tui",
      message: "--tui is only supported by the quota command",
      hint: "Run `model-runway --tui` for the human quota report",
    },
    {
      flag: "--profile-only",
      message: "--profile-only is only supported by the quota command",
      hint: "Set CLAUDE_CONFIG_DIR and run `model-runway --provider claude --profile-only --full --json`",
    },
    {
      flag: "--allow-claude-inference",
      message:
        "--allow-claude-inference is only supported by the quota command",
      hint: "Run `model-runway --provider claude --allow-claude-inference`",
    },
  ];

  for (const testCase of cases) {
    it(`rejects ${testCase.flag} with the models message, hint, and exit 2`, async () => {
      const benchmarksPath = writeBenchmarks(makeTempDir(), {
        thresholds: { coding: { low: 60, medium: 80, high: 90 } },
        models: [{ provider: "claude", id: "opus", scores: { coding: 95 } }],
      });
      let probed = 0;
      PROVIDERS.claude = adapter(freshSurplusQuota("claude"), () => probed++);

      const selectOut = await capture([
        "select",
        "--capability",
        "coding",
        "--difficulty",
        "medium",
        "--benchmarks",
        benchmarksPath,
        testCase.flag,
      ]);
      expect(process.exitCode).toBe(2);
      expect(probed).toBe(0);
      expect(selectOut).toContain("VALIDATION_ERROR");
      expect(selectOut).toContain(testCase.message);
      expect(selectOut).toContain(testCase.hint);

      process.exitCode = undefined;
      const modelsOut = await capture([
        "models",
        "--capability",
        "coding",
        "--benchmarks",
        benchmarksPath,
        testCase.flag,
      ]);
      expect(process.exitCode).toBe(2);
      expect(modelsOut).toBe(selectOut);
    });
  }
});

describe("select explains empty results", () => {
  it("reports never-probed benchmarked models as below_threshold, with and without --provider", async () => {
    const dir = makeTempDir();
    const benchmarksPath = writeBenchmarks(dir, {
      thresholds: { coding: { low: 60, medium: 80, high: 98 } },
      models: [
        { provider: "claude", id: "claude-opus-4-5", scores: { coding: 95 } },
        { provider: "zai", id: "glm-5", scores: { coding: 80 } },
      ],
    });
    let probed = 0;
    PROVIDERS.claude = adapter(freshSurplusQuota("claude"), () => probed++);
    PROVIDERS.zai = adapter(freshSurplusQuota("zai"), () => probed++);
    const base = [
      "select",
      "--capability",
      "coding",
      "--difficulty",
      "high",
      "--benchmarks",
      benchmarksPath,
    ];

    const all = JSON.parse(await capture([...base, "--json"]));
    expect(all.selected).toBeNull();
    expect(all.excluded).toEqual([
      { provider: "claude", id: "claude-opus-4-5", cause: "below_threshold" },
      { provider: "zai", id: "glm-5", cause: "below_threshold" },
    ]);

    const scoped = JSON.parse(
      await capture([...base, "--provider", "zai", "--json"]),
    );
    expect(scoped.excluded).toEqual([
      { provider: "zai", id: "glm-5", cause: "below_threshold" },
    ]);

    const toon = await capture(base);
    expect(toon).toContain("excluded[2]:");
    expect(toon).toMatch(/claude\s+claude-opus-4-5\s+below_threshold/);
    expect(toon).toContain("--allow-downgrade");
    expect(toon).not.toContain("model-runway auth");
    expect(probed).toBe(0);
    expect(process.exitCode).toBeUndefined();
  });

  it("treats a blank --provider= as unset for select and models --capability", async () => {
    const dir = makeTempDir();
    const benchmarksPath = writeBenchmarks(dir, {
      thresholds: { coding: { low: 60, medium: 80, high: 90 } },
      models: [
        { provider: "claude", id: "claude-opus-4-5", scores: { coding: 95 } },
        { provider: "zai", id: "glm-5", scores: { coding: 92 } },
      ],
    });
    const probed: ProviderId[] = [];
    PROVIDERS.claude = adapter(freshSurplusQuota("claude"), () =>
      probed.push("claude"),
    );
    PROVIDERS.zai = adapter(freshSurplusQuota("zai"), () => probed.push("zai"));

    const selectArgs = [
      "select",
      "--capability",
      "coding",
      "--difficulty",
      "high",
      "--benchmarks",
      benchmarksPath,
      "--seed",
      "3",
      "--json",
    ];
    const blank = await capture([...selectArgs, "--provider="]);
    const unset = await capture(selectArgs);
    expect(JSON.parse(blank).selected).toEqual(JSON.parse(unset).selected);
    expect(probed.sort()).toEqual(["claude", "claude", "zai", "zai"]);

    const modelsArgs = [
      "models",
      "--capability",
      "coding",
      "--benchmarks",
      benchmarksPath,
      "--json",
    ];
    const modelsBlank = JSON.parse(
      await capture([...modelsArgs, "--provider="]),
    );
    const modelsUnset = JSON.parse(await capture(modelsArgs));
    expect(modelsBlank.models).toEqual(modelsUnset.models);
    expect(modelsBlank.models).toHaveLength(2);
  });
});

describe("select CLI pins every stage", () => {
  const thresholds = { coding: { low: 60, medium: 80, high: 90 } };

  function windowQuota(
    provider: ProviderId,
    windows: ProviderQuota["windows"],
    state: ProviderQuota["state"] = {
      status: "fresh",
      stale: false,
      sourcesTried: ["oauth"],
    },
  ): ProviderQuota {
    return { provider, label: provider, source: "oauth", windows, state };
  }

  function fiveHourWindow(
    percentRemaining: number,
    resetsInSeconds: number,
  ): ProviderQuota["windows"][number] {
    return {
      id: "five_hour",
      label: "5h",
      kind: "session",
      windowSeconds: 5 * 3600,
      percentUsed: 100 - percentRemaining,
      percentRemaining,
      resetsAt: futureIso(resetsInSeconds),
    };
  }

  function selectArgs(benchmarksPath: string, ...rest: string[]): string[] {
    return [
      "select",
      "--capability",
      "coding",
      "--difficulty",
      "medium",
      "--benchmarks",
      benchmarksPath,
      "--json",
      ...rest,
    ];
  }

  it("pins one recorded pick per seed over a fixed three-member pool", async () => {
    const benchmarksPath = writeBenchmarks(makeTempDir(), {
      thresholds,
      models: [
        { provider: "claude", id: "opus", scores: { coding: 90 } },
        { provider: "codex", id: "gpt", scores: { coding: 90 } },
        { provider: "zai", id: "glm", scores: { coding: 90 } },
      ],
    });
    PROVIDERS.claude = adapter(freshSurplusQuota("claude"));
    PROVIDERS.codex = adapter(freshSurplusQuota("codex"));
    PROVIDERS.zai = adapter(freshSurplusQuota("zai"));

    const pick = async (seed: string) => {
      const json = JSON.parse(
        await capture(selectArgs(benchmarksPath, "--seed", seed)),
      );
      expect(json.pool.map((m: { id: string }) => m.id)).toEqual([
        "opus",
        "gpt",
        "glm",
      ]);
      return json.selected.id as string;
    };

    const seven = new Set<string>();
    for (let run = 0; run < 20; run++) seven.add(await pick("7"));
    expect([...seven]).toEqual(["opus"]);
    expect(await pick("42")).toBe("gpt");
    expect(process.exitCode).toBeUndefined();
  });

  it("rejects a seed above 4294967295 and accepts 4294967295", async () => {
    const benchmarksPath = writeBenchmarks(makeTempDir(), {
      thresholds,
      models: [{ provider: "claude", id: "opus", scores: { coding: 90 } }],
    });
    let probed = 0;
    PROVIDERS.claude = adapter(freshSurplusQuota("claude"), () => probed++);

    const rejected = await capture(
      selectArgs(benchmarksPath, "--seed", "4294967296"),
    );
    expect(process.exitCode).toBe(2);
    expect(rejected).toContain(
      "--seed requires an integer from 0 to 4294967295",
    );
    expect(probed).toBe(0);

    process.exitCode = undefined;
    const accepted = JSON.parse(
      await capture(selectArgs(benchmarksPath, "--seed", "4294967295")),
    );
    expect(process.exitCode).toBeUndefined();
    expect(accepted.query.seed).toBe(4294967295);
    expect(accepted.selected.id).toBe("opus");
  });

  it("passes --allow-stale through to the pipeline", async () => {
    const benchmarksPath = writeBenchmarks(makeTempDir(), {
      thresholds,
      models: [{ provider: "claude", id: "opus", scores: { coding: 90 } }],
    });
    const stale = freshSurplusQuota("claude");
    PROVIDERS.claude = adapter({
      ...stale,
      state: { status: "stale", stale: true, sourcesTried: ["oauth"] },
    });

    const without = JSON.parse(await capture(selectArgs(benchmarksPath)));
    expect(without.selected).toBeNull();
    expect(without.reason).toBe("no_eligible_model");
    expect(without.query.allowStale).toBe(false);

    const withStale = JSON.parse(
      await capture(selectArgs(benchmarksPath, "--allow-stale")),
    );
    expect(withStale.selected).toMatchObject({
      provider: "claude",
      id: "opus",
    });
    expect(withStale.reason).toBe("stale_quota");
    expect(withStale.query.allowStale).toBe(true);
  });

  it("passes --min-runway through to the pipeline", async () => {
    const benchmarksPath = writeBenchmarks(makeTempDir(), {
      thresholds,
      models: [{ provider: "codex", id: "gpt", scores: { coding: 90 } }],
    });
    // 60% used of a five-hour window one hour in: about 40 minutes left.
    PROVIDERS.codex = adapter(
      windowQuota("codex", [fiveHourWindow(40, 4 * 3600)]),
    );

    const without = JSON.parse(await capture(selectArgs(benchmarksPath)));
    expect(without.selected).toMatchObject({ provider: "codex", id: "gpt" });
    const runway = without.selected.effective.runway.usableRunwaySeconds;
    expect(runway).toBeGreaterThanOrEqual(900);
    expect(runway).toBeLessThan(3600);
    expect(without.query.minRunwaySeconds).toBe(900);

    const withFloor = JSON.parse(
      await capture(selectArgs(benchmarksPath, "--min-runway", "1h")),
    );
    expect(withFloor.selected).toBeNull();
    expect(withFloor.reason).toBe("no_eligible_model");
    expect(withFloor.query.minRunwaySeconds).toBe(3600);
    expect(withFloor.excluded).toEqual([
      { provider: "codex", id: "gpt", cause: "below_runway" },
    ]);
  });

  it("selects a model whose score equals the difficulty threshold", async () => {
    const benchmarksPath = writeBenchmarks(makeTempDir(), {
      thresholds,
      models: [{ provider: "zai", id: "glm-at-80", scores: { coding: 80 } }],
    });
    let probed = 0;
    PROVIDERS.zai = adapter(freshSurplusQuota("zai"), () => probed++);

    const json = JSON.parse(await capture(selectArgs(benchmarksPath)));
    expect(probed).toBe(1);
    expect(json.query.threshold).toBe(80);
    expect(json.selected).toMatchObject({
      provider: "zai",
      id: "glm-at-80",
      score: 80,
    });
    expect(json.reason).not.toBe("no_eligible_model");
    expect(json.downgraded).toBeUndefined();
  });

  it("excludes a weekly surplus masked by a five-hour window below the reserve", async () => {
    const benchmarksPath = writeBenchmarks(makeTempDir(), {
      thresholds,
      models: [
        { provider: "codex", id: "gpt", scores: { coding: 90 } },
        { provider: "zai", id: "glm", scores: { coding: 90 } },
      ],
    });
    // Weekly 90% left, five-hour 3% left (under the 5% reserve) and on pace
    // to last until its reset in five minutes.
    PROVIDERS.codex = adapter(
      windowQuota("codex", [
        fiveHourWindow(3, 300),
        freshSurplusQuota("codex").windows[0]!,
      ]),
    );
    PROVIDERS.zai = adapter(freshSurplusQuota("zai"));

    for (const seed of ["0", "1", "2", "7"]) {
      const json = JSON.parse(
        await capture(selectArgs(benchmarksPath, "--seed", seed, "--full")),
      );
      expect(json.selected).toMatchObject({ provider: "zai", id: "glm" });
      expect(json.pool.map((m: { id: string }) => m.id)).toEqual(["glm"]);
      expect(json.excluded).toEqual([
        { provider: "codex", id: "gpt", cause: "below_reserve" },
      ]);
    }
  });
});

describe("select dispatch: reservations, rejections, effort", () => {
  const originalCache = process.env.XDG_CACHE_HOME;
  afterEach(() => {
    process.env.XDG_CACHE_HOME = originalCache;
  });

  function setup(): string {
    const dir = makeTempDir();
    process.env.XDG_CACHE_HOME = join(dir, "cache");
    process.env.MODEL_RUNWAY_BENCHMARKS = writeBenchmarks(dir, {
      thresholds: { coding: { low: 10, medium: 20, high: 30 } },
      models: [
        {
          provider: "claude",
          id: "claude-a",
          scores: { coding: 40 },
          pricing: { inputPerM: 3, outputPerM: 15 },
          efforts: ["low", "medium", "high"],
        },
      ],
    });
    PROVIDERS.claude = adapter(
      freshSurplusQuota("claude", { percentRemaining: 60 }),
    );
    return dir;
  }

  it("holds quota for a dispatch, shows it to the next select, and releases it", async () => {
    setup();
    const first = JSON.parse(
      await capture([
        "select",
        "--capability",
        "coding",
        "--difficulty",
        "high",
        "--dispatch",
        "t1",
        "--json",
      ]),
    );
    expect(first.selected.id).toBe("claude-a");
    expect(first.selected.costTier).toBe("premium");
    expect(first.selected.effort).toBe("high");
    expect(first.query.targetEffort).toBe("high");
    expect(first.reservation).toMatchObject({
      dispatchId: "t1",
      provider: "claude",
      model: "claude-a",
      points: 2.5,
      windows: [{ id: "seven_day", baselinePercentUsed: 40 }],
    });
    expect(first.held).toBeUndefined();

    const second = JSON.parse(
      await capture([
        "select",
        "--capability",
        "coding",
        "--difficulty",
        "high",
        "--json",
      ]),
    );
    expect(second.held).toEqual([
      expect.objectContaining({
        provider: "claude",
        windowId: "seven_day",
        heldPercentPoints: 2.5,
      }),
    ]);
    expect(second.selected.effective.effectivePercentRemaining).toBe(57.5);
    expect(second.reservation).toBeUndefined();

    expect(await capture(["reservations"])).toContain("t1");
    const released = JSON.parse(
      await capture(["release", "--dispatch", "t1", "--json"]),
    );
    expect(released.released).toHaveLength(1);
    expect(await capture(["reservations"])).toBe(
      "reservations: no active reservations\n",
    );
  });

  it("records a refusal found in agent output and excludes the model", async () => {
    const dir = setup();
    const log = join(dir, "worker.log");
    writeFileSync(
      log,
      "booting\nThere's an issue with the selected model (claude-a). It may not exist or you may not have access to it.\n",
    );
    const recorded = JSON.parse(
      await capture([
        "reject",
        "--provider",
        "claude",
        "--model",
        "claude-a",
        "--from-output",
        log,
        "--json",
      ]),
    );
    expect(recorded.rejected.message).toMatch(
      /issue with the selected model \(claude-a\)/,
    );

    const response = JSON.parse(
      await capture([
        "select",
        "--capability",
        "coding",
        "--difficulty",
        "low",
        "--json",
      ]),
    );
    expect(response.selected).toBeNull();
    expect(response.excluded).toEqual([
      { provider: "claude", id: "claude-a", cause: "rejected" },
    ]);

    expect(await capture(["reject", "--clear"])).toBe("cleared: 1\n");
  });

  it("records nothing when the output holds no refusal of the model", async () => {
    const dir = setup();
    const log = join(dir, "worker.log");
    writeFileSync(log, "tests failed\n");
    const output = await capture([
      "reject",
      "--provider",
      "claude",
      "--model",
      "claude-a",
      "--from-output",
      log,
    ]);
    expect(output).toContain("rejected: none");
    expect(await capture(["rejections"])).toBe(
      "rejections: no active rejections\n",
    );
  });

  it("keeps the dispatch flags select-only and validates them", async () => {
    setup();
    expect(
      await capture(["models", "--capability", "coding", "--reserve"]),
    ).toContain("unknown argument: --reserve");
    expect(process.exitCode).toBe(2);
    process.exitCode = undefined;
    expect(
      await capture([
        "select",
        "--capability",
        "coding",
        "--difficulty",
        "low",
        "--effort",
        "ultra",
      ]),
    ).toContain("--effort requires");
    process.exitCode = undefined;
    expect(await capture(["release"])).toContain(
      "release requires exactly one of",
    );
  });
});
