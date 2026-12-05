import { stateFilePath } from "./lib/fs.js";
import { readStateFile, updateStateFile } from "./lib/state-file.js";
import type { ProviderId } from "./types.js";

/**
 * An agent CLI refused a model at launch (unknown id, or not on this
 * account). `select` skips the model on that provider until the record
 * expires, so a dispatcher stops being handed a model it cannot launch.
 *
 * The refusal patterns are adapted from OrcaCompass (Apache-2.0),
 * `src/routing/rejection.ts`.
 */
export type Rejection = {
  provider: ProviderId;
  model: string;
  /** The agent's own words, trimmed; or the caller's note. */
  message: string;
  /** ISO time the refusal was recorded. */
  at: string;
  /** ISO time after which the model is offered again. */
  expiresAt: string;
};

type RejectionLedger = { version: 1; rejections: Rejection[] };

export const REJECTIONS_FILE = "rejections.json";
export const DEFAULT_REJECTION_TTL_SECONDS = 24 * 3600;

// Each agent CLI's words for "cannot use this model":
//   codex        The 'claude-opus-5-5' model is not supported when using Codex with a ChatGPT account.
//   claude       There's an issue with the selected model (gpt-6-terra). It may not exist or you may not have access to it.
//   cursor       Cannot use this model: claude-opus-9-9. Available models: auto, ...
//   grok         Couldn't set model 'grok-9-fake': Invalid params: "unknown model id".
//   agy          invalid model selection (--model "gemini-9-fake" ...): model gemini-9-fake is not recognized as a known model
//   opencode     Error: Model unavailable: openrouter/fake/nonexistent-9
const REFUSAL =
  /model is not supported|issue with the selected model|cannot use this model|couldn'?t set model|unknown model id|invalid model selection|not recognized as a known model|model unavailable|model not found|does not have access to model/i;

/**
 * The agent's line refusing `model`, if its output has one. The line must name
 * the model, so a worker's own output about other models never counts. Long
 * lines wrap, so each line is also tried joined with the next.
 */
export function findRejection(
  model: string,
  output: string | readonly string[],
): string | undefined {
  const lines = typeof output === "string" ? output.split(/\r?\n/) : output;
  const id = model.toLowerCase();
  const rows = lines.map((line) => line.trim());
  const refuses = (text: string) =>
    text.toLowerCase().includes(id) && REFUSAL.test(text);
  const single = rows.find(refuses);
  if (single) return cleanRefusal(single);
  for (let index = 0; index + 1 < rows.length; index++) {
    for (const text of [
      `${rows[index]}${rows[index + 1]}`,
      `${rows[index]} ${rows[index + 1]}`,
    ]) {
      if (refuses(text)) return cleanRefusal(text);
    }
  }
  return undefined;
}

/** Drop decoration ("■ ", "ERROR: "), a trailing model list, and a sentence cut off by wrapping. */
function cleanRefusal(line: string): string {
  const text = line
    .replace(/^[^\p{L}\p{N}]+/u, "")
    .replace(/^(error|warning):\s*/i, "")
    .split(/\s*Available models:/i)[0]!
    .trim()
    .replace(/([.!?]["')\]]?)\s+[^.!?]*$/, "$1");
  return text.length > 240 ? `${text.slice(0, 239)}…` : text;
}

function parseLedger(raw: unknown): RejectionLedger {
  const list =
    typeof raw === "object" && raw !== null && !Array.isArray(raw)
      ? (raw as { rejections?: unknown }).rejections
      : undefined;
  if (!Array.isArray(list)) return { version: 1 as const, rejections: [] };
  return {
    version: 1 as const,
    rejections: list.filter(
      (item): item is Rejection =>
        typeof item?.provider === "string" &&
        typeof item?.model === "string" &&
        typeof item?.message === "string" &&
        Number.isFinite(Date.parse(item?.at)) &&
        Number.isFinite(Date.parse(item?.expiresAt)),
    ),
  };
}

const isActive = (rejection: Rejection, now: number) =>
  Date.parse(rejection.expiresAt) > now;

export function rejectionsFile(): string {
  return stateFilePath(REJECTIONS_FILE);
}

/** Rejections that have not expired at `now`. */
export function activeRejections(
  now: number = Date.now(),
  file: string = rejectionsFile(),
): Rejection[] {
  return readStateFile(file, parseLedger).rejections.filter((rejection) =>
    isActive(rejection, now),
  );
}

/** Record a refusal, replacing any earlier one for the same provider and model. */
export function recordRejection(
  input: {
    provider: ProviderId;
    model: string;
    message: string;
    ttlSeconds?: number;
  },
  now: number = Date.now(),
  file: string = rejectionsFile(),
): Rejection {
  const rejection: Rejection = {
    provider: input.provider,
    model: input.model,
    message: input.message,
    at: new Date(now).toISOString(),
    expiresAt: new Date(
      now + (input.ttlSeconds ?? DEFAULT_REJECTION_TTL_SECONDS) * 1000,
    ).toISOString(),
  };
  return updateStateFile(file, parseLedger, (ledger) => ({
    state: {
      version: 1 as const,
      rejections: [
        ...ledger.rejections.filter(
          (item) =>
            isActive(item, now) &&
            !(item.provider === input.provider && item.model === input.model),
        ),
        rejection,
      ],
    },
    result: rejection,
  }));
}

/**
 * Remove matching rejections (every one when neither filter is given) and any
 * that have expired. Returns how many active records were removed.
 */
export function clearRejections(
  filter: { provider?: ProviderId; model?: string },
  now: number = Date.now(),
  file: string = rejectionsFile(),
): number {
  return updateStateFile(file, parseLedger, (ledger) => {
    const active = ledger.rejections.filter((item) => isActive(item, now));
    const kept = active.filter(
      (item) =>
        !(
          (filter.provider === undefined ||
            item.provider === filter.provider) &&
          (filter.model === undefined || item.model === filter.model)
        ),
    );
    return {
      state: { version: 1 as const, rejections: kept },
      result: active.length - kept.length,
    };
  });
}
