import { X509Certificate } from "node:crypto";
import { headline } from "../changes/format.ts";
import type { ConnectionConfig } from "../config.ts";
import type { KnownConnection } from "../connections.ts";
import type { Database } from "../db/database.ts";
import { findingAcks, guestNotes, noteKey } from "../db/notes.ts";
import { getScan, listScans, loadFindings, loadSnapshot, type ScanRecord } from "../db/scans.ts";
import { allRecoverySheets, templateCount, unreachedServers } from "../recovery/bundle.ts";
import { buildRecoverySheet } from "../recovery/sheet.ts";
import { formatBytes, guestAddresses, guestDisks, guestLabel, guestOs, Lab, pbsBackupName, type PbsBackup } from "../rules/lab.ts";
import { SEVERITIES, type Finding, type Severity } from "../rules/types.ts";
import { kernelAfterReboot, pendingUpdates } from "../rules/updates.ts";
import { changesFor } from "../service.ts";
import type { BackupServerSnapshot, ConnectionSnapshot, DatastoreSnapshot, GuestSnapshot, Raw, Snapshot } from "../snapshot.ts";
import type {
  ChangesDto,
  FindingDto,
  GuestDetailDto,
  GuestRow,
  OverviewDto,
  RecoverySheetsDto,
  ScanInfo,
  ScansDto,
  ServerSummary,
  SetupDto,
  SeverityCounts,
  StoreDto,
  DatastoreDto,
  BackupServerSummary,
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
      counts: { servers: 0, backupServers: 0, nodes: 0, vms: 0, containers: 0, templates: 0 },
      findings: { critical: 0, high: 0, medium: 0, low: 0 },
      muted: 0,
      servers: [],
      backupServers: [],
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
      backupServers: snapshot.backupServers?.length ?? 0,
      nodes: lab.connections.reduce((n, c) => n + c.nodes.length, 0),
      vms: guests.filter((g) => g.type === "qemu" && !g.template).length,
      containers: guests.filter((g) => g.type === "lxc" && !g.template).length,
      templates: guests.filter((g) => g.template).length,
    },
    findings: countBySeverity(findings),
    muted: findings.filter((f) => f.muted).length,
    servers: snapshot.connections.map((c) => serverSummary(lab, c, findings)),
    backupServers: (snapshot.backupServers ?? []).map((b) => backupServerSummary(b, findings, Date.parse(snapshot.scannedAt) / 1000)),
    topFindings: findings.filter((f) => !f.muted && (f.severity === "critical" || f.severity === "high")).slice(0, 6),
    stores: stores(lab).slice(0, 6),
    changes: changes ? { headline: headline(changes), count: changes.changes.length, fromScannedAt: changes.fromScannedAt } : null,
  };
}

function backupServerSummary(b: BackupServerSnapshot, findings: FindingDto[], scannedAt: number): BackupServerSummary {
  return {
    id: b.id,
    name: b.name,
    host: b.host,
    version: b.version,
    status: b.status,
    failure: b.failure,
    datastores: b.datastores.map((d) => {
      const view = datastoreView(b, d, scannedAt);
      const total = Number(d.usage?.total);
      return {
        name: d.name,
        backups: view.backups,
        verified: view.verified,
        failed: view.failed,
        usedBytes: total > 0 ? Number(d.usage?.used) : null,
        totalBytes: total > 0 ? total : null,
        copyOf: view.syncedFrom?.source ?? null,
      };
    }),
    findings: countBySeverity(findings.filter((f) => f.target.connectionId === b.id)),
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
    updates: c.nodes
      .filter((n) => n.online && n.packages)
      .map((n) => ({ node: n.name, pending: pendingUpdates(n).length, rebootFor: kernelAfterReboot(n)?.release ?? null })),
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
    backups: guestBackups(lab, c, g),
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

export function recoverySheets(db: Database, latest: Latest | undefined): RecoverySheetsDto {
  if (!latest) return { scannedAt: null, sheets: [], unreached: [], templates: 0 };
  const { lab } = latest;
  return {
    scannedAt: latest.snapshot.scannedAt,
    sheets: allRecoverySheets(lab, guestNotes(db)).map((e) => ({ connectionId: e.conn.id, vmid: e.guest.vmid, sheet: e.sheet })),
    unreached: unreachedServers(latest.snapshot),
    templates: templateCount(lab),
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
        datastores: [
          ...new Set(items.flatMap(({ conn, entry }) => {
            const target = lab.pbsTarget(conn, String(entry.storage));
            return target?.datastore ? [JSON.stringify([target.server.id, target.datastore.name])] : [];
          })),
        ].map((json) => {
          const [serverId, name] = JSON.parse(json) as [string, string];
          const server = lab.backupServers.find((b) => b.id === serverId)!;
          return datastoreView(server, server.datastores.find((d) => d.name === name)!, Date.parse(lab.snapshot.scannedAt) / 1000);
        }),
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
      if (conn.kind === "pbs") return backupServerView(conn, problem, latest?.snapshot.backupServers?.find((b) => b.id === conn.id));
      const scanned = latest?.snapshot.connections.find((c) => c.id === conn.id);
      return {
        id: conn.id,
        kind: "pve" as const,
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
        version: scanned?.pveVersion ?? null,
        clusterName: scanned?.clusterName ?? null,
        nodes: scanned?.nodes.map((n) => n.name) ?? [],
        datastores: [],
        privileges: scanned?.token.privileges ?? [],
        privsep: scanned?.token.privsep ?? null,
        access: scanned?.access ?? null,
        warnings: scanned?.warnings ?? [],
        errors: scanned?.errors.slice(0, 20) ?? [],
      };
    }),
  };
}

function syncInto(server: BackupServerSnapshot, name: string): DatastoreDto["syncedFrom"] {
  // A pull job's `store` is the local target; a push job's is the local source.
  const job = (server.jobs.sync ?? []).find((j) => j.store === name && j["sync-direction"] !== "push");
  if (!job) return null;
  const from = `${typeof job.remote === "string" ? `${job.remote}:` : ""}${String(job["remote-store"])}`;
  return { source: from, mirrorsDeletes: job["remove-vanished"] === true || job["remove-vanished"] === 1 };
}

function datastoreView(server: BackupServerSnapshot, d: DatastoreSnapshot, scannedAt: number): DatastoreDto {
  const snaps = d.snapshots ?? [];
  const state = (s: Raw) => (s.verification as Raw | undefined)?.state;
  const store = (job: Raw) => job.store === d.name && job.disable !== true && job.disable !== 1;
  const lastRun = Number(d.gc?.["last-run-endtime"]);
  const full = Number(d.usage?.["estimated-full-date"]);
  return {
    server: server.name,
    name: d.name,
    backups: snaps.length,
    verified: snaps.filter((s) => state(s) === "ok").length,
    failed: snaps.filter((s) => state(s) === "failed").length,
    gc: {
      schedule: typeof (d.config?.["gc-schedule"] ?? d.gc?.schedule) === "string" ? String(d.config?.["gc-schedule"] ?? d.gc?.schedule) : null,
      lastRun: lastRun > 0 ? lastRun : null,
      lastState: typeof d.gc?.["last-run-state"] === "string" ? d.gc["last-run-state"] : null,
    },
    verifyJobs: (server.jobs.verify ?? []).filter(store).length,
    verifyNew: d.config?.["verify-new"] === true || d.config?.["verify-new"] === 1,
    pruneJobs: (server.jobs.prune ?? []).filter(store).length,
    syncedFrom: syncInto(server, d.name),
    // 0 or a past date means usage is flat or shrinking; decades away isn't worth showing.
    estimatedFull: full > scannedAt && full < scannedAt + 3 * 365 * 86_400 ? full : null,
  };
}

/**
 * The guest's backups: Proxmox VE's task history, each checked against the backup
 * server when HERA-PVE scans it, plus older backups only the backup server still lists.
 */
function guestBackups(lab: Lab, c: ConnectionSnapshot, g: GuestSnapshot): GuestDetailDto["backups"] {
  const onServer = lab.pbsBackupsFor(c, g);
  const listed = new Set<PbsBackup>();
  const fromHistory = lab.backupsFor(c, g).map((b): GuestDetailDto["backups"][number] => {
    const found = b.status === "ok" ? lab.onPbs(c, b) : undefined;
    if (found?.backup) listed.add(found.backup);
    return {
      at: b.taskStart,
      status: b.status,
      storage: b.storage,
      target: b.target,
      archive: b.archive,
      size: b.archiveSize ?? (found?.backup?.size ? formatBytes(found.backup.size) : undefined),
      error: b.error,
      onServer: found ? Boolean(found.backup) : null,
      verification: found?.backup ? (found.backup.verification ?? "none") : null,
    };
  });
  const storageFor = (b: PbsBackup) =>
    (c.storage.config ?? []).find((s) => {
      const t = lab.pbsTarget(c, String(s.storage));
      return t !== undefined && t.server.id === b.server.id && t.datastore?.name === b.datastore.name && t.ns === b.ns;
    })?.storage;
  const onlyOnServer = onServer
    .filter((b) => !listed.has(b) && !fromHistory.some((h) => h.archive === pbsBackupName(b) && h.status === "ok"))
    .map((b): GuestDetailDto["backups"][number] => ({
      at: b.time,
      status: "ok",
      storage: typeof storageFor(b) === "string" ? String(storageFor(b)) : `${b.server.name}:${b.datastore.name}`,
      target: "pbs",
      archive: pbsBackupName(b),
      size: b.size ? formatBytes(b.size) : undefined,
      error: undefined,
      onServer: true,
      verification: b.verification ?? "none",
    }));
  return [...fromHistory, ...onlyOnServer].sort((a, b) => b.at - a.at).slice(0, 40);
}

function backupServerView(conn: ConnectionConfig, problem: string | undefined, scanned: BackupServerSnapshot | undefined): SetupDto["connections"][number] {
  return {
    id: conn.id,
    kind: "pbs",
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
    version: scanned?.version ?? null,
    clusterName: null,
    nodes: [],
    datastores: scanned?.datastores.map((d) => d.name) ?? [],
    privileges: scanned?.token.privileges ?? [],
    privsep: null,
    access: null,
    warnings: scanned?.warnings ?? [],
    errors: scanned?.errors.slice(0, 20) ?? [],
  };
}

function tlsInfo(conn: ConnectionConfig): SetupDto["connections"][number]["tls"] {
  if (conn.tls.mode === "fingerprint") return { mode: "fingerprint", fingerprint: conn.tls.fingerprint.toUpperCase().match(/../g)!.join(":") };
  if (conn.tls.mode !== "ca") return { mode: conn.tls.mode, servername: conn.tls.servername };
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
