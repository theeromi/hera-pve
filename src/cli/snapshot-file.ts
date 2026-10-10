import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Snapshot } from "../snapshot.ts";

/** Loads the given snapshot file, or the newest one in snapshots/. */
export function loadSnapshot(cwd: string, file?: string): { path: string; snapshot: Snapshot } {
  let path = file ? resolve(cwd, file) : undefined;
  if (!path) {
    const dir = resolve(cwd, "snapshots");
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((n) => /^snapshot-.*\.json$/.test(n));
    } catch {
      // handled below
    }
    const latest = names.sort().at(-1);
    if (!latest) throw new Error("No snapshots found. Run `pnpm scan` first.");
    path = resolve(dir, latest);
  }
  const snapshot = JSON.parse(readFileSync(path, "utf8")) as Snapshot;
  if (snapshot.schemaVersion !== 1) throw new Error(`${path} isn't a snapshot this version can read.`);
  return { path, snapshot };
}
