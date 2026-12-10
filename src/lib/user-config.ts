import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import type { TuiShow } from "../tui.js";
import { readJsonFile } from "./fs.js";

/**
 * The model-runway user configuration directory (`config.json` and custom
 * `providers/*.json`): `$XDG_CONFIG_HOME/model-runway`, else
 * `~/.config/model-runway`.
 */
export function configDir(
  environment: Record<string, string | undefined> = process.env,
): string {
  const xdgBase = environment.XDG_CONFIG_HOME?.trim();
  const expandedXdg = xdgBase ? expandHome(xdgBase) : undefined;
  const configBase =
    expandedXdg && isAbsolute(expandedXdg)
      ? expandedXdg
      : join(homedir(), ".config");
  return join(configBase, "model-runway");
}

export function userConfigFilePath(
  environment: Record<string, string | undefined> = process.env,
): string {
  return join(configDir(environment), "config.json");
}

/** Expand a leading `~`, `~/`, or `~\` to the home directory. */
export function expandHome(path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/") || path.startsWith("~\\")) {
    return join(homedir(), path.slice(2));
  }
  return path;
}

export function readTuiShowPreference(
  file: string = userConfigFilePath(),
): TuiShow {
  const config = readJsonFile(file);
  const tui = isRecord(config) ? config.tui : undefined;
  const show = isRecord(tui) ? tui.show : undefined;
  return show === "used" ? "used" : "remaining";
}

export type TuiAccountLabels = (lane: {
  accountKey?: string;
  accountLocator?: { path: string };
}) => string | undefined;

export function readTuiAccountLabels(
  file: string = userConfigFilePath(),
): TuiAccountLabels {
  const config = readJsonFile(file);
  const tui = isRecord(config) ? config.tui : undefined;
  const entries = isRecord(tui) ? tui.accountLabels : undefined;
  const paths = new Map<string, string>();
  const accountKeys = new Map<string, string>();
  if (isRecord(entries)) {
    for (const [entry, label] of Object.entries(entries)) {
      if (typeof label !== "string" || !label.trim()) continue;
      const expanded = entry.startsWith("~/") ? expandHome(entry) : entry;
      if (isAbsolute(expanded))
        paths.set(canonicalPath(expanded), label.trim());
      else accountKeys.set(entry, label.trim());
    }
  }
  return ({ accountKey, accountLocator }) =>
    (accountKey && accountKeys.get(accountKey)) ||
    (accountLocator && paths.size > 0
      ? paths.get(canonicalPath(accountLocator.path))
      : undefined);
}

function canonicalPath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
