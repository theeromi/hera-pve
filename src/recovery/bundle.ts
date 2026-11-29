import { type GuestNote, noteKey } from "../db/notes.ts";
import type { Lab } from "../rules/lab.ts";
import { mdText } from "../report/md.ts";
import type { ConnectionSnapshot, GuestSnapshot, Snapshot } from "../snapshot.ts";
import { buildRecoverySheet, recoveryMarkdown, type RecoverySheet } from "./sheet.ts";

// Every recovery sheet from one scan at once: for printing them all, one Markdown file
// with all of them, and the copy written to a folder after each scan.

export interface SheetGuest {
  conn: ConnectionSnapshot;
  guest: GuestSnapshot;
}

export interface SheetEntry extends SheetGuest {
  sheet: RecoverySheet;
}

/** Every guest with a sheet: server by server in scan order, then by VMID. Templates are left out, as the rules leave them out. */
export function sheetGuests(lab: Lab): SheetGuest[] {
  return lab.connections.flatMap((conn) => lab.guests(conn).map((guest) => ({ conn, guest })));
}

export function sheetFor(lab: Lab, { conn, guest }: SheetGuest, notes: Map<string, GuestNote>): SheetEntry {
  return { conn, guest, sheet: buildRecoverySheet(lab, conn, guest, notes.get(noteKey(conn.id, guest.vmid))) };
}

export function allRecoverySheets(lab: Lab, notes: Map<string, GuestNote>): SheetEntry[] {
  return sheetGuests(lab).map((g) => sheetFor(lab, g, notes));
}

/** Names of servers in the scan that weren't reached, so their guests have no sheet in it. */
export function unreachedServers(snapshot: Snapshot): string[] {
  return snapshot.connections.filter((c) => c.status !== "ok").map((c) => c.name);
}

export function templateCount(lab: Lab): number {
  return lab.connections.reduce((n, c) => n + c.guests.filter((g) => g.template).length, 0);
}

/** One Markdown file with every sheet, each under its own heading. */
export function recoveryBundleMarkdown(lab: Lab, entries: SheetEntry[]): string {
  const servers = new Set(entries.map((e) => e.conn.id)).size;
  const templates = templateCount(lab);
  const out = [
    "# Recovery sheets",
    "",
    `From the scan on ${lab.snapshot.scannedAt.slice(0, 16).replace("T", " ")} UTC: ${plural(entries.length, "guest")} on ${plural(servers, "server")}${templates ? `. ${plural(templates, "template is", "templates are")} left out` : ""}. Print it, or keep it somewhere that isn't this lab.`,
    "",
  ];
  const unreached = unreachedServers(lab.snapshot);
  if (unreached.length) {
    out.push(...unreached.map((name) => `- ⚠ ${mdText(name)} wasn't reached in this scan, so its guests aren't in this file.`), "");
  }
  if (entries.length === 0) {
    out.push("No guests in this scan.", "");
    return out.join("\n");
  }
  out.push("## Contents", "", ...entries.map((e, i) => `${i + 1}. ${mdText(e.sheet.title)}`), "");
  for (const e of entries) out.push("---", "", recoveryMarkdown(e.sheet, 2));
  return out.join("\n");
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Letters, digits, dots, dashes and underscores only, lower case, so it's the same file on any filesystem. */
export function fileSlug(text: string, max = 40): string {
  return text
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/[._-]{2,}/g, "-")
    .replace(/^[._-]+/, "")
    .slice(0, max)
    .replace(/[._-]+$/, "");
}

/** A file name is one of these, or HERA-PVE won't write or remove it. */
export const SHEET_FILE = /^[a-z0-9][a-z0-9._-]{0,150}\.md$/;

/**
 * Each server's part of a file name: its name as a slug. A server the scan didn't reach has
 * no real name in it (only its id), so it keeps the one it had when last reached (`known`).
 */
export function serverBases(snapshot: Snapshot, known: Record<string, string> = {}): Map<string, string> {
  const fromName = (c: ConnectionSnapshot) => fileSlug(c.name) || fileSlug(c.id) || "server";
  return new Map(snapshot.connections.map((c) => [c.id, c.status === "ok" ? fromName(c) : (known[c.id] ?? fromName(c))]));
}

/**
 * One file name per guest, from its server, VMID and name: `server-a-101-web.md`.
 * Servers whose names come out the same get their id added, and every name is unique.
 * Every server in the scan counts, reached or not, so a name doesn't change because
 * another server was down.
 */
export function sheetFileNames(snapshot: Snapshot, guests: SheetGuest[], known: Record<string, string> = {}): Map<SheetGuest, string> {
  const bases = serverBases(snapshot, known);
  const counts = new Map<string, number>();
  for (const base of bases.values()) counts.set(base, (counts.get(base) ?? 0) + 1);
  const slug = (c: ConnectionSnapshot) => {
    const base = bases.get(c.id) ?? (fileSlug(c.name) || "server");
    return (counts.get(base) ?? 0) > 1 ? `${base}-${fileSlug(c.id) || "x"}` : base;
  };

  const names = new Map<SheetGuest, string>();
  const used = new Set<string>();
  for (const g of guests) {
    const guestSlug = fileSlug(g.guest.name);
    const stem = `${slug(g.conn)}-${g.guest.vmid}${guestSlug ? `-${guestSlug}` : ""}`;
    let name = `${stem}.md`;
    for (let i = 2; used.has(name); i++) name = `${stem}-${i}.md`;
    used.add(name);
    names.set(g, name);
  }
  return names;
}
