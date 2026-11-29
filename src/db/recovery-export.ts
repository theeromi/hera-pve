import type { Database } from "./database.ts";

// The automatic recovery sheet copy: whether it's on, and how the last copy went.
// Both live in the settings table under their own keys, which getSettings() ignores.

const ENABLED_KEY = "recoveryExport";
const STATUS_KEY = "recoveryExportStatus";

/** A file in the export folder that HERA-PVE wrote, and which guest it's for. */
export interface ExportedFile {
  connectionId: string;
  vmid: number;
}

export interface ExportStatus {
  /** When the copy ran. */
  at: string;
  /** The scan it was written from. */
  scanId: number;
  scanStartedAt: string;
  /** The folder it wrote to; files are only ever removed from that same folder. */
  dir: string;
  ok: boolean;
  written: number;
  /** Earlier sheets left as they were, because this scan couldn't read their guest. */
  kept: number;
  removed: number;
  error: string | null;
  /** Every file HERA-PVE wrote there and still answers for, by name. */
  files: Record<string, ExportedFile>;
  /** Each server's part of the file names, from the last scan that reached it, so a server that's down keeps its names. */
  servers?: Record<string, string>;
}

export function exportEnabled(db: Database): boolean {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(ENABLED_KEY) as { value: string } | undefined;
  return row ? JSON.parse(row.value) === true : false;
}

export function setExportEnabled(db: Database, enabled: boolean): void {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(ENABLED_KEY, JSON.stringify(enabled));
}

export function exportStatus(db: Database): ExportStatus | undefined {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(STATUS_KEY) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as ExportStatus) : undefined;
}

export function saveExportStatus(db: Database, status: ExportStatus): void {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(STATUS_KEY, JSON.stringify(status));
}
