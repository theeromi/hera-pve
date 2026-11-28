import type { Thresholds } from "../rules/types.ts";
import { DEFAULT_THRESHOLDS } from "../rules/types.ts";
import { DEFAULT_TASK_DAYS } from "../scan.ts";
import type { Database } from "./database.ts";

export interface Settings {
  /** Minutes between scheduled scans. */
  scanIntervalMinutes: number;
  /** Days of scan history to keep. */
  retentionDays: number;
  /** Days of vzdump task history each scan reads. */
  backupHistoryDays: number;
  thresholds: Thresholds;
}

export const DEFAULT_SETTINGS: Settings = {
  scanIntervalMinutes: 360,
  retentionDays: 90,
  backupHistoryDays: DEFAULT_TASK_DAYS,
  thresholds: DEFAULT_THRESHOLDS,
};

export function getSettings(db: Database): Settings {
  const rows = db.prepare("SELECT key, value FROM settings").all() as Array<{ key: string; value: string }>;
  // Other modules keep their own keys here (the notification address); only these belong to Settings.
  const stored = Object.fromEntries(rows.filter((r) => Object.hasOwn(DEFAULT_SETTINGS, r.key)).map((r) => [r.key, JSON.parse(r.value) as unknown]));
  return {
    ...DEFAULT_SETTINGS,
    ...stored,
    thresholds: { ...DEFAULT_THRESHOLDS, ...((stored.thresholds as Partial<Thresholds> | undefined) ?? {}) },
  };
}

export function setSetting<K extends keyof Settings>(db: Database, key: K, value: Settings[K]): void {
  db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, JSON.stringify(value));
}
