import { mkdir, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { buildReport } from "../report/build.ts";
import { SEVERITIES } from "../rules/types.ts";
import { cwd, openDb, resolveSnapshot } from "./common.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { redact: { type: "boolean", default: false }, out: { type: "string" } },
});

const db = openDb();
const resolved = resolveSnapshot(db, positionals[0]);
let report;
try {
  report = buildReport(db, resolved.snapshot, { scanId: resolved.scanId, redact: values.redact });
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
db.close();

const out = values.out
  ? resolve(cwd, values.out)
  : resolve(cwd, "reports", `report-${resolved.snapshot.scannedAt.replace(/[:.]/g, "-")}${values.redact ? "-redacted" : ""}.md`);
await mkdir(resolve(out, ".."), { recursive: true });
await writeFile(out, report.markdown, { mode: 0o600 });

const { findings, changes } = report;
const counts = SEVERITIES.map((s) => `${findings.filter((f) => f.severity === s).length} ${s}`).join(", ");
console.log(`Report from ${resolved.label}: ${findings.length} findings (${counts})${changes ? `, ${changes.changes.length} changes since the previous scan` : ""}`);
console.log(`Written to ${relative(cwd, out)}${values.redact ? " (redacted)" : ""}`);
