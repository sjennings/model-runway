import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import {
  BENCHMARKS_ENV,
  DEFAULT_SELECTION_CONFIG,
  loadBenchmarks,
  resolveBenchmarksPath,
  resolveDifficultyThreshold,
  validateBenchmarks,
} from "../src/benchmarks.js";
import { withInputTrace } from "../src/lib/input-trace.js";
import { PROVIDER_IDS } from "../src/types.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "model-runway-benchmarks-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("resolveBenchmarksPath", () => {
  it("resolves --benchmarks > MODEL_RUNWAY_BENCHMARKS > XDG_CONFIG_HOME > ~/.config", () => {
    const env = {
      [BENCHMARKS_ENV]: "/env/benchmarks.json",
      XDG_CONFIG_HOME: "/xdg/config",
    };
    expect(resolveBenchmarksPath("/flag/benchmarks.json", env)).toBe(
      "/flag/benchmarks.json",
    );
    expect(resolveBenchmarksPath(undefined, env)).toBe("/env/benchmarks.json");
    expect(
      resolveBenchmarksPath(undefined, {
        [BENCHMARKS_ENV]: "   ",
        XDG_CONFIG_HOME: "/xdg/config",
      }),
    ).toBe(join("/xdg/config", "model-runway", "benchmarks.json"));
    expect(resolveBenchmarksPath(undefined, {})).toBe(
      join(homedir(), ".config", "model-runway", "benchmarks.json"),
    );
  });

  it("expands ~/ prefixes in flag, env, and XDG_CONFIG_HOME paths", () => {
    expect(resolveBenchmarksPath("~/custom/benchmarks.json", {})).toBe(
      join(homedir(), "custom", "benchmarks.json"),
    );
    expect(
      resolveBenchmarksPath(undefined, {
        [BENCHMARKS_ENV]: "~/env-bench.json",
      }),
    ).toBe(join(homedir(), "env-bench.json"));
    expect(
      resolveBenchmarksPath(undefined, {
        XDG_CONFIG_HOME: "~/.my-config",
      }),
    ).toBe(join(homedir(), ".my-config", "model-runway", "benchmarks.json"));
  });

  it("ignores a relative XDG_CONFIG_HOME in favor of ~/.config", () => {
    for (const XDG_CONFIG_HOME of ["relative/config", "./config", "~user"]) {
      expect(resolveBenchmarksPath(undefined, { XDG_CONFIG_HOME })).toBe(
        join(homedir(), ".config", "model-runway", "benchmarks.json"),
      );
    }
  });
});

describe("benchmarks story 3 validation", () => {
  const base = {
    thresholds: { low: 60, medium: 80, high: 90 },
    models: [{ provider: "claude", id: "opus", scores: { coding: 95 } }],
  };

  it("rejects an untrimmed models[].id naming the path and entry", () => {
    for (const id of [" opus", "opus ", "\topus"]) {
      expect(() =>
        validateBenchmarks(
          {
            ...base,
            models: [{ provider: "claude", id, scores: { coding: 95 } }],
          },
          "/tmp/b.json",
        ),
      ).toThrow(
        expect.objectContaining({
          code: "VALIDATION_ERROR",
          message: expect.stringMatching(
            /\/tmp\/b\.json: `models\[0\]\.id` .*leading or trailing whitespace/,
          ),
        }),
      );
    }
  });

  it("defaults costAbsoluteTolerance to 0 and validates it like costRelativeTolerance", () => {
    expect(DEFAULT_SELECTION_CONFIG.costAbsoluteTolerance).toBe(0);
    expect(validateBenchmarks(base).selection.costAbsoluteTolerance).toBe(0);
    expect(
      validateBenchmarks({
        ...base,
        selection: { costAbsoluteTolerance: 0.05 },
      }).selection.costAbsoluteTolerance,
    ).toBe(0.05);
    for (const value of [-0.01, Number.NaN, Number.POSITIVE_INFINITY, "0.1"]) {
      expect(() =>
        validateBenchmarks(
          { ...base, selection: { costAbsoluteTolerance: value } },
          "/tmp/b.json",
        ),
      ).toThrow(
        "`selection.costAbsoluteTolerance` must be a finite non-negative number",
      );
    }
  });
});

describe("validateBenchmarks and loadBenchmarks", () => {
  it("accepts flat and capability-keyed thresholds, custom capabilities, and all 19 providers", () => {
    const flat = validateBenchmarks({
      thresholds: { low: 50, medium: 75, high: 90 },
      models: PROVIDER_IDS.map((provider, index) => ({
        provider,
        id: `${provider}-model`,
        scores: { sql_tuning: 50 + index },
        averageTaskCost: index * 0.1,
      })),
    });
    expect(flat.models).toHaveLength(PROVIDER_IDS.length);
    expect(flat.selection).toEqual(DEFAULT_SELECTION_CONFIG);
    expect(
      resolveDifficultyThreshold(flat.thresholds, "sql_tuning", "high"),
    ).toBe(90);

    const keyed = validateBenchmarks({
      thresholds: {
        coding: { low: 60, medium: 80, high: 90 },
        planning: { low: 55, medium: 70, high: 85 },
      },
      selection: {
        minRunwaySeconds: 600,
        spendPriorityBands: { surplus: 0.4, tight: -0.3 },
      },
      models: [
        {
          provider: "zai",
          id: "glm-4.7",
          label: "GLM 4.7",
          scope: "all_models",
          windowIds: ["model:glm"],
          scores: { coding: 82, planning: 74 },
        },
      ],
    });
    expect(keyed.selection).toEqual({
      ...DEFAULT_SELECTION_CONFIG,
      minRunwaySeconds: 600,
      spendPriorityBands: { surplus: 0.4, tight: -0.3 },
    });
    expect(
      resolveDifficultyThreshold(keyed.thresholds, "coding", "medium"),
    ).toBe(80);
    expect(
      resolveDifficultyThreshold(keyed.thresholds, "planning", "low"),
    ).toBe(55);
  });

  it("reads benchmarks untraced so credential reuse hashing is unaffected", async () => {
    const dir = makeTempDir();
    const filePath = join(dir, "benchmarks.json");
    writeFileSync(
      filePath,
      JSON.stringify({
        thresholds: { low: 60, medium: 80, high: 90 },
        models: [
          { provider: "claude", id: "claude-opus-4-5", scores: { coding: 95 } },
        ],
      }),
      "utf8",
    );

    const { value, inputs } = await withInputTrace(async () =>
      loadBenchmarks(filePath),
    );
    expect(value.models).toHaveLength(1);
    expect(inputs.paths).toEqual([]);
  });

  it("fails loudly naming the path on missing, unreadable, or malformed JSON files", () => {
    const dir = makeTempDir();
    const missing = join(dir, "does-not-exist.json");
    expect(() => loadBenchmarks(missing)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_ERROR",
        message: expect.stringContaining(missing),
      }),
    );

    // Passing a directory triggers an unreadable-file error naming the path.
    expect(() => loadBenchmarks(dir)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_ERROR",
        message: expect.stringContaining(dir),
      }),
    );

    const badJson = join(dir, "bad.json");
    writeFileSync(badJson, "{ not valid json", "utf8");
    expect(() => loadBenchmarks(badJson)).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_ERROR",
        message: expect.stringContaining(badJson),
      }),
    );
  });

  it("rejects invalid schemas: unknown provider, disordered thresholds, negative/NaN numbers, and duplicate provider/id", () => {
    expect(() =>
      validateBenchmarks(
        {
          thresholds: { low: 60, medium: 80, high: 90 },
          models: [
            { provider: "unknown-ai", id: "m1", scores: { coding: 80 } },
          ],
        },
        "/tmp/bench.json",
      ),
    ).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_ERROR",
        message: expect.stringMatching(/\/tmp\/bench\.json.*unsupported/),
      }),
    );

    expect(() =>
      validateBenchmarks({
        thresholds: { low: 85, medium: 80, high: 90 },
        models: [],
      }),
    ).toThrow(/low <= medium <= high/);

    expect(() =>
      validateBenchmarks({
        thresholds: { coding: { low: 60, medium: 95, high: 90 } },
        models: [],
      }),
    ).toThrow(/low <= medium <= high/);

    expect(() =>
      validateBenchmarks({
        thresholds: { low: 60, medium: 80, high: 90 },
        models: [{ provider: "claude", id: "a", scores: { coding: -1 } }],
      }),
    ).toThrow(/finite non-negative/);

    expect(() =>
      validateBenchmarks({
        thresholds: { low: 60, medium: 80, high: 90 },
        models: [
          { provider: "claude", id: "a", scores: { coding: Number.NaN } },
        ],
      }),
    ).toThrow(/finite non-negative/);

    expect(() =>
      validateBenchmarks({
        thresholds: { low: 60, medium: 80, high: 90 },
        models: [
          {
            provider: "claude",
            id: "a",
            scores: { coding: 80 },
            averageTaskCost: -0.5,
          },
        ],
      }),
    ).toThrow(/finite non-negative/);

    expect(() =>
      validateBenchmarks({
        thresholds: { low: 60, medium: 80, high: 90 },
        models: [
          {
            provider: "claude",
            id: "a",
            scores: { coding: 80 },
            averageTaskCost: Number.POSITIVE_INFINITY,
          },
        ],
      }),
    ).toThrow(/finite non-negative/);

    expect(() =>
      validateBenchmarks({
        thresholds: { low: 60, medium: 80, high: 90 },
        models: [
          { provider: "claude", id: "dup", scores: { coding: 80 } },
          { provider: "claude", id: "dup", scores: { coding: 90 } },
        ],
      }),
    ).toThrow(/duplicate model entry "claude\/dup"/);

    expect(() =>
      validateBenchmarks({
        thresholds: { low: 60, medium: 80, high: 90 },
        selection: { spendPriorityBands: { surplus: -0.5, tight: 0.5 } },
        models: [],
      }),
    ).toThrow(/tight <= surplus/);
  });

  it("fails loudly when a keyed thresholds map omits the requested capability or receives prototype keys", () => {
    const keyed = validateBenchmarks({
      thresholds: { planning: { low: 60, medium: 80, high: 90 } },
      models: [],
    });

    expect(() =>
      resolveDifficultyThreshold(keyed.thresholds, "coding", "high", "/b.json"),
    ).toThrowError(
      expect.objectContaining({
        code: "VALIDATION_ERROR",
        message: expect.stringMatching(/\/b\.json.*coding/),
      }),
    );

    expect(() =>
      resolveDifficultyThreshold(keyed.thresholds, "toString", "low"),
    ).toThrow(/toString/);
  });

  it("stores __proto__ capability keys as own properties without mutating prototypes", () => {
    const parsed: unknown = JSON.parse(
      '{"thresholds":{"__proto__":{"low":10,"medium":20,"high":30}},"models":[{"provider":"zai","id":"m1","scores":{"__proto__":25}}]}',
    );
    const config = validateBenchmarks(parsed);

    expect(Object.getPrototypeOf(config.thresholds)).toBe(Object.prototype);
    expect(Object.hasOwn(config.thresholds, "__proto__")).toBe(true);
    expect(
      resolveDifficultyThreshold(config.thresholds, "__proto__", "medium"),
    ).toBe(20);

    const scores = config.models[0]!.scores;
    expect(Object.getPrototypeOf(scores)).toBe(Object.prototype);
    expect(Object.hasOwn(scores, "__proto__")).toBe(true);
    expect(scores["__proto__"]).toBe(25);
  });
});
