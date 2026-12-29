import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseImportBenchmarkFlags } from "../src/args.js";
import { parseCapabilitiesMarkdown } from "../src/capabilities.js";
import { main, normalizeArgv, renderTopHelp } from "../src/cli.js";
import { importBenchmarkCommand } from "../src/commands.js";
import {
  DEFAULT_MIN_TASKS,
  DEFAULT_TIER_CUTOFFS,
  importBenchmark,
  type BenchmarkImportResult,
} from "../src/benchmark-import.js";
import { CliError } from "../src/errors.js";
import * as publicApi from "../src/index.js";
import {
  OVERLAYS_DIR_ENV,
  OVERLAYS_ENV,
  loadOverlays,
} from "../src/overlays.js";
import { renderBenchmarkImportToon } from "../src/render.js";
import type { CapabilityModelsResponse, SelectResponse } from "../src/types.js";

const FIXTURE_PATH = resolve(import.meta.dirname, "fixtures/capabilities.md");
const originalEnv = { ...process.env };

let sandboxRoot: string | undefined;

afterEach(() => {
  vi.unstubAllEnvs();
  for (const key of Object.keys(process.env)) {
    if (!(key in originalEnv)) delete process.env[key];
  }
  Object.assign(process.env, originalEnv);
  process.exitCode = undefined;
  if (sandboxRoot) {
    // Restore write permissions so cleanup succeeds even after read-only tests.
    try {
      chmodSync(sandboxRoot, 0o755);
      for (const entry of readdirSync(sandboxRoot, { recursive: true })) {
        const full = join(sandboxRoot, String(entry));
        try {
          if (lstatSync(full).isDirectory()) chmodSync(full, 0o755);
        } catch {
          // ignore vanished paths
        }
      }
    } catch {
      // ignore chmod cleanup errors
    }
    rmSync(sandboxRoot, { recursive: true, force: true });
  }
  sandboxRoot = undefined;
});

function useSandbox(): string {
  sandboxRoot = mkdtempSync(join(tmpdir(), "model-runway-import-test-"));
  process.env.XDG_CACHE_HOME = join(sandboxRoot, "cache");
  process.env.XDG_CONFIG_HOME = join(sandboxRoot, "config");
  process.env[OVERLAYS_DIR_ENV] = join(sandboxRoot, "overlays");
  delete process.env[OVERLAYS_ENV];
  process.env.MODEL_RUNWAY_CAPABILITIES = FIXTURE_PATH;
  delete process.env.MODEL_RUNWAY_SNAPSHOT;
  return sandboxRoot;
}

function overlayDir(): string {
  return process.env[OVERLAYS_DIR_ENV]!;
}

function writeJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value, null, 2), "utf8");
}

function readJson(path: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}

function result(
  model: string,
  taskId: unknown,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return { model, taskId, passed: true, ...extra };
}

function doc(
  results: Record<string, unknown>[],
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    axis: "demo_axis",
    runId: "run-001",
    results,
    ...extra,
  };
}

function writeResults(
  root: string,
  value: unknown,
  name = "results.json",
): string {
  const file = join(root, name);
  writeJson(file, value);
  return file;
}

async function expectValidationError(
  run: () => unknown | Promise<unknown>,
  ...substrings: string[]
): Promise<CliError> {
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
    expect(message.toLowerCase()).toContain(part.toLowerCase());
  }
  return caught as CliError;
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
    stdout: {
      write(chunk: unknown) {
        stdout += String(chunk);
        return true;
      },
    },
    stderr: {
      write(chunk: unknown) {
        stderr += String(chunk);
        return true;
      },
    },
  });
  return { stdout, stderr };
}

function writeSyntheticSnapshot(root: string): string {
  const providers = ["claude", "codex", "agy", "zai"].map((provider) => ({
    provider,
    label: provider,
    source: "oauth",
    windows: [
      {
        id: provider === "agy" ? "gemini_5h" : "five_hour",
        label: "session",
        kind: "session",
        percentUsed: 25,
        percentRemaining: 75,
        windowSeconds: 18_000,
        resetsAt: new Date(Date.now() + 9_000_000).toISOString(),
      },
    ],
    state: {
      status: "fresh",
      stale: false,
      refreshedAt: new Date().toISOString(),
      sourcesTried: ["oauth-file"],
    },
  }));
  const file = join(root, "snapshot.json");
  writeJson(file, { schemaVersion: 3, providers });
  process.env.MODEL_RUNWAY_SNAPSHOT = file;
  return file;
}

function writeCustomCapabilities(root: string): string {
  const path = join(root, "capabilities.md");
  writeFileSync(
    path,
    `# Custom Capabilities (\`synthetic\`, updated 2026-12-01)

## 1. Cost-vs-Capability Ladders by Task

### Overall frontier (\`global\`)

- **Pareto ladder:** \`openai/gpt-6.2-sol\` ($4, S 152, high)

### Catalog custom axis (\`catalog_custom_axis\`)

- **Pareto ladder:** \`openai/gpt-6.2-sol\` ($4, A 145, high)

## 3. Active Model Quick Reference

- \`openai/gpt-6.2-sol\` | $4 | eff:high | overall:S(152)
`,
    "utf8",
  );
  return path;
}

describe("parseImportBenchmarkFlags", () => {
  it("parses positional file, defaults, and value-taking flags in both spellings", () => {
    expect(parseImportBenchmarkFlags(["results.json"])).toMatchObject({
      file: "results.json",
      format: "local",
      json: false,
    });
    expect(
      parseImportBenchmarkFlags([
        "--json",
        "--format=local",
        "--output",
        "out.json",
        "--tier-cutoffs",
        "90, 80, 60",
        "--min-tasks=4",
        "--capabilities",
        "/tmp/cap.md",
        "results.json",
      ]),
    ).toMatchObject({
      file: "results.json",
      format: "local",
      output: "out.json",
      tierCutoffs: [90, 80, 60],
      minTasks: 4,
      capabilities: "/tmp/cap.md",
      json: true,
    });
  });

  it("rejects missing or multiple positional files and unknown flags", () => {
    expect(() => parseImportBenchmarkFlags([])).toThrowError(/results file/i);
    expect(() =>
      parseImportBenchmarkFlags(["one.json", "two.json"]),
    ).toThrowError(/unknown argument: two.json/);
    for (const flag of [
      "--benchmarks",
      "--difficulty",
      "--intelligence",
      "--min-score",
    ]) {
      expect(() =>
        parseImportBenchmarkFlags(["results.json", flag, "x"]),
      ).toThrowError(new RegExp(`unknown argument: ${flag}`));
    }
    expect(() =>
      parseImportBenchmarkFlags(["results.json", "--tier", "A"]),
    ).toThrowError(/unknown argument: --tier/);
  });

  it("rejects --format other than local and names local (REQ-25)", () => {
    for (const fmt of ["optima", "LOCAL", ""]) {
      let caught: unknown;
      try {
        parseImportBenchmarkFlags(["results.json", "--format", fmt]);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CliError);
      expect((caught as CliError).code).toBe("VALIDATION_ERROR");
      expect((caught as CliError).message.toLowerCase()).toContain("local");
    }
  });

  it("validates --tier-cutoffs (ruling 5) and --min-tasks", () => {
    for (const bad of [
      "85,70",
      "85,70,50,40",
      "85,85,50",
      "70,85,50",
      "101,70,50",
      "85,70,-1",
      "85,-5,-10",
      "a,b,c",
      "85,,50",
    ]) {
      expect(
        () => parseImportBenchmarkFlags(["r.json", "--tier-cutoffs", bad]),
        bad,
      ).toThrowError(/tier-cutoffs/);
    }
    expect(
      parseImportBenchmarkFlags(["r.json", "--tier-cutoffs", "100,50,0"]),
    ).toMatchObject({ tierCutoffs: [100, 50, 0] });

    for (const bad of ["0", "-1", "1.5", "abc", "2.5", ""]) {
      expect(
        () => parseImportBenchmarkFlags(["r.json", "--min-tasks", bad]),
        bad,
      ).toThrowError(/min-tasks/);
    }
    expect(
      parseImportBenchmarkFlags(["r.json", "--min-tasks", "1"]),
    ).toMatchObject({
      minTasks: 1,
    });
  });
});

describe("CLI registration and help (REQ-26)", () => {
  it("normalizes import-benchmark routing with value-taking flags and lists it in COMMANDS", async () => {
    expect(normalizeArgv(["import-benchmark", "r.json"])).toEqual([
      "import-benchmark",
      "r.json",
    ]);
    expect(
      normalizeArgv(["--output", "out.json", "import-benchmark", "r.json"]),
    ).toEqual(["import-benchmark", "--output", "out.json", "r.json"]);
    expect(normalizeArgv(["--json", "import-benchmark", "r.json"])).toEqual([
      "import-benchmark",
      "--json",
      "r.json",
    ]);

    useSandbox();
    const root = sandboxRoot!;
    const file = writeResults(
      root,
      doc([result("openai/gpt-6.2-sol:high", "t1")]),
    );
    const { stdout, stderr } = await captureCli([
      "import-benchmark",
      file,
      "--json",
    ]);
    expect(stderr).toBe("");
    const parsed = JSON.parse(stdout) as BenchmarkImportResult;
    expect(parsed.axis).toBe("demo_axis");
  });

  it("documents overlays, effort comparison, effortIds, import-benchmark, and config effortPolicy in help", () => {
    const help = renderTopHelp();
    for (const needle of [
      "import-benchmark",
      "--overlay",
      "--no-overlays",
      "MODEL_RUNWAY_OVERLAYS_DIR",
      "MODEL_RUNWAY_OVERLAYS",
      "effortIds",
      "not_measured",
      "effortPolicy",
      "blended price",
      "capabilities.overlays",
    ]) {
      expect(help).toContain(needle);
    }
  });

  it("includes a minimal overlay file example with its distinctive fields in command help", () => {
    const help = renderTopHelp();
    for (const field of [
      '"entries":',
      '"ratings":',
      '"effort":',
      '"axisAverageTaskCost":',
    ]) {
      expect(help).toContain(field);
    }
  });
});

describe("results validation and model names (REQ-17, REQ-24, REQ-25, rulings 1, 4)", () => {
  it("writes a new overlay file with schemaVersion 1, name, source local:<runId>, and updated date", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const today = new Date().toISOString().slice(0, 10);
    const file = writeResults(
      root,
      doc([
        result("openai/gpt-6.2-sol:high", "task-1", {
          score: 0.9,
          costUsd: 0.25,
        }),
      ]),
    );
    const summary = await importBenchmark({
      file,
      catalog: parseCapabilitiesMarkdown(
        readFileSync(FIXTURE_PATH, "utf8"),
        FIXTURE_PATH,
      ),
    });
    expect(summary.file).toBe(join(overlayDir(), "demo_axis.json"));
    expect(summary.source).toBe("local:run-001");
    expect(summary.updated).toBe(today);

    const raw = readJson(summary.file);
    expect(raw).toMatchObject({
      schemaVersion: 1,
      name: "demo_axis",
      source: "local:run-001",
      updated: today,
    });
    const loaded = loadOverlays({ environment: process.env });
    expect(loaded.files).toHaveLength(1);
    expect(loaded.files[0]!.path).toBe(summary.file);
    expect(loaded.entries).toHaveLength(1);
    expect(loaded.entries[0]).toMatchObject({
      slug: "openai/gpt-6.2-sol",
      effort: "high",
      ratings: { demo_axis: { tier: "S", score: 90, provisional: true } },
      axisAverageTaskCost: { demo_axis: 0.25 },
    });
  });

  it("rejects bad root fields, missing or empty results, and writes nothing (REQ-24)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const cases: Array<[unknown, string]> = [
      [{ ...doc([]), schemaVersion: 2 }, "schemaVersion"],
      [{ ...doc([]), axis: "" }, "axis"],
      [{ ...doc([]), axis: 42 }, "axis"],
      [{ ...doc([]), runId: "  " }, "runId"],
      [{ ...doc([]), runId: undefined }, "runId"],
      [{ schemaVersion: 1, axis: "demo_axis", runId: "r" }, "results"],
      [doc([]), "results"],
      ["not an object", "root"],
    ];
    for (let i = 0; i < cases.length; i++) {
      const [payload, field] = cases[i]!;
      const file = writeResults(root, payload, `bad-root-${i}.json`);
      await expectValidationError(() => importBenchmark({ file }), field);
      expect(existsSync(join(overlayDir(), "demo_axis.json"))).toBe(false);
    }
  });

  it("splits model at the last colon and enforces effort and overlay slug rules (ruling 1)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const good = writeResults(
      root,
      doc([
        result("openai/gpt-6.2-sol:extra-high", "a", { score: 1 }),
        result("openai/gpt-6.2-sol:free:medium", "b", { score: 0.5 }),
      ]),
    );
    const summary = await importBenchmark({ file: good });
    expect(summary.models.map((m) => [m.slug, m.effort])).toEqual([
      ["openai/gpt-6.2-sol", "xhigh"],
      ["openai/gpt-6.2-sol:free", "medium"],
    ]);

    const badModels = [
      "openai/gpt-6.2-sol",
      "openai/gpt-6.2-sol:",
      ":high",
      "openai/gpt-6.2-sol:super",
      "noslash:high",
      "a/b/c:high",
      "openai/gpt-6.2-sol:medium:high",
      " openai/gpt-6.2-sol:high",
    ];
    for (let i = 0; i < badModels.length; i++) {
      const file = writeResults(
        root,
        doc([result(badModels[i]!, `t-${i}`)]),
        `bad-model-${i}.json`,
      );
      await expectValidationError(() => importBenchmark({ file }), "model");
    }
    // Only the valid good import remains in the overlay directory.
    expect(
      readdirSync(overlayDir()).filter((n) => n.endsWith(".json")),
    ).toEqual(["demo_axis.json"]);
  });

  it("requires boolean passed even with score, and validates score, costUsd, taskId ranges (ruling 4)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const invalidRows: Array<Record<string, unknown>> = [
      { model: "openai/gpt-6.2-sol:high", taskId: "t1", score: 0.9 },
      {
        model: "openai/gpt-6.2-sol:high",
        taskId: "t1",
        passed: "true",
        score: 0.9,
      },
      { model: "openai/gpt-6.2-sol:high", taskId: "t1", passed: 1 },
      result("openai/gpt-6.2-sol:high", "t1", { score: -0.01 }),
      result("openai/gpt-6.2-sol:high", "t1", { score: 1.01 }),
      result("openai/gpt-6.2-sol:high", "t1", { score: "0.5" }),
      result("openai/gpt-6.2-sol:high", "t1", { costUsd: -0.5 }),
      result("openai/gpt-6.2-sol:high", "t1", { costUsd: "0.5" }),
      result("openai/gpt-6.2-sol:high", "", { passed: true }),
      result("openai/gpt-6.2-sol:high", 7, { passed: true }),
      result("openai/gpt-6.2-sol:high", "t1", { durationMs: -1 }),
      result("openai/gpt-6.2-sol:high", "t1", { turns: -2 }),
      { model: "openai/gpt-6.2-sol:high", taskId: "t1", passed: null },
    ];
    for (let i = 0; i < invalidRows.length; i++) {
      const file = writeResults(
        root,
        doc([invalidRows[i]!]),
        `bad-row-${i}.json`,
      );
      await expectValidationError(
        () => importBenchmark({ file }),
        `results[0]`,
      );
    }
    expect(existsSync(overlayDir())).toBe(false);
  });

  it("fails with VALIDATION_ERROR on missing input file, invalid JSON, and non-local --format (REQ-24, REQ-25)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    await expectValidationError(
      () => importBenchmark({ file: join(root, "missing.json") }),
      "missing.json",
    );
    const badJson = join(root, "broken.json");
    writeFileSync(badJson, "{ not json", "utf8");
    await expectValidationError(
      () => importBenchmark({ file: badJson }),
      "JSON",
    );
    const valid = writeResults(
      root,
      doc([result("openai/gpt-6.2-sol:high", "t1")]),
    );
    await expectValidationError(
      () => importBenchmark({ file: valid, format: "optima" }),
      "local",
    );
    expect(existsSync(overlayDir())).toBe(false);
  });
});

describe("score, cost, tiers, provisional, and rounding (REQ-18..21, rulings 2, 3, 5)", () => {
  it("computes 100 * mean of score or passed fallback over all trials including repeated taskIds (REQ-18, ruling 2)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const rows = [
      result("openai/gpt-6.2-sol:medium", "task-a", { score: 0.8 }),
      result("openai/gpt-6.2-sol:medium", "task-a", { score: 0.6 }),
      // Same taskId repeated: third trial still counts in the mean.
      { model: "openai/gpt-6.2-sol:medium", taskId: "task-b", passed: true },
      { model: "openai/gpt-6.2-sol:medium", taskId: "task-c", passed: false },
    ];
    // mean = (0.8 + 0.6 + 1 + 0) / 4 = 0.6 -> 60. Distinct tasks = 3.
    const summary = await importBenchmark({
      file: writeResults(root, doc(rows)),
    });
    expect(summary.models).toHaveLength(1);
    expect(summary.models[0]).toMatchObject({
      slug: "openai/gpt-6.2-sol",
      effort: "medium",
      score: 60,
      tier: "B",
      distinctTasks: 3,
      provisional: true,
    });
  });

  it("rounds score to 2 decimals and cost to 6, and assigns tier from the stored score (ruling 3, 5)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    // Mean raw score percent = (84.996 + 84.996) / 2 = 84.996 -> stored 85.00 -> S.
    const rows = [
      result("openai/gpt-6.2-sol:high", "t1", {
        score: 0.84996,
        costUsd: 0.1234564,
      }),
      result("openai/gpt-6.2-sol:high", "t2", {
        score: 0.84996,
        costUsd: 0.1234564,
      }),
      result("openai/gpt-6.2-sol:low", "t3", { score: 0.49111 }),
      result("openai/gpt-6.2-sol:low", "t4", { score: 0.49111 }),
    ];
    const summary = await importBenchmark({
      file: writeResults(root, doc(rows)),
    });
    const high = summary.models.find((m) => m.effort === "high")!;
    expect(high.score).toBe(85);
    expect(high.tier).toBe("S");
    expect(high.taskCostUsd).toBe(0.123456);

    const low = summary.models.find((m) => m.effort === "low")!;
    // mean = 0.49111 -> 49.111 -> 49.11 (< 50 -> C).
    expect(low.score).toBe(49.11);
    expect(low.tier).toBe("C");
    expect(low.taskCostUsd).toBeUndefined();

    const raw = readJson(summary.file) as {
      entries: Array<{
        effort: string;
        ratings: Record<string, { score: number; tier: string }>;
        axisAverageTaskCost?: Record<string, number>;
      }>;
    };
    const highEntry = raw.entries.find((e) => e.effort === "high")!;
    expect(highEntry.ratings.demo_axis).toEqual({
      tier: "S",
      score: 85,
      provisional: true,
    });
  });

  it("writes task cost only when every result has costUsd, including zero cost (REQ-19)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const rows = [
      result("openai/gpt-6.2-sol:high", "t1", { score: 0.9, costUsd: 0.2 }),
      result("openai/gpt-6.2-sol:high", "t2", { score: 0.8 }),
      result("openai/gpt-6.2-sol:medium", "t3", { score: 0.7, costUsd: 0 }),
      result("openai/gpt-6.2-sol:medium", "t4", { score: 0.9, costUsd: 0.1 }),
      result("openai/gpt-6.2-sol:low", "t5", { score: 0.6, costUsd: 0 }),
      result("openai/gpt-6.2-sol:low", "t6", { score: 0.6, costUsd: 0 }),
    ];
    const summary = await importBenchmark({
      file: writeResults(root, doc(rows)),
    });
    const high = summary.models.find((m) => m.effort === "high")!;
    expect("taskCostUsd" in high).toBe(false);
    const medium = summary.models.find((m) => m.effort === "medium")!;
    expect(medium.taskCostUsd).toBe(0.05);
    const low = summary.models.find((m) => m.effort === "low")!;
    expect(low.taskCostUsd).toBe(0);

    const raw = readJson(summary.file) as {
      entries: Array<{
        effort: string;
        axisAverageTaskCost?: Record<string, number>;
      }>;
    };
    const rawHigh = raw.entries.find((e) => e.effort === "high")!;
    expect(rawHigh.axisAverageTaskCost?.demo_axis).toBeUndefined();
    expect(
      raw.entries.find((e) => e.effort === "medium")!.axisAverageTaskCost,
    ).toEqual({
      demo_axis: 0.05,
    });
    expect(
      raw.entries.find((e) => e.effort === "low")!.axisAverageTaskCost,
    ).toEqual({
      demo_axis: 0,
    });
  });

  it("assigns default tiers S>=85, A>=70, B>=50, C below with equality on cutoff, and overrides via tierCutoffs (REQ-20)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const mk = (slug: string, score: number) =>
      result(`${slug}:high`, `${slug}-1`, { score });
    const rows = [
      mk("openai/m-a", 0.85),
      mk("openai/m-b", 0.7),
      mk("openai/m-c", 0.5),
      mk("openai/m-d", 0.4999),
    ];
    const summary = await importBenchmark({
      file: writeResults(root, doc(rows)),
    });
    expect(DEFAULT_TIER_CUTOFFS).toEqual([85, 70, 50]);
    expect(DEFAULT_MIN_TASKS).toBe(10);
    expect(summary.models.map((m) => [m.slug, m.score, m.tier])).toEqual([
      ["openai/m-a", 85, "S"],
      ["openai/m-b", 70, "A"],
      ["openai/m-c", 50, "B"],
      ["openai/m-d", 49.99, "C"],
    ]);

    const summary2 = await importBenchmark({
      file: writeResults(root, doc(rows), "results2.json"),
      tierCutoffs: [90, 75, 55],
    });
    expect(summary2.models.map((m) => m.tier)).toEqual(["A", "B", "C", "C"]);

    await expectValidationError(() =>
      importBenchmark({
        file: writeResults(root, doc(rows), "results3.json"),
        tierCutoffs: [80, 80, 10],
      }),
    );
  });

  it("marks ratings provisional below minTasks distinct taskIds, honoring minTasks (REQ-21)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const rows9 = Array.from({ length: 9 }, (_, i) =>
      result("openai/gpt-6.2-sol:high", `task-${i}`, { score: 0.9 }),
    );
    // 12 trials across only 9 distinct taskIds.
    const extraRepeated = rows9.slice(0, 3).map((r) => ({ ...r }));
    const file = writeResults(root, doc([...rows9, ...extraRepeated]));
    const s9 = await importBenchmark({ file });
    expect(s9.models[0]!.distinctTasks).toBe(9);
    expect(s9.models[0]!.provisional).toBe(true);

    const rows10 = [
      ...rows9,
      result("openai/gpt-6.2-sol:high", "task-9", { score: 0.9 }),
    ];
    const s10 = await importBenchmark({
      file: writeResults(root, doc(rows10), "ten.json"),
    });
    expect(s10.models[0]!.distinctTasks).toBe(10);
    expect(s10.models[0]!.provisional).toBe(false);

    const sMin = await importBenchmark({ file, minTasks: 9 });
    expect(sMin.models[0]!.provisional).toBe(false);
  });
});

describe("axis restrictions and capabilities loading (REQ-24, ruling 6)", () => {
  it("accepts only letters, digits, underscore, hyphen for axis names and writes <axis>.json (ruling 6, REQ-22)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    for (const bad of [
      "bad axis",
      "axis.json",
      "a/b",
      "axis:name",
      "axis.name",
    ]) {
      const file = writeResults(
        root,
        doc([result("openai/gpt-6.2-sol:high", "t1")], { axis: bad }),
        `axis-${encodeURIComponent(bad)}.json`,
      );
      await expectValidationError(() => importBenchmark({ file }), "axis");
    }
    const good = writeResults(
      root,
      doc([result("openai/gpt-6.2-sol:high", "t1")], { axis: "demo-axis_2" }),
      "good-axis.json",
    );
    const summary = await importBenchmark({ file: good });
    expect(summary.file).toBe(join(overlayDir(), "demo-axis_2.json"));
    expect(existsSync(summary.file)).toBe(true);
  });

  it("rejects built-in axis names, short codes, and case variants", async () => {
    useSandbox();
    const root = sandboxRoot!;
    for (const axis of [
      "global",
      "software_eng",
      "architecture",
      "sw",
      "arch",
      "overall",
      "SW",
      "Global",
      "SOFTWARE_ENG",
    ]) {
      const file = writeResults(
        root,
        doc([result("openai/gpt-6.2-sol:high", "t1")], { axis }),
        `builtin-${axis}.json`,
      );
      await expectValidationError(() => importBenchmark({ file }), "axis");
    }
    expect(existsSync(overlayDir())).toBe(false);
  });

  it("rejects any axis in loaded capabilities.md, accepts --capabilities like models, and fails if catalog cannot load (ruling 6)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const capPath = writeCustomCapabilities(root);
    const catalog = parseCapabilitiesMarkdown(
      readFileSync(capPath, "utf8"),
      capPath,
    );
    expect(catalog.axes.catalog_custom_axis).toBeDefined();

    const customAxisFile = writeResults(
      root,
      doc([result("openai/gpt-6.2-sol:high", "t1")], {
        axis: "catalog_custom_axis",
      }),
      "catalog-axis.json",
    );
    await expectValidationError(
      () => importBenchmark({ file: customAxisFile, capabilities: capPath }),
      "axis",
      "catalog_custom_axis",
    );

    // --capabilities flag reaches importBenchmarkCommand and constrains axis choice.
    await expectValidationError(
      () =>
        importBenchmarkCommand(
          [customAxisFile, "--capabilities", capPath],
          undefined,
        ),
      "axis",
      "catalog_custom_axis",
    );

    // Nonexistent capabilities catalog fails before writing anything.
    await expectValidationError(
      () =>
        importBenchmarkCommand(
          [
            writeResults(root, doc([result("openai/gpt-6.2-sol:high", "t1")])),
            "--capabilities",
            join(root, "does-not-exist.md"),
          ],
          undefined,
        ),
      "capabilities",
    );
    expect(existsSync(overlayDir())).toBe(false);

    // A valid custom axis on the custom catalog succeeds through the command.
    const okFile = writeResults(
      root,
      doc([result("openai/gpt-6.2-sol:high", "t1")]),
      "ok-custom.json",
    );
    const out = JSON.parse(
      await importBenchmarkCommand(
        [okFile, "--capabilities", capPath, "--json"],
        undefined,
      ),
    ) as BenchmarkImportResult;
    expect(existsSync(out.file)).toBe(true);
  });

  it("rejects an axis name used as a short code by another loaded overlay (ruling 6)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const otherPath = join(overlayDir(), "other.json");
    writeJson(otherPath, {
      schemaVersion: 1,
      name: "other overlay",
      source: "synthetic-other",
      axes: { other_axis: { shortCode: "demo_axis" } },
      entries: [
        {
          slug: "openai/gpt-6.2-sol",
          effort: "medium",
          ratings: { other_axis: { tier: "A", score: 75 } },
        },
      ],
    });
    const before = readFileSync(otherPath, "utf8");
    const input = writeResults(
      root,
      doc([result("openai/gpt-6.2-sol:high", "t1")]),
    );
    await expectValidationError(
      () => importBenchmark({ file: input }),
      "short code",
    );
    expect(existsSync(join(overlayDir(), "demo_axis.json"))).toBe(false);
    expect(readFileSync(otherPath, "utf8")).toBe(before);

    // Also loaded through config capabilities.overlays or MODEL_RUNWAY_OVERLAYS.
    rmSync(otherPath);
    const externalPath = join(root, "external-overlay.json");
    writeJson(externalPath, {
      schemaVersion: 1,
      name: "external",
      source: "synthetic-external",
      axes: { other_axis: { shortCode: "demo_axis" } },
      entries: [],
    });
    process.env[OVERLAYS_ENV] = externalPath;
    await expectValidationError(
      () => importBenchmark({ file: input }),
      "short code",
    );
  });
});

describe("merging, re-import, atomic writes, and symlinks (REQ-22, REQ-23, rulings 7-10)", () => {
  it("merges on existing JSON keeping name, extra fields, other entries, other axes, and other costs (ruling 7, 8)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    mkdirSync(overlayDir(), { recursive: true });
    const target = join(overlayDir(), "demo_axis.json");
    writeJson(target, {
      schemaVersion: 1,
      name: "Existing Demo Name",
      source: "old-source",
      updated: "2020-01-01",
      customTopField: { keepMe: true },
      axes: { demo_axis: { title: "Demo Axis", description: "keep desc" } },
      entries: [
        {
          slug: "openai/gpt-6.2-sol",
          effort: "medium",
          customEntryField: "untouched",
          ratings: {
            other_axis: { tier: "A", score: 77, customRatingField: 5 },
            demo_axis: { tier: "C", score: 40 },
          },
          axisAverageTaskCost: { other_axis: 0.55, demo_axis: 0.99 },
        },
        {
          slug: "openai/other-model",
          effort: "low",
          ratings: { demo_axis: { tier: "B", score: 60 } },
        },
      ],
    });

    const file = writeResults(
      root,
      doc(
        [
          result("openai/gpt-6.2-sol:medium", "t1", {
            score: 0.91,
            costUsd: 0.12,
          }),
        ],
        { runId: "run-002" },
      ),
    );
    const summary = await importBenchmark({ file });
    const raw = readJson(target);
    expect(raw.name).toBe("Existing Demo Name");
    expect(raw.source).toBe("local:run-002");
    expect(raw.updated).toBe(new Date().toISOString().slice(0, 10));
    expect(raw.customTopField).toEqual({ keepMe: true });
    expect(raw.axes).toEqual({
      demo_axis: { title: "Demo Axis", description: "keep desc" },
    });

    const entries = raw.entries as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(2);
    const sameCell = entries.find(
      (e) => e.slug === "openai/gpt-6.2-sol" && e.effort === "medium",
    )!;
    expect(sameCell.customEntryField).toBe("untouched");
    expect(sameCell.ratings).toMatchObject({
      other_axis: { tier: "A", score: 77, customRatingField: 5 },
      demo_axis: { tier: "S", score: 91 },
    });
    expect(sameCell.axisAverageTaskCost).toEqual({
      other_axis: 0.55,
      demo_axis: 0.12,
    });
    const otherEntry = entries.find((e) => e.slug === "openai/other-model")!;
    expect(otherEntry.ratings).toEqual({ demo_axis: { tier: "B", score: 60 } });
    expect(summary.models[0]!.score).toBe(91);

    // Re-import with no cost removes only demo_axis's cost, keeping other_axis's cost.
    await importBenchmark({
      file: writeResults(
        root,
        doc([result("openai/gpt-6.2-sol:medium", "t1", { score: 0.88 })], {
          runId: "run-003",
        }),
        "reimport.json",
      ),
    });
    const raw2 = readJson(target) as {
      source: string;
      entries: Array<Record<string, unknown>>;
    };
    expect(raw2.source).toBe("local:run-003");
    const updatedCell = raw2.entries.find(
      (e) => e.slug === "openai/gpt-6.2-sol" && e.effort === "medium",
    )!;
    expect(updatedCell.axisAverageTaskCost).toEqual({ other_axis: 0.55 });
    expect(
      (updatedCell.ratings as Record<string, { score: number }>).demo_axis
        .score,
    ).toBe(88);
    // Re-import never duplicates entries.
    expect(raw2.entries).toHaveLength(2);
  });

  it("merges cleanly when one (slug, effort) is spread across disjoint entries in an existing file (ruling 7)", async () => {
    useSandbox();
    mkdirSync(overlayDir(), { recursive: true });
    const target = join(overlayDir(), "demo_axis.json");
    writeJson(target, {
      schemaVersion: 1,
      name: "Split entries",
      source: "synthetic-split",
      entries: [
        {
          slug: "openai/gpt-6.2-sol",
          effort: "medium",
          ratings: { other_axis: { tier: "B", score: 55 } },
        },
        {
          slug: "openai/gpt-6.2-sol",
          effort: "medium",
          ratings: { demo_axis: { tier: "C", score: 30 } },
          axisAverageTaskCost: { demo_axis: 0.77 },
        },
      ],
    });
    const input = writeResults(
      sandboxRoot!,
      doc([result("openai/gpt-6.2-sol:medium", "t1", { score: 0.81 })]),
    );
    await importBenchmark({ file: input });
    const loaded = loadOverlays({ environment: process.env });
    expect(loaded.entries).toHaveLength(1);
    expect(loaded.entries[0]).toMatchObject({
      slug: "openai/gpt-6.2-sol",
      effort: "medium",
      ratings: {
        other_axis: { tier: "B", score: 55 },
        demo_axis: { tier: "A", score: 81 },
      },
      axisAverageTaskCost: {},
    });
  });

  it("fails without modifying an existing invalid overlay file (ruling 7)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    mkdirSync(overlayDir(), { recursive: true });
    const target = join(overlayDir(), "demo_axis.json");
    const badContents = [
      "{ broken json",
      JSON.stringify({ schemaVersion: 9, name: "x", source: "y", entries: [] }),
    ];
    for (let i = 0; i < badContents.length; i++) {
      writeFileSync(target, badContents[i]!, "utf8");
      const input = writeResults(
        root,
        doc([result("openai/gpt-6.2-sol:high", "t1")]),
        `rein-${i}.json`,
      );
      await expectValidationError(() => importBenchmark({ file: input }));
      expect(readFileSync(target, "utf8")).toBe(badContents[i]!);
    }
  });

  it("writes to --output and reports that outside overlay directory the file needs --overlay or config (ruling 10, REQ-22)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const output = join(root, "custom-out", "my-overlay.json");
    const input = writeResults(
      root,
      doc([
        result("openai/gpt-6.2-sol:high", "t1", { costUsd: 0.1, score: 0.9 }),
      ]),
    );
    const summary = await importBenchmark({ file: input, output });
    expect(summary.file).toBe(output);
    expect(existsSync(output)).toBe(true);
    expect(existsSync(join(overlayDir(), "demo_axis.json"))).toBe(false);
    expect(summary.note).toMatch(/--overlay/);
    expect(summary.note).toMatch(/config\.json|capabilities\.overlays/);

    const jsonOut = JSON.parse(
      await importBenchmarkCommand(
        [input, "--output", output, "--json"],
        undefined,
      ),
    ) as BenchmarkImportResult;
    expect(jsonOut.note).toMatch(/--overlay/);

    const toonOut = await importBenchmarkCommand(
      [input, "--output", output],
      undefined,
    );
    expect(toonOut).toContain(output);
    expect(toonOut).toContain("--overlay");
    expect(toonOut).toContain("openai/gpt-6.2-sol");
    expect(toonOut).toContain("high");

    // Inside the overlay directory via --output: no external-loading note.
    const inside = await importBenchmark({
      file: input,
      output: join(overlayDir(), "inside.json"),
    });
    expect(inside.note).toBeUndefined();
  });

  it("renders TOON by default and JSON with --json including all required per-model fields (ruling 10)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const input = writeResults(
      root,
      doc([
        result("openai/gpt-6.2-sol:high", `t-${1}`, {
          score: 0.91,
          costUsd: 0.4,
        }),
        ...Array.from({ length: 9 }, (_, i) =>
          result("openai/gpt-6.2-sol:high", `t-${i + 2}`, {
            score: 0.91,
            costUsd: 0.4,
          }),
        ),
        result("openai/gpt-6.2-sol:low", "low-1", { passed: false }),
      ]),
    );
    const toon = await importBenchmarkCommand([input], {
      binPath: "model-runway",
    });
    expect(toon).toContain("demo_axis.json");
    expect(toon).toContain("openai/gpt-6.2-sol");
    expect(toon).toContain("high");
    expect(toon).toContain("provisional");

    const json = JSON.parse(
      await importBenchmarkCommand([input, "--json"], undefined),
    ) as BenchmarkImportResult;
    expect(json.file).toBe(join(overlayDir(), "demo_axis.json"));
    const high = json.models.find((m) => m.effort === "high")!;
    expect(high).toEqual({
      slug: "openai/gpt-6.2-sol",
      effort: "high",
      tier: "S",
      score: 91,
      taskCostUsd: 0.4,
      distinctTasks: 10,
      provisional: false,
    });
    const low = json.models.find((m) => m.effort === "low")!;
    expect(low).toMatchObject({
      slug: "openai/gpt-6.2-sol",
      effort: "low",
      tier: "C",
      score: 0,
      distinctTasks: 1,
      provisional: true,
    });
    expect("taskCostUsd" in low).toBe(false);
  });

  it("writes atomically via a non-.json temp file and leaves old file byte-for-byte unchanged on write failure (REQ-23, ruling 9)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    // First import a valid baseline.
    const baseInput = writeResults(
      root,
      doc([result("openai/gpt-6.2-sol:medium", "t1", { score: 0.6 })]),
    );
    const baseSummary = await importBenchmark({ file: baseInput });
    const target = baseSummary.file;
    const baselineBytes = readFileSync(target);

    // Make overlay directory read-only so creating the temp file fails after merge.
    chmodSync(overlayDir(), 0o555);
    try {
      const input = writeResults(
        root,
        doc([result("openai/gpt-6.2-sol:medium", "t2", { score: 0.99 })], {
          runId: "run-should-not-land",
        }),
        "later.json",
      );
      let caught: unknown;
      try {
        await importBenchmark({ file: input });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeDefined();
      expect(readFileSync(target).toString("base64")).toBe(
        baselineBytes.toString("base64"),
      );
      expect(readdirSync(overlayDir())).toEqual(["demo_axis.json"]);
    } finally {
      chmodSync(overlayDir(), 0o755);
    }

    // After restoring permissions, a subsequent import succeeds cleanly and no
    // temporary files remain that the overlay loader would pick up.
    await importBenchmark({
      file: writeResults(
        root,
        doc([result("openai/gpt-6.2-sol:medium", "t3", { score: 0.99 })], {
          runId: "run-recovered",
        }),
        "recovered.json",
      ),
    });
    expect(readdirSync(overlayDir())).toEqual(["demo_axis.json"]);
    expect(loadOverlays({ environment: process.env }).summaries).toHaveLength(
      1,
    );
  });

  it("updates the file a symlink points to and keeps the symlink (ruling 9)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const realDir = join(root, "real-overlays");
    mkdirSync(realDir, { recursive: true });
    const realFile = join(realDir, "demo_axis.json");
    const realContent = {
      schemaVersion: 1,
      name: "Symlinked Overlay",
      source: "local:old",
      entries: [],
    };
    writeJson(realFile, realContent);

    mkdirSync(overlayDir(), { recursive: true });
    const linkPath = join(overlayDir(), "demo_axis.json");
    symlinkSync(realFile, linkPath);

    const input = writeResults(
      root,
      doc([
        result("openai/gpt-6.2-sol:high", "t1", { score: 0.95, costUsd: 0.2 }),
      ]),
    );
    const summary = await importBenchmark({ file: input });
    expect(summary.file).toBe(linkPath);
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    expect(realpathSync(linkPath)).toBe(realpathSync(realFile));
    expect(readlinkSync(linkPath)).toBe(realFile);
    expect(lstatSync(linkPath).isFile()).toBe(false); // still a link, not replaced

    const updatedReal = readJson(realFile);
    expect(updatedReal.name).toBe("Symlinked Overlay");
    expect(updatedReal.source).toBe("local:run-001");
    expect(updatedReal.entries).toHaveLength(1);
    expect(readdirSync(overlayDir())).toEqual(["demo_axis.json"]);
  });

  it("does not modify capabilities.md, its cache, or config.json (INV-2)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const capPath = join(root, "caps.md");
    writeFileSync(capPath, readFileSync(FIXTURE_PATH, "utf8"), "utf8");
    const configPath = join(root, "config", "model-runway", "config.json");
    writeJson(configPath, { selection: { minRunwaySeconds: 600 } });
    const cacheDir = join(root, "cache", "model-runway");
    mkdirSync(cacheDir, { recursive: true });
    const cacheFile = join(cacheDir, "capabilities-cache.json");
    writeFileSync(cacheFile, '{"schemaVersion":1,"sentinel":true}', "utf8");

    const snap = () => ({
      cap: readFileSync(capPath, "utf8"),
      cfg: readFileSync(configPath, "utf8"),
      cache: readFileSync(cacheFile, "utf8"),
    });
    const before = snap();
    await importBenchmarkCommand(
      [
        writeResults(root, doc([result("openai/gpt-6.2-sol:high", "t1")])),
        "--capabilities",
        capPath,
      ],
      undefined,
    );
    expect(snap()).toEqual(before);
  });
});

describe("public exports and end-to-end models/select integration (REQ-10, REQ-26)", () => {
  it("exports the import API and overlay helpers from src/index.ts", () => {
    expect(typeof publicApi.importBenchmark).toBe("function");
    expect(typeof publicApi.importBenchmarkCommand).toBe("function");
    expect(publicApi.DEFAULT_TIER_CUTOFFS).toEqual([85, 70, 50]);
    expect(typeof publicApi.validateOverlay).toBe("function");
    expect(typeof publicApi.resolveOverlayDir).toBe("function");
  });

  it("imports a results file and then runs models and select on the measured axis (TOON and JSON)", async () => {
    useSandbox();
    const root = sandboxRoot!;
    writeSyntheticSnapshot(root);
    const input = writeResults(
      root,
      doc([
        ...Array.from({ length: 10 }, (_, i) =>
          result("openai/gpt-6.2-sol:medium", `m-${i}`, {
            score: 0.8,
            costUsd: 0.05,
          }),
        ),
        ...Array.from({ length: 10 }, (_, i) =>
          result("openai/gpt-6.2-sol:high", `h-${i}`, {
            score: 0.95,
            costUsd: 0.5,
          }),
        ),
        ...Array.from({ length: 10 }, (_, i) =>
          result("openai/invented-lab-model:medium", `x-${i}`, {
            score: 0.75,
            costUsd: 0.01,
          }),
        ),
      ]),
    );
    const importOut = await captureCli(["import-benchmark", input]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(importOut.stdout).toContain("demo_axis.json");

    const modelsJson = JSON.parse(
      (await captureCli(["models", "--capability", "demo_axis", "--json"]))
        .stdout,
    ) as CapabilityModelsResponse;
    expect(modelsJson.overlays).toEqual([
      {
        name: "demo_axis",
        source: "local:run-001",
        updated: new Date().toISOString().slice(0, 10),
      },
    ]);
    const solRows = modelsJson.models.filter(
      (m) => m.slug === "openai/gpt-6.2-sol",
    );
    expect(
      solRows.map((r) => [r.effort, r.tier, r.score, r.averageTaskCost]),
    ).toEqual([
      ["medium", "A", 80, 0.05],
      ["high", "S", 95, 0.5],
    ]);
    // Overlay-only slug is offered through providers serving its lab (openai -> codex).
    const inventedRows = modelsJson.models.filter(
      (m) => m.slug === "openai/invented-lab-model",
    );
    expect(inventedRows.length).toBeGreaterThan(0);
    expect(
      inventedRows.every(
        (r) => r.provider === "codex" && r.effort === "medium",
      ),
    ).toBe(true);

    const modelsToon = (
      await captureCli(["models", "--capability", "demo_axis"])
    ).stdout;
    expect(modelsToon).toContain("demo_axis");
    expect(modelsToon).toContain("overlays");

    // Tier A select compares efforts and can pick the cheaper medium effort.
    const selectA = JSON.parse(
      (
        await captureCli([
          "select",
          "--capability",
          "demo_axis",
          "--tier",
          "A",
          "--seed",
          "1",
          "--json",
        ])
      ).stdout,
    ) as SelectResponse;
    expect(selectA.selected).not.toBeNull();
    expect(selectA.selected).toMatchObject({
      effort: "medium",
      tier: "A",
      averageTaskCost: 0.01,
    });
    expect(selectA.overlays).toHaveLength(1);

    const selectS = JSON.parse(
      (
        await captureCli([
          "select",
          "--capability",
          "demo_axis",
          "--tier",
          "S",
          "--seed",
          "1",
          "--json",
        ])
      ).stdout,
    ) as SelectResponse;
    expect(selectS.selected?.effort).toBe("high");
    expect(selectS.selected?.tier).toBe("S");

    const selectToon = (
      await captureCli(["select", "--capability", "demo_axis", "--tier", "A"])
    ).stdout;
    expect(selectToon).toContain("demo_axis");

    // On software_eng (not rated by this overlay), select with overlays equals --no-overlays.
    const baseArgs = [
      "select",
      "--capability",
      "software_eng",
      "--tier",
      "A",
      "--seed",
      "1",
      "--json",
    ];
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(Date.now()));
    try {
      const withOverlay = (await captureCli(baseArgs)).stdout;
      const noOverlay = (await captureCli([...baseArgs, "--no-overlays"]))
        .stdout;
      const withOverlayPick = JSON.parse(withOverlay) as SelectResponse;
      const noOverlayPick = JSON.parse(noOverlay) as SelectResponse;
      expect(withOverlayPick.selected).toEqual(noOverlayPick.selected);
      expect(withOverlayPick.fallbacks).toEqual(noOverlayPick.fallbacks);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops models and select on an invalid overlay, and --no-overlays gets past it", async () => {
    useSandbox();
    const root = sandboxRoot!;
    writeSyntheticSnapshot(root);
    const input = writeResults(
      root,
      doc([result("openai/gpt-6.2-sol:medium", "t1", { score: 0.9 })]),
    );
    await importBenchmarkCommand([input], undefined);
    // Corrupt the overlay after importing.
    writeFileSync(join(overlayDir(), "demo_axis.json"), "{ invalid", "utf8");

    const m = await captureCli(["models", "--capability", "software_eng"]);
    expect(process.exitCode).toBe(2);
    expect(m.stderr).toContain("VALIDATION_ERROR");

    process.exitCode = undefined;
    const mClean = await captureCli([
      "models",
      "--capability",
      "software_eng",
      "--no-overlays",
    ]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(mClean.stdout).toContain("software_eng");

    const sClean = await captureCli([
      "select",
      "--capability",
      "software_eng",
      "--tier",
      "A",
      "--no-overlays",
      "--json",
    ]);
    expect(process.exitCode ?? 0).toBe(0);
    expect(JSON.parse(sClean.stdout)).toHaveProperty("selected");
  });
});

describe("importer discovery advice, validation, permissions, and symlinks", () => {
  it("bases automatic-loading advice on overlay folder and loader filename rule", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const input = writeResults(
      root,
      doc([result("openai/gpt-6.2-sol:high", "t1", { score: 0.9 })]),
    );
    for (const name of [".hidden.json", "results.txt"]) {
      const output = join(overlayDir(), name);
      const summary = await importBenchmark({ file: input, output });
      expect(summary.note).toBeDefined();
      expect(summary.note).toMatch(/--overlay/);
      const toon = renderBenchmarkImportToon(summary, "model-runway");
      expect(toon).not.toContain(
        "Loaded automatically from the overlay directory",
      );
      expect(toon).toContain("--overlay");
    }

    const inside = await importBenchmark({
      file: input,
      output: join(overlayDir(), "inside.json"),
    });
    expect(inside.note).toBeUndefined();
    expect(renderBenchmarkImportToon(inside, "model-runway")).toContain(
      "Loaded automatically from the overlay directory",
    );

    const loaded = loadOverlays({ environment: process.env });
    expect(loaded.summaries).toHaveLength(1);
    expect(loaded.summaries[0]?.source).toBe(inside.source);
  });

  it("rejects results files with Object.prototype axis names", async () => {
    useSandbox();
    const root = sandboxRoot!;
    for (const axis of ["__proto__", "constructor"]) {
      const input = writeResults(
        root,
        doc([result("openai/gpt-6.2-sol:high", "t1", { score: 0.9 })], {
          axis,
        }),
        `results-${axis}.json`,
      );
      await expectValidationError(
        () => importBenchmark({ file: input }),
        "axis",
        axis,
      );
      expect(existsSync(join(overlayDir(), `${axis}.json`))).toBe(false);
    }
  });

  it("keeps an existing file's mode on re-import and process default for a new file", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const input = writeResults(
      root,
      doc([result("openai/gpt-6.2-sol:high", "t1", { score: 0.9 })]),
    );
    const first = await importBenchmark({ file: input });
    chmodSync(first.file, 0o600);

    const secondInput = writeResults(
      root,
      doc([result("openai/gpt-6.2-sol:high", "t2", { score: 0.8 })], {
        runId: "run-second",
      }),
      "second.json",
    );
    await importBenchmark({ file: secondInput });
    expect(lstatSync(first.file).mode & 0o777).toBe(0o600);

    const newOutput = join(overlayDir(), "brand-new.json");
    await importBenchmark({ file: input, output: newOutput });
    expect(lstatSync(newOutput).mode & 0o777).toBe(0o666 & ~process.umask());
  });

  it("re-import matches an existing entry's slug after trimming and keeps raw slug", async () => {
    useSandbox();
    const root = sandboxRoot!;
    mkdirSync(overlayDir(), { recursive: true });
    const target = join(overlayDir(), "demo_axis.json");
    writeJson(target, {
      schemaVersion: 1,
      name: "Spaced slug overlay",
      source: "local:old-run",
      entries: [
        {
          slug: " openai/gpt-6.2-sol ",
          effort: "high",
          customField: "keep-me",
          ratings: {
            demo_axis: { tier: "C", score: 40 },
            other_axis: { tier: "B", score: 72 },
          },
          axisAverageTaskCost: { demo_axis: 0.9, other_axis: 0.3 },
        },
      ],
    });

    const input = writeResults(
      root,
      doc(
        [
          result("openai/gpt-6.2-sol:high", "t1", {
            score: 0.88,
            costUsd: 0.2,
          }),
        ],
        { runId: "run-spaced" },
      ),
    );
    await importBenchmark({ file: input });

    const raw = readJson(target);
    expect(raw.source).toBe("local:run-spaced");
    const entries = raw.entries as Array<Record<string, unknown>>;
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      slug: " openai/gpt-6.2-sol ",
      customField: "keep-me",
      ratings: {
        demo_axis: { score: 88 },
        other_axis: { score: 72 },
      },
      axisAverageTaskCost: { demo_axis: 0.2, other_axis: 0.3 },
    });
  });

  it("follows a 25-link symlink chain to the final file without replacing links", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const chainDir = join(root, "chain");
    mkdirSync(chainDir, { recursive: true });
    const realFile = join(root, "real-target.json");
    writeJson(realFile, {
      schemaVersion: 1,
      name: "Chain target name",
      source: "local:old-chain",
      entries: [],
    });
    const links: string[] = [];
    for (let i = 0; i < 25; i++) {
      const link = join(chainDir, `link-${i}.json`);
      const next = i === 24 ? realFile : join(chainDir, `link-${i + 1}.json`);
      symlinkSync(next, link);
      links.push(link);
    }

    const input = writeResults(
      root,
      doc([result("openai/gpt-6.2-sol:high", "t1", { score: 0.91 })]),
    );
    const summary = await importBenchmark({ file: input, output: links[0] });
    expect(summary.file).toBe(links[0]);
    for (const link of links) {
      expect(lstatSync(link).isSymbolicLink()).toBe(true);
    }
    expect(lstatSync(realFile).isSymbolicLink()).toBe(false);
    const updated = readJson(realFile);
    expect(updated.name).toBe("Chain target name");
    expect(updated.source).toBe("local:run-001");
    expect(updated.entries).toHaveLength(1);
    expect(readdirSync(chainDir).sort()).toEqual(
      Array.from({ length: 25 }, (_, i) => `link-${i}.json`).sort(),
    );
  });

  it("fails a symlink loop before writing anything and keeps links and directory intact", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const loopDir = join(root, "loop-links");
    mkdirSync(loopDir, { recursive: true });
    const a = join(loopDir, "a-loop.json");
    const b = join(loopDir, "b-loop.json");
    const self = join(loopDir, "self-loop.json");
    symlinkSync(b, a);
    symlinkSync(a, b);
    symlinkSync(self, self);
    const before = readdirSync(loopDir).sort();

    const input = writeResults(
      root,
      doc([result("openai/gpt-6.2-sol:high", "t1", { score: 0.9 })]),
    );
    for (const link of [a, self]) {
      let caught: unknown;
      try {
        await importBenchmark({ file: input, output: link });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(CliError);
      expect((caught as Error).message).toMatch(/symlink loop/i);
    }
    expect(readlinkSync(a)).toBe(b);
    expect(readlinkSync(b)).toBe(a);
    expect(readlinkSync(self)).toBe(self);
    expect(readdirSync(loopDir).sort()).toEqual(before);
  });

  it("creates the target file for a symlink pointing to a file that does not exist yet", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const targetFile = join(root, "future-dir", "created.json");
    const link = join(root, "link-new.json");
    symlinkSync(targetFile, link);

    const input = writeResults(
      root,
      doc([result("openai/gpt-6.2-sol:high", "t1", { score: 0.87 })]),
    );
    const summary = await importBenchmark({ file: input, output: link });
    expect(summary.file).toBe(link);
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(existsSync(targetFile)).toBe(true);
    const created = readJson(targetFile);
    expect(created.source).toBe("local:run-001");
    expect(created.entries).toHaveLength(1);
  });

  it("resolves relative links inside a symlinked folder against the real folder for an existing target", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const realSub = join(root, "real", "sub");
    const hereDir = join(root, "here");
    mkdirSync(realSub, { recursive: true });
    mkdirSync(hereDir, { recursive: true });
    symlinkSync(realSub, join(hereDir, "dir"));

    const realTarget = join(root, "real", "target.json");
    writeJson(realTarget, {
      schemaVersion: 1,
      name: "Real target overlay",
      source: "local:before-run",
      entries: [],
    });
    symlinkSync("../target.json", join(realSub, "l.json"));

    const input = writeResults(
      root,
      doc([result("openai/gpt-6.2-sol:high", "t1", { score: 0.93 })]),
    );
    const summary = await importBenchmark({
      file: input,
      output: join(hereDir, "dir", "l.json"),
    });

    expect(summary.file).toBe(join(hereDir, "dir", "l.json"));
    expect(lstatSync(join(realSub, "l.json")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(hereDir, "target.json"))).toBe(false);
    expect(readdirSync(hereDir)).toEqual(["dir"]);
    const updated = readJson(realTarget);
    expect(updated.name).toBe("Real target overlay");
    expect(updated.source).toBe("local:run-001");
    expect(updated.entries).toHaveLength(1);
  });

  it("resolves relative links inside a symlinked folder against the real folder for a missing target", async () => {
    useSandbox();
    const root = sandboxRoot!;
    const realSub = join(root, "real", "sub");
    const hereDir = join(root, "here");
    mkdirSync(realSub, { recursive: true });
    mkdirSync(hereDir, { recursive: true });
    symlinkSync("../real/sub", join(hereDir, "dir"));

    const realTarget = join(root, "real", "new-target.json");
    expect(existsSync(realTarget)).toBe(false);
    symlinkSync("../new-target.json", join(realSub, "l.json"));

    const input = writeResults(
      root,
      doc([result("openai/gpt-6.2-sol:high", "t1", { score: 0.86 })]),
    );
    await importBenchmark({
      file: input,
      output: join(hereDir, "dir", "l.json"),
    });

    expect(lstatSync(join(realSub, "l.json")).isSymbolicLink()).toBe(true);
    expect(existsSync(join(hereDir, "new-target.json"))).toBe(false);
    expect(readdirSync(hereDir)).toEqual(["dir"]);
    const created = readJson(realTarget);
    expect(created.source).toBe("local:run-001");
    expect(created.entries).toHaveLength(1);
  });
});
