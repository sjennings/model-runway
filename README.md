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

## Development

```sh
pnpm run build
pnpm test
pnpm run lint
```

## Credits

Originally derived from [`quota-axi`](https://github.com/kunchenguid/quota-axi) by **Kun Chen**, who created the initial local provider quota reader, window-semantics interpretation, pace and runway calculations, and cache architecture.

`model-runway` adds the `select` model-selection pipeline, personal `benchmarks.json` capability discovery, the live `--tui` dashboard, `pi` credential integration, data-driven JSON provider manifests, and a standalone CLI without AXI/TOON dependencies for coding agents and `bmad-herdr` workflows.

## License

[MIT](LICENSE) — Copyright (c) 2026 Kun Chen, Copyright (c) 2026 Scott Jennings.
