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
```

`model-runway select` fetches and caches [Prime Radiant's `capabilities.md`](https://primeradiant.com/model-capabilities/capabilities.md), filters out unhealthy or stale lanes and models below `--tier` / `--min-tier`, deduplicates models sharing a quota scope by cost, bands candidates by runway and spend priority, and returns the winning model plus ordered fallbacks.

Pass `--full` to see `excluded` in JSON or terminal output. Models dropped during shared-scope deduplication have cause `shared_scope` and a `reason` naming the model kept for that scope. This also covers models dropped from the downgrade fallback list. When no model is selected, `excluded` is shown automatically.

### Dispatching Parallel Workers

`select` has four features for dispatchers that start several agents at once:

- **Reservations.** `--reserve` (or `--dispatch <id>`, which implies it) records a small hold on every quota window the picked model draws on. Later `select` calls add uncovered holds to those windows' usage before gating and ranking, so parallel workers do not all land on the same nearly full window. The response lists active holds under `held`. A hold ends when the window's reported usage grows enough to cover it, when it expires (`selection.reservationTtlSeconds`, default 2 h), or when you release it.
- **Effort.** Each pick carries an `effort`: under the default `balanced` policy, `select` honors any per-axis or default effort recommendation published in `capabilities.md` (falling back to the tier-to-effort policy), snapped to what the model accepts. `null` means the model takes no effort setting. Pass `--effort <level>` for a fixed target or `--effort-policy <efficient|balanced|quality>`.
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

- **Axes:** Pass any calibrated axis name from `capabilities.md` (for example `global`, `software_eng`, `terminal_ops`, `architecture`, `perf_opt`, `ui_visual`, `research_synthesis`, `science_math`, `fast_grunt`) or its Section 3 short code (`sw`, `term`, `arch`, `perf`, `ui`, `res`, `math`, `fg`, etc.). `models` defaults to `global`.
- **Tiers:** Filter with `--tier <S|A|B|C>` (or `--min-tier <S|A|B|C>`), where `S` is top frontier and `C` is the lowest tier.
- **Prices & Cost Tiers:** Blended paid API prices (`$/1M` tokens, `(3 × input + output) / 4`) come directly from `capabilities.md` and automatically set each model's cost tier (`economy`, `standard`, `premium`, `xpremium`) for cost sub-banding and reservation buffers.
- **Provider Lab Mapping:** Bundled provider manifests in [`providers/`](providers/) map each native lab prefix to its provider (`anthropic` -> `claude`, `openai` -> `codex`, `google` -> `agy`, `xai` -> `grok`, `moonshotai` -> `kimi`, `zhipuai` -> `zai`, `minimax` -> `minimax`, `deepseek` -> `deepseek`, `xiaomi` -> `mimo`).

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
        "scope": "gemini"
      }
    ]
  },
  "selection": {
    "minRunwaySeconds": 900,
    "minPercentRemaining": 5,
    "spendPriorityBands": { "surplus": 0.25, "tight": -0.25 },
    "costRelativeTolerance": 0.2,
    "costBands": [1, 5, 12],
    "effortPolicy": "balanced",
    "reservationTtlSeconds": 7200
  }
}
```

Set `"tui": { "show": "used" }` to draw percent used instead of percent remaining. Palette precedence is `--theme <light|dark|system>` > `MODEL_RUNWAY_THEME` > `dark`.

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
