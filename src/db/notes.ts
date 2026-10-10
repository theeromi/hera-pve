import type { Database } from "./database.ts";

// Purpose and owner per guest, kept across scans; and muted or acknowledged findings.

export interface GuestNote {
  purpose: string;
  owner: string;
  updatedAt: string;
}

export function guestNotes(db: Database): Map<string, GuestNote> {
  const rows = db.prepare("SELECT connection_id, vmid, purpose, owner, updated_at FROM guest_notes").all() as Array<{
    connection_id: string;
    vmid: number;
    purpose: string;
    owner: string;
    updated_at: string;
  }>;
  return new Map(rows.map((r) => [noteKey(r.connection_id, r.vmid), { purpose: r.purpose, owner: r.owner, updatedAt: r.updated_at }]));
}

export function saveGuestNote(db: Database, connectionId: string, vmid: number, purpose: string, owner: string): GuestNote {
  const updatedAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO guest_notes (connection_id, vmid, purpose, owner, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (connection_id, vmid) DO UPDATE SET purpose = excluded.purpose, owner = excluded.owner, updated_at = excluded.updated_at`,
  ).run(connectionId, vmid, purpose, owner, updatedAt);
  return { purpose, owner, updatedAt };
}

export function noteKey(connectionId: string, vmid: number): string {
  return `${connectionId}:${vmid}`;
}

/** Guests that have a purpose written in HERA-PVE, for the "Undocumented guest" rule. */
export function documentedGuests(db: Database): Set<string> {
  return new Set([...guestNotes(db)].filter(([, n]) => n.purpose.trim() !== "").map(([key]) => key));
}

export interface FindingAck {
  kind: "mute" | "ack";
  /** ISO time the mute ends, or null for "until I unmute it". */
  until: string | null;
  note: string;
  createdAt: string;
}

export function findingAcks(db: Database, now = new Date()): Map<string, FindingAck> {
  db.prepare("DELETE FROM finding_acks WHERE until IS NOT NULL AND until < ?").run(now.toISOString());
  const rows = db.prepare("SELECT key, kind, until, note, created_at FROM finding_acks").all() as Array<{
    key: string;
    kind: FindingAck["kind"];
    until: string | null;
    note: string;
    created_at: string;
  }>;
  return new Map(rows.map((r) => [r.key, { kind: r.kind, until: r.until, note: r.note, createdAt: r.created_at }]));
}

export function saveFindingAck(db: Database, key: string, kind: FindingAck["kind"], until: string | null, note: string): FindingAck {
  const createdAt = new Date().toISOString();
  db.prepare(
    `INSERT INTO finding_acks (key, kind, until, note, created_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET kind = excluded.kind, until = excluded.until, note = excluded.note, created_at = excluded.created_at`,
  ).run(key, kind, until, note, createdAt);
  return { kind, until, note, createdAt };
}

export function deleteFindingAck(db: Database, key: string): void {
  db.prepare("DELETE FROM finding_acks WHERE key = ?").run(key);
}
