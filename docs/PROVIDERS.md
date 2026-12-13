# Adding Custom Providers (Data-Driven JSON)

`model-runway` loads provider definitions from JSON manifest files at runtime — no TypeScript changes or recompilation required.

## Where Provider Manifests Live

On startup, `model-runway` loads and merges two directories in order:

1. **Bundled providers:** `<package>/providers/*.json` (the 11 built-in coding and `pi`-integrated providers).
2. **User providers:** `$MODEL_RUNWAY_PROVIDERS_DIR` if set, otherwise `$XDG_CONFIG_HOME/model-runway/providers/` (default `~/.config/model-runway/providers/`).

Any `.json` file you drop into `~/.config/model-runway/providers/` is automatically available everywhere:

- `model-runway` and `model-runway --provider <id>`
- `model-runway auth --provider <id>`
- `model-runway --tui`
- `model-runway models` and `model-runway select` (if the manifest defines `capabilities`)

If a user manifest uses the same `id` as a bundled provider, it replaces the bundled definition. Setting `"enabled": false` disables a bundled provider without deleting anything.

---

## Quick Start Examples

### 1. HTTP JSON Quota Provider (`adapter: "http-json"`)

Create `~/.config/model-runway/providers/acme.json`:

```json
{
  "schemaVersion": 1,
  "id": "acme",
  "label": "Acme AI",
  "adapter": "http-json",
  "tui": {
    "dark": { "rgb": [120, 220, 180], "ansi16": "92", "bold": true },
    "light": { "rgb": [20, 130, 90], "ansi16": "32", "bold": true }
  },
  "auth": [
    { "type": "env", "var": "ACME_API_KEY" },
    { "type": "pi", "providerId": "acme" }
  ],
  "request": {
    "url": "https://api.acme.example/v1/usage",
    "method": "GET",
    "headers": {
      "Authorization": "Bearer {{credential}}"
    }
  },
  "response": {
    "plan": "/plan",
    "credits": {
      "remaining": "/credits_usd",
      "unit": "usd"
    },
    "windows": [
      {
        "id": "five_hour",
        "label": "session",
        "kind": "session",
        "used": "/session/used",
        "limit": "/session/limit",
        "windowSeconds": 18000,
        "resetsAt": "/session/resets_at"
      },
      {
        "id": "weekly",
        "label": "week",
        "kind": "weekly",
        "percentUsed": { "path": "/weekly/ratio_used", "scale": "fraction" },
        "windowSeconds": 604800,
        "resetsAt": "/weekly/resets_at"
      }
    ]
  },
  "semantics": {
    "mode": "all_models"
  },
  "capabilities": {
    "labs": ["acme"]
  }
}
```

Test it right away:

```sh
model-runway auth --provider acme
model-runway --provider acme --full
model-runway --provider acme --tui --once
```

### 2. Auth-Only Provider (`adapter: "auth-only"`)

For providers that have an API key or `pi` login but no read-only quota endpoint, use `"adapter": "auth-only"`:

```json
{
  "schemaVersion": 1,
  "id": "cerebras",
  "label": "Cerebras",
  "adapter": "auth-only",
  "auth": [
    { "type": "env", "var": "CEREBRAS_API_KEY" },
    { "type": "pi", "providerId": "cerebras" }
  ],
  "capabilities": {
    "labs": ["alibaba"]
  }
}
```

`auth-only` providers make zero network requests, report `fresh` with `authStatus: "usable"` when a credential is present (or `auth_required` when missing), and participate in `models` and `select` via their `capabilities` mapping.

### 3. Per-Model / Dynamic Window List (`response.windowList`)

When a provider returns an array of per-model or per-pool quota objects:

```json
{
  "schemaVersion": 1,
  "id": "fireworks",
  "label": "Fireworks",
  "adapter": "http-json",
  "auth": [
    { "type": "env", "var": "FIREWORKS_API_KEY" },
    {
      "type": "json-file",
      "path": "~/.config/fireworks/auth.json",
      "pointer": "/apiKey",
      "sourceName": "fireworks:auth.json"
    }
  ],
  "request": {
    "url": "https://api.fireworks.example/v1/quotas"
  },
  "response": {
    "windowList": {
      "path": "/pools",
      "idPath": "/model_id",
      "idPrefix": "model:",
      "labelPath": "/display_name",
      "kind": "model",
      "remaining": "/remaining",
      "limit": "/limit",
      "resetsAt": "/resets_at",
      "windowSeconds": 86400
    }
  },
  "semantics": {
    "mode": "per_window"
  }
}
```

### 4. Disabling a Bundled Provider

Create `~/.config/model-runway/providers/mimo.json`:

```json
{
  "schemaVersion": 1,
  "id": "mimo",
  "label": "MiMo",
  "adapter": "builtin",
  "enabled": false
}
```

---

## Manifest Schema Reference (`schemaVersion: 1`)

### Top-Level Fields

| Field           | Required    | Type                                      | Description                                                                                                     |
| --------------- | ----------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `schemaVersion` | Yes         | `1`                                       | Manifest schema version. Must be `1`.                                                                           |
| `id`            | Yes         | `string`                                  | Provider slug matching `/^[a-z0-9][a-z0-9-]{0,31}$/`.                                                           |
| `label`         | Yes         | `string`                                  | Human-readable display name.                                                                                    |
| `adapter`       | Yes         | `"http-json" \| "auth-only" \| "builtin"` | Execution engine for the provider.                                                                              |
| `order`         | No          | `number`                                  | Sort order in output (bundled providers use `10`–`110`; user default `1000`).                                   |
| `enabled`       | No          | `boolean`                                 | Default `true`. Set `false` to hide/disable a provider.                                                         |
| `tui`           | No          | `{ dark?, light? }`                       | Optional TUI accent colors (`{ rgb: [r,g,b], ansi16: "96", bold: true }`).                                      |
| `auth`          | Conditional | `AuthSource[]`                            | Required for `http-json` and `auth-only`. Tried in order; `401`/`403` falls through to the next source.         |
| `request`       | Conditional | `HttpRequest`                             | Required for `http-json`.                                                                                       |
| `response`      | Conditional | `HttpResponse`                            | Required for `http-json`.                                                                                       |
| `semantics`     | No          | `Semantics`                               | How reported windows combine into effective headroom and runway.                                                |
| `capabilities`  | No          | `CapabilitiesMapping`                     | Maps `capabilities.md` labs/slugs to this provider (`labs`, `slugs`, `idFormat`, `defaultScope`, `modelRules`). |

### `auth[]` Sources

Each entry is tried in declaration order until one succeeds:

- **Environment variable:** `{ "type": "env", "var": "MY_API_KEY", "sourceName": "env:MY_API_KEY" }`
- **Pi auth store (`~/.pi/agent/auth.json`):** `{ "type": "pi", "providerId": "my-provider" }` (reads `api_key.key` or `oauth.access`)
- **Local JSON file:** `{ "type": "json-file", "path": "~/.config/vendor/auth.json", "pointer": "/credentials/token", "sourceName": "vendor:auth.json" }`

All env vars declared in `auth[]` are automatically hashed into the fresh-reuse cache context so different keys never share cached readings.

### `request` (for `http-json`)

- `url` (required): Must use `https://` (or `http://localhost` / `http://127.0.0.1` / `http://[::1]` for local daemons).
- `method`: `"GET"` (default) or `"POST"`.
- `headers`: Key-value map. Any value containing `{{credential}}` has the resolved token substituted at request time. If no header contains `{{credential}}`, `Authorization: Bearer {{credential}}` is sent automatically.
- `body`: Optional JSON payload serialized on `POST` requests.
- `timeoutMs`: Integer `100`–`60000` (default `15000`).

### Path Extraction Syntax

Any extractor field accepts either a string path or an object `{ "path": "...", "scale": "percent" | "fraction", "equals": ... }`:

- **RFC 6901 JSON Pointer** (starts with `/`): `"/data/limits/0/percent_used"` (`~1` escapes `/`, `~0` escapes `~`).
- **Dot path**: `"data.limits.0.percent_used"`.

### `response` (for `http-json`)

- `plan`: Extractor for plan tier string (e.g. `"pro"`, `"max"`).
- `accountId`: Extractor for account label/ID (hidden unless `--full`).
- `credits`:
  - `remaining`: Numeric balance extractor.
  - `unlimited`: Boolean/equality extractor (e.g. `{ "path": "/data/limit", "equals": null }`).
  - `unit`: `"usd"` or `"credits"`.
  - `array`: Lookup balance from an array of currency rows (`{ path, matchField, matchValues, amountPath, unitMap }`).
- `windows[]`: Fixed list of window extractors:
  - `id`, `label`, `kind` (`"session" | "weekly" | "monthly" | "credits" | "model" | "unknown"`).
  - Usage (provide any of): `percentUsed`, `percentRemaining`, or `limit` paired with `used` or `remaining`. Use `{ "path": "...", "scale": "fraction" }` when the API returns `0.0`–`1.0` instead of `0`–`100`.
  - Optional cycle/reset fields (enable pace, burn multiple, and runway projections): `windowSeconds` (number or extractor), `startsAt`, `resetsAt` (ISO-8601 or Unix epoch seconds/ms), `resetText`, `spentUsd`, `limitUsd`.
- `windowList`: Dynamic array extractor (`path`, `idPath`, optional `idPrefix`, `labelPath`, `kind`, plus the same usage/reset fields as `windows[]`).

### `semantics`

Controls how `model-runway` derives effective headroom, pace, and runway:

- `"all_models"` (default when windows are present): All reported windows jointly bound every model (`effectivePercentRemaining` is the minimum across them). Optional `requiredWindowIds` marks partial responses as `unknown` when an expected cap is missing.
- `"per_window"`: Each window ID defines an independent scope.
- `"credits_only"` / `"unknown"`: Exposes raw credits/windows without inferring an effective remaining percentage.

When eligible models share an effective quota scope on the same provider and account, `select` keeps one representative. In `select --full`, each model dropped this way appears in `excluded` with cause `shared_scope` and a `reason` naming the retained model. For downgrade fallbacks, an existing draw candidate takes precedence as the scope representative.

### Security & Safety Guardrails

- Manifests are pure data — no code execution, shell commands, or `eval`.
- Remote endpoints require HTTPS; redirects are rejected (`redirect: "manual"`).
- Responses are size-bounded (256 KiB) and time-bounded (`timeoutMs`).
- Prototype-chain path segments (`__proto__`, `constructor`, `prototype`) are blocked.
- Resolved secrets are never written to stdout, JSON reports, cache files, or error messages.
