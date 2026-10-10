import { resolve } from "node:path";
import { storeSnapshot } from "../service.ts";
import { cwd, openDb, readSnapshotFile } from "./common.ts";

// `pnpm import-json <snapshot.json>...`: adds snapshot files to the scan history, oldest first.

const files = process.argv.slice(2);
if (files.length === 0) {
  console.error("Usage: pnpm import-json snapshots/snapshot-*.json");
  process.exit(1);
}
const snapshots = files.map((f) => readSnapshotFile(resolve(cwd, f))).sort((a, b) => a.scannedAt.localeCompare(b.scannedAt));
const db = openDb();
const existing = new Set((db.prepare("SELECT started_at FROM scans").all() as Array<{ started_at: string }>).map((r) => r.started_at));
for (const snapshot of snapshots) {
  if (existing.has(snapshot.scannedAt)) {
    console.log(`Skipped ${snapshot.scannedAt}: already imported.`);
    continue;
  }
  const { record } = storeSnapshot(db, snapshot, "import");
  console.log(`Imported ${snapshot.scannedAt} as scan #${record.id}.`);
}
db.close();
