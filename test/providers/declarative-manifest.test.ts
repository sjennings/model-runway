import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli.js";
import {
  createDeclarativeAdapter,
  extractAtPath,
} from "../../src/providers/declarative.js";
import {
  getLoadedManifests,
  PROVIDERS,
  registeredProviderIds,
  reloadProviders,
} from "../../src/providers/index.js";
import {
  bundledProvidersDir,
  PROVIDERS_DIR_ENV,
  validateProviderManifest,
} from "../../src/providers/manifest.js";
import { validateBenchmarks } from "../../src/benchmarks.js";
import type { QuotaResponse, SelectResponse } from "../../src/types.js";

let tempDir: string | undefined;
const originalProvidersDir = process.env[PROVIDERS_DIR_ENV];
const originalXdgCacheHome = process.env.XDG_CACHE_HOME;
const originalPiDir = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  if (originalProvidersDir === undefined) delete process.env[PROVIDERS_DIR_ENV];
  else process.env[PROVIDERS_DIR_ENV] = originalProvidersDir;
  if (originalXdgCacheHome === undefined) delete process.env.XDG_CACHE_HOME;
  else process.env.XDG_CACHE_HOME = originalXdgCacheHome;
  if (originalPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = originalPiDir;
  delete process.env.ACME_API_KEY;
  delete process.env.FIREWORKS_API_KEY;
  delete process.env.CEREBRAS_API_KEY;
  reloadProviders();
  if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  tempDir = undefined;
  process.exitCode = undefined;
});

function makeTempDir(): string {
  tempDir = mkdtempSync(join(tmpdir(), "model-runway-manifest-"));
  process.env.XDG_CACHE_HOME = join(tempDir, "cache");
  process.env.PI_CODING_AGENT_DIR = join(tempDir, "pi-agent");
  return tempDir;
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

describe("bundled provider manifests", () => {
  it("loads all 11 bundled providers from providers/*.json in canonical order", () => {
    reloadProviders();
    expect(registeredProviderIds()).toEqual([
      "claude",
      "codex",
      "agy",
      "zai",
      "kimi",
      "opencode-go",
      "deepseek",
      "grok",
      "minimax",
      "mimo",
      "openrouter",
    ]);
    expect(getLoadedManifests().every((m) => m.origin === "bundled")).toBe(
      true,
    );
    expect(bundledProvidersDir()).toMatch(/providers$/);
  });
});

describe("manifest schema validation", () => {
  it("rejects invalid schema versions, ids, and unsafe URLs", () => {
    expect(() =>
      validateProviderManifest({
        schemaVersion: 2,
        id: "acme",
        label: "Acme",
        adapter: "auth-only",
      }),
    ).toThrow(/schemaVersion/);

    expect(() =>
      validateProviderManifest({
        schemaVersion: 1,
        id: "Bad_ID",
        label: "Bad",
        adapter: "auth-only",
        auth: [{ type: "env", var: "BAD_KEY" }],
      }),
    ).toThrow(/`id`/);

    expect(() =>
      validateProviderManifest({
        schemaVersion: 1,
        id: "insecure",
        label: "Insecure",
        adapter: "http-json",
        auth: [{ type: "env", var: "INSECURE_KEY" }],
        request: { url: "http://example.com/usage" },
        response: {},
      }),
    ).toThrow(/https:\/\//);

    // Localhost HTTP is permitted for local daemons.
    expect(
      validateProviderManifest({
        schemaVersion: 1,
        id: "local-daemon",
        label: "Local",
        adapter: "http-json",
        auth: [{ type: "env", var: "LOCAL_KEY" }],
        request: { url: "http://127.0.0.1:8080/usage" },
        response: {},
      }).id,
    ).toBe("local-daemon");
  });

  it("blocks prototype-chain segments in extractAtPath", () => {
    const obj = { nested: { value: 42 } };
    expect(extractAtPath(obj, "/nested/value")).toBe(42);
    expect(extractAtPath(obj, "nested.value")).toBe(42);
    expect(extractAtPath(obj, "/__proto__/toString")).toBeUndefined();
    expect(extractAtPath(obj, "/constructor/name")).toBeUndefined();
  });
});

describe("declarative http-json provider", () => {
  it("fetches quota, computes runway/pace, renders TUI, joins models, and selects via benchmarks.json without recompiling", async () => {
    const dir = makeTempDir();
    const providersDir = join(dir, "providers");
    mkdirSync(providersDir, { recursive: true });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-07-15T12:00:00.000Z"));

    writeFileSync(
      join(providersDir, "acme.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          id: "acme",
          label: "Acme AI",
          adapter: "http-json",
          tui: {
            dark: { rgb: [120, 220, 180], ansi16: "92", bold: true },
            light: { rgb: [20, 130, 90], ansi16: "32", bold: true },
          },
          auth: [
            { type: "env", var: "ACME_API_KEY" },
            { type: "pi", providerId: "acme" },
          ],
          request: {
            url: "https://api.acme.example/v1/quota",
            headers: {
              Authorization: "Bearer {{credential}}",
              "X-Client": "model-runway-test",
            },
          },
          response: {
            plan: "/plan",
            accountId: "/user/id",
            credits: { remaining: "/credits_usd", unit: "usd" },
            windows: [
              {
                id: "five_hour",
                label: "session",
                kind: "session",
                used: "/session/used",
                limit: "/session/limit",
                windowSeconds: 18000,
                resetsAt: "/session/resets_at",
              },
            ],
          },
          semantics: {
            mode: "all_models",
          },
          models: [
            {
              id: "acme-coder-1",
              label: "Acme Coder 1",
              intelligence: "high",
            },
          ],
        },
        null,
        2,
      ),
    );

    process.env[PROVIDERS_DIR_ENV] = providersDir;
    const secret = "acme-super-secret-token";
    process.env.ACME_API_KEY = secret;
    reloadProviders();

    expect(registeredProviderIds()).toContain("acme");
    expect(PROVIDERS.acme?.label).toBe("Acme AI");

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        expect(String(input)).toBe("https://api.acme.example/v1/quota");
        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe(`Bearer ${secret}`);
        expect(headers.get("x-client")).toBe("model-runway-test");
        return new Response(
          JSON.stringify({
            plan: "pro",
            user: { id: "acct-42" },
            credits_usd: 19.5,
            session: {
              used: 20,
              limit: 100,
              resets_at: "2026-07-15T14:30:00.000Z",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    // 1. Quota JSON + pace/runway semantics + secret non-leakage
    const quotaJson = JSON.parse(
      await captureCli(["--provider", "acme", "--json", "--full"]),
    ) as QuotaResponse;
    expect(JSON.stringify(quotaJson)).not.toContain(secret);
    const acme = quotaJson.providers[0];
    expect(acme).toMatchObject({
      provider: "acme",
      label: "Acme AI",
      plan: "pro",
      credits: { remaining: 19.5, unit: "usd" },
      state: { status: "fresh", stale: false },
    });
    expect(acme?.windows[0]).toMatchObject({
      id: "five_hour",
      percentUsed: 20,
      percentRemaining: 80,
    });
    expect(acme?.quotaSemantics?.effectiveAvailability[0]).toMatchObject({
      scope: "all_models",
      status: "known",
      effectivePercentRemaining: 80,
    });

    // 2. Auth inspection
    const authOut = await captureCli(["auth", "--provider", "acme"]);
    expect(authOut).toContain("env:ACME_API_KEY");
    expect(authOut).toContain("available");
    expect(authOut).not.toContain(secret);

    // 3. TUI one-shot rendering with custom accent color
    const tuiOut = await captureCli(["--provider", "acme", "--tui", "--once"]);
    expect(tuiOut).toContain("╭─ ● acme ");
    expect(tuiOut).toContain("80%");

    // 4. Models catalog automatically picks up custom provider's models
    const modelsOut = await captureCli([
      "models",
      "--provider",
      "acme",
      "--json",
    ]);
    expect(modelsOut).toContain("acme-coder-1");

    // 5. Benchmarks + select accepts the custom provider ID seamlessly
    const benchmarksPath = join(dir, "benchmarks.json");
    writeFileSync(
      benchmarksPath,
      JSON.stringify({
        thresholds: {
          coding: { low: 50, medium: 70, high: 85 },
        },
        models: [
          {
            provider: "acme",
            id: "acme-coder-1",
            averageTaskCost: 1.0,
            scores: { coding: 82 },
          },
        ],
      }),
    );
    expect(
      validateBenchmarks({
        thresholds: { coding: { low: 50, medium: 70, high: 85 } },
        models: [
          {
            provider: "acme",
            id: "acme-coder-1",
            scores: { coding: 82 },
          },
        ],
      }).models[0]?.provider,
    ).toBe("acme");

    const selectRaw = await captureCli([
      "select",
      "--capability",
      "coding",
      "--difficulty",
      "medium",
      "--benchmarks",
      benchmarksPath,
      "--json",
    ]);
    expect(selectRaw).not.toMatch(/^error /);
    const selectOut = JSON.parse(selectRaw) as SelectResponse;
    expect(selectOut.selected?.provider).toBe("acme");
    expect(selectOut.selected?.id).toBe("acme-coder-1");
  });

  it("falls back across auth sources on 401 and supports json-file, fraction scale, and windowList", async () => {
    const dir = makeTempDir();
    const keyFile = join(dir, "vendor.json");
    writeFileSync(
      keyFile,
      JSON.stringify({ credentials: { token: "good-file-token" } }),
    );

    const manifest = validateProviderManifest({
      schemaVersion: 1,
      id: "fireworks",
      label: "Fireworks",
      adapter: "http-json",
      auth: [
        { type: "env", var: "FIREWORKS_API_KEY" },
        {
          type: "json-file",
          path: keyFile,
          pointer: "/credentials/token",
          sourceName: "fireworks:vendor.json",
        },
      ],
      request: {
        url: "https://api.fireworks.example/usage",
      },
      response: {
        windowList: {
          path: "/pools",
          idPath: "/name",
          idPrefix: "model:",
          kind: "model",
          percentUsed: { path: "/ratio_used", scale: "fraction" },
        },
      },
      semantics: { mode: "per_window" },
    });

    const fetchMock = vi.fn(
      async (_input: RequestInfo | URL, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get("authorization");
        if (auth === "Bearer bad-env-token") {
          return new Response("unauthorized", { status: 401 });
        }
        return new Response(
          JSON.stringify({
            pools: [
              { name: "llama-70b", ratio_used: 0.25 },
              { name: "qwen-coder", ratio_used: 0.6 },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    );

    const adapter = createDeclarativeAdapter(manifest, {
      environment: { FIREWORKS_API_KEY: "bad-env-token" },
      fetch: fetchMock as unknown as typeof fetch,
      now: () => Date.parse("2026-07-15T12:00:00.000Z"),
    });

    const quota = await adapter.fetchQuota({ allowKeychainPrompt: false });
    expect(quota.state.status).toBe("fresh");
    expect(quota.attempts).toEqual([
      {
        source: "env:FIREWORKS_API_KEY",
        status: "failed",
        error: "provider_auth_rejected",
      },
      { source: "fireworks:vendor.json", status: "success" },
    ]);
    expect(quota.windows).toEqual([
      expect.objectContaining({
        id: "model:llama-70b",
        percentUsed: 25,
        percentRemaining: 75,
      }),
      expect.objectContaining({
        id: "model:qwen-coder",
        percentUsed: 60,
        percentRemaining: 40,
      }),
    ]);
  });
});

describe("declarative auth-only provider and bundled overrides", () => {
  it("reports auth-only status with zero network calls and lets user disable a bundled provider", async () => {
    const dir = makeTempDir();
    const providersDir = join(dir, "providers");
    mkdirSync(providersDir, { recursive: true });

    writeFileSync(
      join(providersDir, "cerebras.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "cerebras",
        label: "Cerebras",
        adapter: "auth-only",
        auth: [{ type: "env", var: "CEREBRAS_API_KEY" }],
      }),
    );
    writeFileSync(
      join(providersDir, "mimo.json"),
      JSON.stringify({
        schemaVersion: 1,
        id: "mimo",
        label: "MiMo",
        adapter: "builtin",
        enabled: false,
      }),
    );

    process.env[PROVIDERS_DIR_ENV] = providersDir;
    process.env.CEREBRAS_API_KEY = "cerebras-test-key";
    reloadProviders();

    expect(registeredProviderIds()).toContain("cerebras");
    expect(registeredProviderIds()).not.toContain("mimo");

    const fetchMock = vi.fn(async () => {
      throw new Error("auth-only provider must not call fetch");
    });
    vi.stubGlobal("fetch", fetchMock);

    const json = JSON.parse(
      await captureCli(["--provider", "cerebras", "--json"]),
    ) as QuotaResponse;
    expect(fetchMock).not.toHaveBeenCalled();
    expect(json.providers[0]).toMatchObject({
      provider: "cerebras",
      state: { status: "fresh", authStatus: "usable" },
      windows: [],
    });
  });
});
