import { mkdir, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { scanConnection } from "../collect/scan-connection.ts";
import { ConfigError, loadConnections, type ConnectionConfig } from "../config.ts";
import { PRODUCT_NAME, PRODUCT_VERSION } from "../product.ts";
import type { Snapshot } from "../snapshot.ts";
import { formatSummary } from "./summary.ts";

const cwd = process.cwd();

let connections: ConnectionConfig[];
try {
  connections = loadConnections(process.env, cwd);
} catch (err) {
  if (!(err instanceof ConfigError)) throw err;
  console.error(`Problems in .env:\n${err.problems.map((p) => `  - ${p}`).join("\n")}`);
  process.exit(1);
}
if (connections.length === 0) {
  console.error("No connections configured. Copy .env.example to .env and fill in PVE1_HOST, PVE1_TOKEN_ID and PVE1_TOKEN_SECRET.");
  process.exit(1);
}

const taskDays = Number(process.env.HERA_TASK_DAYS ?? 60);
if (!Number.isInteger(taskDays) || taskDays < 1) {
  console.error("HERA_TASK_DAYS must be a whole number of days, 1 or more.");
  process.exit(1);
}

console.log(`${PRODUCT_NAME} scan of ${connections.length} connection(s), reading ${taskDays} days of backup history…\n`);
const started = new Date();
const results = await Promise.all(connections.map((conn) => scanConnection(conn, { taskDays, now: started })));
const snapshot: Snapshot = {
  schemaVersion: 1,
  tool: { name: PRODUCT_NAME, version: PRODUCT_VERSION },
  scannedAt: started.toISOString(),
  finishedAt: new Date().toISOString(),
  backupHistoryDays: taskDays,
  connections: results,
};

const dir = resolve(cwd, "snapshots");
await mkdir(dir, { recursive: true });
const file = resolve(dir, `snapshot-${snapshot.scannedAt.replace(/[:.]/g, "-")}.json`);
await writeFile(file, `${JSON.stringify(snapshot, null, 2)}\n`, { mode: 0o600 });

console.log(formatSummary(snapshot));
console.log(`\nSnapshot written to ${relative(cwd, file)}`);
process.exitCode = results.every((r) => r.status === "failed") ? 1 : 0;
