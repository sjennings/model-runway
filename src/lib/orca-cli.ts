import { execFileText } from "./process.js";

/**
 * One call to `orca agent models --agent <agent> --json`. Kept behind its own
 * module so the Orca launch check can be exercised with a mocked query and no
 * real Orca on the host.
 */
export type OrcaAgentModelsQuery = {
  /** Orca agent id, e.g. `pi`, `claude`, `antigravity`, `kimi`, `mimo-code`. */
  agent: string;
  /** The `orca` binary (or an absolute path to it). */
  orca: string;
  /** Wall-clock bound for the whole call. */
  timeoutMs: number;
};

/**
 * Run the query and return its stdout. Rejects when `orca` is missing, the
 * call fails, or it exceeds `timeoutMs`; the caller treats every rejection as
 * "cannot check" and fails open.
 */
export function queryOrcaAgentModels(
  query: OrcaAgentModelsQuery,
): Promise<string> {
  return execFileText(
    query.orca,
    ["agent", "models", "--agent", query.agent, "--json"],
    query.timeoutMs,
    // A model list is a few tens of kilobytes; keep the buffer modest.
    { maxBufferBytes: 8 * 1024 * 1024 },
  );
}
