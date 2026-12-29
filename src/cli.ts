import {
  authCommand,
  importBenchmarkCommand,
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
  return `usage: model-runway [quota|auth|models|select|import-benchmark|release|reservations|reject|rejections] [flags]

commands:
  quota (default)   Report local quota windows, pace, and runway
  auth              Inspect local auth sources without printing secrets
  models            Join capabilities.md ratings with live provider quota
  select            Pick a ready model by capability, tier, runway, and cost
  import-benchmark  Turn local benchmark results into an overlay file:
                    <file> --format local [--output <file>] [--tier-cutoffs <s,a,b>]
                    [--min-tasks <n>] [--capabilities <file|url>] [--json]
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
                            Minimum capability tier (S highest .. C lowest; input
                            tiers are S-C only, F is output-only for superseded)
  --capabilities <file|url> Override capabilities.md path or URL
                            (env: MODEL_RUNWAY_CAPABILITIES)
  --overlay <file>          Load an extra overlay file (models, select; repeatable)
  --no-overlays             Load no overlays at all (models, select; cannot combine
                            with --overlay, and gets past an invalid overlay file)
  --sort <tier|score|runway>
  --allow-downgrade         select: allow lower tiers when none meet --tier;
                            tier F ranks after every S-C model (stale or fresh)
  --allow-stale
  --min-runway <dur>
  --seed <n>
  --effort <level>          select: fixed effort (none..max) instead of comparing
  --effort-policy <policy>  select: efficient, balanced, or quality
  --reserve                 select: hold quota on the pick for parallel dispatch
  --dispatch <id>           select: name the hold (implies --reserve)
  --no-discovery            select: skip the agent CLI model-list check
  --format <name>           import-benchmark: results format (only "local")
  --output <file>           import-benchmark: write overlay to this path instead of
                            <overlay dir>/<axis>.json
  --tier-cutoffs <s,a,b>    import-benchmark: S/A/B score cutoffs (default 85,70,50)
  --min-tasks <n>           import-benchmark: minimum distinct tasks before a rating
                            stops being provisional (default 10)
  -h, --help
  -v, --version

overlays and effort comparison (models and select):
  Overlay files load in order (later overrides same slug/effort/axis):
    1. *.json in $MODEL_RUNWAY_OVERLAYS_DIR, else <config dir>/overlays (sorted)
    2. capabilities.overlays in config.json
    3. $MODEL_RUNWAY_OVERLAYS (comma- or path-delimited list of files)
    4. each --overlay <file> flag
  An invalid overlay file fails models and select with VALIDATION_ERROR; pass
  --no-overlays to skip all overlays. models lists the published row plus one row
  per measured effort, and models and select both report loaded overlays.

  With overlays and neither --effort/--effort-policy nor selection.effortPolicy in
  config.json, select compares each measured effort (plus the published rating
  unless its effort was measured) and keeps the cheaper effort at the tier.
  Setting effortPolicy in config.json (even "balanced") turns that comparison off:
  select uses the measured rating at the policy target effort, else the published
  rating, else the nearest measured effort on an axis with no published rating.
  --effort uses the rating at the launch effort or the published rating; a model
  with measured efforts but no usable rating on the axis is excluded with cause
  not_measured. Within each compared set, cost is task cost only when every
  candidate has one, otherwise blended price when any candidate has one (task cost
  if none has blended price, else none).
  Per-effort launch IDs: set capabilities.modelOverrides[].effortIds in config.json
  (e.g. { "id": "base-id", "effortIds": { "medium": "m-id", "high": "h-id" } }).

superseded model versions (models and select):
  Among models resolved for one provider, an older version superseded by a newer
  catalog version of the same lab and family gets output-only tier F (below C) on
  every axis, for published and overlay-measured ratings. F never meets --tier:
  strict select excludes it as below_tier (probed and unprobed) and skips probing
  providers with no other tier-eligible models; --allow-downgrade ranks F after
  every S-C model (stale or fresh). models lists superseded rows last in
  tier/default order, hides them under --tier C+, and shows F and supersededBy in
  TOON/JSON. Version is the first number plus optional 1-2 digit . or - minor
  (5.10 > 5.9, 5 = 5.0); family is the rest minus trailing -preview and trailing
  MMDD, YYYYMMDD or YYYY-MM-DD release date (equal versions: both full dates by
  year/date, otherwise month/day <6 months ahead wins; only one dated = tie not
  broken; 27b sizes stay in family; no version = never superseded).
  Overlay-only models never supersede.
  capabilities.md and its cache are not modified; F is invalid as input tier.

import-benchmark (only --format local):
  Input JSON: { "schemaVersion": 1, "axis": "demo_axis", "runId": "run-1",
    "results": [{ "model": "lab/model:effort", "taskId": "t1", "passed": true,
                  "score": 0.9, "costUsd": 0.1 }] }
  Score is 100 * mean of score (1 or 0 from passed when score is absent), rounded
  to 2 decimals. Task cost is written only when every result has costUsd (mean,
  6 decimals). Tiers use cutoffs 85,70,50 (S,A,B; else C). Ratings covering fewer
  than --min-tasks (default 10) distinct taskIds are marked provisional. Re-import
  replaces the same slug/effort/axis in <overlay dir>/<axis>.json and keeps the rest.
  A custom --output outside the overlay directory (or with a hidden or non-.json
  name) must be passed with --overlay or listed in capabilities.overlays.
  Example overlay file (loaded from the overlay directory or via --overlay):
  { "schemaVersion": 1, "name": "My overlay", "source": "local:example",
    "entries": [{ "slug": "lab/model", "effort": "medium",
                  "ratings": { "demo_axis": { "tier": "A", "score": 82 } },
                  "axisAverageTaskCost": { "demo_axis": 0.25 } }] }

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
  model-runway import-benchmark results.json --format local --json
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
  "import-benchmark",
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
      case "import-benchmark":
        output = await importBenchmarkCommand(rest, context);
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
  "--format",
  "--output",
  "--tier-cutoffs",
  "--min-tasks",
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
