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
  const previous = prev ? loadSnapshot(db, prev.id) : undefined;

  // Rules run on the real data, then everything is redacted with one mapping. Running them
  // on a redacted copy would lose findings that need what redaction removes (VM notes).
  const findings = runRules(snapshot, settings.thresholds, documented);
  const changes = previous ? diffScans(previous, snapshot, runRules(previous, settings.thresholds, documented), findings) : undefined;
  if (!options.redact) return { markdown: renderMarkdown(snapshot, findings, { changes }), findings, changes, snapshot };

  const scrubbed = scrubSnapshots(previous ? [snapshot, previous] : [snapshot], "share", [findings, changes]);
  if (scrubbed.leaks.length > 0) throw new Error(`Redaction left ${scrubbed.leaks.length} original value(s) in place, so no report was made.`);
  const [current] = scrubbed.snapshots;
  const [redactedFindings, redactedChanges] = scrubbed.also;
  const markdown = renderMarkdown(current!, redactedFindings, { redacted: true, changes: redactedChanges });
  return { markdown, findings: redactedFindings, changes: redactedChanges, snapshot: current! };
}
