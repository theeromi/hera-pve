import { createHash } from "node:crypto";
import type { Finding, Severity } from "../rules/types.ts";
import { SEVERITIES } from "../rules/types.ts";
import type { Snapshot } from "../snapshot.ts";
import type { NotifyEvent } from "./catalog.ts";
import type { NotifyItem } from "./message.ts";

// Which notifications a scan causes. Findings are compared with the scan before, so each
// one is sent once, when it appears; a server that's back after failing is compared with
// the last scan in which it was scanned, so nothing that happened while it was down is lost.
// Servers are compared with the failures already sent, so a server that stays down is
// reported once, and again only when it's back.

export interface ServerProblem {
  id: string;
  name: string;
  /** Why it couldn't even be scanned, e.g. its stored token can't be decrypted. */
  problem: string;
}

export interface NoticeInput {
  snapshot: Snapshot;
  findings: Finding[];
  /** The scan before this one; none for the first scan, which only sets the baseline for findings. */
  previous?: { snapshot: Snapshot; findings: Finding[] };
  /** Keys of muted findings. They never notify. */
  muted: Set<string>;
  /** Servers skipped by the scan because they need attention in Setup. */
  problems: ServerProblem[];
  /** Servers that were failing when notifications were last worked out; undefined the first time. */
  failingBefore?: string[];
  /**
   * For each server scanned now but not in the scan before: the findings of the last scan
   * in which it was scanned. A server with no entry has never been scanned before.
   */
  baselines?: Map<string, Finding[]>;
}

export interface Notices {
  items: NotifyItem[];
  /** Servers failing now, to compare the next scan with. */
  failing: string[];
}

/**
 * Rules that read more than their own target's server: a duplicate IP across servers, a
 * store shared by several servers (keyed on the first one that sees it), a backup server's
 * data. One of these can appear, move or vanish only because another server came or went,
 * which isn't news.
 */
const CROSS_SERVER_RULES = new Set([
  "duplicate-ip",
  "storage-nearly-full",
  "backup-server-on-protected-host",
  "backup-verify-failed",
  "newest-backup-missing",
  "pbs-backups-collide",
]);
const BACKUP_FAILED = "last-backup-failed";
const NEEDS_ATTENTION = "needs-attention:";

/** Servers failing in this scan, including those it skipped. */
export function failingServers(snapshot: Snapshot, problems: ServerProblem[]): string[] {
  return [...servers(snapshot, problems)].filter(([, s]) => !s.ok).map(([id]) => id);
}

export function scanNotices(input: NoticeInput): Notices {
  const now = servers(input.snapshot, input.problems);
  const failing = failingServers(input.snapshot, input.problems);
  const before = new Set(input.failingBefore ?? (input.previous ? [...servers(input.previous.snapshot, [])].filter(([, s]) => !s.ok).map(([id]) => id) : []));

  const down: NotifyItem[] = failing
    .filter((id) => !before.has(id))
    .map((id) => {
      const s = now.get(id)!;
      const why = s.failure?.startsWith(NEEDS_ATTENTION) ? "Its stored token can't be used any more. Enter it again in Setup." : "Nothing about this server is checked until it can be scanned again.";
      return serverItem(id, s.name, "server-failed", reasonOf(s.failure), why);
    });
  const back: NotifyItem[] = [...before]
    .filter((id) => now.get(id)?.ok)
    .map((id) => serverItem(id, now.get(id)!.name, "resolved", "Scanning again", ""));

  const opened: NotifyItem[] = [];
  const fixed: NotifyItem[] = [];
  if (input.previous) {
    const prev = servers(input.previous.snapshot, []);
    const cameBack = new Set([...now].filter(([id, s]) => s.ok && !prev.get(id)?.ok).map(([id]) => id));
    const wentAway = new Set([...prev].filter(([id, s]) => s.ok && !now.get(id)?.ok).map(([id]) => id));
    const baselines = new Map([...(input.baselines ?? [])].filter(([id]) => cameBack.has(id)).map(([id, findings]) => [id, byKey(findings)]));
    // A server scanned for the first time, or a server gone, shifts what cross-server rules see.
    const shifted = wentAway.size > 0 || [...cameBack].some((id) => !baselines.has(id));
    const prevByKey = byKey(input.previous.findings);
    const nowKeys = new Set(input.findings.map((f) => f.key));

    /** What a finding was when it was last seen, if it was. */
    const known = (f: Finding): Finding | undefined => {
      const conn = f.target.connectionId;
      if (cameBack.has(conn)) return baselines.get(conn)?.get(f.key);
      const was = prevByKey.get(f.key);
      if (was || !CROSS_SERVER_RULES.has(f.ruleId)) return was;
      for (const b of baselines.values()) if (b.has(f.key)) return b.get(f.key);
      return undefined;
    };

    for (const f of input.findings) {
      if (input.muted.has(f.key)) continue;
      // A server's first successful scan only sets its baseline.
      if (cameBack.has(f.target.connectionId) && !baselines.has(f.target.connectionId)) continue;
      const was = known(f);
      if (was && !worse(f.severity, was.severity)) continue;
      if (!was && shifted && CROSS_SERVER_RULES.has(f.ruleId)) continue;
      const events: NotifyEvent[] = [];
      if (serious(f.severity)) events.push("finding-new");
      if (f.ruleId === BACKUP_FAILED && !was) events.push("backup-failed");
      if (events.length === 0) continue;
      opened.push(findingItem(f, events.includes("finding-new") ? "finding-new" : "backup-failed", events, was && worse(f.severity, was.severity) ? was.severity : null));
    }

    // Gone because its server wasn't scanned this time isn't fixed; nor is a cross-server
    // finding that moved because a server came or went.
    const gone = (f: Finding) =>
      !nowKeys.has(f.key) &&
      !input.muted.has(f.key) &&
      (serious(f.severity) || f.ruleId === BACKUP_FAILED) &&
      now.get(f.target.connectionId)?.ok === true &&
      !((cameBack.size > 0 || wentAway.size > 0) && CROSS_SERVER_RULES.has(f.ruleId));
    const fixedKeys = new Set<string>();
    const fix = (f: Finding) => {
      if (fixedKeys.has(f.key) || !gone(f)) return;
      fixedKeys.add(f.key);
      fixed.push(findingItem(f, "resolved", ["resolved"], null));
    };
    input.previous.findings.forEach(fix);
    // Fixed while its server was down: in its baseline, not now.
    for (const [id, b] of baselines) for (const f of b.values()) if (f.target.connectionId === id) fix(f);
  }
  return { items: [...down, ...opened, ...back, ...fixed], failing };
}

/** Servers a scan reached, Proxmox VE and Backup Server. */
export function scannedServers(snapshot: Snapshot): Set<string> {
  return new Set([...snapshot.connections, ...(snapshot.backupServers ?? [])].filter((s) => s.status === "ok").map((s) => s.id));
}

function byKey(findings: Finding[]): Map<string, Finding> {
  return new Map(findings.map((f) => [f.key, f]));
}

/** Every server in a scan, Proxmox VE and Backup Server, plus those the scan had to skip. */
function servers(snapshot: Snapshot, problems: ServerProblem[]): Map<string, { name: string; ok: boolean; failure?: string }> {
  const map = new Map<string, { name: string; ok: boolean; failure?: string }>();
  for (const s of [...snapshot.connections, ...(snapshot.backupServers ?? [])]) map.set(s.id, { name: s.name, ok: s.status === "ok", failure: s.failure });
  for (const p of problems) if (!map.has(p.id)) map.set(p.id, { name: p.name, ok: false, failure: `${NEEDS_ATTENTION} ${p.problem}` });
  return map;
}

/** A short, fixed reason. The scan's own message names hosts and ports, so it isn't sent. */
export function reasonOf(failure: string | undefined): string {
  const text = failure ?? "";
  if (text.startsWith(NEEDS_ATTENTION)) return "Needs attention in Setup";
  if (/rejected the token/i.test(text)) return "Token rejected";
  if (/is not read-only/i.test(text)) return "Token isn't read-only";
  if (/^Couldn't connect/i.test(text)) return "Can't be reached";
  if (/timed out|took longer/i.test(text)) return "Timed out";
  return "Scan failed";
}

function findingItem(f: Finding, event: NotifyItem["event"], events: NotifyEvent[], was: Severity | null): NotifyItem {
  const t = f.target;
  return {
    event,
    events,
    about: "finding",
    severity: f.severity,
    was,
    title: f.ruleTitle,
    server: t.connectionName,
    // A finding about an IP address is named by the address, which never leaves HERA-PVE.
    target: t.kind === "ip" ? null : t.label,
    why: f.why,
    path: t.kind === "guest" ? `/guests/${encodeURIComponent(t.connectionId)}/${encodeURIComponent(t.id)}` : "/findings",
    id: shortHash(f.key),
  };
}

function serverItem(id: string, name: string, event: "server-failed" | "resolved", title: string, why: string): NotifyItem {
  return { event, events: [event], about: "server", severity: null, was: null, title, server: name, target: null, why, path: "/setup", id: shortHash(`server:${id}`) };
}

function serious(s: Severity): boolean {
  return s === "critical" || s === "high";
}

function worse(a: Severity, b: Severity): boolean {
  return SEVERITIES.indexOf(a) < SEVERITIES.indexOf(b);
}

function shortHash(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}
