import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveBenchmarksPath } from "../../src/benchmarks.js";
import {
  readTuiAccountLabels,
  readTuiShowPreference,
  userConfigFilePath,
} from "../../src/lib/user-config.js";

let temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories) {
    rmSync(directory, { recursive: true, force: true });
  }
  temporaryDirectories = [];
});

function configFile(contents?: string): string {
  const root = mkdtempSync(join(tmpdir(), "model-runway-user-config-"));
  temporaryDirectories.push(root);
  const file = userConfigFilePath({ XDG_CONFIG_HOME: root });
  if (contents !== undefined) {
    mkdirSync(join(root, "model-runway"));
    writeFileSync(file, contents);
  }
  return file;
}

describe("userConfigFilePath", () => {
  it("lives under XDG_CONFIG_HOME, else ~/.config", () => {
    expect(userConfigFilePath({ XDG_CONFIG_HOME: "/xdg" })).toBe(
      join("/xdg", "model-runway", "config.json"),
    );
    expect(userConfigFilePath({})).toBe(
      join(homedir(), ".config", "model-runway", "config.json"),
    );
    expect(userConfigFilePath({ XDG_CONFIG_HOME: "" })).toBe(
      join(homedir(), ".config", "model-runway", "config.json"),
    );
  });
});

describe("config.json and benchmarks.json share one directory", () => {
  const home = homedir();
  const fallback = join(home, ".config", "model-runway");
  const cases: Array<[string, string | undefined, string]> = [
    ["unset", undefined, fallback],
    ["blank", "", fallback],
    ["whitespace", "   ", fallback],
    ["home-relative", "~/x", join(home, "x", "model-runway")],
    ["absolute", "/xdg", join("/xdg", "model-runway")],
    ["relative", "relative/dir", fallback],
  ];

  for (const [name, value, directory] of cases) {
    it(`resolves a ${name} XDG_CONFIG_HOME for both files`, () => {
      const environment = value === undefined ? {} : { XDG_CONFIG_HOME: value };
      expect(userConfigFilePath(environment)).toBe(
        join(directory, "config.json"),
      );
      expect(resolveBenchmarksPath(undefined, environment)).toBe(
        join(directory, "benchmarks.json"),
      );
    });
  }
});

describe("readTuiShowPreference", () => {
  it("reads tui.show when it is exactly used or remaining", () => {
    expect(readTuiShowPreference(configFile('{"tui":{"show":"used"}}'))).toBe(
      "used",
    );
    expect(
      readTuiShowPreference(configFile('{"tui":{"show":"remaining"}}')),
    ).toBe("remaining");
  });

  it("ignores unrelated keys alongside the preference", () => {
    expect(
      readTuiShowPreference(
        configFile('{"other":1,"tui":{"show":"used","later":true}}'),
      ),
    ).toBe("used");
  });

  it("keeps the remaining view without a usable preference", () => {
    for (const contents of [
      undefined,
      "",
      "not json",
      "[]",
      "null",
      '"used"',
      "{}",
      '{"tui":"used"}',
      '{"tui":{}}',
      '{"tui":{"show":"Used"}}',
      '{"tui":{"show":" used"}}',
      '{"tui":{"show":"left"}}',
      '{"tui":{"show":true}}',
      '{"show":"used"}',
    ]) {
      expect(readTuiShowPreference(configFile(contents)), contents).toBe(
        "remaining",
      );
    }
  });

  it("keeps the remaining view when the path is not a readable file", () => {
    const file = configFile();
    mkdirSync(file, { recursive: true });
    expect(readTuiShowPreference(file)).toBe("remaining");
  });
});

describe("readTuiAccountLabels", () => {
  // Resolves a lane by its locator path alone, as a profile lane is named.
  function labels(entries: unknown): (path: string) => string | undefined {
    const label = readTuiAccountLabels(
      configFile(JSON.stringify({ tui: { accountLabels: entries } })),
    );
    return (path) => label({ accountLocator: { path } });
  }

  it("names a lane by its home-relative or absolute locator path", () => {
    const label = labels({
      "~/.claude-work": " posam ",
      "/srv/claude/": "shared",
    });

    expect(label(join(homedir(), ".claude-work"))).toBe("posam");
    expect(label(join(homedir(), ".claude-work", ""))).toBe("posam");
    expect(label("/srv/claude")).toBe("shared");
    expect(label("/srv/claude/../claude")).toBe("shared");
    expect(label(join(homedir(), ".claude"))).toBeUndefined();
  });

  it("names a lane by its exact account key, ahead of its locator", () => {
    const label = readTuiAccountLabels(
      configFile(
        JSON.stringify({
          tui: {
            accountLabels: {
              "claude-swap:9a1c20d6b88a9bcec745fb70": " team ",
              "profile:aaaaaaaaaaaaaaaaaaaaaaaa": "by key",
              "/srv/claude": "by path",
            },
          },
        }),
      ),
    );

    expect(label({ accountKey: "claude-swap:9a1c20d6b88a9bcec745fb70" })).toBe(
      "team",
    );
    expect(label({ accountKey: "claude-swap:9A1C20D6B88A9BCEC745FB70" })).toBe(
      undefined,
    );
    expect(
      label({
        accountKey: "profile:aaaaaaaaaaaaaaaaaaaaaaaa",
        accountLocator: { path: "/srv/claude" },
      }),
    ).toBe("by key");
    expect(
      label({
        accountKey: "profile:bbbbbbbbbbbbbbbbbbbbbbbb",
        accountLocator: { path: "/srv/claude" },
      }),
    ).toBe("by path");
  });

  it("names a lane reached through a symlinked directory", () => {
    const root = mkdtempSync(join(tmpdir(), "model-runway-account-labels-"));
    temporaryDirectories.push(root);
    const real = join(root, "real");
    const link = join(root, "link");
    mkdirSync(real);
    symlinkSync(real, link, "dir");

    expect(labels({ [link]: "linked" })(real)).toBe("linked");
    expect(labels({ [real]: "real" })(link)).toBe("real");
  });

  it("skips only the entries it cannot use", () => {
    const label = labels({
      "relative/dir": "relative",
      "~other/.claude": "other user",
      "~": "home",
      "/numeric": 1,
      "/blank": "   ",
      "/kept": "kept",
    });

    expect(label(join(process.cwd(), "relative", "dir"))).toBeUndefined();
    expect(label(homedir())).toBeUndefined();
    expect(label(join(process.cwd(), "~"))).toBeUndefined();
    expect(label("/numeric")).toBeUndefined();
    expect(label("/blank")).toBeUndefined();
    expect(label("/kept")).toBe("kept");
  });

  it("names nothing without a usable setting", () => {
    for (const contents of [
      undefined,
      "not json",
      "[]",
      "{}",
      '{"tui":{}}',
      '{"tui":{"accountLabels":["/kept"]}}',
      '{"tui":{"accountLabels":"/kept"}}',
      '{"accountLabels":{"/kept":"kept"}}',
    ]) {
      expect(
        readTuiAccountLabels(configFile(contents))({
          accountLocator: { path: "/kept" },
        }),
        contents,
      ).toBe(undefined);
    }
  });
});
