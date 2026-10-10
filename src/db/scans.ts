import { gunzipSync, gzipSync } from "node:zlib";
import type { Finding, Severity } from "../rules/types.ts";
import { SEVERITIES } from "../rules/types.ts";
import type { Snapshot } from "../snapshot.ts";
import { transaction, type Database } from "./database.ts";

export interface ScanSummary {
  connections: Array<{ id: string; name: string; status: "ok" | "failed"; guests: number; errors: number }>;
  findings: Record<Severity, number>;
}

export interface ScanRecord {
  id: number;
  startedAt: string;
  finishedAt: string;
  status: "ok" | "partial" | "failed";
  trigger: "manual" | "schedule" | "import";
  summary: ScanSummary;
}

interface ScanRow {
  id: number;
  started_at: string;
  finished_at: string;
  status: ScanRecord["status"];
  trigger: ScanRecord["trigger"];
  summary: string;
}

export function saveScan(db: Database, snapshot: Snapshot, findings: Finding[], trigger: ScanRecord["trigger"]): ScanRecord {
  const failed = snapshot.connections.filter((c) => c.status === "failed").length;
  const status = failed === 0 ? "ok" : failed === snapshot.connections.length ? "failed" : "partial";
  const summary: ScanSummary = {
    connections: snapshot.connections.map((c) => ({ id: c.id, name: c.name, status: c.status, guests: c.guests.length, errors: c.errors.length })),
    findings: Object.fromEntries(SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length])) as Record<Severity, number>,
  };
  return transaction(db, () => {
    const { lastInsertRowid } = db
      .prepare("INSERT INTO scans (started_at, finished_at, status, trigger, summary, snapshot) VALUES (?, ?, ?, ?, ?, ?)")
      .run(snapshot.scannedAt, snapshot.finishedAt, status, trigger, JSON.stringify(summary), gzipSync(JSON.stringify(snapshot)));
    const id = Number(lastInsertRowid);
    const insert = db.prepare("INSERT INTO findings (scan_id, key, rule_id, severity, connection_id, finding) VALUES (?, ?, ?, ?, ?, ?)");
    for (const f of findings) insert.run(id, f.key, f.ruleId, f.severity, f.target.connectionId, JSON.stringify(f));
    return { id, startedAt: snapshot.scannedAt, finishedAt: snapshot.finishedAt, status, trigger, summary };
  });
}

/** Swaps a scan's findings, e.g. after the thresholds change. */
export function replaceFindings(db: Database, scanId: number, findings: Finding[]): void {
  transaction(db, () => {
    db.prepare("DELETE FROM findings WHERE scan_id = ?").run(scanId);
    const insert = db.prepare("INSERT INTO findings (scan_id, key, rule_id, severity, connection_id, finding) VALUES (?, ?, ?, ?, ?, ?)");
    for (const f of findings) insert.run(scanId, f.key, f.ruleId, f.severity, f.target.connectionId, JSON.stringify(f));
  });
}

/** Newest first. */
export function listScans(db: Database, limit = 50): ScanRecord[] {
  const rows = db
    .prepare("SELECT id, started_at, finished_at, status, trigger, summary FROM scans ORDER BY started_at DESC, id DESC LIMIT ?")
    .all(limit) as unknown as ScanRow[];
  return rows.map(toRecord);
}

export function getScan(db: Database, id: number): ScanRecord | undefined {
  const row = db.prepare("SELECT id, started_at, finished_at, status, trigger, summary FROM scans WHERE id = ?").get(id) as unknown as ScanRow | undefined;
  return row ? toRecord(row) : undefined;
}

/** The scan just before this one in time, for "changes since last scan". */
export function previousScan(db: Database, id: number): ScanRecord | undefined {
  const row = db
    .prepare(
      `SELECT id, started_at, finished_at, status, trigger, summary FROM scans
       WHERE (started_at, id) < (SELECT started_at, id FROM scans WHERE id = ?)
       ORDER BY started_at DESC, id DESC LIMIT 1`,
    )
    .get(id) as unknown as ScanRow | undefined;
  return row ? toRecord(row) : undefined;
}

export function loadSnapshot(db: Database, id: number): Snapshot {
  const row = db.prepare("SELECT snapshot FROM scans WHERE id = ?").get(id) as { snapshot: Uint8Array } | undefined;
  if (!row) throw new Error(`No scan with id ${id}.`);
  return JSON.parse(gunzipSync(row.snapshot).toString("utf8")) as Snapshot;
}

export function loadFindings(db: Database, scanId: number): Finding[] {
  const rows = db.prepare("SELECT finding FROM findings WHERE scan_id = ?").all(scanId) as Array<{ finding: string }>;
  const findings = rows.map((r) => JSON.parse(r.finding) as Finding);
  return findings.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
}

/** Deletes scans older than `days`, always keeping the newest `keep`. Returns how many were removed. */
export function pruneScans(db: Database, days: number, keep = 2, now = new Date()): number {
  const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
  const { changes } = db
    .prepare(
      `DELETE FROM scans WHERE started_at < ?
       AND id NOT IN (SELECT id FROM scans ORDER BY started_at DESC, id DESC LIMIT ?)`,
    )
    .run(cutoff, keep);
  return Number(changes);
}

function toRecord(row: ScanRow): ScanRecord {
  return {
    id: row.id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    status: row.status,
    trigger: row.trigger,
    summary: JSON.parse(row.summary) as ScanSummary,
  };
}
