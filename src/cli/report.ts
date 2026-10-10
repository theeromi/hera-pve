import { mkdir, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { diffScans, type ChangeSet } from "../changes/diff.ts";
import { loadSnapshot, previousScan } from "../db/scans.ts";
import { getSettings } from "../db/settings.ts";
import { renderMarkdown } from "../report/markdown.ts";
import { runRules } from "../rules/index.ts";
import { SEVERITIES } from "../rules/types.ts";
import { scrubSnapshots } from "../scrub.ts";
import type { Snapshot } from "../snapshot.ts";
import { cwd, openDb, resolveSnapshot } from "./common.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { redact: { type: "boolean", default: false }, out: { type: "string" } },
});

const db = openDb();
const resolved = resolveSnapshot(db, positionals[0]);
const thresholds = getSettings(db).thresholds;
const prev = resolved.scanId !== undefined ? previousScan(db, resolved.scanId) : undefined;
let previous: Snapshot | undefined = prev ? loadSnapshot(db, prev.id) : undefined;
let snapshot = resolved.snapshot;

if (values.redact) {
  // Both scans share one mapping, so the comparison still lines up.
  const { snapshots, leaks } = scrubSnapshots(previous ? [snapshot, previous] : [snapshot], "share");
  if (leaks.length > 0) {
    console.error(`Redaction left ${leaks.length} original value(s) in place, so no report was written.`);
    process.exit(1);
  }
  [snapshot, previous] = [snapshots[0]!, snapshots[1]];
}

const findings = runRules(snapshot, thresholds);
const changes: ChangeSet | undefined = previous ? diffScans(previous, snapshot, runRules(previous, thresholds), findings) : undefined;
const markdown = renderMarkdown(snapshot, findings, { redacted: values.redact, changes });

const out = values.out
  ? resolve(cwd, values.out)
  : resolve(cwd, "reports", `report-${snapshot.scannedAt.replace(/[:.]/g, "-")}${values.redact ? "-redacted" : ""}.md`);
await mkdir(resolve(out, ".."), { recursive: true });
await writeFile(out, markdown, { mode: 0o600 });
db.close();

const counts = SEVERITIES.map((s) => `${findings.filter((f) => f.severity === s).length} ${s}`).join(", ");
console.log(`Report from ${resolved.label}: ${findings.length} findings (${counts})${changes ? `, ${changes.changes.length} changes since the previous scan` : ""}`);
console.log(`Written to ${relative(cwd, out)}${values.redact ? " (redacted)" : ""}`);
