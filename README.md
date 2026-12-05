# model-runway

Local quota tracking and headroom-based model selection for coding agents, including [BMad](https://github.com/bmad-code-org/BMAD-METHOD) and `herdr-core` workflows.

`model-runway` reads your existing local CLI credentials (`claude`, `codex`, `agy`, `pi`, and API-key env vars) and queries first-party usage endpoints directly from your machine. It never proxies requests, relays tokens, or mints credentials. From the raw usage windows, it computes effective remaining headroom, burn pace, and projected runway, and can pick a ready model from your own `benchmarks.json` with ordered fallbacks.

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

# Join personal capability benchmarks with live quota
model-runway models --capability coding --difficulty medium --sort score

# Select a ready model and ordered fallbacks for an agent dispatcher
model-runway select --capability coding --difficulty medium --max-age 5m --json
```

`model-runway select` filters out unhealthy or stale lanes, deduplicates models sharing a quota scope by cost, bands candidates by runway and spend priority, and returns the winning model plus ordered fallbacks.

### Dispatching Parallel Workers

`select` has four features for dispatchers that start several agents at once:

- **Reservations.** `--reserve` (or `--dispatch <id>`, which implies it) records a small hold on every quota window the picked model draws on. Later `select` calls add uncovered holds to those windows' usage before gating and ranking, so parallel workers do not all land on the same nearly full window. The response lists active holds under `held`. A hold ends when the window's reported usage grows enough to cover it, when it expires (`selection.reservationTtlSeconds`, default 2 h), or when you release it.
- **Effort.** Each pick carries an `effort`: the target from `--difficulty` and the effort policy (`efficient`, `balanced` (default), or `quality`), snapped to what the model accepts. `null` means the model takes no effort setting. Pass `--effort <level>` for a fixed target.
- **Launch refusals.** When an agent CLI refuses a model (unknown id, or not on the account), record it with `reject`. `select` then excludes that model with cause `rejected` for 24 hours (change this with `--for`).
- **Model discovery.** `select` reads the model lists that Codex, Claude Code, and grok cache on disk. A benchmarked model that its CLI does not list is excluded with cause `not_offered`, and its listed efforts are used when `benchmarks.json` gives none. When a CLI has not written its cache, nothing is excluded for that provider. Pass `--no-discovery` to skip the check.

```sh
# Pick a model for task-42 and hold quota for it
model-runway select --capability coding --difficulty high --dispatch task-42 --json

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

### Benchmarks Configuration (`benchmarks.json`)

`models --capability` and `select` read benchmarks from `--benchmarks <file>`, then `MODEL_RUNWAY_BENCHMARKS`, then `$XDG_CONFIG_HOME/model-runway/benchmarks.json` (default `~/.config/model-runway/benchmarks.json`).

```json
{
  "thresholds": {
    "coding": { "low": 30, "medium": 40, "high": 50 }
  },
  "selection": {
    "minRunwaySeconds": 900,
    "minPercentRemaining": 5,
    "spendPriorityBands": { "surplus": 0.25, "tight": -0.25 },
    "costRelativeTolerance": 0.2
  },
  "models": [
    {
      "provider": "claude",
      "id": "claude-sonnet-5-5",
      "averageTaskCost": 1.64,
      "scores": { "coding": 45 }
    },
    {
      "provider": "codex",
      "id": "gpt-6.1-terra",
      "averageTaskCost": 0.26,
      "scores": { "coding": 43 }
    }
  ]
}
```

Optional fields for dispatch:

| Field                   | Where       | Meaning                                                                                                                                        |
| ----------------------- | ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `pricing`               | model       | `{ "inputPerM": 3, "outputPerM": 15 }`, USD per million tokens. Sets the blended price `(3 × input + output) / 4` and, from it, the cost tier. |
| `costTier`              | model       | `economy`, `standard`, `premium`, or `xpremium`. Takes precedence over `pricing`.                                                              |
| `efforts`               | model       | Efforts the agent accepts for the model, such as `["low", "medium", "high"]`. Takes precedence over discovered efforts.                        |
| `costBands`             | `selection` | Blended-price cut points for the cost tiers. Default `[1, 5, 12]`.                                                                             |
| `effortPolicy`          | `selection` | `efficient`, `balanced`, or `quality`. Default `balanced`.                                                                                     |
| `reservationTtlSeconds` | `selection` | The longest a hold lasts. Default `7200`.                                                                                                      |
| `reservationBuffers`    | `selection` | Overrides for the hold table, such as `{ "premium": { "high": 4 } }`.                                                                          |

When no candidate has an `averageTaskCost`, `select` compares blended prices instead. It never compares a task cost with a price.

### TUI Preferences (`config.json`)

Optional display settings live at `~/.config/model-runway/config.json`:

```json
{
  "tui": {
    "show": "remaining"
  }
}
```

Set `"show": "used"` to draw percent used instead of percent remaining. Palette precedence is `--theme <light|dark|system>` > `MODEL_RUNWAY_THEME` > `dark`.

### Adding Custom Providers (No Recompile)

Bundled providers are declared as JSON manifests in [`providers/`](providers/). You can add providers, override bundled ones, or disable a bundled provider (`"enabled": false`) by placing JSON files in `~/.config/model-runway/providers/` (or `$MODEL_RUNWAY_PROVIDERS_DIR`):

- `"adapter": "http-json"`: declarative HTTP JSON fetcher with `env`, `pi`, or JSON-file auth, JSON Pointer extraction, pace and runway semantics, TUI colors, and catalog models.
- `"adapter": "auth-only"`: local credential check with no network calls.

See [docs/PROVIDERS.md](docs/PROVIDERS.md) for examples and the full manifest schema.

### Environment Variables

| Variable                           | Purpose                                                                  |
| ---------------------------------- | ------------------------------------------------------------------------ |
| `MODEL_RUNWAY_PROVIDERS_DIR`       | Directory of custom or override provider JSON manifests                  |
| `MODEL_RUNWAY_BENCHMARKS`          | Path to `benchmarks.json`                                                |
| `MODEL_RUNWAY_MAX_AGE`             | Default cache reuse duration (for example `90s`, `5m`, max `1h`)         |
| `MODEL_RUNWAY_THEME`               | TUI palette (`light`, `dark`, or `system`)                               |
| `MODEL_RUNWAY_OPENCODE_GO_PI_AUTH` | Set `1` to read Pi's `opencode-go` entry ahead of OpenCode's local store |
| `MODEL_RUNWAY_SNAPSHOT`            | Cache-format JSON snapshot file for offline testing                      |
| `MODEL_RUNWAY_CODEX_BINARY`        | Override path to the `codex` binary                                      |
| `MODEL_RUNWAY_DISCOVERY`           | Set `0` to stop `select` from reading agent CLIs' cached model lists     |

## Development

```sh
pnpm run build
pnpm test
pnpm run lint
```

## Credits

Originally derived from [`quota-axi`](https://github.com/kunchenguid/quota-axi) by **Kun Chen**, who created the initial local provider quota reader, window-semantics interpretation, pace and runway calculations, and cache architecture.

The dispatch features (reservations, effort policy, cost tiers, launch-refusal detection, and agent model discovery) adapt ideas and code from [OrcaCompass](https://github.com/manomilano/orca-compass) by **Vittorio Emanuel Deian** (Apache-2.0); see [NOTICE](NOTICE).

`model-runway` adds the `select` model-selection pipeline, personal `benchmarks.json` capability discovery, the live `--tui` dashboard, `pi` credential integration, data-driven JSON provider manifests, and a standalone CLI without AXI/TOON dependencies for coding agents and `bmad-herdr` workflows.

## License

[MIT](LICENSE) — Copyright (c) 2026 Kun Chen, Copyright (c) 2026 Scott Jennings.
