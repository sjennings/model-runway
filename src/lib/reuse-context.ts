import { createHash } from "node:crypto";
import { homedir, userInfo } from "node:os";

/**
 * Every environment variable a provider consults to choose which profile,
 * credential store, credential, CLI, or deployment it reads. Fresh reuse
 * serves a cached reading only to a process whose values for all of these
 * match the process that took it, so one profile's reading never answers for
 * another.
 */
export const CREDENTIAL_SELECTION_ENV = [
  "HOME",
  "USERPROFILE",
  "USER",
  "APPDATA",
  "LOCALAPPDATA",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "MODEL_RUNWAY_PROVIDERS_DIR",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
  "CODEX_HOME",
  "MODEL_RUNWAY_CODEX_BINARY",
  "PI_CODING_AGENT_DIR",
  "GROK_AUTH",
  "GROK_AUTH_JSON",
  "GROK_AUTH_PATH",
  "GROK_HOME",
  "KIMI_CODE_HOME",
  "MODEL_RUNWAY_OPENCODE_GO_PI_AUTH",
  "OPENCODE_DB",
  "MINIMAX_API_KEY",
  "MINIMAX_BASE_URL",
  "MMX_CONFIG_DIR",
  "MIMO_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
] as const;

let dynamicCredentialEnvVars: string[] = [];

/**
 * Register additional credential env vars declared by user-defined provider
 * JSON manifests so fresh-reuse cache isolation covers them automatically.
 */
export function setDynamicCredentialEnvVars(vars: readonly string[]): void {
  const builtin = new Set<string>(CREDENTIAL_SELECTION_ENV);
  dynamicCredentialEnvVars = [...new Set(vars)]
    .filter((name) => !builtin.has(name))
    .sort();
}

export function reuseContextId(
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const names: readonly string[] = [
    ...CREDENTIAL_SELECTION_ENV,
    ...dynamicCredentialEnvVars,
  ];
  return createHash("sha256")
    .update(
      JSON.stringify([
        "reuse-context-v1",
        homedir(),
        currentUsername(),
        names.map((name) => environment[name] ?? null),
      ]),
    )
    .digest("hex");
}

function currentUsername(): string | null {
  try {
    return userInfo().username;
  } catch {
    return null;
  }
}
