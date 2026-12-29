import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseModelsFlags, parseSelectFlags, parseFlags } from "../src/args.js";
import { main } from "../src/cli.js";
import {
  availableCapabilityAxes,
  loadCapabilities,
  parseCapabilitiesMarkdown,
  resolveProviderCapabilityModels,
} from "../src/capabilities.js";
import { modelsCommand, selectCommand } from "../src/commands.js";
import { loadModelRunwayConfig } from "../src/config.js";
import * as publicApi from "../src/index.js";
import {
  OVERLAYS_DIR_ENV,
  OVERLAYS_ENV,
  findUnmatchedOverlayEntries,
  isEffortSupported,
  loadOverlays,
  mergeOverlaysIntoCatalog,
  resolveOverlayCapabilityAxis,
  resolveOverlayDir,
  validateOverlay,
  type BenchmarkOverlay,
  type OverlayEntry,
} from "../src/overlays.js";
import { getActiveProviderManifests } from "../src/providers/manifest.js";
import { PROVIDERS } from "../src/providers/index.js";
import type {
  CapabilityModelsResponse,
  ProviderAdapter,
  ProviderId,
  ProviderQuota,
  SelectResponse,
} from "../src/types.js";

const FIXTURE_PATH = resolve(import.meta.dirname, "fixtures/capabilities.md");
const originalProviders = { ...PROVIDERS };
const originalEnv = { ...process.env };

let sandboxRoot: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  Object.assign(PROVIDERS, originalProviders);
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  if (sandboxRoot) rmSync(sandboxRoot, { recursive: true, force: true });
  sandboxRoot = undefined;
  process.exitCode = undefined;
});

function useSandbox(): string {
  sandboxRoot = mkdtempSync(join(tmpdir(), "model-runway-overlays-test-"));
  process.env.XDG_CACHE_HOME = join(sandboxRoot, "cache");
  process.env.XDG_CONFIG_HOME = join(sandboxRoot, "config");
  process.env[OVERLAYS_DIR_ENV] = join(sandboxRoot, "overlay-dir");
  delete process.env[OVERLAYS_ENV];
  return sandboxRoot;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(resolve(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2), "utf8");
}

function writeConfig(root: string, config: unknown): string {
  const path = join(root, "config", "model-runway", "config.json");
  writeJson(path, config);
  return path;
}

function overlayDoc(
  entries: OverlayEntry[],
  extra: Partial<BenchmarkOverlay> = {},
): BenchmarkOverlay {
  return {
    schemaVersion: 1,
    name: extra.name ?? "synthetic overlay",
    source: extra.source ?? "synthetic-bench",
    ...extra,
    entries,
  };
}

function entry(
  slug: string,
  effort: OverlayEntry["effort"],
  ratings: OverlayEntry["ratings"],
  axisAverageTaskCost?: Record<string, number>,
): OverlayEntry {
  return {
    slug,
    effort,
    ratings,
    ...(axisAverageTaskCost !== undefined ? { axisAverageTaskCost } : {}),
  };
}

function stubProvider(id: ProviderId, quota: ProviderQuota): ProviderAdapter {
  return {
    id,
    label: id,
    async fetchQuota() {
      return quota;
    },
    async inspectAuth() {
      return { provider: id, sources: [] };
    },
  };
}

function freshLane(provider: ProviderId, rem = 85): ProviderQuota {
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

function stubCapabilityProviders(): void {
  for (const provider of ["claude", "codex", "agy", "zai"] as const) {
    PROVIDERS[provider] = stubProvider(provider, freshLane(provider));
  }
}

async function captureCli(argv: string[]): Promise<{
  stdout: string;
  stderr: string;
}> {
  let stdout = "";
  let stderr = "";
  await main({
    argv,
    binPath: "model-runway",
    stdout: { write: (chunk) => ((stdout += String(chunk)), true) },
    stderr: { write: (chunk) => ((stderr += String(chunk)), true) },
  });
  return { stdout, stderr };
}

async function expectValidationError(
  run: () => unknown | Promise<unknown>,
  ...substrings: string[]
): Promise<void> {
  let caught: unknown;
  try {
    await run();
  } catch (error) {
    caught = error;
  }
  expect(caught, "expected a VALIDATION_ERROR to be thrown").toBeDefined();
  expect((caught as { code?: string }).code).toBe("VALIDATION_ERROR");
  const message = (caught as Error).message;
  for (const part of substrings) {
    expect(message, `message "${message}" should contain "${part}"`).toContain(
      part,
    );
  }
}

describe("overlay flags and environment isolation", () => {
  it("isolates MODEL_RUNWAY_OVERLAYS_DIR and MODEL_RUNWAY_OVERLAYS in test/setup.ts", () => {
    expect(process.env[OVERLAYS_DIR_ENV]).toBeTruthy();
    expect(process.env[OVERLAYS_DIR_ENV]).not.toBe(
      join(process.env.HOME ?? "", ".config", "model-runway", "overlays"),
    );
    expect(process.env[OVERLAYS_ENV]).toBeUndefined();
  });

  it("parses --overlay (repeated and =) and --no-overlays on models and select only", () => {
    expect(
      parseModelsFlags(["--overlay", "/tmp/a.json", "--overlay=/tmp/b.json"]),
    ).toMatchObject({ overlays: ["/tmp/a.json", "/tmp/b.json"] });
    expect(
      parseSelectFlags([
        "--capability",
        "sw",
        "--tier",
        "A",
        "--overlay",
        "/tmp/a.json",
      ]),
    ).toMatchObject({
      overlays: ["/tmp/a.json"],
    });
    expect(parseModelsFlags(["--no-overlays"]).noOverlays).toBe(true);
    expect(
      parseSelectFlags(["--capability", "sw", "--tier", "A", "--no-overlays"])
        .noOverlays,
    ).toBe(true);

    expect(() =>
      parseModelsFlags(["--no-overlays", "--overlay", "/tmp/a.json"]),
    ).toThrow(/--no-overlays/);
    expect(() =>
      parseSelectFlags([
        "--capability",
        "sw",
        "--tier",
        "A",
        "--overlay",
        "/tmp/a.json",
        "--no-overlays",
      ]),
    ).toThrow(/--no-overlays/);
    expect(() => parseFlags(["--overlay", "/tmp/a.json"])).toThrow(
      /only supported by the models and select/,
    );
    expect(() => parseFlags(["--no-overlays"])).toThrow(
      /only supported by the models and select/,
    );
  });

  it("rejects --no-overlays with --overlay through the CLI with exit code 2", async () => {
    useSandbox();
    const { stderr } = await captureCli([
      "models",
      "--capabilities",
      FIXTURE_PATH,
      "--no-overlays",
      "--overlay",
      "x.json",
    ]);
    expect(stderr).toContain("VALIDATION_ERROR");
    expect(stderr).toContain("--no-overlays");
    expect(process.exitCode).toBe(2);
  });
});

describe("overlay directory resolution (REQ-04) and schema (REQ-06)", () => {
  it("resolves overlay dir from MODEL_RUNWAY_OVERLAYS_DIR or the config dir overlays folder", () => {
    const root = useSandbox();
    expect(resolveOverlayDir()).toBe(join(root, "overlay-dir"));
    delete process.env[OVERLAYS_DIR_ENV];
    expect(resolveOverlayDir()).toBe(
      join(root, "config", "model-runway", "overlays"),
    );
    expect(
      resolveOverlayDir({
        ...process.env,
        [OVERLAYS_DIR_ENV]: "   ",
      }),
    ).toBe(join(root, "config", "model-runway", "overlays"));
  });

  it("expands ~ in MODEL_RUNWAY_OVERLAYS_DIR", () => {
    const env = {
      ...process.env,
      [OVERLAYS_DIR_ENV]: "~/invented-overlays",
    };
    expect(resolveOverlayDir(env)).toBe(
      join(process.env.HOME ?? "", "invented-overlays"),
    );
  });

  it("accepts minimal and full overlay documents in validateOverlay", () => {
    const minimal = overlayDoc([
      entry("anthropic/claude-synthetic-1", "high", {
        software_eng: { tier: "A", score: 88.5 },
      }),
    ]);
    expect(validateOverlay(minimal)).toEqual(minimal);

    const full = overlayDoc(
      [
        entry(
          "anthropic/claude-synthetic-1",
          "medium",
          {
            software_eng: { tier: "B", score: 70, provisional: true },
            custom_axis: { tier: "S", score: 91 },
          },
          { software_eng: 0.25, custom_axis: 0 },
        ),
      ],
      {
        updated: "2027-02-03",
        axes: {
          custom_axis: {
            title: "Custom axis",
            description: "Synthetic measurement axis",
            shortCode: "cxa",
          },
        },
      },
    );
    const parsed = validateOverlay(full, "/tmp/overlay.json");
    expect(parsed.updated).toBe("2027-02-03");
    expect(parsed.axes?.custom_axis?.shortCode).toBe("cxa");
    expect(parsed.entries[0]?.axisAverageTaskCost).toEqual({
      software_eng: 0.25,
      custom_axis: 0,
    });
  });
});

describe("overlay problem table", () => {
  it("overlay directory missing: no overlays and no error", async () => {
    const root = useSandbox();
    const missingDir = join(root, "does-not-exist");
    process.env[OVERLAYS_DIR_ENV] = missingDir;
    const loaded = loadOverlays();
    expect(loaded.files).toEqual([]);
    expect(loaded.entries).toEqual([]);
    expect(loaded.summaries).toEqual([]);

    stubCapabilityProviders();
    const json = JSON.parse(
      await modelsCommand(
        [
          "--capability",
          "software_eng",
          "--capabilities",
          FIXTURE_PATH,
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    ) as CapabilityModelsResponse;
    expect(json.models.length).toBeGreaterThan(0);
    expect(json.overlays).toBeUndefined();
  });

  it("file named by config is missing: VALIDATION_ERROR naming the file", async () => {
    const root = useSandbox();
    const missing = join(root, "missing-config-overlay.json");
    writeConfig(root, { capabilities: { overlays: [missing] } });
    await expectValidationError(
      () => modelsCommand(["--capabilities", FIXTURE_PATH], undefined),
      missing,
    );
  });

  it("file named by environment is missing: VALIDATION_ERROR naming the file", async () => {
    useSandbox();
    const missing = join(useSandboxPath(), "missing-env-overlay.json");
    process.env[OVERLAYS_ENV] = missing;
    await expectValidationError(
      () => modelsCommand(["--capabilities", FIXTURE_PATH], undefined),
      missing,
    );
  });

  it("file named by flag is missing: VALIDATION_ERROR naming the file", async () => {
    useSandbox();
    const missing = join(sandboxRoot!, "missing-flag-overlay.json");
    await expectValidationError(
      () =>
        modelsCommand(
          ["--capabilities", FIXTURE_PATH, "--overlay", missing],
          undefined,
        ),
      missing,
    );
    await expectValidationError(
      () =>
        selectCommand(
          [
            "--capability",
            "software_eng",
            "--capabilities",
            FIXTURE_PATH,
            "--tier",
            "A",
            "--overlay",
            missing,
          ],
          undefined,
        ),
      missing,
    );
  });

  it("invalid JSON: VALIDATION_ERROR naming the file", async () => {
    const root = useSandbox();
    const file = join(root, "overlay-dir", "broken.json");
    mkdirSync(join(root, "overlay-dir"), { recursive: true });
    writeFileSync(file, "{ not json", "utf8");
    await expectValidationError(
      () => modelsCommand(["--capabilities", FIXTURE_PATH], undefined),
      "broken.json",
    );
  });

  it("wrong schema version: VALIDATION_ERROR naming the file and schemaVersion", async () => {
    const root = useSandbox();
    const file = join(root, "overlay-dir", "v2.json");
    writeJson(file, { ...overlayDoc([]), schemaVersion: 2 });
    await expectValidationError(
      () => modelsCommand(["--capabilities", FIXTURE_PATH], undefined),
      file,
      "schemaVersion",
    );
  });

  it("invalid values: VALIDATION_ERROR naming the file and field", async () => {
    const root = useSandbox();
    const dir = root;
    const cases: Array<{ name: string; doc: unknown; field: string }> = [
      {
        name: "bad-tier.json",
        doc: overlayDoc([
          entry("anthropic/claude-x", "high", {
            software_eng: { tier: "Z" as never, score: 80 },
          }),
        ]),
        field: "tier",
      },
      {
        name: "bad-effort.json",
        doc: {
          ...overlayDoc([]),
          entries: [
            { slug: "anthropic/claude-x", effort: "warp", ratings: {} },
          ],
        },
        field: "effort",
      },
      {
        name: "bad-cost.json",
        doc: overlayDoc([
          entry(
            "anthropic/claude-x",
            "high",
            { software_eng: { tier: "A", score: 80 } },
            { software_eng: -1 },
          ),
        ]),
        field: "axisAverageTaskCost",
      },
      {
        name: "missing-name.json",
        doc: { schemaVersion: 1, source: "s", entries: [] },
        field: "name",
      },
      {
        name: "missing-source.json",
        doc: { schemaVersion: 1, name: "n", entries: [] },
        field: "source",
      },
      {
        name: "missing-score.json",
        doc: overlayDoc([
          entry("anthropic/claude-x", "high", {
            software_eng: { tier: "A" as const, score: undefined as never },
          }),
        ]),
        field: "score",
      },
    ];
    for (const item of cases) {
      const path = join(dir, item.name);
      writeJson(path, item.doc);
      await expectValidationError(
        () =>
          modelsCommand(
            ["--capabilities", FIXTURE_PATH, "--overlay", path],
            undefined,
          ),
        path,
        item.field,
      );
    }
  });

  it("two entries for the same slug, effort and axis in one file: VALIDATION_ERROR", async () => {
    const root = useSandbox();
    const path = join(root, "overlay-dir", "duplicate.json");
    writeJson(
      path,
      overlayDoc([
        entry("anthropic/claude-x", "high", {
          software_eng: { tier: "A", score: 80 },
        }),
        entry("anthropic/claude-x", "high", {
          software_eng: { tier: "S", score: 90 },
        }),
      ]),
    );
    await expectValidationError(
      () => modelsCommand(["--capabilities", FIXTURE_PATH], undefined),
      path,
    );
    expect(() => validateOverlay(loadRaw(path), path)).toThrow(/duplicate/i);
  });

  it("short code already used by another axis (built-in): VALIDATION_ERROR", async () => {
    const path = join(sandboxRootDir(), "overlay-dir", "short-builtin.json");
    writeJson(
      path,
      overlayDoc([], {
        axes: { my_custom_axis: { title: "Mine", shortCode: "sw" } },
      }),
    );
    await expectValidationError(
      () =>
        modelsCommand(
          ["--capabilities", FIXTURE_PATH, "--overlay", path],
          undefined,
        ),
      path,
      "shortCode",
    );
  });

  it("short code used by two overlay axes in one file: VALIDATION_ERROR", () => {
    const path = join(sandboxRootDir(), "dup-short.json");
    expect(() =>
      validateOverlay(
        overlayDoc([], {
          axes: {
            axis_one: { shortCode: "zzx" },
            axis_two: { shortCode: "ZZX" },
          },
        }),
        path,
      ),
    ).toThrow(new RegExp(`${escapeRegex(path)}.*shortCode`));
  });

  it("short code used by another axis in an earlier overlay file: VALIDATION_ERROR", () => {
    const root = sandboxRootDir();
    const a = join(root, "a.json");
    const b = join(root, "b.json");
    writeJson(a, overlayDoc([], { axes: { axis_one: { shortCode: "zzq" } } }));
    writeJson(b, overlayDoc([], { axes: { axis_two: { shortCode: "zzq" } } }));
    expect(() => loadOverlays({ overlayFiles: [a, b] })).toThrow(
      new RegExp(`${escapeRegex(b)}.*shortCode`),
    );
  });
});

function sandboxRootDir(): string {
  return useSandboxIfNeeded();
}
function useSandboxIfNeeded(): string {
  return sandboxRoot ?? useSandbox();
}
function useSandboxPath(): string {
  return sandboxRoot ?? useSandbox();
}
function loadRaw(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}
function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

describe("REQ-04 precedence and REQ-05 --no-overlays", () => {
  it("loads sources in order and later files override per slug, effort and axis", async () => {
    const root = useSandbox();
    // 1. directory files sorted by filename
    const dir = process.env[OVERLAYS_DIR_ENV]!;
    writeJson(
      join(dir, "20-later.json"),
      overlayDoc(
        [
          entry("anthropic/claude-fable-5-2", "high", {
            software_eng: { tier: "B", score: 61 },
            architecture: { tier: "B", score: 62 },
          }),
        ],
        { name: "dir-b", source: "src-dir-b", updated: "2027-01-02" },
      ),
    );
    writeJson(
      join(dir, "10-earlier.json"),
      overlayDoc(
        [
          entry("anthropic/claude-fable-5-2", "high", {
            software_eng: { tier: "C", score: 50 },
            terminal_ops: { tier: "A", score: 75 },
          }),
        ],
        { name: "dir-a", source: "src-dir-a" },
      ),
    );
    // 2. config.json capabilities.overlays
    const cfgFile = join(root, "from-config.json");
    writeJson(
      cfgFile,
      overlayDoc(
        [
          entry("anthropic/claude-fable-5-2", "high", {
            software_eng: { tier: "B", score: 63 },
          }),
        ],
        { name: "cfg", source: "src-cfg" },
      ),
    );
    // 3. MODEL_RUNWAY_OVERLAYS (comma-separated list)
    const envFile = join(root, "from-env.json");
    writeJson(
      envFile,
      overlayDoc(
        [
          entry("anthropic/claude-fable-5-2", "high", {
            software_eng: { tier: "A", score: 82 },
          }),
        ],
        { name: "env", source: "src-env", updated: "2027-01-05" },
      ),
    );
    process.env[OVERLAYS_ENV] = envFile;
    writeConfig(root, { capabilities: { overlays: [cfgFile] } });
    // 4. --overlay flags in order
    const flag1 = join(root, "flag-1.json");
    const flag2 = join(root, "flag-2.json");
    writeJson(
      flag1,
      overlayDoc(
        [
          entry("anthropic/claude-fable-5-2", "high", {
            software_eng: { tier: "A", score: 85 },
          }),
        ],
        { name: "flag1", source: "src-flag1" },
      ),
    );
    writeJson(
      flag2,
      overlayDoc(
        [
          entry("anthropic/claude-fable-5-2", "high", {
            software_eng: { tier: "S", score: 95 },
          }),
        ],
        { name: "flag2", source: "src-flag2", updated: "2027-01-09" },
      ),
    );

    const config = loadModelRunwayConfig();
    const loaded = loadOverlays({
      configOverlays: config.capabilities.overlays,
      overlayFiles: [flag1, flag2],
    });
    expect(loaded.files.map((file) => file.overlay.name)).toEqual([
      "dir-a",
      "dir-b",
      "cfg",
      "env",
      "flag1",
      "flag2",
    ]);
    const merged = loaded.entries.find(
      (item) =>
        item.slug === "anthropic/claude-fable-5-2" && item.effort === "high",
    );
    // Overridden axis comes from flag2; non-overlapping axes survive.
    expect(merged?.ratings.software_eng).toEqual({ tier: "S", score: 95 });
    expect(merged?.ratings.architecture).toEqual({ tier: "B", score: 62 });
    expect(merged?.ratings.terminal_ops).toEqual({ tier: "A", score: 75 });
    expect(loaded.summaries.map((s) => s.name)).toEqual([
      "dir-a",
      "dir-b",
      "cfg",
      "env",
      "flag1",
      "flag2",
    ]);

    // Through the command: later file override is visible in models rows.
    stubCapabilityProviders();
    const json = JSON.parse(
      await modelsCommand(
        [
          "--capability",
          "software_eng",
          "--capabilities",
          FIXTURE_PATH,
          "--overlay",
          flag1,
          "--overlay",
          flag2,
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    ) as CapabilityModelsResponse;
    const fableHigh = json.models.find(
      (m) => m.slug === "anthropic/claude-fable-5-2" && m.effort === "high",
    );
    expect(fableHigh?.tier).toBe("S");
    expect(fableHigh?.score).toBe(95);
    expect(json.overlays?.map((o) => o.name)).toEqual([
      "dir-a",
      "dir-b",
      "cfg",
      "env",
      "flag1",
      "flag2",
    ]);
  });

  it("uses config dir overlays when MODEL_RUNWAY_OVERLAYS_DIR is unset, and ignores it when set", () => {
    const root = useSandbox();
    delete process.env[OVERLAYS_DIR_ENV];
    writeJson(
      join(root, "config", "model-runway", "overlays", "default.json"),
      overlayDoc(
        [
          entry("anthropic/claude-fable-5-2", "high", {
            software_eng: { tier: "A", score: 71 },
          }),
        ],
        { name: "default-dir", source: "d" },
      ),
    );
    expect(loadOverlays().summaries.map((s) => s.name)).toEqual([
      "default-dir",
    ]);

    process.env[OVERLAYS_DIR_ENV] = join(root, "override-dir-missing");
    expect(loadOverlays().files).toEqual([]);
  });

  it("--no-overlays loads nothing from any source and matches baseline output", async () => {
    const root = useSandbox();
    const dir = process.env[OVERLAYS_DIR_ENV]!;
    writeJson(
      join(dir, "a.json"),
      overlayDoc(
        [
          entry("anthropic/claude-fable-5-2", "high", {
            software_eng: { tier: "C", score: 20 },
          }),
        ],
        { name: "dir-ov", source: "d" },
      ),
    );
    const cfgFile = join(root, "cfg-ov.json");
    const envFile = join(root, "env-ov.json");
    writeJson(cfgFile, overlayDoc([], { name: "cfg-ov", source: "c" }));
    writeJson(envFile, overlayDoc([], { name: "env-ov", source: "e" }));
    writeConfig(root, { capabilities: { overlays: [cfgFile] } });
    process.env[OVERLAYS_ENV] = envFile;

    stubCapabilityProviders();
    const args = [
      "--capability",
      "software_eng",
      "--capabilities",
      FIXTURE_PATH,
      "--json",
    ];
    const withOverlays = JSON.parse(
      await modelsCommand(args, { binPath: "model-runway" }),
    ) as CapabilityModelsResponse;
    expect(withOverlays.overlays).toHaveLength(3);

    const noOverlays = JSON.parse(
      await modelsCommand([...args, "--no-overlays"], {
        binPath: "model-runway",
      }),
    ) as CapabilityModelsResponse;
    expect(noOverlays.overlays).toBeUndefined();

    writeConfig(root, {});
    delete process.env[OVERLAYS_ENV];
    process.env[OVERLAYS_DIR_ENV] = join(root, "empty-overlay-dir");
    const cleanBaseline = JSON.parse(
      await modelsCommand(args, { binPath: "model-runway" }),
    ) as CapabilityModelsResponse;
    expect(stableModels(noOverlays)).toEqual(stableModels(cleanBaseline));

    // Also identical when --no-overlays skips missing config/env files:
    writeConfig(root, {
      capabilities: { overlays: [join(root, "missing-nope.json")] },
    });
    process.env[OVERLAYS_ENV] = join(root, "also-missing.json");
    const skipped = JSON.parse(
      await modelsCommand([...args, "--no-overlays"], {
        binPath: "model-runway",
      }),
    ) as CapabilityModelsResponse;
    expect(stableModels(skipped)).toEqual(stableModels(noOverlays));

    const selectBase = JSON.parse(
      await selectCommand(
        [
          "--capability",
          "software_eng",
          "--tier",
          "A",
          "--capabilities",
          FIXTURE_PATH,
          "--seed",
          "1",
          "--no-overlays",
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    ) as SelectResponse;
    const selectSkipped = JSON.parse(
      await selectCommand(
        [
          "--capability",
          "software_eng",
          "--tier",
          "A",
          "--capabilities",
          FIXTURE_PATH,
          "--seed",
          "1",
          "--no-overlays",
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    ) as SelectResponse;
    expect(Object.keys(selectSkipped).sort()).toEqual(
      Object.keys(selectBase).sort(),
    );
    expect(selectSkipped.selected?.id).toBe(selectBase.selected?.id);
    expect(selectSkipped.pool.map((m) => m.id)).toEqual(
      selectBase.pool.map((m) => m.id),
    );
    expect(selectSkipped.overlays).toBeUndefined();
  });
});

function stableModels(response: CapabilityModelsResponse): unknown {
  return {
    keys: Object.keys(response).sort(),
    capability: response.capability,
    rows: response.models.map((row) => ({
      keys: Object.keys(row).sort(),
      provider: row.provider,
      id: row.id,
      slug: row.slug,
      tier: row.tier,
      score: row.score,
      effort: row.effort,
    })),
  };
}

describe("REQ-07, REQ-08, INV-4: measurements and overlay-only models", () => {
  it("keeps measured ratings separate from published ratings and task cost on its own axis", async () => {
    const root = useSandbox();
    const overlayPath = join(root, "measurements.json");
    writeJson(
      overlayPath,
      overlayDoc(
        [
          entry(
            "anthropic/claude-fable-5-2",
            "medium",
            {
              software_eng: { tier: "B", score: 72, provisional: true },
            },
            { software_eng: 0.42 },
          ),
        ],
        { name: "axis-cost", source: "synthetic", updated: "2027-03-01" },
      ),
    );

    const rawCatalog = await loadCapabilities({ source: FIXTURE_PATH });
    const publishedBefore = rawCatalog.models.find(
      (m) => m.slug === "anthropic/claude-fable-5-2",
    )!.ratings.software_eng;
    const loaded = loadOverlays({ overlayFiles: [overlayPath] });
    const mergedCatalog = mergeOverlaysIntoCatalog(rawCatalog, loaded);
    const model = mergedCatalog.models.find(
      (m) => m.slug === "anthropic/claude-fable-5-2",
    )!;
    expect(model.ratings.software_eng).toEqual(publishedBefore);
    expect(model.effortRatings?.medium?.software_eng).toEqual({
      tier: "B",
      score: 72,
      provisional: true,
    });
    expect(model.effortAxisTaskCosts?.medium?.software_eng).toBe(0.42);

    stubCapabilityProviders();
    const onSw = JSON.parse(
      await modelsCommand(
        [
          "--capability",
          "software_eng",
          "--capabilities",
          FIXTURE_PATH,
          "--overlay",
          overlayPath,
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    ) as CapabilityModelsResponse;
    const modelRows = onSw.models.filter(
      (m) => m.slug === "anthropic/claude-fable-5-2",
    );
    expect(modelRows).toHaveLength(2);
    expect("effort" in modelRows[0]!).toBe(false);
    expect(modelRows[0]?.tier).toBe(publishedBefore.tier);
    expect(modelRows[1]).toMatchObject({
      effort: "medium",
      tier: "B",
      score: 72,
      provisional: true,
      averageTaskCost: 0.42,
    });

    // Task cost does not leak onto another axis.
    const onArch = JSON.parse(
      await modelsCommand(
        [
          "--capability",
          "architecture",
          "--capabilities",
          FIXTURE_PATH,
          "--overlay",
          overlayPath,
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    ) as CapabilityModelsResponse;
    const archRow = onArch.models.find(
      (m) => m.slug === "anthropic/claude-fable-5-2",
    )!;
    expect(archRow.averageTaskCost).toBeUndefined();
    expect(archRow.effort).toBeUndefined();
    expect(archRow.tier).toBe("S");
  });

  it("offers an overlay-only slug via lab providers without overallScore, overallTier or openWeights", async () => {
    const root = useSandbox();
    const overlayPath = join(root, "new-slug.json");
    writeJson(
      overlayPath,
      overlayDoc(
        [
          entry(
            "anthropic/claude-invented-overlay-only",
            "high",
            {
              software_eng: { tier: "A", score: 84 },
              model_craft: { tier: "S", score: 91 },
            },
            { software_eng: 0.8, model_craft: 1.2 },
          ),
        ],
        {
          name: "extra-models",
          source: "invented-suite",
          updated: "2027-04-01",
          axes: { model_craft: { title: "Model craft", shortCode: "mc" } },
        },
      ),
    );

    stubCapabilityProviders();
    const json = JSON.parse(
      await modelsCommand(
        [
          "--capability",
          "model_craft",
          "--capabilities",
          FIXTURE_PATH,
          "--overlay",
          overlayPath,
          "--json",
          "--sort",
          "score",
        ],
        { binPath: "model-runway" },
      ),
    ) as CapabilityModelsResponse;
    expect(json.capability).toBe("model_craft");
    const row = json.models.find(
      (m) => m.slug === "anthropic/claude-invented-overlay-only",
    );
    expect(row).toBeDefined();
    expect(row?.provider).toBe("claude");
    expect(row?.id).toBe("claude-invented-overlay-only");
    expect(row?.tier).toBe("S");
    expect(row?.averageTaskCost).toBe(1.2);
    expect(row && "overallScore" in row).toBe(false);
    expect(row && "overallTier" in row).toBe(false);
    expect(row && "openWeights" in row).toBe(false);
    expect(row?.blendedPrice).toBeUndefined();
    expect(row?.costTier).toBeUndefined();

    const toon = await modelsCommand(
      [
        "--capability",
        "model_craft",
        "--capabilities",
        FIXTURE_PATH,
        "--overlay",
        overlayPath,
        "--sort",
        "score",
      ],
      { binPath: "model-runway" },
    );
    expect(toon).toContain("claude-invented-overlay-only");
    expect(toon).not.toContain("NaN");
    expect(toon).toContain("overlays");

    // Also works through short code `mc` on models and select.
    const viaShort = JSON.parse(
      await modelsCommand(
        [
          "--capability",
          "mc",
          "--capabilities",
          FIXTURE_PATH,
          "--overlay",
          overlayPath,
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    ) as CapabilityModelsResponse;
    expect(viaShort.capability).toBe("model_craft");
    expect(viaShort.models).toHaveLength(1);

    const sel = JSON.parse(
      await selectCommand(
        [
          "--capability",
          "mc",
          "--tier",
          "A",
          "--capabilities",
          FIXTURE_PATH,
          "--overlay",
          overlayPath,
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    ) as SelectResponse;
    expect(sel.query.capability).toBe("model_craft");
    expect(sel.overlays).toEqual([
      { name: "extra-models", source: "invented-suite", updated: "2027-04-01" },
    ]);
    // Slice 3: select on an axis rated only by overlays selects the measured
    // candidate under its measured effort, without published-only fields.
    expect(sel.selected).toMatchObject({
      slug: "anthropic/claude-invented-overlay-only",
      id: "claude-invented-overlay-only",
      effort: "high",
      tier: "S",
      score: 91,
      averageTaskCost: 1.2,
    });
    expect(sel.reason).not.toBe("no_eligible_model");
    expect(sel.selected && "overallScore" in sel.selected).toBe(false);
    expect(sel.selected && "overallTier" in sel.selected).toBe(false);
    expect(sel.selected && "openWeights" in sel.selected).toBe(false);

    const selLongAxis = JSON.parse(
      await selectCommand(
        [
          "--capability",
          "model_craft",
          "--tier",
          "S",
          "--capabilities",
          FIXTURE_PATH,
          "--overlay",
          overlayPath,
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    ) as SelectResponse;
    expect(selLongAxis.query.capability).toBe("model_craft");
    expect(selLongAxis.selected).toMatchObject({
      slug: "anthropic/claude-invented-overlay-only",
      effort: "high",
      tier: "S",
      score: 91,
    });
    expect(selLongAxis.reason).not.toBe("no_eligible_model");
  });

  it("lists overlay short codes and axis names in the Available capabilities hint", async () => {
    const root = useSandbox();
    const overlayPath = join(root, "hint.json");
    writeJson(
      overlayPath,
      overlayDoc(
        [
          entry("anthropic/claude-fable-5-2", "high", {
            model_craft: { tier: "A", score: 80 },
          }),
        ],
        { axes: { model_craft: { title: "Model craft", shortCode: "mc" } } },
      ),
    );
    stubCapabilityProviders();
    let error: unknown;
    try {
      await modelsCommand(
        [
          "--capability",
          "definitely_unknown_axis",
          "--capabilities",
          FIXTURE_PATH,
          "--overlay",
          overlayPath,
        ],
        undefined,
      );
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeDefined();
    const hints = ((error as { hints?: readonly string[] }).hints ?? []).join(
      "\n",
    );
    expect(hints).toContain("Available capabilities:");
    expect(hints).toContain("model_craft");
    expect(hints).toContain("mc");

    await expectValidationError(
      () =>
        selectCommand(
          [
            "--capability",
            "also_unknown_axis",
            "--tier",
            "A",
            "--capabilities",
            FIXTURE_PATH,
            "--overlay",
            overlayPath,
          ],
          undefined,
        ),
      "also_unknown_axis",
    );
  });
});

describe("REQ-09: unmatched overlay entries in models --full", () => {
  it("reports a slug whose launch ID is already taken by another slug", async () => {
    const root = useSandbox();
    writeConfig(root, {
      capabilities: {
        modelOverrides: [
          {
            provider: "claude",
            slug: "anthropic/claude-shadow-copy",
            id: "claude-opus-5-5",
          },
        ],
      },
    });
    const overlayPath = join(root, "shadow.json");
    writeJson(
      overlayPath,
      overlayDoc(
        [
          entry("anthropic/claude-shadow-copy", "high", {
            software_eng: { tier: "S", score: 99 },
          }),
        ],
        { name: "shadow", source: "s" },
      ),
    );
    stubCapabilityProviders();
    const json = JSON.parse(
      await modelsCommand(
        [
          "--capability",
          "software_eng",
          "--capabilities",
          FIXTURE_PATH,
          "--overlay",
          overlayPath,
          "--full",
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    ) as CapabilityModelsResponse & {
      unmatchedOverlays?: Array<{
        slug: string;
        effort: string;
        reason?: string;
      }>;
    };
    expect(json.unmatchedOverlays).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          slug: "anthropic/claude-shadow-copy",
          effort: "high",
        }),
      ]),
    );
    expect(
      json.models.some((m) => m.slug === "anthropic/claude-shadow-copy"),
    ).toBe(false);

    const toon = await modelsCommand(
      [
        "--capability",
        "software_eng",
        "--capabilities",
        FIXTURE_PATH,
        "--overlay",
        overlayPath,
        "--full",
      ],
      { binPath: "model-runway" },
    );
    expect(toon).toContain("unmatchedOverlays");
    expect(toon).toContain("anthropic/claude-shadow-copy");

    // Not listed without --full.
    const withoutFull = JSON.parse(
      await modelsCommand(
        [
          "--capability",
          "software_eng",
          "--capabilities",
          FIXTURE_PATH,
          "--overlay",
          overlayPath,
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    ) as CapabilityModelsResponse;
    expect(withoutFull.unmatchedOverlays).toBeUndefined();
  });

  it("reports an effort the model does not support, and offers supported measured efforts", async () => {
    const root = useSandbox();
    writeConfig(root, {
      capabilities: {
        modelOverrides: [
          {
            provider: "claude",
            slug: "anthropic/claude-fable-5-2",
            efforts: ["low", "medium"],
          },
        ],
      },
    });
    const overlayPath = join(root, "efforts.json");
    writeJson(
      overlayPath,
      overlayDoc([
        entry("anthropic/claude-fable-5-2", "medium", {
          software_eng: { tier: "A", score: 77 },
        }),
        entry("anthropic/claude-fable-5-2", "max", {
          software_eng: { tier: "S", score: 99 },
        }),
      ]),
    );
    stubCapabilityProviders();
    const json = JSON.parse(
      await modelsCommand(
        [
          "--capability",
          "software_eng",
          "--capabilities",
          FIXTURE_PATH,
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
    expect(json.unmatchedOverlays).toEqual([
      expect.objectContaining({
        slug: "anthropic/claude-fable-5-2",
        effort: "max",
      }),
    ]);
    const fableRows = json.models.filter(
      (m) => m.slug === "anthropic/claude-fable-5-2",
    );
    expect(fableRows.map((r) => r.effort)).toEqual([undefined, "medium"]);
    expect("effort" in fableRows[0]!).toBe(false);
    expect(fableRows[1]?.score).toBe(77);
  });

  it("provides isEffortSupported and findUnmatchedOverlayEntries reusable helpers", async () => {
    expect(isEffortSupported("high", undefined)).toBe(true);
    expect(isEffortSupported("high", ["low", "high"])).toBe(true);
    expect(isEffortSupported("max", ["low", "high"])).toBe(false);
    expect(isEffortSupported("high", [])).toBe(false);

    const root = useSandbox();
    const overlayPath = join(root, "unmatched-unit.json");
    writeJson(
      overlayPath,
      overlayDoc([
        entry("nobodylab/unmatched-model", "low", {
          software_eng: { tier: "A", score: 80 },
        }),
      ]),
    );
    const catalog = await loadCapabilities({ source: FIXTURE_PATH });
    const loaded = loadOverlays({ overlayFiles: [overlayPath] });
    const merged = mergeOverlaysIntoCatalog(catalog, loaded);
    const manifests = getActiveProviderManifests();
    const resolved = resolveProviderCapabilityModels(merged, manifests);
    const unmatched = findUnmatchedOverlayEntries(loaded.entries, resolved);
    expect(unmatched).toEqual([
      expect.objectContaining({
        slug: "nobodylab/unmatched-model",
        effort: "low",
      }),
    ]);
  });
});

describe("REQ-10, INV-2, INV-3: reporting overlays and leaving sources unchanged", () => {
  it("reports overlay name, source and date on models and select and never modifies source files", async () => {
    const root = useSandbox();
    const capsCopy = join(root, "capabilities.md");
    writeFileSync(capsCopy, readFileSync(FIXTURE_PATH, "utf8"));
    const overlayPath = join(root, "overlay-dir", "one.json");
    writeJson(
      overlayPath,
      overlayDoc(
        [
          entry("openai/gpt-6.2-astra", "medium", {
            software_eng: { tier: "A", score: 86 },
          }),
          entry("openai/gpt-6.2-astra", "high", {
            software_eng: { tier: "S", score: 93 },
          }),
        ],
        {
          name: "reporting-ov",
          source: "synthetic-source",
          updated: "2027-05-06",
        },
      ),
    );
    const configPath = writeConfig(root, { capabilities: {} });
    const capsBefore = readFileSync(capsCopy, "utf8");
    const configBefore = readFileSync(configPath, "utf8");

    stubCapabilityProviders();
    const models = JSON.parse(
      await modelsCommand(
        ["--capability", "software_eng", "--capabilities", capsCopy, "--json"],
        { binPath: "model-runway" },
      ),
    ) as CapabilityModelsResponse;
    const astraRows = models.models.filter(
      (m) => m.slug === "openai/gpt-6.2-astra",
    );
    expect(astraRows.map((r) => r.effort)).toEqual([
      undefined,
      "medium",
      "high",
    ]);
    expect("effort" in astraRows[0]!).toBe(false);
    expect(astraRows.slice(1).map((r) => r.score)).toEqual([86, 93]);
    expect(models.overlays).toEqual([
      {
        name: "reporting-ov",
        source: "synthetic-source",
        updated: "2027-05-06",
      },
    ]);

    const modelsToon = await modelsCommand(
      ["--capability", "software_eng", "--capabilities", capsCopy],
      { binPath: "model-runway" },
    );
    expect(modelsToon).toContain("reporting-ov");
    expect(modelsToon).toContain("synthetic-source");
    expect(modelsToon).toContain("2027-05-06");

    const sel = JSON.parse(
      await selectCommand(
        [
          "--capability",
          "software_eng",
          "--tier",
          "S",
          "--capabilities",
          capsCopy,
          "--seed",
          "1",
          "--json",
        ],
        { binPath: "model-runway" },
      ),
    ) as SelectResponse;
    expect(sel.overlays).toEqual([
      {
        name: "reporting-ov",
        source: "synthetic-source",
        updated: "2027-05-06",
      },
    ]);
    const selToon = await selectCommand(
      [
        "--capability",
        "software_eng",
        "--tier",
        "S",
        "--capabilities",
        capsCopy,
        "--seed",
        "1",
      ],
      { binPath: "model-runway" },
    );
    expect(selToon).toContain("reporting-ov");
    expect(selToon).toContain("synthetic-source");
    expect(selToon).toContain("2027-05-06");

    // select still selects published models in slice 2 without crashing.
    expect(sel.selected).not.toBeNull();

    expect(readFileSync(capsCopy, "utf8")).toBe(capsBefore);
    expect(readFileSync(configPath, "utf8")).toBe(configBefore);
  });

  it("INV-1: models and select outputs are unchanged when no overlay is loaded", async () => {
    useSandbox();
    stubCapabilityProviders();
    const mArgs = [
      "--capability",
      "software_eng",
      "--capabilities",
      FIXTURE_PATH,
      "--json",
    ];
    const before = JSON.parse(
      await modelsCommand(mArgs, { binPath: "model-runway" }),
    ) as CapabilityModelsResponse;
    const noOv = JSON.parse(
      await modelsCommand([...mArgs, "--no-overlays"], {
        binPath: "model-runway",
      }),
    ) as CapabilityModelsResponse;
    expect(noOv).not.toHaveProperty("overlays");
    expect(stableModels(noOv)).toEqual(stableModels(before));

    const sArgs = [
      "--capability",
      "software_eng",
      "--tier",
      "A",
      "--capabilities",
      FIXTURE_PATH,
      "--seed",
      "7",
      "--json",
    ];
    const sBefore = JSON.parse(
      await selectCommand(sArgs, { binPath: "model-runway" }),
    ) as SelectResponse;
    const sNoOv = JSON.parse(
      await selectCommand([...sArgs, "--no-overlays"], {
        binPath: "model-runway",
      }),
    ) as SelectResponse;
    expect(sNoOv).not.toHaveProperty("overlays");
    expect(Object.keys(sNoOv).sort()).toEqual(Object.keys(sBefore).sort());
    expect(sNoOv.selected?.id).toBe(sBefore.selected?.id);
    expect(sNoOv.pool.map((m) => m.id)).toEqual(sBefore.pool.map((m) => m.id));
    expect(sNoOv.fallbacks.map((m) => m.id)).toEqual(
      sBefore.fallbacks.map((m) => m.id),
    );
  });

  it("exports public overlay helpers and types from src/index.ts", () => {
    expect(publicApi.loadOverlays).toBe(loadOverlays);
    expect(publicApi.validateOverlay).toBe(validateOverlay);
    expect(publicApi.resolveOverlayDir).toBe(resolveOverlayDir);
    expect(typeof publicApi.mergeOverlaysIntoCatalog).toBe("function");
    expect(typeof publicApi.findUnmatchedOverlayEntries).toBe("function");
    expect(typeof publicApi.isEffortSupported).toBe("function");
    expect(typeof resolveOverlayCapabilityAxis).toBe("function");
    expect(publicApi.OVERLAYS_DIR_ENV).toBe("MODEL_RUNWAY_OVERLAYS_DIR");
    expect(publicApi.OVERLAYS_ENV).toBe("MODEL_RUNWAY_OVERLAYS");
  });
});

describe("review fixes", () => {
  it("fix 1: availableCapabilityAxes lists only axes with published or measured ratings", () => {
    const markdown = [
      "# Synthetic capabilities (test-tax, updated 2027-01-01)",
      "",
      "## 1. Axes",
      "",
      "### Software engineering (`software_eng`)",
      "- `anthropic/claude-cap-one` (S 150)",
      "",
      "### Unmeasured heading (`unmeasured_heading_axis`)",
      "No model is rated on this axis in the document.",
      "",
      "## 3. Models",
      "- `anthropic/claude-cap-one` | $4 | eff:high | overall:S(150) | sw:S",
      "",
    ].join("\n");
    const catalog = parseCapabilitiesMarkdown(markdown, "synthetic.md");
    expect(catalog.axes).toHaveProperty("unmeasured_heading_axis");
    expect(availableCapabilityAxes(catalog)).toEqual([
      "global",
      "software_eng",
    ]);

    const withMeasured = {
      ...catalog,
      models: catalog.models.map((model) => ({
        ...model,
        effortRatings: {
          high: {
            measured_only_axis: {
              tier: "A" as const,
              provisional: false,
              score: 80,
            },
          },
        },
      })),
    };
    expect(availableCapabilityAxes(withMeasured)).toEqual([
      "global",
      "measured_only_axis",
      "software_eng",
    ]);
  });

  it("fix 2: models shows published row first then measured rows and applies --tier to each row on its own", async () => {
    const root = useSandbox();
    const overlayPath = join(root, "effort-rows.json");
    writeJson(
      overlayPath,
      overlayDoc([
        entry("anthropic/claude-fable-5-2", "medium", {
          software_eng: { tier: "B", score: 72 },
        }),
        entry("anthropic/claude-fable-5-2", "high", {
          software_eng: { tier: "A", score: 91 },
        }),
      ]),
    );
    stubCapabilityProviders();
    const runModels = async (extra: string[] = []) =>
      JSON.parse(
        await modelsCommand(
          [
            "--capability",
            "software_eng",
            "--capabilities",
            FIXTURE_PATH,
            "--overlay",
            overlayPath,
            "--json",
            ...extra,
          ],
          { binPath: "model-runway" },
        ),
      ) as CapabilityModelsResponse;

    const all = (await runModels()).models.filter(
      (row) => row.slug === "anthropic/claude-fable-5-2",
    );
    expect(all).toHaveLength(3);
    expect("effort" in all[0]!).toBe(false);
    expect(all[0]).toMatchObject({ tier: "S" });
    expect(all.slice(1).map((r) => [r.effort, r.tier, r.score])).toEqual([
      ["medium", "B", 72],
      ["high", "A", 91],
    ]);

    const tierS = (await runModels(["--tier", "S"])).models.filter(
      (row) => row.slug === "anthropic/claude-fable-5-2",
    );
    expect(tierS).toHaveLength(1);
    expect("effort" in tierS[0]!).toBe(false);
    expect(tierS[0]?.tier).toBe("S");

    const tierA = (await runModels(["--tier", "A"])).models.filter(
      (row) => row.slug === "anthropic/claude-fable-5-2",
    );
    expect(tierA.map((r) => r.effort)).toEqual([undefined, "high"]);

    const tierB = (await runModels(["--tier", "B"])).models.filter(
      (row) => row.slug === "anthropic/claude-fable-5-2",
    );
    expect(tierB).toHaveLength(3);
    expect(tierB[0] && "effort" in tierB[0]).toBe(false);
  });

  it("fix 3: rejects short codes that equal another axis name in validateOverlay", async () => {
    const file = join(sandboxRootDir(), "short-axis.json");
    for (const name of ["architecture", "global", "software_eng"]) {
      const doc = overlayDoc(
        [
          entry("anthropic/claude-fable-5-2", "high", {
            game_x: { tier: "A", score: 80 },
          }),
        ],
        { axes: { game_x: { shortCode: name } } },
      );
      let error: unknown;
      try {
        validateOverlay(doc, file);
      } catch (caught) {
        error = caught;
      }
      expect(error, `shortCode ${name} should be rejected`).toBeDefined();
      expect((error as { code?: string }).code).toBe("VALIDATION_ERROR");
      expect((error as Error).message).toContain(file);
      expect((error as Error).message).toContain("shortCode");
    }

    // Collides with an axis rated in another entry of the same file.
    expect(() =>
      validateOverlay(
        overlayDoc(
          [
            entry("anthropic/claude-fable-5-2", "high", {
              other_axis: { tier: "B", score: 70 },
            }),
            entry("anthropic/claude-fable-5-2", "medium", {
              game_x: { tier: "A", score: 80 },
            }),
          ],
          { axes: { game_x: { shortCode: "other_axis" } } },
        ),
        file,
      ),
    ).toThrow(/shortCode/);
  });

  it("fix 3: rejects overlay cross-file and catalog axis-name short code collisions in any load order", async () => {
    const root = sandboxRootDir();
    const a = join(root, "a-short.json");
    const b = join(root, "b-axis.json");
    writeJson(
      a,
      overlayDoc([], {
        name: "a-overlay",
        axes: { game_x: { shortCode: "shared_target" } },
      }),
    );
    writeJson(
      b,
      overlayDoc([
        entry("anthropic/claude-fable-5-2", "high", {
          shared_target: { tier: "A", score: 85 },
        }),
      ]),
    );
    for (const order of [
      [a, b],
      [b, a],
    ]) {
      let error: unknown;
      try {
        loadOverlays({ overlayFiles: order });
      } catch (caught) {
        error = caught;
      }
      expect(error, `order ${order.join(",")} should fail`).toBeDefined();
      expect((error as { code?: string }).code).toBe("VALIDATION_ERROR");
      expect((error as Error).message).toContain(a);
      expect((error as Error).message).toContain("shortCode");
    }

    // Non-built-in axis name present only in the loaded catalog.
    const capsPath = join(root, "caps.md");
    writeFileSync(
      capsPath,
      [
        "# Synthetic (t, updated 2027-01-01)",
        "## 1. Axes",
        "### Custom catalog axis (`catalog_only_axis`)",
        "- `anthropic/claude-cap-one` (A 80)",
        "## 3. Models",
        "- `anthropic/claude-cap-one` | $4 | eff:high | overall:S(150) | sw:S catalog_only_axis:A",
        "",
      ].join("\n"),
    );
    stubCapabilityProviders();
    const shadowOverlay = join(root, "shadow-catalog.json");
    writeJson(
      shadowOverlay,
      overlayDoc([], {
        axes: { game_x: { shortCode: "catalog_only_axis" } },
      }),
    );
    await expectValidationError(
      () =>
        modelsCommand(
          [
            "--capability",
            "architecture",
            "--capabilities",
            capsPath,
            "--overlay",
            shadowOverlay,
          ],
          undefined,
        ),
      shadowOverlay,
      "shortCode",
    );

    // Reverse load order through mergeOverlaysIntoCatalog as well.
    const catalog = await loadCapabilities({ source: capsPath });
    const loaded = loadOverlays({ overlayFiles: [shadowOverlay] });
    expect(() => mergeOverlaysIntoCatalog(catalog, loaded)).toThrow(
      /catalog_only_axis/,
    );
  });

  it("fix 4: validateOverlay rejects non-lab/model slugs and effort-suffixed slugs naming the field", () => {
    const file = "/tmp/slug-check.json";
    for (const slug of [
      "noslash",
      "/no-lab",
      "empty/",
      "a/b/c",
      "openai/gpt-x:medium",
      "openai/gpt-x:high",
      "openai/gpt-x:MAX",
      "openai/gpt-x:extra-high",
    ]) {
      let error: unknown;
      try {
        validateOverlay(
          overlayDoc([
            entry(slug, "high", { software_eng: { tier: "A", score: 80 } }),
          ]),
          file,
        );
      } catch (caught) {
        error = caught;
      }
      expect(error, `slug ${slug} should be rejected`).toBeDefined();
      expect((error as { code?: string }).code).toBe("VALIDATION_ERROR");
      expect((error as Error).message).toContain("entries[0].slug");
      expect((error as Error).message).toContain(file);
    }

    // Colon suffixes that are not effort names remain allowed.
    const ok = validateOverlay(
      overlayDoc([
        entry("openai/gpt-x:free", "high", {
          software_eng: { tier: "A", score: 80 },
        }),
      ]),
      file,
    );
    expect(ok.entries[0]?.slug).toBe("openai/gpt-x:free");
  });

  it("fix 5: overlay directory loads symlinked .json files and reports broken symlinks as unreadable files", async () => {
    const root = useSandbox();
    const dir = process.env[OVERLAYS_DIR_ENV]!;
    mkdirSync(dir, { recursive: true });
    const realFile = join(root, "real-linked.json");
    writeJson(
      realFile,
      overlayDoc(
        [
          entry("anthropic/claude-fable-5-2", "high", {
            software_eng: { tier: "B", score: 74 },
          }),
        ],
        { name: "via-symlink", source: "symlink-src" },
      ),
    );
    symlinkSync(realFile, join(dir, "linked.json"));

    const loaded = loadOverlays();
    expect(loaded.summaries.map((s) => s.name)).toEqual(["via-symlink"]);

    symlinkSync(join(root, "missing-target.json"), join(dir, "broken.json"));
    await expectValidationError(
      () => modelsCommand(["--capabilities", FIXTURE_PATH], undefined),
      "broken.json",
      "Failed to read overlay file",
    );
  });
});

describe("overlay-rated axis with no launchable provider", () => {
  it("models returns an empty list with unmatchedOverlays under --full, select returns no_eligible_model, and nothing probes a provider", async () => {
    useSandbox();
    const dir = process.env[OVERLAYS_DIR_ENV]!;
    mkdirSync(dir, { recursive: true });
    writeJson(join(dir, "unmapped.json"), {
      schemaVersion: 1,
      name: "unmapped overlay axis",
      source: "synthetic-unmapped",
      axes: { metadata_only_axis: { title: "Metadata only, never rated" } },
      entries: [
        {
          slug: "unmappedlab/unmapped-model",
          effort: "high",
          ratings: { unmapped_only_axis: { tier: "A", score: 88 } },
        },
      ],
    });

    let probes = 0;
    for (const key of Object.keys(PROVIDERS) as ProviderId[]) {
      PROVIDERS[key] = {
        id: key,
        label: key,
        async fetchQuota() {
          probes += 1;
          return freshLane(key);
        },
        async inspectAuth() {
          return { provider: key, sources: [] };
        },
      };
    }

    const baseArgs = [
      "--capability",
      "unmapped_only_axis",
      "--capabilities",
      FIXTURE_PATH,
    ];
    const modelsFull = JSON.parse(
      await modelsCommand([...baseArgs, "--full", "--json"], undefined),
    ) as CapabilityModelsResponse & {
      unmatchedOverlays?: Array<{ slug: string; effort: string }>;
    };
    expect(modelsFull.models).toEqual([]);
    expect(modelsFull.unmatchedOverlays).toEqual([
      expect.objectContaining({
        slug: "unmappedlab/unmapped-model",
        effort: "high",
      }),
    ]);

    const modelsPlain = JSON.parse(
      await modelsCommand([...baseArgs, "--json"], undefined),
    ) as CapabilityModelsResponse & {
      unmatchedOverlays?: Array<{ slug: string; effort: string }>;
    };
    expect(modelsPlain.models).toEqual([]);
    expect(modelsPlain.unmatchedOverlays).toBeUndefined();

    const selected = JSON.parse(
      await selectCommand([...baseArgs, "--tier", "A", "--json"], undefined),
    ) as SelectResponse;
    expect(selected.selected).toBeNull();
    expect(selected.reason).toBe("no_eligible_model");

    const namedSelect = JSON.parse(
      await selectCommand(
        [...baseArgs, "--tier", "A", "--provider", "claude", "--json"],
        undefined,
      ),
    ) as SelectResponse;
    expect(namedSelect.selected).toBeNull();
    expect(namedSelect.reason).toBe("no_eligible_model");

    expect(probes).toBe(0);
    expect(process.exitCode).toBeUndefined();

    for (const axis of ["unrated_axis", "metadata_only_axis"]) {
      const axisArgs = ["--capability", axis, "--capabilities", FIXTURE_PATH];
      await expectValidationError(
        () => modelsCommand(axisArgs, undefined),
        "Unknown or unmapped capability",
      );
      await expectValidationError(
        () => selectCommand([...axisArgs, "--tier", "A"], undefined),
        "Unknown or unmapped capability",
      );
    }
    expect(probes).toBe(0);
  });
});

describe("reserved axis names and cost-without-rating validation", () => {
  it("rejects Object.prototype axis names in ratings, costs, and axes", async () => {
    const root = useSandbox();
    const label = join(root, "reserved.json");
    for (const axis of ["__proto__", "constructor"]) {
      const key = JSON.stringify(axis);
      const inRatings = JSON.parse(`{
        "schemaVersion": 1, "name": "n", "source": "s",
        "entries": [{ "slug": "anthropic/claude-x", "effort": "high",
          "ratings": { ${key}: { "tier": "S", "score": 99 } } }]
      }`);
      await expectValidationError(
        () => validateOverlay(inRatings, label),
        "ratings",
        axis,
      );

      const inCosts = JSON.parse(`{
        "schemaVersion": 1, "name": "n", "source": "s",
        "entries": [{ "slug": "anthropic/claude-x", "effort": "high",
          "ratings": { "valid_axis": { "tier": "A", "score": 80 } },
          "axisAverageTaskCost": { ${key}: 0.5 } }]
      }`);
      await expectValidationError(
        () => validateOverlay(inCosts, label),
        "axisAverageTaskCost",
        axis,
      );

      const inAxes = JSON.parse(`{
        "schemaVersion": 1, "name": "n", "source": "s",
        "axes": { ${key}: { "title": "Reserved" } },
        "entries": []
      }`);
      await expectValidationError(
        () => validateOverlay(inAxes, label),
        "axes",
        axis,
      );
    }

    const dir = process.env[OVERLAYS_DIR_ENV]!;
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "proto-rating.json");
    writeFileSync(
      file,
      `{"schemaVersion":1,"name":"n","source":"s","entries":[{"slug":"anthropic/claude-x","effort":"high","ratings":{"__proto__":{"tier":"S","score":99}}}]}`,
      "utf8",
    );
    await expectValidationError(
      () => loadOverlays({ environment: process.env }),
      file,
      "__proto__",
    );
  });

  it("rejects a task cost for an axis the same entry does not rate", async () => {
    await expectValidationError(
      () =>
        validateOverlay(
          overlayDoc([
            entry(
              "anthropic/claude-x",
              "high",
              { software_eng: { tier: "A", score: 80 } },
              { other_axis: 0.1 },
            ),
          ]),
          "<overlay>",
        ),
      "axisAverageTaskCost",
      "other_axis",
    );

    await expectValidationError(
      () =>
        validateOverlay(
          overlayDoc([
            entry("anthropic/claude-x", "high", {}, { software_eng: 0.2 }),
          ]),
          "<overlay>",
        ),
      "axisAverageTaskCost",
      "software_eng",
    );

    useSandbox();
    const dir = process.env[OVERLAYS_DIR_ENV]!;
    mkdirSync(dir, { recursive: true });
    writeJson(
      join(dir, "1-rate.json"),
      overlayDoc([
        entry("anthropic/claude-x", "high", {
          cross_file_axis: { tier: "S", score: 95 },
        }),
      ]),
    );
    writeJson(join(dir, "2-cost.json"), {
      schemaVersion: 1,
      name: "cost only",
      source: "synthetic-cost",
      entries: [
        {
          slug: "anthropic/claude-x",
          effort: "high",
          ratings: {},
          axisAverageTaskCost: { cross_file_axis: 0.01 },
        },
      ],
    });
    await expectValidationError(
      () => loadOverlays({ environment: process.env }),
      "2-cost.json",
      "axisAverageTaskCost",
    );
  });
});
