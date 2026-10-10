import { headline } from "../changes/format.ts";
import { listScans } from "../db/scans.ts";
import { getSettings } from "../db/settings.ts";
import { PRODUCT_NAME, PRODUCT_VERSION } from "../product.ts";
import { SEVERITIES } from "../rules/types.ts";
import { Scheduler } from "../scheduler.ts";
import { scanAndStore } from "../service.ts";
import { connectionsOrExit, openDb } from "./common.ts";

// `pnpm start`: the long-running HERA-PVE process. For now it scans on a
// schedule; Phase 4 adds the web UI to this same process.

const connections = connectionsOrExit();
const db = openDb();
const settings = getSettings(db);
const intervalMinutes = Number(process.env.HERA_SCAN_INTERVAL_MINUTES ?? settings.scanIntervalMinutes);
const last = listScans(db, 1)[0];
const log = (message: string) => console.log(`${new Date().toISOString().slice(0, 19).replace("T", " ")}  ${message}`);

const scheduler = new Scheduler({
  intervalMinutes,
  lastRunAt: last ? new Date(last.startedAt) : undefined,
  run: async () => {
    log(`Scanning ${connections.length} connection(s)…`);
    const { record, changes, pruned } = await scanAndStore(db, connections, "schedule");
    const failed = record.summary.connections.filter((c) => c.status === "failed").map((c) => c.name);
    log(
      `Scan #${record.id} ${record.status}. Findings: ${SEVERITIES.map((s) => `${record.summary.findings[s]} ${s}`).join(", ")}.` +
        (failed.length ? ` Failed: ${failed.join(", ")}.` : "") +
        (changes ? ` Since last scan: ${headline(changes)}.` : "") +
        (pruned ? ` Pruned ${pruned} old scan(s).` : ""),
    );
    log(`Next scan at ${scheduler.nextRunAt().toLocaleString()}.`);
  },
  onError: (err) => log(`Scan failed: ${err instanceof Error ? err.message : String(err)}`),
});

log(`${PRODUCT_NAME} ${PRODUCT_VERSION} started. Scanning every ${every(intervalMinutes)}; next scan at ${scheduler.nextRunAt().toLocaleString()}.`);
scheduler.start();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    log("Stopping after any scan in progress…");
    await scheduler.stop();
    db.close();
    process.exit(0);
  });
}

function every(minutes: number): string {
  if (minutes % 60 === 0) return minutes === 60 ? "hour" : `${minutes / 60} hours`;
  return minutes === 1 ? "minute" : `${minutes} minutes`;
}
