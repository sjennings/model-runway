import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseCapabilitiesMarkdown } from "../src/capabilities.js";
import { loadModelRunwayConfig } from "../src/config.js";
import { withQuotaSemantics } from "../src/interpretation.js";
import {
  checkOrcaLaunchable,
  defaultOrcaModelsSettings,
  orcaModelKey,
  resolveOrcaModelsSettings,
  type OrcaCatalogQuery,
} from "../src/orca-models.js";
import { selectModel } from "../src/select.js";
import type { ProviderId, ProviderQuota } from "../src/types.js";

const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const GENERATED_AT = new Date(NOW).toISOString();

function lane(provider: ProviderId, remaining = 85): ProviderQuota {
  return withQuotaSemantics(
    {
      provider,
      label: provider,
      windows: [
        {
          id: provider === "agy" ? "gemini_5h" : "five_hour",
          label: "session",
          kind: "session",
          percentRemaining: remaining,
          percentUsed: 100 - remaining,
          windowSeconds: 18_000,
          resetsAt: new Date(NOW + 9_000_000).toISOString(),
        },
      ],
      state: { status: "fresh", stale: false },
    },
    GENERATED_AT,
  );
}

/** What `orca agent models --agent X --json` prints. */
function listing(...entries: Record<string, unknown>[]): string {
  return JSON.stringify({ ok: true, result: { models: entries } });
}

/** A mocked orca: per-agent stdout, with a call log. */
function fakeOrca(outputs: Record<string, string | Error>) {
  const calls: string[] = [];
  const query: OrcaCatalogQuery = async ({ agent }) => {
    calls.push(agent);
    const out = outputs[agent];
    if (out === undefined) throw new Error(`no fake for ${agent}`);
    if (out instanceof Error) throw out;
    return out;
  };
  return { query, calls };
}

const settings = defaultOrcaModelsSettings();

describe("checkOrcaLaunchable", () => {
  it("keeps a model the pi agent lists and skips one it does not", async () => {
    const { query } = fakeOrca({
      pi: listing({ id: "openai-codex/gpt-6.3-astra" }),
    });
    const check = await checkOrcaLaunchable({
      models: [
        { provider: "codex", id: "gpt-6.3-astra" },
        { provider: "codex", id: "gpt-9-made-up" },
      ],
      settings,
      query,
    });
    expect(check.unlisted.has(orcaModelKey("codex", "gpt-6.3-astra"))).toBe(
      false,
    );
    expect(check.unlisted.get(orcaModelKey("codex", "gpt-9-made-up"))).toBe(
      "Orca's pi does not list model openai-codex/gpt-9-made-up",
    );
  });

  it("queries each agent once per run", async () => {
    const { query, calls } = fakeOrca({
      pi: listing({ id: "openai-codex/a" }, { id: "zai/b" }),
    });
    await checkOrcaLaunchable({
      models: [
        { provider: "codex", id: "a" },
        { provider: "codex", id: "c" },
        { provider: "zai", id: "b" },
      ],
      settings,
      query,
    });
    expect(calls).toEqual(["pi"]);
  });

  it("matches on resolvedModel and applies the pi id strip for kimi", async () => {
    const { query } = fakeOrca({
      pi: listing(
        { id: "alias", resolvedModel: "zai/glm-5.4" },
        { id: "kimi-coding/k3" },
      ),
    });
    const check = await checkOrcaLaunchable({
      models: [
        { provider: "zai", id: "glm-5.4" },
        { provider: "kimi", id: "kimi-k3" },
        { provider: "kimi", id: "kimi-for-coding" },
      ],
      settings,
      query,
    });
    expect([...check.unlisted.keys()]).toEqual([]);
  });

  it("fails open when orca is missing, errors, times out or prints junk", async () => {
    for (const out of [
      new Error("spawn orca ENOENT"),
      new Error("timed out after 10s"),
      "not json at all",
      JSON.stringify({ ok: false }),
      listing(), // empty list is not a readable catalog
    ]) {
      const { query } = fakeOrca({ pi: out });
      const check = await checkOrcaLaunchable({
        models: [{ provider: "codex", id: "gpt-9-made-up" }],
        settings,
        query,
      });
      expect(check.unlisted.size).toBe(0);
      expect(check.notes.join(" ")).toMatch(/Orca model check skipped for pi/);
    }
  });

  it("matches an antigravity id carrying an effort suffix to the listed base id", async () => {
    const { query } = fakeOrca({
      antigravity: listing({ id: "gemini-4-neon" }),
    });
    const check = await checkOrcaLaunchable({
      models: [
        { provider: "agy", id: "gemini-4-neon-high" },
        { provider: "agy", id: "gemini-4-neon" },
        { provider: "agy", id: "gemini-9-high" },
      ],
      settings,
      query,
    });
    expect([...check.unlisted.keys()]).toEqual([
      orcaModelKey("agy", "gemini-9-high"),
    ]);
  });

  it("counts kimi launchable through its model-less native agent even when pi omits it", async () => {
    const { query, calls } = fakeOrca({ pi: listing({ id: "zai/x" }) });
    const both = await checkOrcaLaunchable({
      models: [{ provider: "kimi", id: "kimi-k9" }],
      settings,
      query,
    });
    expect(both.unlisted.size).toBe(0);
    expect(calls).toEqual(["pi"]);

    // With the native fallback off, pi alone decides.
    const piOnly = await checkOrcaLaunchable({
      models: [{ provider: "kimi", id: "kimi-k9" }],
      settings: { ...settings, kimiNativeFallback: false },
      query,
    });
    expect(piOnly.unlisted.get(orcaModelKey("kimi", "kimi-k9"))).toBe(
      "Orca's pi does not list model kimi-coding/k9",
    );
  });

  it("does not check providers with no known agent", async () => {
    const { query, calls } = fakeOrca({});
    const check = await checkOrcaLaunchable({
      models: [{ provider: "deepseek", id: "deepseek-x" }],
      settings,
      query,
    });
    expect(check.unlisted.size).toBe(0);
    expect(calls).toEqual([]);
  });

  it("honours config overrides for the mapping", async () => {
    const custom = resolveOrcaModelsSettings({
      piModelMap: { "openai-codex": { "gpt-6.3-astra": "astra-renamed" } },
      providerAgents: { deepseek: ["pi"] },
      piPrefix: { deepseek: "deepseek" },
    });
    const { query } = fakeOrca({
      pi: listing(
        { id: "openai-codex/astra-renamed" },
        { id: "deepseek/flash" },
      ),
    });
    const check = await checkOrcaLaunchable({
      models: [
        { provider: "codex", id: "gpt-6.3-astra" },
        { provider: "deepseek", id: "flash" },
        { provider: "deepseek", id: "missing" },
      ],
      settings: custom,
      query,
    });
    expect([...check.unlisted.keys()]).toEqual([
      orcaModelKey("deepseek", "missing"),
    ]);
  });

  it("does nothing when the config switch is off", async () => {
    const { query, calls } = fakeOrca({ pi: listing({ id: "zai/x" }) });
    const check = await checkOrcaLaunchable({
      models: [{ provider: "codex", id: "gpt-9-made-up" }],
      settings: resolveOrcaModelsSettings({ enabled: false }),
      query,
    });
    expect(check.enabled).toBe(false);
    expect(check.unlisted.size).toBe(0);
    expect(calls).toEqual([]);
  });
});

describe("orcaModels config", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("reads orcaModels from config.json and rejects unknown keys", () => {
    dir = mkdtempSync(join(tmpdir(), "model-runway-orca-cfg-"));
    const path = join(dir, "config.json");
    writeFileSync(path, JSON.stringify({ orcaModels: { enabled: false } }));
    expect(loadModelRunwayConfig(path).orcaModels.enabled).toBe(false);
    writeFileSync(path, JSON.stringify({ orcaModels: { bogus: 1 } }));
    expect(() => loadModelRunwayConfig(path)).toThrow(/bogus/);
  });
});

describe("selectModel with orcaUnlisted", () => {
  it("skips an unlisted model with its reason and falls through to the next", () => {
    const catalog = parseCapabilitiesMarkdown(
      [
        "# Model Capabilities Routing Guide (`2026-12`, updated 2026-12-09)",
        "",
        "## 3. Active Model Quick Reference",
        "",
        "- `openai/gpt-top` | $4 | eff:high | overall:S(155) | sw:S",
        "- `openai/gpt-next` | $5 | eff:high | overall:S(150) | sw:S",
      ].join("\n"),
      "fixture://mini",
    );
    const base = {
      capability: "software_eng",
      minTier: "S" as const,
      seed: 1,
      full: true,
    };
    const q = {
      generatedAt: GENERATED_AT,
      schemaVersion: 5 as const,
      providers: [lane("codex")],
    };
    const open = selectModel(q, catalog, base);
    expect(open.selected?.id).toBe("gpt-top");

    const reason = "Orca's pi does not list model openai-codex/gpt-top";
    const skipped = selectModel(q, catalog, {
      ...base,
      orcaUnlisted: new Map([[orcaModelKey("codex", "gpt-top"), reason]]),
    });
    expect(skipped.selected?.id).toBe("gpt-next");
    expect(skipped.excluded).toContainEqual({
      provider: "codex",
      id: "gpt-top",
      cause: "not_listed",
      reason,
    });
  });
});
