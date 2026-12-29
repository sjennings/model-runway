# model-runway

Local quota tracking and headroom-based model selection for coding agents, including [BMad](https://github.com/bmad-code-org/BMAD-METHOD) and `herdr-core` workflows.

`model-runway` reads your existing local CLI credentials (`claude`, `codex`, `agy`, `pi`, and API-key env vars) and queries first-party usage endpoints directly from your machine. It never proxies requests, relays tokens, or mints credentials. From the raw usage windows, it computes effective remaining headroom, burn pace, and projected runway, and picks a ready model using [Prime Radiant's `capabilities.md`](https://primeradiant.com/model-capabilities/capabilities.md) with ordered fallbacks.

Output formats: aligned tables by default, `--json` for scripts and dispatchers, and `--tui` for a live terminal dashboard.

## Supported Providers

| Provider      | Auth / CLI Integration                                                 |
| ------------- | ---------------------------------------------------------------------- |
| `claude`      | Claude Code (`~/.claude` / macOS Keychain / `CLAUDE_CODE_OAUTH_TOKEN`) |
| `codex`       | Codex CLI (`~/.codex`) and `pi` (`openai-codex`)                       |
| `agy`         | Antigravity CLI                                                        |
| `zai`         | Z.AI / `pi` auth store                                                 |
| `kimi`        | Kimi Code CLI and `pi` auth store                                      |
| `opencode-go` | OpenCode 2.x SQLite DB / `auth.json` and opt-in `pi` (`opencode-go`)   |
| `deepseek`    | `DEEPSEEK_API_KEY` and `pi` auth store                                 |
| `grok`        | Grok CLI and `pi` (`xai`) auth store                                   |
| `minimax`     | MiniMax CLI / `MINIMAX_API_KEY` and `pi` auth store                    |
| `mimo`        | `MIMO_API_KEY` and `pi` auth store                                     |
| `openrouter`  | `OPENROUTER_API_KEY` and `pi` auth store                               |

## Installation

Requires Node.js >= 22.19 and `pnpm`:

```sh
pnpm install
pnpm run build
npm link
```

If pnpm's global bin directory is on your `PATH`, `pnpm link --global` works as well.

## Usage

```sh
# Compact quota report (omits providers that are not set up)
model-runway

# Live terminal dashboard (r to refresh, a to toggle absent providers, q to quit)
model-runway --tui

# Machine-readable JSON with 5-minute cache reuse
model-runway --json --max-age 5m

# Inspect local auth sources without printing secrets
model-runway auth

# Join capabilities.md ratings with live provider quota
model-runway models --capability software_eng --tier A --sort tier

# Select a ready model and ordered fallbacks for an agent dispatcher
model-runway select --capability software_eng --tier A --max-age 5m --json

# Import local benchmark results into an overlay, then compare efforts
model-runway import-benchmark results.json --format local --json
model-runway select --capability demo_axis --tier A --json
```

`model-runway select` fetches and caches [Prime Radiant's `capabilities.md`](https://primeradiant.com/model-capabilities/capabilities.md) (plus any benchmark overlays), filters out unhealthy or stale lanes and models below `--tier` / `--min-tier`, deduplicates models sharing a quota scope by cost, bands candidates by runway and spend priority, and returns the winning model plus ordered fallbacks. Within each set it compares costs on one measure: task cost only when every candidate in that set has one, otherwise blended price when any candidate has one (task cost if none has blended price, and none otherwise); candidates missing the chosen measure are ordered after those that have it and remain as fallbacks.

Pass `--full` to see `excluded` in JSON or terminal output. Models dropped during shared-scope deduplication have cause `shared_scope` and a `reason` naming the model kept for that scope (and `effort` when one model has several effort candidates). This also covers models dropped from the downgrade fallback list. When overlays measure efforts on an axis but a model has no usable rating at the requested or derived effort, `select` excludes it with cause `not_measured` (see [Benchmark Overlays and Per-Effort Selection](#benchmark-overlays-and-per-effort-selection)). When no model is selected, `excluded` is shown automatically.

### Dispatching Parallel Workers

`select` has four features for dispatchers that start several agents at once:

- **Reservations.** `--reserve` (or `--dispatch <id>`, which implies it) records a small hold on every quota window the picked model draws on. Later `select` calls add uncovered holds to those windows' usage before gating and ranking, so parallel workers do not all land on the same nearly full window. The response lists active holds under `held`. A hold ends when the window's reported usage grows enough to cover it, when it expires (`selection.reservationTtlSeconds`, default 2 h), or when you release it.
- **Effort.** Each pick carries an `effort`. When an overlay measures efforts on the requested axis and neither an effort nor an effort policy is set (by flag or `config.json`), `select` compares the model's measured efforts and keeps the cheaper one that meets the tier (see [Benchmark Overlays and Per-Effort Selection](#benchmark-overlays-and-per-effort-selection)). Otherwise, under the default `balanced` policy, `select` honors any per-axis or default effort recommendation published in `capabilities.md` (falling back to the tier-to-effort policy), snapped to what the model accepts. `null` means the model takes no effort setting. Pass `--effort <level>` for a fixed target or `--effort-policy <efficient|balanced|quality>`. To give each effort its own launch model ID, use `capabilities.modelOverrides[].effortIds` (documented under [Model Evaluation](#model-evaluation-capabilitiesmd-and-configuration-configjson)).
- **Launch refusals.** When an agent CLI refuses a model (unknown id, or not on the account), record it with `reject`. `select` then excludes that model with cause `rejected` for 24 hours (change this with `--for`).
- **Model discovery.** `select` reads the model lists that Codex, Claude Code, and grok cache on disk. A model that its CLI does not list is excluded with cause `not_offered`, and its listed efforts are used when `config.json` gives none. When a CLI has not written its cache, nothing is excluded for that provider. Pass `--no-discovery` to skip the check.
- **Orca launch check.** When `orca` is installed, `select` asks `orca agent models --agent <agent> --json` (once per agent per run) whether the agent that would launch each model lists it, using the same provider-to-agent and model-id mapping as orca-dispatch. An unlisted model is excluded with cause `not_listed` and the reason `Orca's <agent> does not list model <id>`; the `orcaModels` block of the response lists the agents queried, skips and fail-open notes. If `orca` is missing, slow (10s default) or unparsable, nothing is skipped. Turn it off with `{"orcaModels": {"enabled": false}}` in `config.json` (mapping keys: `providerAgents`, `piPrefix`, `piModelMap`, `agyModelMap`, `kimiNativeFallback`, `unlistedModelsAllowed`, `timeoutSeconds`, `orca`) or `MODEL_RUNWAY_ORCA_MODELS=0`. Providers with no known agent (deepseek, grok, ...) and agents started without `--model` (kimi's native agent, mimo-code) are not checked.

```sh
# Pick a model for task-42 and hold quota for it
model-runway select --capability software_eng --tier S --dispatch task-42 --json

# The worker failed to launch: record the refusal if its output contains one
model-runway reject --provider codex --model gpt-6.2-sol --from-output worker.log

# The worker finished
model-runway release --dispatch task-42

model-runway reservations   # active holds
model-runway rejections     # active refusals
```

The hold size, in percentage points per window, depends on the model's cost tier and effort:

| Cost tier  | low | medium | high | xhigh |
| ---------- | --- | ------ | ---- | ----- |
| `economy`  | 0.5 | 1      | 1.25 | 1.5   |
| `standard` | 1   | 1.5    | 1.75 | 2     |
| `premium`  | 1.5 | 2      | 2.5  | 3     |
| `xpremium` | 2   | 2.5    | 3    | 3.5   |

A model with no cost tier holds the `xpremium` row. `max` effort uses the `xhigh` column, and a model that takes no effort uses `medium`. Override individual cells with `selection.reservationBuffers`.

### Keychain Access (macOS)

`model-runway` skips macOS Keychain prompts by default. To grant access once:

```sh
model-runway --allow-keychain-prompt
```

Choose **Always Allow** on the macOS prompt so later non-interactive reads reuse the account-scoped grant.

### Model Evaluation (`capabilities.md`) and Configuration (`config.json`)

`models` and `select` evaluate models from [Prime Radiant's `capabilities.md`](https://primeradiant.com/model-capabilities/capabilities.md) — fetched and cached locally at `~/.cache/model-runway/capabilities-cache.json` (6-hour TTL with `ETag`/`If-Modified-Since` revalidation and offline stale-cache fallback). Override the source with `--capabilities <file|url>`, `MODEL_RUNWAY_CAPABILITIES`, or `capabilities.source` in `config.json`.

- **Axes:** Pass any calibrated axis name from `capabilities.md` (for example `global`, `software_eng`, `terminal_ops`, `architecture`, `perf_opt`, `ui_visual`, `research_synthesis`, `science_math`, `fast_grunt`) or its Section 3 short code (`sw`, `term`, `arch`, `perf`, `ui`, `res`, `math`, `fg`, etc.), or a benchmark overlay axis or its overlay short code (see below). `models` defaults to `global`.
- **Tiers:** Filter with `--tier <S|A|B|C>` (or `--min-tier <S|A|B|C>`), where `S` is top frontier and `C` is the lowest tier. Input tiers stay `S`, `A`, `B`, `C` only: `--tier F` and tier `F` in an overlay or `capabilities.md` are invalid. `F` is an output-only tier below `C` for superseded model versions (see below).
- **Prices & Cost Tiers:** Blended paid API prices (`$/1M` tokens, `(3 × input + output) / 4`) come directly from `capabilities.md` and automatically set each model's cost tier (`economy`, `standard`, `premium`, `xpremium`) for cost sub-banding and reservation buffers.
- **Provider Lab Mapping:** Bundled provider manifests in [`providers/`](providers/) map each native lab prefix to its provider (`anthropic` -> `claude`, `openai` -> `codex`, `google` -> `agy`, `xai` -> `grok`, `moonshotai` -> `kimi`, `zhipuai` -> `zai`, `minimax` -> `minimax`, `deepseek` -> `deepseek`, `xiaomi` -> `mimo`).

**Superseded model versions (`tier: "F"`).** Among the models matched to one provider, an older version is superseded when that provider also matches a newer version of the same lab and family from `capabilities.md`, before duplicate launch IDs are removed. It is superseded on every axis (even one where the newest version is unrated) and for overlay-measured ratings too: its effective tier becomes `F` (below `C`), `overallTier` becomes `F` when present, and JSON rows gain `supersededBy` (the newest version's slug) and `publishedTier` (the source tier). Score, price and task cost stay unchanged. Only catalog models supersede — overlay-only models can be superseded but never supersede. A model without a version (`gemini-helium`) is never superseded and supersedes nothing.

Family and version come from the slug's model name, never a hardcoded list. The version is the first number with an optional 1–2 digit minor after `.` or `-` (`claude-opus-5-6` → `5.6`, `gpt-6.3-astra` → `6.3`, `kimi-k3.2-flash` → `3.2`, `qwen4-max` → `4`), compared numerically (`5.10` > `5.9`, `5` = `5.0`). The family is the rest of the name (`claude-opus`, `gpt-astra`, `kimi-k-flash`, `qwen-max`), ignoring a trailing `-preview` and a trailing release date in `MMDD`, `YYYYMMDD` or `YYYY-MM-DD` form; parameter sizes (`27b`, `35b-a3b`, or `qwen3.8-27b` → family `qwen-27b`, version `3.8`) stay in the family. Thus `kimi-k3` and `kimi-k3.2-flash`, or `glm-5.4` and `glm-5.3-flash`, are different families. Equal versions break ties by release date when both carry one: full dates by year (then month/day), and `MMDD` (or mixed) dates by month/day with the one less than six months ahead newer (`0115` is newer than `1214`). If only one of two equal-version models has a date, neither supersedes the other. If every highest-version date is beaten by another in a circular comparison, none is demoted by date.

In `select`, `F` never meets any `--tier`, so superseded models are excluded with cause `below_tier` on probed and unprobed lanes alike. With `--allow-downgrade`, an `F` model comes after every `S`–`C` model (stale or fresh, even with `--allow-stale`) both as pick and in fallbacks, whatever its score, and never displaces a current model in a shared quota scope. A strict `select` does not probe a provider whose only models meeting `--tier` are superseded (existing short-circuits still apply). `models` lists superseded rows after others in the default and tier sorts, hides them under `--tier C` or higher, and shows `F` and `supersededBy` in TOON. Ratings in `capabilities.md` — and its local file and cache — are never modified.

Optional settings live at `~/.config/model-runway/config.json`:

```json
{
  "tui": {
    "show": "remaining"
  },
  "capabilities": {
    "ttlSeconds": 21600,
    "providers": {
      "openrouter": { "labs": ["*"], "idFormat": "slug" }
    },
    "modelOverrides": [
      {
        "provider": "agy",
        "slug": "google/gemini-4-neon",
        "id": "gemini-neon",
        "scope": "gemini",
        "effortIds": {
          "medium": "gemini-neon-med",
          "high": "gemini-neon-high"
        }
      }
    ]
  },
  "selection": {
    "minRunwaySeconds": 900,
    "minPercentRemaining": 5,
    "spendPriorityBands": { "surplus": 0.25, "tight": -0.25 },
    "costRelativeTolerance": 0.2,
    "costBands": [1, 5, 12],
    "reservationTtlSeconds": 7200
  }
}
```

Set `"tui": { "show": "used" }` to draw percent used instead of percent remaining. Palette precedence is `--theme <light|dark|system>` > `MODEL_RUNWAY_THEME` > `dark`.

- **`selection.effortPolicy`:** Sets the default tier-to-effort policy (`efficient`, `balanced`, or `quality`) when you want policy-driven effort selection. Setting `effortPolicy` in `config.json` — even to `"balanced"` — counts as an explicit effort policy for `select` and turns off comparing measured overlay efforts against each other (see below). `--effort` on the command line overrides it for that run; leave `effortPolicy` out of `config.json` (and omit `--effort-policy`) to compare efforts. Pass `--effort-policy <policy>` on one run to use a policy without storing it in `config.json`.
- **`capabilities.modelOverrides[].effortIds`:** Maps an effort name (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) to the launch model ID to use at that effort. Its keys define the model's supported efforts, and it cannot be combined with a non-empty `efforts` list. When `effortIds` is set, each effort launches under its own `effortIds` value rather than the base `id` (the example above launches `gemini-neon-med` at `medium` and `gemini-neon-high` at `high`, not `gemini-neon` itself); an effort may map to `id` if you want it launched under `id`. Rejection (`reject --model`), model discovery, and the Orca launch check all run against those per-effort launch IDs. Launch IDs already claimed by an earlier model on the same provider are skipped.

### Benchmark Overlays and Per-Effort Selection

Overlays add your own benchmark measurements to `models` and `select` without changing `capabilities.md`, its cache, or `config.json`. An overlay file is JSON with `schemaVersion: 1`, `name`, `source`, optional `updated` (for example `YYYY-MM-DD`), optional `axes` metadata (`title`, `description`, `shortCode`), and `entries`. Each entry names a `slug` (`lab/model`), an `effort` (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, or `max`), `ratings` per axis (`tier` of `S`/`A`/`B`/`C`, `score`, and optional `provisional`), and optional `axisAverageTaskCost` (USD per task, keyed by axis — a task cost applies only to the axis it was measured on).

For example, `<overlay dir>/demo-axis.json`:

```json
{
  "schemaVersion": 1,
  "name": "My local coding benchmark",
  "source": "local:my-run-1",
  "updated": "2026-12-30",
  "axes": {
    "demo_axis": { "title": "Demo coding axis", "shortCode": "demo" }
  },
  "entries": [
    {
      "slug": "anthropic/claude-fable-5-2",
      "effort": "medium",
      "ratings": {
        "demo_axis": { "tier": "A", "score": 82.5, "provisional": false }
      },
      "axisAverageTaskCost": { "demo_axis": 0.42 }
    }
  ]
}
```

**Where overlays load from, in order** (later files override earlier ones for the same slug, effort, and axis):

1. `*.json` (not starting with `.`) in `$MODEL_RUNWAY_OVERLAYS_DIR`, or else in the `overlays` folder of the model-runway config directory (`~/.config/model-runway/overlays` by default), sorted by filename. A missing directory is ignored with no error.
2. `capabilities.overlays` (an array of file paths) in `config.json`.
3. `$MODEL_RUNWAY_OVERLAYS`, a list of files separated by commas or the platform path delimiter (`:` on macOS/Linux, `;` on Windows).
4. Each `--overlay <file>` flag on `models` or `select` (repeatable), in flag order. Paths from config, environment, or flags expand a leading `~`.

`models` and `select` also accept an overlay `shortCode` from `axes` metadata as `--capability`.

**Invalid overlay files stop `models` and `select`.** A missing file named by `config.json`, an environment variable, or `--overlay` fails with `VALIDATION_ERROR` naming the file. Invalid JSON, a wrong `schemaVersion`, an invalid field value, two measurements for the same slug/effort/axis in one file, or a short code that collides with another axis or short code also fails with `VALIDATION_ERROR` naming the file and field. Axis names that are properties of `Object.prototype` (such as `__proto__` or `constructor`) are rejected with `VALIDATION_ERROR` in overlay `ratings`, `axisAverageTaskCost`, and `axes` keys and in results `axis` names. Every axis named in an entry's `axisAverageTaskCost` must also have a rating in that same entry's `ratings`, or the overlay fails with `VALIDATION_ERROR` naming that cost field (so a later file's cost can never attach to an earlier file's rating). Pass `--no-overlays` to load no overlay from any source and get past a broken file; `--no-overlays` cannot be combined with `--overlay`.

**How `models` shows overlays.** `models` lists each model's published row (no `effort` key in JSON) and one row per supported measured effort for that model, each with an `effort` field and that effort's measured rating and task cost. Both `models` and `select` report the `name`, `source`, and `updated` date of every loaded overlay in `overlays`. An overlay slug that `capabilities.md` does not list is offered through the providers that serve its lab and omits `overallScore`, `overallTier`, and `openWeights`. With `models --full`, entries that reach no launchable model for their slug and a supported effort (including a launch ID already taken by another slug, or an unsupported effort) are listed under `unmatchedOverlays`.

**How `select` compares efforts.** Ratings measured on one axis never change the published rating or an effort rating on another axis. `select` builds effort candidates as follows:

- **Neither `--effort` nor an effort policy is set** (neither `--effort-policy` nor `selection.effortPolicy` in `config.json`): each supported, measured effort on the axis is its own candidate, plus the published rating unless the effort it would launch at was measured. When several efforts of one model meet the tier in the same quota scope, `select` keeps the cheaper one; if costs are equal or unknown, it keeps the stronger rating. (Where the axis has no measured efforts, `select` behaves as before using published ratings and effort recommendations.)
- **`--effort <level>` is set:** `select` snaps the target to what the model supports and uses the measured rating at that launch effort, or else the published rating. If the model has measured ratings on the axis but none at a usable effort and no published rating on it, it is excluded with cause `not_measured`.
- **An effort policy is set by `--effort-policy` or `config.json` `selection.effortPolicy` (even `"balanced"`):** `select` behaves as with `--effort` for the policy's target effort, turning off effort comparison. If the axis has no published rating, it uses the measured effort nearest the policy's target by the usual effort-snapping rule (nearest lower supported measured effort, else the lowest higher one); a model with measured ratings on the axis but none usable and no published rating on it is excluded with cause `not_measured`.

Within a set that has several effort candidates for one model, excluded rows and `shared_scope` reasons carry `effort`, and `effort` breaks ties last.

**The cost rule.** Measured task cost is compared as `averageTaskCost` alongside blended API price, and one measure is chosen for each set `select` compares — each shared quota scope, the winning quota pool, and each fallback list:

1. Task cost when **every** candidate in the set has one.
2. Otherwise blended price when any candidate has one.
3. Otherwise task cost when any candidate has one, else no cost measure.

A candidate missing the chosen measure is ordered after the candidates that have it and stays in the fallback list. So importing task costs for only some models does not let a partial task-cost figure beat a complete one.

### Importing Local Benchmarks (`import-benchmark`)

`import-benchmark` turns local test results into an overlay file:

```sh
model-runway import-benchmark results.json --format local --json
model-runway import-benchmark results.json --format local --tier-cutoffs 90,75,55 --min-tasks 12
model-runway models --capability demo_axis
```

Only `--format local` is supported; any other value is rejected with `VALIDATION_ERROR` naming `local`. The results file has `schemaVersion: 1`, an `axis`, a `runId`, and a non-empty `results` array:

```json
{
  "schemaVersion": 1,
  "axis": "demo_axis",
  "runId": "local-2026-12-30-a",
  "results": [
    {
      "model": "openai/gpt-6.2-sol:medium",
      "taskId": "task-1",
      "passed": true,
      "score": 0.85,
      "costUsd": 0.12,
      "durationMs": 8400,
      "turns": 6
    },
    {
      "model": "openai/gpt-6.2-sol:medium",
      "taskId": "task-2",
      "passed": false,
      "costUsd": 0.18
    }
  ]
}
```

Each result item requires:

- `model` (`lab/model:effort`): split at the **last** colon. The suffix must be a valid effort name, and the part before it must be a valid overlay slug (`lab/model` with no extra effort suffix). For example, `openai/gpt-x:free:medium` means slug `openai/gpt-x:free` at effort `medium`.
- `taskId`: a non-empty task identifier.
- `passed`: always required and boolean, even when `score` is present.
- Optional `score` (number from `0` to `1`), `costUsd` (non-negative number), `durationMs`, and `turns` (non-negative numbers).

**Scoring, cost, tiers, and provisional marks:**

- For each `(slug, effort)` group, `score` is 100 times the mean of `score`, using `1` or `0` from `passed` when a result has no `score`, rounded to 2 decimals. Repeated `taskId` values are separate trials and all count in the mean.
- `costUsd` is averaged (rounded to 6 decimals) and written as the axis task cost only when **every** result for that model and effort has `costUsd`; if any result lacks it, no task cost is written for that axis.
- Tiers come from the stored (rounded) score using fixed cutoffs: by default `S` at `85`, `A` at `70`, and `B` at `50`, with `C` below `50`. A score equal to a cutoff gets that tier. `--tier-cutoffs <s,a,b>` overrides the three cutoffs, which must be three strictly descending numbers from `0` to `100`.
- A rating is marked `provisional: true` when it covers fewer than `10` **distinct** `taskId` values (repeats do not count toward this threshold). `--min-tasks <n>` overrides the minimum with an integer of at least `1`.

**Output file and merging:**

- Writes `<axis>.json` in the overlay directory (`$MODEL_RUNWAY_OVERLAYS_DIR` or `<config dir>/overlays`), creating the directory if missing, or writes to `--output <file>`. Axis names become file names, so they may contain only letters, digits, `_`, and `-`. The command loads `capabilities.md` (honoring `--capabilities`, `MODEL_RUNWAY_CAPABILITIES`, and `capabilities.source` just like `models`: an unreadable local catalog file fails with `VALIDATION_ERROR`, while a failed catalog download with no cached copy to fall back on fails with `RUNTIME_ERROR`, as in `models`) and refuses an axis name that is a built-in axis name or short code, an axis already in `capabilities.md`, or a short code used by another loaded overlay — because a file with that name would make later `models` and `select` runs fail.
- On a new file, `name` is the axis. On an existing file, its `name` is kept. `source` becomes `local:<runId>` and `updated` is set to today's `YYYY-MM-DD` date.
- Re-importing merges into the existing file's JSON: it replaces only entries/ratings with the same slug, effort, and axis, and keeps all other entries, other axes on the same slug and effort, and extra fields. If the new results have no task cost for a cell, the old task cost for that slug, effort, and axis is removed. If the existing file is not a valid overlay, the command fails with `VALIDATION_ERROR` and leaves it untouched.
- Writing is atomic: the new JSON is written to a temporary dot-file (never matching `*.json` overlay discovery) in the target directory and renamed over the target, and the temporary file is removed on failure. If the target is a symlink, the final file its chain points to is updated and every link is kept (a loop fails before writing); re-importing keeps the existing file's permissions, while a new file uses the process default permissions. On any failure the previous file is left byte for byte unchanged. No result scores or costs are invented: overlay data never goes into `capabilities.md`, its cache, or `config.json` (loading the catalog works just as in `models`, which can refresh the catalog cache).

**Command output.** By default the command prints a compact TOON table naming the file written and, per model (`slug`) and `effort`, the `tier`, `score`, `taskCostUsd` (when known), `distinctTasks`, and `provisional` mark. With `--json` it prints the same data as JSON. An imported file is loaded automatically from the overlay directory only when it sits directly in that directory and its filename does not start with `.` and ends with `.json` — the same test the overlay loader uses — and otherwise (outside that folder, hidden, or non-`.json`) the output notes that `models` and `select` will not load it automatically: pass it with `--overlay <file>` or list it in `capabilities.overlays` in `config.json`.

### Adding Custom Providers (No Recompile)

Bundled providers are declared as JSON manifests in [`providers/`](providers/). You can add providers, override bundled ones, or disable a bundled provider (`"enabled": false`) by placing JSON files in `~/.config/model-runway/providers/` (or `$MODEL_RUNWAY_PROVIDERS_DIR`):

- `"adapter": "http-json"`: declarative HTTP JSON fetcher with `env`, `pi`, or JSON-file auth, JSON Pointer extraction, pace and runway semantics, TUI colors, and `capabilities` lab/slug mapping.
- `"adapter": "auth-only"`: local credential check with no network calls.

See [docs/PROVIDERS.md](docs/PROVIDERS.md) for examples and the full manifest schema.

### Environment Variables

| Variable                           | Purpose                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------ |
| `MODEL_RUNWAY_PROVIDERS_DIR`       | Directory of custom or override provider JSON manifests                  |
| `MODEL_RUNWAY_CAPABILITIES`        | Override URL or local file path for `capabilities.md`                    |
| `MODEL_RUNWAY_OVERLAYS_DIR`        | Directory of `*.json` benchmark overlay files                            |
| `MODEL_RUNWAY_OVERLAYS`            | Comma- or path-delimited list of extra overlay files                     |
| `MODEL_RUNWAY_MAX_AGE`             | Default cache reuse duration (for example `90s`, `5m`, max `1h`)         |
| `MODEL_RUNWAY_THEME`               | TUI palette (`light`, `dark`, or `system`)                               |
| `MODEL_RUNWAY_OPENCODE_GO_PI_AUTH` | Set `1` to read Pi's `opencode-go` entry ahead of OpenCode's local store |
| `MODEL_RUNWAY_SNAPSHOT`            | Cache-format JSON snapshot file for offline testing                      |
| `MODEL_RUNWAY_CODEX_BINARY`        | Override path to the `codex` binary                                      |
| `MODEL_RUNWAY_DISCOVERY`           | Set `0` to stop `select` from reading agent CLIs' cached model lists     |
| `MODEL_RUNWAY_ORCA_MODELS`         | Set `0` to stop `select` from asking Orca which models its agents list   |

## Development

```sh
pnpm run build
pnpm test
pnpm run lint
```

## Credits

Originally derived from [`quota-axi`](https://github.com/kunchenguid/quota-axi) by **Kun Chen**, who created the initial local provider quota reader, window-semantics interpretation, pace and runway calculations, and cache architecture.

The dispatch features (reservations, effort policy, cost tiers, launch-refusal detection, and agent model discovery) adapt ideas and code from [OrcaCompass](https://github.com/manomilano/orca-compass) by **Vittorio Emanuel Deian** (Apache-2.0); see [NOTICE](NOTICE).

`model-runway` adds the `select` model-selection pipeline powered by [Prime Radiant's `capabilities.md`](https://primeradiant.com/model-capabilities/capabilities.md), the live `--tui` dashboard, `pi` credential integration, data-driven JSON provider manifests, and a standalone CLI without AXI/TOON dependencies for coding agents and `bmad-herdr` workflows.

## License

[MIT](LICENSE) — Copyright (c) 2026 Kun Chen, Copyright (c) 2026 Scott Jennings.
