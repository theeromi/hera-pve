import { diffScans, type ChangeSet } from "./changes/diff.ts";
import type { ConnectionConfig } from "./config.ts";
import type { Database } from "./db/database.ts";
import { loadFindings, loadSnapshot, previousScan, pruneScans, saveScan, type ScanRecord } from "./db/scans.ts";
import { documentedGuests } from "./db/notes.ts";
import { getSettings } from "./db/settings.ts";
import { runRules } from "./rules/index.ts";
import type { Finding } from "./rules/types.ts";
import { runScan } from "./scan.ts";
import type { Snapshot } from "./snapshot.ts";

// The one path every scan takes, whether started by hand, by the scheduler,
// or imported from a file: run the rules, save, prune, compare.

export interface ScanOutcome {
  record: ScanRecord;
  snapshot: Snapshot;
  findings: Finding[];
  /** Compared with the scan before it; missing for the very first scan. */
  changes?: ChangeSet;
  pruned: number;
}

export async function scanAndStore(
  db: Database,
  connections: ConnectionConfig[],
  trigger: ScanRecord["trigger"],
  options: { taskDays?: number } = {},
): Promise<ScanOutcome> {
  const snapshot = await runScan(connections, { taskDays: options.taskDays ?? getSettings(db).backupHistoryDays });
  return storeSnapshot(db, snapshot, trigger);
}

export function storeSnapshot(db: Database, snapshot: Snapshot, trigger: ScanRecord["trigger"]): ScanOutcome {
  const settings = getSettings(db);
  const findings = runRules(snapshot, settings.thresholds, documentedGuests(db));
  const record = saveScan(db, snapshot, findings, trigger);
  const changes = changesFor(db, record.id, snapshot, findings);
  const pruned = pruneScans(db, settings.retentionDays);
  return { record, snapshot, findings, changes, pruned };
}

/** Changes between a scan and the one before it. */
export function changesFor(db: Database, scanId: number, snapshot?: Snapshot, findings?: Finding[]): ChangeSet | undefined {
  const prev = previousScan(db, scanId);
  if (!prev) return undefined;
  return diffScans(loadSnapshot(db, prev.id), snapshot ?? loadSnapshot(db, scanId), loadFindings(db, prev.id), findings ?? loadFindings(db, scanId));
}
