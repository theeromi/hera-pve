import { mkdir, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { formatChangesText } from "../changes/format.ts";
import { PRODUCT_NAME } from "../product.ts";
import { SEVERITIES } from "../rules/types.ts";
import { scanAndStore } from "../service.ts";
import { scannable } from "../connections.ts";
import { Notifier } from "../notify/notifier.ts";
import { RecoveryExporter } from "../recovery/export.ts";
import { cwd, openDb, printEnvProblems, problemsOf, registry, taskDaysFromEnv } from "./common.ts";
import { formatSummary } from "./summary.ts";

const { values } = parseArgs({ options: { json: { type: "boolean", default: false } } });

const db = openDb();
const { known, envProblems, box } = registry(db);
printEnvProblems(envProblems);
for (const k of known()) if (k.problem) console.error(`Skipping ${k.config.name ?? k.config.id}: ${k.problem}`);
const connections = scannable(known());
if (connections.length === 0) {
  console.error("No servers to scan. Add one in the web UI (pnpm start, then Setup), or as a PVE1_* block in .env (see .env.example).");
  process.exit(1);
}
console.log(`${PRODUCT_NAME} scan of ${connections.length} connection(s)…\n`);
const outcome = await scanAndStore(db, connections, "manual", { taskDays: taskDaysFromEnv() });
// Started now, awaited before exiting: the scan is already saved and its summary prints meanwhile.
const notified = new Notifier(db, box, { log: (message) => console.error(message) }).afterScan(outcome, problemsOf(known()));
const exporter = new RecoveryExporter(db, process.env.HERA_RECOVERY_DIR, { log: (message) => console.error(message) });
const exported = exporter.afterScan(outcome);

console.log(formatSummary(outcome.snapshot));
console.log(
  `\nScan #${outcome.record.id} saved. Findings: ${SEVERITIES.map((s) => `${outcome.record.summary.findings[s]} ${s}`).join(", ")}.`,
);
console.log(outcome.changes ? `\n${formatChangesText(outcome.changes)}` : "\nFirst scan, so there's nothing to compare with yet.");
if (outcome.pruned) console.log(`\nRemoved ${outcome.pruned} scan(s) older than the retention period.`);

if (values.json) {
  // The raw snapshot, for `pnpm scrub` or debugging. It holds real lab data and VM notes.
  const dir = resolve(cwd, "snapshots");
  await mkdir(dir, { recursive: true });
  const file = resolve(dir, `snapshot-${outcome.snapshot.scannedAt.replace(/[:.]/g, "-")}.json`);
  await writeFile(file, `${JSON.stringify(outcome.snapshot, null, 2)}\n`, { mode: 0o600 });
  console.log(`Snapshot also written to ${relative(cwd, file)}`);
}

await Promise.all([notified, exported]);
if (exporter.enabled && exporter.view().last?.ok) console.log(`Recovery sheets copied to ${exporter.dir}.`);
const stuck = exporter.busy;
db.close();
process.exitCode = outcome.record.status === "failed" ? 1 : 0;
// A copy stuck on a hung share would keep the process alive; the scan itself is saved.
if (stuck) process.exit();
