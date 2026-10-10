import { diffScans, type ChangeSet } from "../changes/diff.ts";
import type { Database } from "../db/database.ts";
import { documentedGuests } from "../db/notes.ts";
import { loadSnapshot, previousScan } from "../db/scans.ts";
import { getSettings } from "../db/settings.ts";
import { runRules } from "../rules/index.ts";
import type { Finding } from "../rules/types.ts";
import { scrubSnapshots } from "../scrub.ts";
import type { Snapshot } from "../snapshot.ts";
import { renderMarkdown } from "./markdown.ts";

export interface BuiltReport {
  markdown: string;
  findings: Finding[];
  changes?: ChangeSet;
  snapshot: Snapshot;
}

/**
 * The Markdown report for one snapshot, compared with the scan before it when
 * it came from the database. Redaction scrubs both scans with one mapping.
 */
export function buildReport(db: Database, snapshot: Snapshot, options: { scanId?: number; redact?: boolean } = {}): BuiltReport {
  const settings = getSettings(db);
  const documented = documentedGuests(db);
  const prev = options.scanId !== undefined ? previousScan(db, options.scanId) : undefined;
  let previous = prev ? loadSnapshot(db, prev.id) : undefined;
  let current = snapshot;

  if (options.redact) {
    const { snapshots, leaks } = scrubSnapshots(previous ? [current, previous] : [current], "share");
    if (leaks.length > 0) throw new Error(`Redaction left ${leaks.length} original value(s) in place, so no report was made.`);
    [current, previous] = [snapshots[0]!, snapshots[1]];
  }

  const findings = runRules(current, settings.thresholds, documented);
  const changes = previous ? diffScans(previous, current, runRules(previous, settings.thresholds, documented), findings) : undefined;
  return { markdown: renderMarkdown(current, findings, { redacted: options.redact, changes }), findings, changes, snapshot: current };
}
