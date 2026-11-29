import { networkInterfaces } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { headline } from "../changes/format.ts";
import { dataDir } from "../db/database.ts";
import { listScans } from "../db/scans.ts";
import { getSettings } from "../db/settings.ts";
import { PRODUCT_NAME, PRODUCT_VERSION } from "../product.ts";
import { SEVERITIES } from "../rules/types.ts";
import { Scheduler } from "../scheduler.ts";
import { buildApp } from "../server/app.ts";
import { newSetupCode, userCount } from "../server/auth.ts";
import { hostnamesSetting, trustProxySetting } from "../server/network.ts";
import { scanAndStore } from "../service.ts";
import { scannable } from "../connections.ts";
import { Notifier } from "../notify/notifier.ts";
import { RecoveryExporter } from "../recovery/export.ts";
import { cwd, openDb, printEnvProblems, problemsOf, registry } from "./common.ts";

// `pnpm start`: the long-running HERA-PVE process. It scans on a schedule and
// serves the web UI from the same database.

const db = openDb();
const { known, envProblems, box } = registry(db);
printEnvProblems(envProblems);
const settings = getSettings(db);
const intervalMinutes = Number(process.env.HERA_SCAN_INTERVAL_MINUTES ?? settings.scanIntervalMinutes);
const host = process.env.HERA_HOST ?? "0.0.0.0";
const port = Number(process.env.HERA_PORT ?? 8080);
const last = listScans(db, 1)[0];
const log = (message: string) => console.log(`${new Date().toISOString().slice(0, 19).replace("T", " ")}  ${message}`);
const notifier = new Notifier(db, box, { log });
const exporter = new RecoveryExporter(db, process.env.HERA_RECOVERY_DIR, { log });

const scheduler = new Scheduler({
  intervalMinutes,
  lastRunAt: last ? new Date(last.startedAt) : undefined,
  run: async () => {
    const connections = scannable(known());
    if (connections.length === 0) {
      log(
        known().length === 0
          ? "No servers to scan yet. Add one in the web UI under Setup."
          : "Every server needs attention in Setup (its stored token can't be decrypted), so there's nothing to scan.",
      );
      return;
    }
    log(`Scanning ${connections.length} server(s)…`);
    const outcome = await scanAndStore(db, connections, "schedule");
    // Not awaited: notifications go out beside the next steps and never hold up the scan.
    void notifier.afterScan(outcome, problemsOf(known()));
    // The same for the copy of every recovery sheet to HERA_RECOVERY_DIR, when it's on.
    void exporter.afterScan(outcome);
    const { record, changes, pruned } = outcome;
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

const setupCode = userCount(db) === 0 ? newSetupCode() : undefined;
const app = buildApp({
  db,
  connections: known,
  secretBox: box,
  envProblems,
  scheduler,
  notifier,
  exporter,
  setupCode,
  dataDir: dataDir(cwd),
  staticDir: fileURLToPath(new URL("../../dist/web", import.meta.url)),
  trustProxy: trustProxySetting(process.env.HERA_TRUST_PROXY),
  allowedHosts: hostnamesSetting(process.env.HERA_HOSTNAMES),
});

try {
  await app.listen({ host, port });
} catch (err) {
  console.error(`Couldn't listen on ${host}:${port}: ${err instanceof Error ? err.message : String(err)}. Set HERA_PORT to use another port.`);
  process.exit(1);
}

if (box.source === "file") log(`Token secrets added in the UI are encrypted with ${join(dataDir(cwd), "secret.key")}. Set HERA_SECRET_KEY to keep the key outside the data folder.`);
log(`${PRODUCT_NAME} ${PRODUCT_VERSION} started. Scanning every ${every(intervalMinutes)}; next scan at ${scheduler.nextRunAt().toLocaleString()}.`);
for (const url of urls(host, port)) log(`Web UI: ${url}`);
if (exporter.problem) log(exporter.problem);
else if (exporter.enabled) log(`Recovery sheets are copied to ${exporter.dir} after each scan.`);
if (setupCode) {
  log("First run: open the web UI to create the admin account. It asks for this one-time setup code:");
  log(`    ${setupCode}`);
}
scheduler.start();

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, async () => {
    log("Stopping after any scan in progress…");
    await scheduler.stop();
    // Docker waits 10 s before killing the container; a send or copy still going after 5 s is dropped.
    await Promise.all([notifier.idle(5_000), exporter.idle(5_000)]);
    await app.close();
    db.close();
    process.exit(0);
  });
}

function urls(bind: string, listenPort: number): string[] {
  if (bind !== "0.0.0.0" && bind !== "::") return [`http://${bind}:${listenPort}`];
  const lan = Object.values(networkInterfaces())
    .flat()
    .filter((i) => i && i.family === "IPv4" && !i.internal)
    .map((i) => `http://${i!.address}:${listenPort}`);
  return [`http://localhost:${listenPort}`, ...lan];
}

function every(minutes: number): string {
  if (minutes % 60 === 0) return minutes === 60 ? "hour" : `${minutes / 60} hours`;
  return minutes === 1 ? "minute" : `${minutes} minutes`;
}
