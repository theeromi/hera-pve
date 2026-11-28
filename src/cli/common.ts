import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { connectionRegistry, envConnections, type KnownConnection } from "../connections.ts";
import { dataDir, openDatabase, type Database } from "../db/database.ts";
import { secretBox, type SecretBox } from "../secrets.ts";
import { listScans, loadSnapshot } from "../db/scans.ts";
import type { Snapshot } from "../snapshot.ts";

export const cwd = process.cwd();

export function openDb(): Database {
  return openDatabase(resolve(dataDir(cwd), "hera-pve.db"));
}

/** Servers from .env plus those added in the web UI. Problems in .env are reported, not fatal. */
export function registry(db: Database): { known: () => KnownConnection[]; envProblems: string[]; box: SecretBox } {
  const box = secretBox(dataDir(cwd));
  const env = envConnections(process.env, cwd);
  return { known: connectionRegistry(db, box, env.connections), envProblems: env.problems, box };
}

/** Servers a scan has to skip, such as one whose stored token can't be decrypted. */
export function problemsOf(known: KnownConnection[]): Array<{ id: string; name: string; problem: string }> {
  return known.filter((k) => k.problem).map((k) => ({ id: k.config.id, name: k.config.name ?? k.config.host, problem: k.problem! }));
}

export function printEnvProblems(problems: string[]): void {
  if (problems.length) console.error(`Problems in .env (those servers are skipped):\n${problems.map((p) => `  - ${p}`).join("\n")}`);
}

/** Overrides the saved backup-history setting for one run. */
export function taskDaysFromEnv(): number | undefined {
  if (process.env.HERA_TASK_DAYS === undefined) return undefined;
  const days = Number(process.env.HERA_TASK_DAYS);
  if (!Number.isInteger(days) || days < 1) {
    console.error("HERA_TASK_DAYS must be a whole number of days, 1 or more.");
    process.exit(1);
  }
  return days;
}

export interface ResolvedSnapshot {
  snapshot: Snapshot;
  /** Set when it came from the database. */
  scanId?: number;
  label: string;
}

/**
 * What to report on: a scan id ("12"), a snapshot JSON file, or by default the
 * newest scan in the database (falling back to the newest file in snapshots/).
 */
export function resolveSnapshot(db: Database, arg?: string): ResolvedSnapshot {
  if (arg && /^\d+$/.test(arg)) return { snapshot: loadSnapshot(db, Number(arg)), scanId: Number(arg), label: `scan #${arg}` };
  if (arg) return { snapshot: readSnapshotFile(resolve(cwd, arg)), label: arg };
  const latest = listScans(db, 1)[0];
  if (latest) return { snapshot: loadSnapshot(db, latest.id), scanId: latest.id, label: `scan #${latest.id}` };
  const dir = resolve(cwd, "snapshots");
  let files: string[] = [];
  try {
    files = readdirSync(dir).filter((n) => /^snapshot-.*\.json$/.test(n));
  } catch {
    // no snapshots folder
  }
  const newest = files.sort().at(-1);
  if (!newest) throw new Error("No scans yet. Run `pnpm scan` first.");
  return { snapshot: readSnapshotFile(resolve(dir, newest)), label: `snapshots/${newest}` };
}

export function readSnapshotFile(path: string): Snapshot {
  const snapshot = JSON.parse(readFileSync(path, "utf8")) as Snapshot;
  if (snapshot.schemaVersion !== 1) throw new Error(`${path} isn't a snapshot this version can read.`);
  return snapshot;
}

export function stamp(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 19)} UTC`;
}
