import { readJsonFileResult } from "../lib/fs.js";
import { providerFetch } from "../lib/http.js";
import { resolvePiAuthFilePath } from "../lib/pi-agent-dir.js";
import { classifyPiAuthEntry } from "../lib/pi-auth-store.js";
import { usableLiteralSecret } from "../lib/secret.js";
import { clampPercent, parseEpochOrIso } from "../lib/time.js";
import { expandHome } from "../lib/user-config.js";
import type {
  AuthProviderReport,
  ProviderAdapter,
  ProviderQuota,
  QuotaWindow,
  SourceAttempt,
} from "../types.js";
import { failedProvider, sourceNames, successProvider } from "./common.js";
import {
  type EnvPiCredentialResolution,
  errorCode,
  inspectEnvPiAuth,
  KeyEndpointError,
  type KeyCredentialFailure,
  keyCredentialFailure,
  preferCredentialFailure,
  preferRemoteAuthFailure,
  pushEnvCredential,
  pushPiReadCredential,
  statusFromRequestError,
} from "./env-pi-credential.js";
import type {
  AuthSourceManifest,
  CreditsExtractor,
  HttpRequestManifest,
  HttpResponseManifest,
  ProviderManifest,
  ValueExtractor,
  WindowExtractor,
  WindowListExtractor,
} from "./manifest.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const RESPONSE_LIMIT_BYTES = 262_144;
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

export type DeclarativeDependencies = {
  environment: Readonly<Record<string, string | undefined>>;
  fetch: typeof providerFetch;
  now: () => number;
  piAuthPath: () => string;
};

/**
 * Create a runtime `ProviderAdapter` from a validated `"http-json"` or
 * `"auth-only"` JSON manifest without compiling any provider-specific code.
 */
export function createDeclarativeAdapter(
  manifest: ProviderManifest,
  overrides: Partial<DeclarativeDependencies> = {},
): ProviderAdapter {
  const deps: DeclarativeDependencies = {
    environment: process.env,
    fetch: providerFetch,
    now: Date.now,
    piAuthPath: resolvePiAuthFilePath,
    ...overrides,
  };
  return {
    id: manifest.id,
    label: manifest.label,
    fetchQuota: () =>
      manifest.adapter === "auth-only"
        ? fetchAuthOnlyQuota(manifest, deps)
        : fetchHttpJsonQuota(manifest, deps),
    inspectAuth: () => inspectDeclarativeAuth(manifest, deps),
  };
}

/** Extract a value at an RFC 6901 JSON pointer (`/a/b/0`) or dot path (`a.b.0`). */
export function extractAtPath(root: unknown, path: string): unknown {
  if (path === "/" || path === ".") return root;
  const segments = path.startsWith("/")
    ? path
        .slice(1)
        .split("/")
        .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"))
    : path.split(".");

  let current: unknown = root;
  for (const segment of segments) {
    if (FORBIDDEN_SEGMENTS.has(segment)) return undefined;
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isInteger(index) || index < 0 || index >= current.length) {
        return undefined;
      }
      current = current[index];
      continue;
    }
    if (current && typeof current === "object") {
      if (!Object.prototype.hasOwnProperty.call(current, segment)) {
        return undefined;
      }
      current = (current as Record<string, unknown>)[segment];
      continue;
    }
    return undefined;
  }
  return current;
}

function resolveManifestCredentials(
  sources: readonly AuthSourceManifest[],
  deps: DeclarativeDependencies,
): EnvPiCredentialResolution[] {
  const resolutions: EnvPiCredentialResolution[] = [];
  let cachedPiPath: string | undefined;
  let cachedPiRead: ReturnType<typeof readJsonFileResult> | undefined;

  for (const source of sources) {
    if (source.type === "env") {
      const sourceName = source.sourceName ?? `env:${source.var}`;
      pushEnvCredential(resolutions, deps.environment, source.var, sourceName);
      continue;
    }
    if (source.type === "pi") {
      const sourceName = source.sourceName ?? `pi:${source.providerId}`;
      if (!cachedPiPath) {
        cachedPiPath = deps.piAuthPath();
        cachedPiRead = readJsonFileResult(cachedPiPath);
      }
      const piPath = cachedPiPath;
      pushPiReadCredential(
        resolutions,
        cachedPiRead!,
        sourceName,
        piPath,
        (value) =>
          extractPiCredential(value, source.providerId, sourceName, piPath),
      );
      continue;
    }
    if (source.type === "json-file") {
      const filePath = expandHome(source.path);
      const sourceName = source.sourceName ?? `file:${source.path}`;
      const result = readJsonFileResult(filePath);
      if (result.status === "missing") {
        resolutions.push({
          status: "missing",
          source: sourceName,
          path: filePath,
        });
      } else if (result.status === "invalid") {
        resolutions.push({
          status: result.error === "file_read_error" ? "error" : "invalid",
          source: sourceName,
          path: filePath,
        });
      } else {
        const extracted = extractAtPath(result.value, source.pointer);
        const secret = usableLiteralSecret(extracted);
        if (secret) {
          resolutions.push({
            status: "available",
            key: secret,
            source: sourceName,
            path: filePath,
          });
        } else if (extracted === undefined || extracted === null) {
          resolutions.push({
            status: "missing",
            source: sourceName,
            path: filePath,
          });
        } else {
          resolutions.push({
            status: "invalid",
            source: sourceName,
            path: filePath,
          });
        }
      }
    }
  }

  return resolutions;
}

function extractPiCredential(
  value: unknown,
  piProviderId: string,
  source: string,
  path: string,
): EnvPiCredentialResolution {
  const classified = classifyPiAuthEntry(value, piProviderId);
  if (classified.status === "missing") {
    return { status: "missing", source, path };
  }
  if (classified.status === "invalid") {
    return { status: "invalid", source, path };
  }
  const key =
    classified.entry.type === "api_key"
      ? usableLiteralSecret(classified.entry.key)
      : classified.entry.type === "oauth"
        ? usableLiteralSecret(classified.entry.access)
        : undefined;
  return key
    ? { status: "available", key, source, path }
    : { status: "invalid", source, path };
}

async function inspectDeclarativeAuth(
  manifest: ProviderManifest,
  deps: DeclarativeDependencies,
): Promise<AuthProviderReport> {
  const resolutions = resolveManifestCredentials(manifest.auth ?? [], deps);
  const report = inspectEnvPiAuth(manifest.id, resolutions);
  return {
    ...report,
    sources: report.sources.map((source) =>
      source.status === "available" ||
      source.status === "invalid" ||
      source.status === "error"
        ? { ...source, credentialPresent: true }
        : source,
    ),
  };
}

async function fetchAuthOnlyQuota(
  manifest: ProviderManifest,
  deps: DeclarativeDependencies,
): Promise<ProviderQuota> {
  const attempts: SourceAttempt[] = [];
  let failure: KeyCredentialFailure | undefined;

  for (const resolution of resolveManifestCredentials(
    manifest.auth ?? [],
    deps,
  )) {
    if (resolution.status === "available") {
      attempts.push({ source: resolution.source, status: "success" });
      return {
        provider: manifest.id,
        label: manifest.label,
        source: "api",
        windows: [],
        state: {
          status: "fresh",
          stale: false,
          authStatus: "usable",
          refreshedAt: new Date(deps.now()).toISOString(),
          sourcesTried: sourceNames(attempts),
        },
        attempts,
      };
    }

    const local = keyCredentialFailure(manifest.id, resolution);
    attempts.push({
      source: resolution.source,
      status: resolution.status === "missing" ? "skipped" : "failed",
      error: local.error,
      ...(resolution.status === "invalid" || resolution.status === "error"
        ? { credentialPresent: true }
        : {}),
    });
    failure = preferCredentialFailure(failure, local);
  }

  const final = failure ?? {
    status: "auth_required" as const,
    error: `${manifest.id}_credential_unavailable`,
  };
  return failedProvider({
    provider: manifest.id,
    label: manifest.label,
    status: final.status,
    error: final.error,
    source: "unavailable",
    sourcesTried: sourceNames(attempts),
    attempts,
  });
}

async function fetchHttpJsonQuota(
  manifest: ProviderManifest,
  deps: DeclarativeDependencies,
): Promise<ProviderQuota> {
  const request = manifest.request!;
  const responseSpec = manifest.response!;
  const attempts: SourceAttempt[] = [];
  let finalFailure: KeyCredentialFailure | undefined;

  for (const resolution of resolveManifestCredentials(
    manifest.auth ?? [],
    deps,
  )) {
    if (resolution.status !== "available") {
      const failure = keyCredentialFailure(manifest.id, resolution);
      attempts.push({
        source: resolution.source,
        status: resolution.status === "missing" ? "skipped" : "failed",
        error: failure.error,
        ...(resolution.status === "invalid" || resolution.status === "error"
          ? { credentialPresent: true }
          : {}),
      });
      finalFailure = preferCredentialFailure(finalFailure, failure);
      continue;
    }

    try {
      const payload = await executeHttpJsonRequest(
        request,
        resolution.key,
        deps.fetch,
      );
      const parsed = parseHttpJsonResponse(payload, responseSpec);
      attempts.push({ source: resolution.source, status: "success" });
      return successProvider({
        provider: manifest.id,
        label: manifest.label,
        source: "api",
        ...(parsed.plan ? { plan: parsed.plan } : {}),
        ...(parsed.accountId
          ? {
              account: {
                accountId: parsed.accountId,
                identityStatus: "unverified" as const,
              },
            }
          : {}),
        windows: parsed.windows,
        ...(parsed.credits ? { credits: parsed.credits } : {}),
        refreshedAt: new Date(deps.now()).toISOString(),
        sourcesTried: sourceNames(attempts),
        attempts,
      });
    } catch (error) {
      const code = errorCode(error);
      attempts.push({
        source: resolution.source,
        status: "failed",
        error: code,
      });
      if (code === "provider_auth_rejected") {
        finalFailure = preferRemoteAuthFailure(finalFailure, code);
        continue;
      }
      return failedProvider({
        provider: manifest.id,
        label: manifest.label,
        status: statusFromRequestError(code),
        error: code,
        source: "unavailable",
        retryAfter:
          error instanceof KeyEndpointError ? error.retryAfter : undefined,
        sourcesTried: sourceNames(attempts),
        attempts,
      });
    }
  }

  const failure = finalFailure ?? {
    status: "auth_required" as const,
    error: `${manifest.id}_credential_unavailable`,
  };
  return failedProvider({
    provider: manifest.id,
    label: manifest.label,
    status: failure.status,
    error: failure.error,
    source: "unavailable",
    sourcesTried: sourceNames(attempts),
    attempts,
  });
}

async function executeHttpJsonRequest(
  request: HttpRequestManifest,
  credential: string,
  fetchFn: typeof providerFetch,
): Promise<unknown> {
  const timeoutMs = request.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  let usedCredential = false;
  for (const [key, value] of Object.entries(request.headers ?? {})) {
    if (value.includes("{{credential}}")) {
      usedCredential = true;
      headers[key] = value.replaceAll("{{credential}}", credential);
    } else {
      headers[key] = value;
    }
  }
  if (!usedCredential) {
    headers.Authorization = `Bearer ${credential}`;
  }
  let body: string | undefined;
  if (request.method === "POST" && request.body !== undefined) {
    body = JSON.stringify(request.body);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
      headers["Content-Type"] = "application/json";
    }
  }

  let response: Response;
  try {
    response = await fetchFn(request.url, {
      method: request.method ?? "GET",
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    if (isTimeoutError(error)) throw new KeyEndpointError("request_timeout");
    throw new KeyEndpointError("request_failed");
  }

  if (response.status >= 300 && response.status < 400) {
    await cancelBody(response);
    throw new KeyEndpointError("unexpected_redirect");
  }
  if (response.status === 401 || response.status === 403) {
    await cancelBody(response);
    throw new KeyEndpointError("provider_auth_rejected");
  }
  if (response.status === 429) {
    const retryAfter = parseRetryAfterHeader(
      response.headers.get("retry-after"),
    );
    await cancelBody(response);
    throw new KeyEndpointError("provider_rate_limited", retryAfter);
  }
  if (!response.ok) {
    await cancelBody(response);
    throw new KeyEndpointError(`http_${response.status}`);
  }

  const text = await readBoundedText(response, RESPONSE_LIMIT_BYTES);
  try {
    return JSON.parse(text);
  } catch {
    throw new KeyEndpointError("invalid_json");
  }
}

export function parseHttpJsonResponse(
  payload: unknown,
  spec: HttpResponseManifest,
): {
  plan?: string;
  accountId?: string;
  credits?: ProviderQuota["credits"];
  windows: QuotaWindow[];
} {
  if (!payload || typeof payload !== "object") {
    throw new KeyEndpointError("invalid_payload");
  }
  const plan = spec.plan ? extractString(payload, spec.plan) : undefined;
  const accountId = spec.accountId
    ? extractString(payload, spec.accountId)
    : undefined;
  const credits = spec.credits
    ? extractCredits(payload, spec.credits)
    : undefined;

  const windows: QuotaWindow[] = [];
  for (const windowSpec of spec.windows ?? []) {
    const built = buildWindowFromSpec(payload, windowSpec);
    if (built) windows.push(built);
  }
  if (spec.windowList) {
    windows.push(...buildWindowsFromList(payload, spec.windowList));
  }

  return {
    ...(plan ? { plan } : {}),
    ...(accountId ? { accountId } : {}),
    ...(credits ? { credits } : {}),
    windows,
  };
}

function extractCredits(
  payload: unknown,
  spec: CreditsExtractor,
): ProviderQuota["credits"] | undefined {
  if (spec.unlimited) {
    const raw = extractAtPath(payload, spec.unlimited.path);
    const isUnlimited =
      spec.unlimited.equals !== undefined
        ? raw === spec.unlimited.equals
        : Boolean(raw);
    if (isUnlimited) {
      return { unlimited: true, unit: spec.unit ?? "usd" };
    }
  }
  if (spec.remaining) {
    const remaining = extractNumber(payload, spec.remaining);
    if (remaining !== undefined) {
      return { remaining, unit: spec.unit ?? "usd" };
    }
  }
  if (spec.array) {
    const list = extractAtPath(payload, spec.array.path);
    if (Array.isArray(list)) {
      for (const expected of spec.array.matchValues) {
        const row = list.find(
          (item) =>
            item &&
            typeof item === "object" &&
            extractAtPath(item, spec.array!.matchField) === expected,
        );
        if (!row) continue;
        const amount = extractNumber(row, { path: spec.array.amountPath });
        if (amount !== undefined) {
          const unit = spec.array.unitMap?.[expected] ?? spec.unit ?? "credits";
          return { remaining: amount, unit };
        }
      }
    }
  }
  return undefined;
}

function buildWindowFromSpec(
  root: unknown,
  spec: WindowExtractor,
): QuotaWindow | undefined {
  const { percentUsed, percentRemaining } = resolvePercentages(root, spec);
  const spentUsd = spec.spentUsd
    ? extractNumber(root, spec.spentUsd)
    : undefined;
  const limitUsd = spec.limitUsd
    ? extractNumber(root, spec.limitUsd)
    : undefined;
  const windowSeconds =
    typeof spec.windowSeconds === "number"
      ? spec.windowSeconds
      : spec.windowSeconds
        ? extractNumber(root, spec.windowSeconds)
        : undefined;
  const startsAt = spec.startsAt
    ? parseEpochOrIso(extractAtPath(root, spec.startsAt.path))
    : undefined;
  const resetsAt = spec.resetsAt
    ? parseEpochOrIso(extractAtPath(root, spec.resetsAt.path))
    : undefined;
  const resetText = spec.resetText
    ? extractString(root, spec.resetText)
    : undefined;

  if (
    percentUsed === undefined &&
    percentRemaining === undefined &&
    spentUsd === undefined &&
    limitUsd === undefined
  ) {
    return undefined;
  }

  return {
    id: spec.id,
    label: spec.label,
    kind: spec.kind,
    ...(percentUsed !== undefined ? { percentUsed } : {}),
    ...(percentRemaining !== undefined ? { percentRemaining } : {}),
    ...(spentUsd !== undefined ? { spentUsd } : {}),
    ...(limitUsd !== undefined ? { limitUsd } : {}),
    ...(windowSeconds !== undefined && windowSeconds > 0
      ? { windowSeconds }
      : {}),
    ...(startsAt ? { startsAt } : {}),
    ...(resetsAt ? { resetsAt } : {}),
    ...(resetText ? { resetText } : {}),
  };
}

function buildWindowsFromList(
  payload: unknown,
  spec: WindowListExtractor,
): QuotaWindow[] {
  const rawList = extractAtPath(payload, spec.path);
  if (!Array.isArray(rawList)) return [];
  const windows: QuotaWindow[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rawId = extractString(item, { path: spec.idPath });
    if (!rawId) continue;
    const id = spec.idPrefix ? `${spec.idPrefix}${rawId}` : rawId;
    const label =
      (spec.labelPath
        ? extractString(item, { path: spec.labelPath })
        : undefined) ?? rawId;
    const built = buildWindowFromSpec(item, {
      id,
      label,
      kind: spec.kind ?? "model",
      percentUsed: spec.percentUsed,
      percentRemaining: spec.percentRemaining,
      used: spec.used,
      remaining: spec.remaining,
      limit: spec.limit,
      windowSeconds: spec.windowSeconds,
      startsAt: spec.startsAt,
      resetsAt: spec.resetsAt,
      resetText: spec.resetText,
    });
    if (built) windows.push(built);
  }
  return windows;
}

function resolvePercentages(
  root: unknown,
  spec: Pick<
    WindowExtractor,
    "percentUsed" | "percentRemaining" | "used" | "remaining" | "limit"
  >,
): { percentUsed?: number; percentRemaining?: number } {
  let percentUsed = spec.percentUsed
    ? extractPercent(root, spec.percentUsed)
    : undefined;
  let percentRemaining = spec.percentRemaining
    ? extractPercent(root, spec.percentRemaining)
    : undefined;

  if (percentUsed === undefined && percentRemaining === undefined) {
    const limit = spec.limit ? extractNumber(root, spec.limit) : undefined;
    const used = spec.used ? extractNumber(root, spec.used) : undefined;
    const remaining = spec.remaining
      ? extractNumber(root, spec.remaining)
      : undefined;
    if (limit !== undefined && limit > 0) {
      if (remaining !== undefined) {
        percentRemaining = clampPercent((remaining / limit) * 100);
        percentUsed = clampPercent(100 - percentRemaining);
      } else if (used !== undefined) {
        percentUsed = clampPercent((used / limit) * 100);
        percentRemaining = clampPercent(100 - percentUsed);
      }
    }
  } else if (percentUsed !== undefined && percentRemaining === undefined) {
    percentRemaining = clampPercent(100 - percentUsed);
  } else if (percentRemaining !== undefined && percentUsed === undefined) {
    percentUsed = clampPercent(100 - percentRemaining);
  }

  return { percentUsed, percentRemaining };
}

function extractPercent(
  root: unknown,
  extractor: ValueExtractor,
): number | undefined {
  const num = extractNumber(root, extractor);
  if (num === undefined) return undefined;
  const scaled = extractor.scale === "fraction" ? num * 100 : num;
  return clampPercent(scaled);
}

function extractNumber(
  root: unknown,
  extractor: ValueExtractor,
): number | undefined {
  const raw = extractAtPath(root, extractor.path);
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parsed = Number(raw.trim());
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function extractString(
  root: unknown,
  extractor: ValueExtractor,
): string | undefined {
  const raw = extractAtPath(root, extractor.path);
  if (typeof raw === "string" && raw.trim().length > 0) return raw.trim();
  return undefined;
}

function parseRetryAfterHeader(value: string | null): string | undefined {
  if (!value) return undefined;
  const seconds = Number(value.trim());
  if (Number.isFinite(seconds) && seconds >= 0) {
    return new Date(Date.now() + seconds * 1000).toISOString();
  }
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp)
    ? new Date(timestamp).toISOString()
    : undefined;
}

function isTimeoutError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" || error.name === "AbortError")
  );
}

async function cancelBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // Best-effort cleanup.
  }
}

async function readBoundedText(
  response: Response,
  limitBytes: number,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limitBytes) {
        await reader.cancel();
        throw new KeyEndpointError("response_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(combined);
}
