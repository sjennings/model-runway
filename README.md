# model-runway

Local multi-provider AI quota tracker and headroom-based model selector for coding agents (including [BMad](https://github.com/bmad-code-org/BMAD-METHOD) + `herdr-core` multi-CLI workflows).

`model-runway` inspects local provider auth stores, reads first-party usage/quota endpoints directly from your machine, computes effective headroom, burn pace, and runway across windows, and optionally picks the best ready model for a given capability and difficulty from your own `benchmarks.json`.

- **Local first:** Reads your existing local CLI credentials (`claude`, `codex`, `agy`, `pi`, etc.) and calls first-party provider endpoints directly — never proxies, relays, or mints credentials.
- **Headroom-aware selection:** `model-runway select` runs a 5-stage pipeline (health gate, shared-scope cost dedupe, runway/spend-priority banding, and relative-cost selection with ordered fallbacks) designed for multi-model coding and code-review dispatchers.
- **Human & machine friendly:** Compact aligned tables by default, normalized `--json` for scripts/agents, and `--tui` for a live local terminal dashboard.

## Supported Providers

Focused on coding-CLI and `pi`-integrated providers:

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
pnpm link --global
```

## Usage

```sh
# Compact quota report (omits providers that are not set up)
model-runway

# Live terminal dashboard (r to refresh, a to toggle absent providers, q to quit)
model-runway --tui

# Machine-readable JSON with 5-minute burst cache reuse
model-runway --json --max-age 5m

# Inspect local auth sources without printing secrets
model-runway auth

# Join personal capability benchmarks with live quota
model-runway models --capability coding --difficulty medium --sort score

# Select a ready model + ordered fallbacks for an agent dispatcher
model-runway select --capability coding --difficulty medium --max-age 5m --json
```

### Keychain Access (macOS)

`model-runway` never prompts for macOS Keychain access unless you explicitly opt in once:

```sh
model-runway --allow-keychain-prompt
```

Choose **Always Allow** on the prompt; future non-interactive reads reuse the account-scoped grant.

### Benchmarks Configuration (`benchmarks.json`)

`models --capability` and `select` read benchmarks from `--benchmarks <file>`, else `MODEL_RUNWAY_BENCHMARKS`, else `$XDG_CONFIG_HOME/model-runway/benchmarks.json` (default `~/.config/model-runway/benchmarks.json`).

Example:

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

Optional human-only display preferences live at `~/.config/model-runway/config.json`:

```json
{
  "tui": {
    "show": "remaining"
  }
}
```

Set `"show": "used"` to draw percent used instead of percent remaining. Palette precedence is `--theme <light|dark|system>` > `MODEL_RUNWAY_THEME` > `dark`.

### Adding Custom Providers (No Recompile)

All providers are declared as data-driven JSON manifests in [`providers/`](providers/). End users can add new providers — or override/disable bundled ones — by dropping JSON files into `~/.config/model-runway/providers/` (or `$MODEL_RUNWAY_PROVIDERS_DIR`):

- `"adapter": "http-json"` — full declarative HTTP JSON quota/credit fetcher with env/`pi`/JSON-file auth, JSON Pointer extraction, pace/runway semantics, TUI colors, and catalog models.
- `"adapter": "auth-only"` — local credential presence check with zero network calls.

See [docs/PROVIDERS.md](docs/PROVIDERS.md) for copy-paste examples and the full manifest schema.

### Environment Variables

- `MODEL_RUNWAY_PROVIDERS_DIR` — directory of custom/override provider JSON manifests (default `~/.config/model-runway/providers/`)
- `MODEL_RUNWAY_BENCHMARKS` — path to `benchmarks.json`
- `MODEL_RUNWAY_MAX_AGE` — default cache reuse duration (e.g. `90s`, `5m`, max `1h`)
- `MODEL_RUNWAY_THEME` — TUI palette (`light`, `dark`, `system`)
- `MODEL_RUNWAY_OPENCODE_GO_PI_AUTH` — set `1` to read Pi's `opencode-go` entry ahead of OpenCode's local store
- `MODEL_RUNWAY_SNAPSHOT` — cache-format JSON snapshot file for offline testing
- `MODEL_RUNWAY_CODEX_BINARY` — override path to the `codex` binary

## Development

```sh
pnpm run build
pnpm test
pnpm run lint
```

## Credits

Originally derived from [`quota-axi`](https://github.com/kunchenguid/quota-axi) by **Kun Chen**, who created the initial local provider quota reader, window-semantics interpretation, pace/runway calculations, and cache architecture.

`model-runway` builds substantially on that foundation — adding the `select` 5-stage model-selection pipeline, personal `benchmarks.json` capability discovery, the live `--tui` dashboard, `pi` credential integration, and a streamlined, zero-AXI distribution focused on coding agents and `bmad-herdr` workflows.

## License

[MIT](LICENSE) — Copyright (c) 2026 Kun Chen, Copyright (c) 2026 Scott Jennings.
