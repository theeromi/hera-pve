import { X509Certificate } from "node:crypto";
import { headline } from "../changes/format.ts";
import type { ConnectionConfig } from "../config.ts";
import type { KnownConnection } from "../connections.ts";
import type { Database } from "../db/database.ts";
import { findingAcks, guestNotes, noteKey } from "../db/notes.ts";
import { getScan, listScans, loadFindings, loadSnapshot, type ScanRecord } from "../db/scans.ts";
import { buildRecoverySheet } from "../recovery/sheet.ts";
import { guestAddresses, guestDisks, guestLabel, guestOs, Lab } from "../rules/lab.ts";
import { SEVERITIES, type Finding, type Severity } from "../rules/types.ts";
import { changesFor } from "../service.ts";
import type { ConnectionSnapshot, GuestSnapshot, Snapshot } from "../snapshot.ts";
import type {
  ChangesDto,
  FindingDto,
  GuestDetailDto,
  GuestRow,
  OverviewDto,
  ScanInfo,
  ScansDto,
  ServerSummary,
  SetupDto,
  SeverityCounts,
  StoreDto,
} from "./dto.ts";

export interface Latest {
  record: ScanRecord;
  snapshot: Snapshot;
  findings: Finding[];
  lab: Lab;
}

/** The newest scan, decompressed once and reused until a newer scan lands. */
export class LatestScan {
  readonly #db: Database;
  #cache: Latest | undefined;

  constructor(db: Database) {
    this.#db = db;
  }

  get(): Latest | undefined {
    const record = listScans(this.#db, 1)[0];
    if (!record) return undefined;
    if (this.#cache?.record.id !== record.id) {
      const snapshot = loadSnapshot(this.#db, record.id);
      this.#cache = { record, snapshot, findings: loadFindings(this.#db, record.id), lab: new Lab(snapshot) };
    }
    return this.#cache;
  }
}

export function scanInfo(r: ScanRecord): ScanInfo {
  return { id: r.id, startedAt: r.startedAt, finishedAt: r.finishedAt, status: r.status, trigger: r.trigger };
}

/** Stored findings, adjusted for what's changed since the scan: acks, and purposes written in HERA-PVE. */
export function currentFindings(db: Database, latest: Latest): FindingDto[] {
  const acks = findingAcks(db);
  const notes = guestNotes(db);
  return latest.findings
    .filter((f) => !(f.ruleId === "undocumented-guest" && notes.get(noteKey(f.target.connectionId, Number(f.target.id)))?.purpose.trim()))
    .map((f) => {
      const ack = acks.get(f.key);
      return { ...f, ack, muted: ack?.kind === "mute" };
    });
}

export function countBySeverity(findings: FindingDto[]): SeverityCounts {
  return Object.fromEntries(SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s && !f.muted).length])) as SeverityCounts;
}

export function overview(db: Database, latest: Latest | undefined, schedule: { nextScanAt: Date | null; scanning: boolean }): OverviewDto {
  const base = { nextScanAt: schedule.nextScanAt?.toISOString() ?? null, scanning: schedule.scanning };
  if (!latest) {
    return {
      ...base,
      scan: null,
      counts: { servers: 0, nodes: 0, vms: 0, containers: 0, templates: 0 },
      findings: { critical: 0, high: 0, medium: 0, low: 0 },
      muted: 0,
      servers: [],
      topFindings: [],
      stores: [],
      changes: null,
    };
  }
  const { lab, snapshot, record } = latest;
  const findings = currentFindings(db, latest);
  const guests = lab.connections.flatMap((c) => c.guests);
  const changes = changesFor(db, record.id, snapshot, latest.findings);
  return {
    ...base,
    scan: scanInfo(record),
    counts: {
      servers: snapshot.connections.length,
      nodes: lab.connections.reduce((n, c) => n + c.nodes.length, 0),
      vms: guests.filter((g) => g.type === "qemu" && !g.template).length,
      containers: guests.filter((g) => g.type === "lxc" && !g.template).length,
      templates: guests.filter((g) => g.template).length,
    },
    findings: countBySeverity(findings),
    muted: findings.filter((f) => f.muted).length,
    servers: snapshot.connections.map((c) => serverSummary(lab, c, findings)),
    topFindings: findings.filter((f) => !f.muted && (f.severity === "critical" || f.severity === "high")).slice(0, 6),
    stores: stores(lab).slice(0, 6),
    changes: changes ? { headline: headline(changes), count: changes.changes.length, fromScannedAt: changes.fromScannedAt } : null,
  };
}

function serverSummary(lab: Lab, c: ConnectionSnapshot, findings: FindingDto[]): ServerSummary {
  const now = Date.parse(lab.snapshot.scannedAt) / 1000;
  const guests = lab.guests(c);
  return {
    id: c.id,
    name: c.name,
    host: c.host,
    pveVersion: c.pveVersion,
    status: c.status,
    failure: c.failure,
    clusterName: c.clusterName,
    nodes: c.nodes.map((n) => n.name),
    guests: guests.length,
    backedUpRecently: guests.filter((g) => {
      const last = lab.newestOk(c, g);
      return last !== undefined && now - last.taskStart <= 7 * 86_400;
    }).length,
    findings: countBySeverity(findings.filter((f) => f.target.connectionId === c.id)),
  };
}

export function guestRows(db: Database, latest: Latest): GuestRow[] {
  const findings = currentFindings(db, latest);
  const notes = guestNotes(db);
  return latest.lab.connections.flatMap((c) => c.guests.map((g) => guestRow(latest.lab, c, g, findings, notes.get(noteKey(c.id, g.vmid))?.purpose ?? "")));
}

function guestRow(lab: Lab, c: ConnectionSnapshot, g: GuestSnapshot, findings: FindingDto[], purpose: string): GuestRow {
  const mine = findings.filter((f) => isGuestFinding(f, c.id, g.vmid) && !f.muted);
  const last = lab.newestOk(c, g);
  const disk = guestDisks(g).reduce((sum, d) => sum + d.bytes, 0) || Number(g.resource.maxdisk ?? 0);
  return {
    connectionId: c.id,
    connectionName: c.name,
    vmid: g.vmid,
    type: g.type,
    name: g.name,
    node: g.node,
    status: g.status,
    template: g.template,
    ips: guestAddresses(g).filter((a) => !a.ip.includes(":")).map((a) => a.ip),
    os: guestOs(g),
    vcpu: Number(g.resource.maxcpu ?? 0),
    memBytes: Number(g.resource.maxmem ?? 0),
    diskBytes: disk,
    lastBackup: last ? { at: last.taskStart, storage: last.storage } : null,
    findings: { count: mine.length, worst: SEVERITIES.find((s) => mine.some((f) => f.severity === s)) ?? null },
    purpose,
    tags: String(g.resource.tags ?? "").split(/[;,]/).filter(Boolean),
  };
}

function isGuestFinding(f: Finding, connectionId: string, vmid: number): boolean {
  return f.target.kind === "guest" && f.target.connectionId === connectionId && f.target.id === String(vmid);
}

export function guestDetail(db: Database, latest: Latest, connectionId: string, vmid: number): GuestDetailDto | undefined {
  const { lab } = latest;
  const c = lab.connections.find((x) => x.id === connectionId);
  const g = c?.guests.find((x) => x.vmid === vmid);
  if (!c || !g) return undefined;
  const findings = currentFindings(db, latest);
  const note = guestNotes(db).get(noteKey(c.id, g.vmid));
  const jobs = lab.jobsCovering(c, g);
  return {
    row: guestRow(lab, c, g, findings, note?.purpose ?? ""),
    purpose: note?.purpose ?? "",
    owner: note?.owner ?? "",
    notesInProxmox: typeof g.config?.description === "string" && g.config.description.trim() !== "",
    onboot: g.config?.onboot === 1,
    agent: g.type === "qemu" ? { enabled: Boolean(g.config?.agent && String(g.config.agent) !== "0"), status: g.agent?.status ?? null, reason: g.agent?.reason } : null,
    addresses: guestAddresses(g),
    backupJobs: { enabled: jobs.enabled.map((j) => String(j.id)), disabled: jobs.disabled.map((j) => String(j.id)) },
    backups: lab
      .backupsFor(c, g)
      .sort((a, b) => b.taskStart - a.taskStart)
      .slice(0, 40)
      .map((b) => ({ at: b.taskStart, status: b.status, storage: b.storage, target: b.target, archive: b.archive, size: b.archiveSize, error: b.error })),
    snapshots: (g.snapshots ?? []).map((s) => ({
      name: String(s.name),
      at: typeof s.snaptime === "number" ? s.snaptime : null,
      description: String(s.description ?? ""),
      vmstate: Boolean(s.vmstate),
    })),
    findings: findings.filter((f) => isGuestFinding(f, c.id, g.vmid)),
    recovery: buildRecoverySheet(lab, c, g, note),
  };
}

export function stores(lab: Lab): StoreDto[] {
  return lab
    .physicalStores()
    .map(({ key, items, used, total }) => {
      const ids = new Set(items.map(({ conn, entry }) => `${conn.id}:${entry.storage}`));
      const first = items[0]!;
      const disks = lab.connections
        .flatMap((conn) =>
          lab.guests(conn).flatMap((g) =>
            guestDisks(g)
              .filter((d) => ids.has(`${conn.id}:${d.storage}`))
              .map((d) => ({ connectionId: conn.id, connectionName: conn.name, vmid: g.vmid, label: guestLabel(g), disk: d.key, bytes: d.bytes })),
          ),
        )
        .sort((a, b) => b.bytes - a.bytes);
      return {
        key,
        names: [...new Map(items.map(({ conn, node, entry }) => [`${conn.id}:${entry.storage}`, { connectionName: conn.name, storage: String(entry.storage), node, type: String(entry.type) }])).values()],
        location: lab.storageLocation(first.conn, String(first.entry.storage)),
        usedBytes: used,
        totalBytes: total,
        pct: (used / total) * 100,
        largestDisks: disks.slice(0, 8),
        backups: lab.connections.flatMap((conn) => conn.backups.filter((b) => b.status === "ok" && ids.has(`${conn.id}:${b.storage}`))).length,
      };
    })
    .sort((a, b) => b.pct - a.pct);
}

export function scansList(db: Database, limit = 100): ScansDto {
  return {
    scans: listScans(db, limit).map((s) => ({
      ...scanInfo(s),
      findings: s.summary.findings,
      guests: s.summary.connections.reduce((n, c) => n + c.guests, 0),
    })),
  };
}

export function changesView(db: Database, scanId: number): ChangesDto | undefined {
  const record = getScan(db, scanId);
  if (!record) return undefined;
  const changes = changesFor(db, scanId) ?? null;
  const previous = changes ? listScans(db, 1000).find((s) => s.startedAt === changes.fromScannedAt) : undefined;
  return { scan: scanInfo(record), previous: previous ? scanInfo(previous) : null, changes, headline: changes ? headline(changes) : null };
}

export function setupView(known: KnownConnection[], latest: Latest | undefined, dataDir: string, envProblems: string[] = []): SetupDto {
  return {
    dataDir,
    envProblems,
    lastScanAt: latest?.record.startedAt ?? null,
    connections: known.map(({ config: conn, problem }) => {
      const scanned = latest?.snapshot.connections.find((c) => c.id === conn.id);
      return {
        id: conn.id,
        source: conn.source ?? "env",
        problem,
        name: scanned?.name ?? conn.name ?? conn.id,
        host: conn.host,
        port: conn.port,
        tokenId: conn.tokenId,
        tls: tlsInfo(conn),
        scanned: Boolean(scanned),
        status: scanned?.status ?? null,
        failure: scanned?.failure,
        pveVersion: scanned?.pveVersion ?? null,
        clusterName: scanned?.clusterName ?? null,
        nodes: scanned?.nodes.map((n) => n.name) ?? [],
        privileges: scanned?.token.privileges ?? [],
        privsep: scanned?.token.privsep ?? null,
        access: scanned?.access ?? null,
        warnings: scanned?.warnings ?? [],
        errors: scanned?.errors.slice(0, 20) ?? [],
      };
    }),
  };
}

function tlsInfo(conn: ConnectionConfig): SetupDto["connections"][number]["tls"] {
  if (conn.tls.mode !== "ca") return { mode: conn.tls.mode, servername: conn.tls.mode === "system" ? conn.tls.servername : undefined };
  try {
    const cert = new X509Certificate(conn.tls.ca);
    return {
      mode: "ca",
      caFile: conn.tls.caFile?.split("/").at(-1),
      caSubject: cert.subject.replaceAll("\n", ", "),
      caExpires: new Date(cert.validTo).toISOString(),
      caFingerprint: cert.fingerprint256,
      servername: conn.tls.servername,
    };
  } catch {
    return { mode: "ca", caFile: conn.tls.caFile?.split("/").at(-1), servername: conn.tls.servername };
  }
}

export type { Severity };
