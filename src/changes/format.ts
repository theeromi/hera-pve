import type { Change, ChangeKind, ChangeSet } from "./diff.ts";

const ORDER: ChangeKind[] = [
  "connection",
  "finding-opened",
  "finding-severity",
  "finding-resolved",
  "guest-added",
  "guest-removed",
  "guest",
  "node",
  "storage",
  "backup-job",
];

const MARK: Record<ChangeKind, string> = {
  connection: "!",
  "finding-opened": "+",
  "finding-severity": "~",
  "finding-resolved": "✓",
  "guest-added": "+",
  "guest-removed": "-",
  guest: "~",
  node: "~",
  storage: "~",
  "backup-job": "~",
};

export function headline(set: ChangeSet): string {
  const count = (kinds: ChangeKind[]) => set.changes.filter((c) => kinds.includes(c.kind)).length;
  const parts = [
    [count(["finding-opened"]), "finding", "opened"],
    [count(["finding-resolved"]), "finding", "resolved"],
    [count(["guest-added"]), "guest", "added"],
    [count(["guest-removed"]), "guest", "removed"],
    [count(["guest"]), "guest", "changed"],
    [count(["node", "storage", "backup-job", "connection"]), "infrastructure change", ""],
  ] as const;
  const text = parts
    .filter(([n]) => n > 0)
    .map(([n, noun, verb]) => `${n} ${noun}${n === 1 ? "" : "s"}${verb ? ` ${verb}` : ""}`);
  text.push(`${set.newBackups} new backup${set.newBackups === 1 ? "" : "s"}`);
  return text.join(" · ");
}

export function sortChanges(changes: Change[]): Change[] {
  return [...changes].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
}

/** Plain text for the terminal, grouped by server. */
export function formatChangesText(set: ChangeSet): string {
  const lines = [`Changes since ${stamp(set.fromScannedAt)} (${gap(set)} earlier): ${headline(set)}`];
  if (set.changes.length === 0) return `${lines[0]}\n  Nothing else changed.`;
  for (const [name, changes] of byConnection(set.changes)) {
    lines.push(`  ${name}`);
    for (const c of sortChanges(changes)) {
      const tag = c.severity ? `[${c.severity}] ` : "";
      lines.push(`    ${MARK[c.kind]} ${tag}${c.label}: ${c.summary}`);
    }
  }
  return lines.join("\n");
}

/** A Markdown section for the report. */
export function formatChangesMarkdown(set: ChangeSet): string[] {
  const out = [`## Changes since the previous scan`, "", `Compared with the scan from ${stamp(set.fromScannedAt)} (${gap(set)} earlier): ${headline(set)}.`, ""];
  if (set.changes.length === 0) return [...out, "Nothing else changed.", ""];
  out.push("| Server | | What | Change |", "|---|---|---|---|");
  for (const [name, changes] of byConnection(set.changes)) {
    for (const c of sortChanges(changes)) {
      out.push(`| ${name} | ${MARK[c.kind]} | ${cell(c.label)} | ${c.severity ? `**${c.severity}** ` : ""}${cell(c.summary)} |`);
    }
  }
  return [...out, ""];
}

function byConnection(changes: Change[]): Map<string, Change[]> {
  const groups = new Map<string, Change[]>();
  for (const c of changes) groups.set(c.connectionName, [...(groups.get(c.connectionName) ?? []), c]);
  return groups;
}

function stamp(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

function gap(set: ChangeSet): string {
  const minutes = Math.round((Date.parse(set.toScannedAt) - Date.parse(set.fromScannedAt)) / 60_000);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${hours}h ${minutes % 60}m` : `${Math.floor(hours / 24)} days`;
}

function cell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}
