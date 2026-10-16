import { scanConnection } from "./collect/scan-connection.ts";
import { scanBackupServer } from "./collect/scan-pbs.ts";
import type { ConnectionConfig } from "./config.ts";
import { PRODUCT_NAME, PRODUCT_VERSION } from "./product.ts";
import type { Snapshot } from "./snapshot.ts";

export const DEFAULT_TASK_DAYS = 60;

/** Scans every connection, Proxmox VE and Backup Server alike, in parallel and assembles one snapshot. */
export async function runScan(connections: ConnectionConfig[], options: { taskDays?: number } = {}): Promise<Snapshot> {
  const taskDays = options.taskDays ?? DEFAULT_TASK_DAYS;
  const started = new Date();
  const [results, backupServers] = await Promise.all([
    Promise.all(connections.filter((c) => c.kind !== "pbs").map((conn) => scanConnection(conn, { taskDays, now: started }))),
    Promise.all(connections.filter((c) => c.kind === "pbs").map((conn) => scanBackupServer(conn, { now: started }))),
  ]);
  return {
    schemaVersion: 1,
    tool: { name: PRODUCT_NAME, version: PRODUCT_VERSION },
    scannedAt: started.toISOString(),
    finishedAt: new Date().toISOString(),
    backupHistoryDays: taskDays,
    connections: results,
    backupServers,
  };
}
