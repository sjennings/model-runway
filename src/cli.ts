import {
  authCommand,
  modelsCommand,
  quotaCommand,
  rejectCommand,
  rejectionsCommand,
  releaseCommand,
  reservationsCommand,
  selectCommand,
  type QuotaContext,
} from "./commands.js";
import { CliError, formatCliError } from "./errors.js";
import { registeredProviderIds } from "./providers/index.js";
import { VERSION } from "./version.js";

export const DESCRIPTION =
  "Report local agent-provider quota windows and select models by capability and headroom.";

export function renderTopHelp(): string {
  return `usage: model-runway [quota|auth|models|select|release|reservations|reject|rejections] [flags]

commands:
  quota (default)   Report local quota windows, pace, and runway
  auth              Inspect local auth sources without printing secrets
  models            Join capabilities.md ratings with live provider quota
  select            Pick a ready model by capability, tier, runway, and cost
  release           End a select --reserve hold: <id>, --dispatch <id>, or --all
  reservations      List active select --reserve holds
  reject            Record that an agent refused a model (--provider, --model,
                    --message <text> | --from-output <file|->, --for <dur>; --clear)
  rejections        List active model refusals

flags:
  --provider <${registeredProviderIds().join(",")}>
  --json            Emit normalized JSON output
  --full            Include full audit windows, pace inputs, and attempts
  --tui             Render live interactive terminal dashboard (r refresh, q quit)
  --refresh <dur>   Live TUI refresh interval (30s-24h, default 5m)
  --once            Render a single TUI frame and exit
  --all             Expand not-set-up providers in TUI
  --theme <mode>    TUI palette: light, dark, or system (env: MODEL_RUNWAY_THEME)
  --max-age <dur>   Reuse cached readings up to duration (0-1h, env: MODEL_RUNWAY_MAX_AGE)
  --allow-keychain-prompt
  --allow-claude-inference
  --no-credential-refresh
  --profile-only
  --capability <axis>       Capability axis (e.g. software_eng, architecture, global)
  --tier, --min-tier <S|A|B|C>
                            Minimum capability tier (S highest .. C lowest)
  --capabilities <file|url> Override capabilities.md path or URL
                            (env: MODEL_RUNWAY_CAPABILITIES)
  --sort <tier|score|runway>
  --allow-downgrade
  --allow-stale
  --min-runway <dur>
  --seed <n>
  --effort <level>          select: fixed effort (none..max) instead of the policy
  --effort-policy <policy>  select: efficient, balanced, or quality
  --reserve                 select: hold quota on the pick for parallel dispatch
  --dispatch <id>           select: name the hold (implies --reserve)
  --no-discovery            select: skip the agent CLI model-list check
  -h, --help
  -v, --version

custom providers:
  Drop JSON manifests into ~/.config/model-runway/providers/ (or $MODEL_RUNWAY_PROVIDERS_DIR).
  See docs/PROVIDERS.md for the schema and examples.

examples:
  model-runway
  model-runway --tui
  model-runway --json --max-age 90s
  model-runway --provider claude,codex,agy,zai,kimi
  model-runway auth
  model-runway models --capability software_eng --tier A --sort tier
  model-runway select --capability software_eng --tier A --json
  model-runway select --capability architecture --tier S --dispatch task-42 --json
  model-runway release --dispatch task-42
`;
}

type WritableStreamLike = { write: (chunk: string) => unknown };

type MainOptions = {
  argv?: string[];
  stdout?: WritableStreamLike;
  stderr?: WritableStreamLike;
  binPath?: string;
};

const COMMANDS = new Set([
  "quota",
  "auth",
  "models",
  "select",
  "release",
  "reservations",
  "reject",
  "rejections",
]);

export async function main(options: MainOptions = {}): Promise<void> {
  const binPath = options.binPath ?? process.argv[1] ?? "model-runway";
  const stdout = options.stdout ?? process.stdout;
  const stderr =
    options.stderr ?? (options.stdout ? options.stdout : process.stderr);
  const argv = normalizeArgv(options.argv ?? process.argv.slice(2));

  const writeLine = (stream: WritableStreamLike, text: string): void => {
    if (!text) return;
    stream.write(text.endsWith("\n") ? text : `${text}\n`);
  };

  const first = argv[0];
  if (first === "--help" || first === "-h") {
    writeLine(stdout, renderTopHelp());
    return;
  }
  if (first === "-v" || first === "-V" || first === "--version") {
    writeLine(stdout, VERSION);
    return;
  }

  const context: QuotaContext = { binPath };
  const commandName = first;
  const rest = argv.slice(1);

  try {
    if (!COMMANDS.has(commandName)) {
      throw new CliError(
        `Unknown command: ${commandName}`,
        "VALIDATION_ERROR",
        ["Run `model-runway --help` to see available commands"],
      );
    }
    let output: string;
    switch (commandName) {
      case "quota":
        output = await quotaCommand(rest, context);
        break;
      case "auth":
        output = await authCommand(rest, context);
        break;
      case "models":
        output = await modelsCommand(rest, context);
        break;
      case "select":
        output = await selectCommand(rest, context);
        break;
      case "release":
        output = releaseCommand(rest);
        break;
      case "reservations":
        output = reservationsCommand(rest);
        break;
      case "reject":
        output = rejectCommand(rest);
        break;
      case "rejections":
        output = rejectionsCommand(rest);
        break;
      default:
        throw new CliError(
          `Unknown command: ${commandName}`,
          "VALIDATION_ERROR",
          ["Run `model-runway --help` to see available commands"],
        );
    }
    writeLine(stdout, output);
  } catch (error) {
    if (error instanceof CliError) {
      stderr.write(formatCliError(error));
      process.exitCode = error.code === "VALIDATION_ERROR" ? 2 : 1;
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    stderr.write(`error: ${message}\n`);
    process.exitCode = 1;
  }
}

export function normalizeArgv(raw: string[]): string[] {
  if (raw[0] === "--") raw = raw.slice(1);
  if (raw.length === 0) return ["quota"];
  if (findTopFlag(raw, (arg) => arg === "--help" || arg === "-h") >= 0) {
    return ["--help"];
  }
  const versionIndex = findTopFlag(raw, isVersionFlag);
  if (versionIndex >= 0) {
    return [raw[versionIndex]];
  }
  const commandIndex = findCommand(raw);
  if (commandIndex > 0) {
    return [
      raw[commandIndex],
      ...raw.slice(0, commandIndex),
      ...raw.slice(commandIndex + 1),
    ];
  }
  const first = raw[0];
  if (raw.length === 1 && isTopLevelFlag(first)) {
    return raw;
  }
  if (COMMANDS.has(first)) {
    return raw;
  }
  if (first.startsWith("-")) {
    return ["quota", ...raw];
  }
  return raw;
}

function isTopLevelFlag(flag: string): boolean {
  return flag === "--help" || flag === "-h" || isVersionFlag(flag);
}

function isVersionFlag(flag: string): boolean {
  return flag === "-v" || flag === "-V" || flag === "--version";
}

const VALUE_TAKING_FLAGS = new Set([
  "--provider",
  "--refresh",
  "--max-age",
  "--theme",
  "--sort",
  "--capability",
  "--tier",
  "--min-tier",
  "--capabilities",
  "--overlay",
  "--min-runway",
  "--seed",
  "--effort",
  "--effort-policy",
  "--dispatch",
  "--model",
  "--message",
  "--from-output",
  "--for",
]);

function findTopFlag(
  raw: string[],
  predicate: (arg: string) => boolean,
): number {
  for (let index = 0; index < raw.length; index++) {
    const arg = raw[index];
    if (VALUE_TAKING_FLAGS.has(arg)) {
      index++;
      continue;
    }
    if (predicate(arg)) return index;
  }
  return -1;
}

function findCommand(raw: string[]): number {
  for (let index = 0; index < raw.length; index++) {
    const arg = raw[index];
    if (VALUE_TAKING_FLAGS.has(arg)) {
      index++;
      continue;
    }
    if (COMMANDS.has(arg)) {
      return index;
    }
  }
  return -1;
}
