<!-- Verified 2026-12-29 against 8fc63b6. -->

# model-runway

Local CLI and library that reads AI coding providers' quota from this machine's own credentials and picks a model for agent dispatchers. TypeScript (ESM), Node >= 22.19, pnpm. User-facing behavior is documented in `README.md` and `docs/PROVIDERS.md`.

## Policy

- Make code changes on a branch in a worktree and open a PR. Do not push code to `main`.
- Never exchange a refresh token or rotate a credential. Let the vendor's own CLI refresh it through `src/providers/delegated-refresh.ts`, or stay read-only.
- Never log, render or cache a credential. Strip it from error text with `redactSecret` in `src/lib/secret.ts`.
- Never invent a quota figure, window or reset the vendor did not supply. Report it as unknown, never as `0`.
- Do not commit `_bmad/`, `skills-lock.json` or the `bmad*` and `bmod*` skills. They are installed locally and gitignored.

## Where things are

- Adding or changing a provider: read `docs/PROVIDERS.md`. Start with a JSON manifest in `providers/`; write a TypeScript adapter only when `http-json` and `auth-only` cannot express it.
- Adding a built-in adapter: register it in `src/types.ts` (`BuiltinProviderId` and `BUILTIN_PROVIDER_IDS`) and `src/providers/index.ts` (`BUILTIN_ADAPTERS`), and add its manifest in `providers/`.
- Changing the library's public API: exports live in `src/index.ts`.

## Running and verifying

- Run `pnpm install` first in a new worktree; it has no `node_modules`.
- Run `pnpm lint`, `pnpm format:check` and `pnpm test` before every push. There is no CI, so nothing else checks the change.
- Use `pnpm test` for the full suite. Running `vitest` alone skips the build, and tests that launch `dist/bin/model-runway.js` fail with misleading errors or run old code.
- Ask before running `pnpm test` or `pnpm run build` in the main checkout. The global `model-runway` command is linked to its `dist/`, so a build there goes live at once, including for `orca-dispatch`. Build in a worktree instead.
- Do not take a passing build and test run as proof that `test/` type-checks. `tsconfig.json` excludes it.

## Conventions that differ from defaults

- Send provider requests through `providerFetch` and `readBoundedResponseBody` in `src/lib/http.ts`, never plain `fetch`.
- Tests must never touch real credentials, caches, config, Keychain, Orca or provider APIs. Use synthetic stores and mocked boundaries. When you add an environment variable or a machine data source, isolate it in `test/setup.ts`.
- `src/orca-models.ts` mirrors the provider, agent and model-name mappings in `orca-dispatch` (a separate repo). `orca-dispatch` leads: change it there first, then match it here.
- `orca-dispatch` parses the output of `select --json`. Do not rename or remove its fields without updating `orca-dispatch` too.
- Write commit subjects as Conventional Commits, such as `fix(minimax): ...`.
