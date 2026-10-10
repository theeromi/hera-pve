import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, test } from "vitest";
import { openDatabase } from "../src/db/database.ts";
import { getScan, listScans, loadFindings, loadSnapshot, previousScan, pruneScans } from "../src/db/scans.ts";
import { DEFAULT_SETTINGS, getSettings, setSetting } from "../src/db/settings.ts";
import { storeSnapshot } from "../src/service.ts";
import type { Snapshot } from "../src/snapshot.ts";

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/lab.scrubbed.json", import.meta.url), "utf8")) as Snapshot;
const at = (iso: string): Snapshot => ({ ...structuredClone(FIXTURE), scannedAt: iso, finishedAt: iso });

let dir: string | undefined;
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = undefined;
});

describe("scan storage", () => {
  test("a stored scan comes back identical, with its findings and summary", () => {
    const db = openDatabase(":memory:");
    const { record, findings, changes } = storeSnapshot(db, FIXTURE, "manual");
    expect(changes).toBeUndefined(); // first scan: nothing to compare with
    expect(loadSnapshot(db, record.id)).toEqual(FIXTURE);
    expect(loadFindings(db, record.id).map((f) => f.key).sort()).toEqual(findings.map((f) => f.key).sort());
    expect(getScan(db, record.id)?.summary).toEqual({
      connections: [
        { id: "pve1", name: "server-a", status: "ok", guests: 6, errors: 0 },
        { id: "pve2", name: "server-b", status: "ok", guests: 3, errors: 0 },
        { id: "pve3", name: "server-c", status: "ok", guests: 4, errors: 0 },
      ],
      findings: { critical: 1, high: 12, medium: 6, low: 14 },
    });
  });

  test("scans order by time, even when imported out of order, and each compares with the one before", () => {
    const db = openDatabase(":memory:");
    const late = storeSnapshot(db, at("2026-10-10T18:00:00.000Z"), "import");
    const early = storeSnapshot(db, at("2026-10-10T06:00:00.000Z"), "import");
    const middle = storeSnapshot(db, at("2026-10-10T12:00:00.000Z"), "manual");
    expect(listScans(db).map((s) => s.id)).toEqual([late.record.id, middle.record.id, early.record.id]);
    expect(previousScan(db, late.record.id)?.id).toBe(middle.record.id);
    expect(previousScan(db, early.record.id)).toBeUndefined();
    expect(middle.changes?.fromScannedAt).toBe("2026-10-10T06:00:00.000Z");
  });

  test("pruning removes old scans but always keeps the newest two", () => {
    const db = openDatabase(":memory:");
    setSetting(db, "retentionDays", 100_000); // storeSnapshot prunes too; keep everything until the explicit prune
    for (const day of ["01", "02", "03", "04"]) storeSnapshot(db, at(`2026-01-${day}T00:00:00.000Z`), "import");
    expect(pruneScans(db, 90, 2, new Date("2026-10-10T00:00:00Z"))).toBe(2);
    expect(listScans(db).map((s) => s.startedAt)).toEqual(["2026-01-04T00:00:00.000Z", "2026-01-03T00:00:00.000Z"]);
    const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
    expect(count("SELECT count(*) AS n FROM findings WHERE scan_id NOT IN (SELECT id FROM scans)")).toBe(0);
    expect(count("SELECT count(*) AS n FROM findings")).toBeGreaterThan(0);
  });

  test("settings default sensibly and keep what's saved", () => {
    const db = openDatabase(":memory:");
    expect(getSettings(db)).toEqual(DEFAULT_SETTINGS);
    setSetting(db, "scanIntervalMinutes", 120);
    setSetting(db, "thresholds", { ...DEFAULT_SETTINGS.thresholds, snapshotMaxAgeDays: 14 });
    expect(getSettings(db)).toMatchObject({ scanIntervalMinutes: 120, retentionDays: 90, thresholds: { snapshotMaxAgeDays: 14, backupMaxAgeDays: 7 } });
  });

  test("reopening a database file keeps its data, and the file is owner-only", () => {
    dir = mkdtempSync(join(tmpdir(), "hera-db-"));
    const path = join(dir, "hera-pve.db");
    const first = openDatabase(path);
    storeSnapshot(first, FIXTURE, "manual");
    first.close();
    const again = openDatabase(path);
    expect(listScans(again)).toHaveLength(1);
    again.close();
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});
