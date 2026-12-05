import { chmodSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { withLockSync } from "./fetch-lock.js";
import { ensurePrivateParent, readUntracedJsonFile } from "./fs.js";

/**
 * Locked read-modify-write of one small JSON state file shared by every
 * model-runway process on the machine (reservation and rejection ledgers).
 * Writes go through a private temp file and an atomic rename, so a reader
 * never sees a torn file. Reads are untraced: this is model-runway's own
 * state, never an input of a provider reading.
 */
export function updateStateFile<S, R>(
  file: string,
  parse: (raw: unknown) => S,
  change: (state: S) => { state?: S; result: R },
): R {
  const lock = join(dirname(file), "locks", `${basename(file)}.lock`);
  ensurePrivateParent(lock);
  return withLockSync(
    lock,
    () => {
      const current = parse(readUntracedJsonFile(file));
      const { state, result } = change(current);
      if (state !== undefined) writeStateFile(file, state);
      return result;
    },
    { onUnavailable: "throw" },
  );
}

export function readStateFile<S>(file: string, parse: (raw: unknown) => S): S {
  return parse(readUntracedJsonFile(file));
}

function writeStateFile(file: string, state: unknown): void {
  ensurePrivateParent(file);
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  chmodSync(temp, 0o600);
  renameSync(temp, file);
}

function basename(file: string): string {
  return file.split(/[\\/]/).pop() ?? file;
}
