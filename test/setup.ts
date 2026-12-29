import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

for (const name of [
  "HTTP_PROXY",
  "http_proxy",
  "HTTPS_PROXY",
  "https_proxy",
  "NO_PROXY",
  "no_proxy",
  "ALL_PROXY",
  "all_proxy",
  "CLAUDE_SECURESTORAGE_CONFIG_DIR",
]) {
  delete process.env[name];
}

// No test may read this machine's real GitHub CLI login: point `gh`'s own
// configuration directory at a path that never exists. Tests that exercise the
// store set their own sandbox directory.
process.env.GH_CONFIG_DIR = join(
  tmpdir(),
  `model-runway-test-no-gh-config-${process.pid}-${randomUUID()}`,
);

// Native Copilot metadata must never come from the developer's real profile.
process.env.COPILOT_HOME = join(
  tmpdir(),
  `model-runway-test-no-copilot-config-${process.pid}-${randomUUID()}`,
);

// Quota snapshots must never land in the developer's real ~/.cache/model-runway.
// Commands such as `models` write the cache; without this, a suite run can
// stamp a fixture into the live Claude slot under the machine's real context.
process.env.XDG_CACHE_HOME = join(
  tmpdir(),
  `model-runway-test-cache-${process.pid}-${randomUUID()}`,
);

// The user config file (the `--tui` direction preference) must never come
// from the developer's real ~/.config/model-runway. Tests that exercise it write
// their own file.
process.env.XDG_CONFIG_HOME = join(
  tmpdir(),
  `model-runway-test-config-${process.pid}-${randomUUID()}`,
);

// Devin's credentials file is `$XDG_DATA_HOME/devin/credentials.toml` when that
// variable is set, otherwise the developer's real ~/.local/share/devin. Point
// the variable at an empty directory and drop the environment token so a suite
// run cannot read or send the machine's signed-in session.
process.env.XDG_DATA_HOME = join(
  tmpdir(),
  `model-runway-test-data-${process.pid}-${randomUUID()}`,
);
delete process.env.WINDSURF_API_KEY;
delete process.env.WINDSURF_API_SERVER_URL;

// A host may opt into fresh reuse or point at a snapshot fixture for every
// process; tests start from the default and opt in themselves.
delete process.env.MODEL_RUNWAY_MAX_AGE;
delete process.env.MODEL_RUNWAY_SNAPSHOT;
// Capabilities tests supply their own source path or env var.
delete process.env.MODEL_RUNWAY_CAPABILITIES;
// Overlays must never come from the developer's real overlay directory or
// environment list. Tests that exercise overlays point this at a sandbox.
process.env.MODEL_RUNWAY_OVERLAYS_DIR = join(
  tmpdir(),
  `model-runway-test-overlays-${process.pid}-${randomUUID()}`,
);
delete process.env.MODEL_RUNWAY_OVERLAYS;
// Provider manifest tests supply their own custom directory.
delete process.env.MODEL_RUNWAY_PROVIDERS_DIR;
delete process.env.MODEL_RUNWAY_OPENCODE_GO_PI_AUTH;
delete process.env.OPENCODE_DB;
// Theme tests inject the OS probe and opt in themselves; never inherit a
// system-theme request that would read the developer's appearance settings.
delete process.env.MODEL_RUNWAY_THEME;
process.env.MODEL_RUNWAY_DISCOVERY = "0";
// No test may query the developer's real Orca: the Orca launch-agent
// model-list check is on by default, so the suite opts out here and the tests
// that exercise it delete this variable and inject their own query.
process.env.MODEL_RUNWAY_ORCA_MODELS = "0";
