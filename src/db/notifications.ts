import { randomBytes } from "node:crypto";
import { EVENT_IDS, type NotifyEvent, type TargetKind } from "../notify/catalog.ts";
import type { SecretBox } from "../secrets.ts";
import type { Database } from "./database.ts";

// Notification targets. The parts that address a target are encrypted at rest and
// decrypted only to send; the browser only ever sees a masked form.

/** Everything secret about a target: kept encrypted, never returned to the browser. */
export interface TargetSecret {
  /** The webhook or Discord URL, or the ntfy server. */
  url: string;
  /** ntfy only. */
  topic?: string;
  /** ntfy: an access token, sent as a bearer token. Webhook: the whole Authorization header. */
  token?: string;
}

export interface NotificationTarget {
  id: string;
  kind: TargetKind;
  name: string;
  /** Undefined when it can't be decrypted (the encryption key changed). */
  secret?: TargetSecret;
  events: NotifyEvent[];
  details: boolean;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  lastSentAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
  lastDigestAt: string | null;
}

interface Row {
  id: string;
  kind: TargetKind;
  name: string;
  secret: string;
  events: string;
  details: number;
  enabled: number;
  created_at: string;
  updated_at: string;
  last_sent_at: string | null;
  last_error: string | null;
  last_error_at: string | null;
  last_digest_at: string | null;
}

export function listTargets(db: Database, box: SecretBox): NotificationTarget[] {
  const rows = db.prepare("SELECT * FROM notification_targets ORDER BY created_at, id").all() as unknown as Row[];
  return rows.map((r) => toTarget(r, box));
}

export function getTarget(db: Database, box: SecretBox, id: string): NotificationTarget | undefined {
  const row = db.prepare("SELECT * FROM notification_targets WHERE id = ?").get(id) as unknown as Row | undefined;
  return row ? toTarget(row, box) : undefined;
}

export function createTarget(
  db: Database,
  box: SecretBox,
  input: { kind: TargetKind; name: string; secret: TargetSecret; events: NotifyEvent[]; details: boolean },
  now = new Date(),
): NotificationTarget {
  const id = `n-${randomBytes(4).toString("hex")}`;
  const at = now.toISOString();
  const events = cleanEvents(input.events);
  db.prepare(
    `INSERT INTO notification_targets (id, kind, name, secret, events, details, enabled, created_at, updated_at, last_digest_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
  ).run(id, input.kind, input.name, box.encrypt(JSON.stringify(input.secret)), JSON.stringify(events), input.details ? 1 : 0, at, at, events.includes("digest") ? at : null);
  return getTarget(db, box, id)!;
}

/** Name, events, details and on/off. The address can't be edited: delete the target and add it again. */
export function updateTarget(
  db: Database,
  id: string,
  changes: { name: string; events: NotifyEvent[]; details: boolean; enabled: boolean },
  now = new Date(),
): boolean {
  const at = now.toISOString();
  const events = cleanEvents(changes.events);
  // The weekly summary counts from when it was turned on, so turning it on doesn't send one straight away.
  const { changes: updated } = db
    .prepare(
      `UPDATE notification_targets SET name = ?, events = ?, details = ?, enabled = ?, updated_at = ?,
         last_digest_at = CASE WHEN ? AND last_digest_at IS NULL THEN ? ELSE last_digest_at END
       WHERE id = ?`,
    )
    .run(changes.name, JSON.stringify(events), changes.details ? 1 : 0, changes.enabled ? 1 : 0, at, events.includes("digest") ? 1 : 0, at, id);
  return Number(updated) > 0;
}

export function deleteTarget(db: Database, id: string): boolean {
  return Number(db.prepare("DELETE FROM notification_targets WHERE id = ?").run(id).changes) > 0;
}

/** The outcome of a send, shown on the target's card. A success keeps the last error, with its time. */
export function recordSend(db: Database, id: string, result: { ok: boolean; error?: string }, now = new Date()): void {
  if (result.ok) db.prepare("UPDATE notification_targets SET last_sent_at = ? WHERE id = ?").run(now.toISOString(), id);
  else db.prepare("UPDATE notification_targets SET last_error = ?, last_error_at = ? WHERE id = ?").run((result.error ?? "Failed.").slice(0, 500), now.toISOString(), id);
}

export function recordDigest(db: Database, id: string, now = new Date()): void {
  db.prepare("UPDATE notification_targets SET last_digest_at = ? WHERE id = ?").run(now.toISOString(), id);
}

/** HERA-PVE's own address, for links in notifications. Empty: notifications carry no link. */
export function getHeraUrl(db: Database): string {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'heraUrl'").get() as { value: string } | undefined;
  return row ? String(JSON.parse(row.value)) : "";
}

export function setHeraUrl(db: Database, url: string): void {
  db.prepare("INSERT INTO settings (key, value) VALUES ('heraUrl', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(JSON.stringify(url));
}

export function getNotifyState<T>(db: Database, key: string): T | undefined {
  const row = db.prepare("SELECT value FROM notification_state WHERE key = ?").get(key) as { value: string } | undefined;
  return row ? (JSON.parse(row.value) as T) : undefined;
}

export function setNotifyState(db: Database, key: string, value: unknown): void {
  db.prepare("INSERT INTO notification_state (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value").run(key, JSON.stringify(value));
}

function cleanEvents(events: NotifyEvent[]): NotifyEvent[] {
  return EVENT_IDS.filter((e) => events.includes(e));
}

function toTarget(r: Row, box: SecretBox): NotificationTarget {
  let secret: TargetSecret | undefined;
  try {
    secret = JSON.parse(box.decrypt(r.secret)) as TargetSecret;
  } catch {
    secret = undefined;
  }
  return {
    id: r.id,
    kind: r.kind,
    name: r.name,
    secret,
    events: cleanEvents(JSON.parse(r.events) as NotifyEvent[]),
    details: r.details === 1,
    enabled: r.enabled === 1,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    lastSentAt: r.last_sent_at,
    lastError: r.last_error,
    lastErrorAt: r.last_error_at,
    lastDigestAt: r.last_digest_at,
  };
}
