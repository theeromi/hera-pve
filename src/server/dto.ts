// Shapes the API sends to the web UI. Type-only: the UI imports these.

import type { ChangeSet } from "../changes/diff.ts";
import type { AccessEntry, AccessGroup } from "../collect/access.ts";
import type { Settings } from "../db/settings.ts";
import type { ExportView } from "../recovery/export.ts";
import type { RecoverySheet } from "../recovery/sheet.ts";
import type { Address, StorageLocation } from "../rules/lab.ts";
import type { Finding, Severity } from "../rules/types.ts";
import type { NotifyEvent, TargetKind } from "../notify/catalog.ts";

export type { ChangeSet, NotifyEvent, RecoverySheet, Settings, Severity, StorageLocation, TargetKind };

export interface SessionDto {
  user: { username: string } | null;
  /** No account yet: the UI shows first-run setup. */
  needsSetup: boolean;
  /** The running HERA-PVE version, only once signed in. */
  version: string | null;
}

export interface ScanInfo {
  id: number;
  startedAt: string;
  finishedAt: string;
  status: "ok" | "partial" | "failed";
  trigger: "manual" | "schedule" | "import";
}

export interface Ack {
  kind: "mute" | "ack";
  until: string | null;
  note: string;
  createdAt: string;
}

export type FindingDto = Finding & { ack?: Ack; muted: boolean };

export type SeverityCounts = Record<Severity, number>;

export interface ServerSummary {
  id: string;
  name: string;
  host: string;
  pveVersion: string | null;
  status: "ok" | "failed";
  failure?: string;
  clusterName: string | null;
  nodes: string[];
  /** Per node, from Proxmox's own packages. Empty for scans made before HERA-PVE read them. */
  updates: NodeUpdates[];
  guests: number;
  backedUpRecently: number;
  findings: SeverityCounts;
}

export interface NodeUpdates {
  node: string;
  /** Proxmox packages with a newer version available. */
  pending: number;
  /** The kernel the node switches to when it reboots, if it's newer than the running one. */
  rebootFor: string | null;
}

export interface BackupServerSummary {
  id: string;
  name: string;
  host: string;
  version: string | null;
  status: "ok" | "failed";
  failure?: string;
  datastores: Array<{
    name: string;
    backups: number;
    verified: number;
    failed: number;
    usedBytes: number | null;
    totalBytes: number | null;
    /** The datastore this one is a sync copy of, if any. */
    copyOf: string | null;
  }>;
  findings: SeverityCounts;
}

export interface StoreDto {
  key: string;
  names: Array<{ connectionName: string; storage: string; node: string; type: string }>;
  location: StorageLocation;
  usedBytes: number;
  totalBytes: number;
  pct: number;
  largestDisks: Array<{ connectionId: string; connectionName: string; vmid: number; label: string; disk: string; bytes: number }>;
  backups: number;
  /** Proxmox Backup Server datastores on this store, as that server reports them. */
  datastores: DatastoreDto[];
}

export interface DatastoreDto {
  server: string;
  name: string;
  /** Backups the server holds, in every namespace. */
  backups: number;
  verified: number;
  failed: number;
  gc: { schedule: string | null; lastRun: number | null; lastState: string | null };
  verifyJobs: number;
  verifyNew: boolean;
  pruneJobs: number;
  /** A sync job copying into this datastore: where from, and whether it also removes what's gone there. */
  syncedFrom: { source: string; mirrorsDeletes: boolean } | null;
  /** Proxmox's estimate of when it fills, Unix seconds; null when there isn't one. */
  estimatedFull: number | null;
}

export interface OverviewDto {
  scan: ScanInfo | null;
  nextScanAt: string | null;
  scanning: boolean;
  counts: { servers: number; backupServers: number; nodes: number; vms: number; containers: number; templates: number };
  findings: SeverityCounts;
  muted: number;
  servers: ServerSummary[];
  backupServers: BackupServerSummary[];
  topFindings: FindingDto[];
  stores: StoreDto[];
  changes: { headline: string; count: number; fromScannedAt: string } | null;
}

export interface GuestRow {
  connectionId: string;
  connectionName: string;
  vmid: number;
  type: "qemu" | "lxc";
  name: string;
  node: string;
  status: string;
  template: boolean;
  ips: string[];
  os: string;
  vcpu: number;
  memBytes: number;
  diskBytes: number;
  lastBackup: { at: number; storage: string | null } | null;
  findings: { count: number; worst: Severity | null };
  purpose: string;
  tags: string[];
}

export interface GuestDetailDto {
  row: GuestRow;
  purpose: string;
  owner: string;
  notesInProxmox: boolean;
  onboot: boolean;
  agent: { enabled: boolean; status: string | null; reason?: string } | null;
  addresses: Address[];
  backupJobs: { enabled: string[]; disabled: string[] };
  backups: Array<{
    at: number;
    status: "ok" | "failed" | "unknown";
    storage: string | null;
    target: string | null;
    archive: string | null;
    size?: string;
    error?: string;
    /** Whether the backup server still lists it; null when HERA-PVE doesn't scan that server. */
    onServer: boolean | null;
    /** Verification on the backup server; "none" means not verified yet. */
    verification: "ok" | "failed" | "none" | null;
  }>;
  snapshots: Array<{ name: string; at: number | null; description: string; vmstate: boolean }>;
  findings: FindingDto[];
  recovery: RecoverySheet;
}

/** Every guest's recovery sheet from the latest scan, for the print view. */
export interface RecoverySheetsDto {
  scannedAt: string | null;
  sheets: Array<{ connectionId: string; vmid: number; sheet: RecoverySheet }>;
  /** Servers in the scan that weren't reached, so their guests have no sheet here. */
  unreached: string[];
  /** Templates have no sheet. */
  templates: number;
}

/** The automatic copy to a folder after each scan. */
export type RecoveryExportDto = ExportView;

export interface ScansDto {
  scans: Array<ScanInfo & { findings: SeverityCounts; guests: number }>;
}

export interface ChangesDto {
  scan: ScanInfo;
  previous: ScanInfo | null;
  changes: ChangeSet | null;
  headline: string | null;
}

export interface SetupDto {
  connections: Array<{
    id: string;
    kind: "pve" | "pbs";
    /** ".env" servers are edited there; "db" servers were added in the Setup screen. */
    source: "env" | "db";
    problem?: string;
    name: string;
    host: string;
    port: number;
    tokenId: string;
    tls: { mode: "system" | "ca" | "fingerprint"; caFile?: string; caSubject?: string; caExpires?: string; caFingerprint?: string; servername?: string; fingerprint?: string };
    scanned: boolean;
    status: "ok" | "failed" | null;
    failure?: string;
    /** Proxmox VE or Backup Server version. */
    version: string | null;
    clusterName: string | null;
    nodes: string[];
    /** Backup Server datastores. */
    datastores: string[];
    privileges: string[];
    privsep: number | null;
    access: Record<AccessGroup, AccessEntry> | null;
    warnings: string[];
    errors: Array<{ path: string; status: number; message: string }>;
  }>;
  dataDir: string;
  lastScanAt: string | null;
  /** Problems with PVEn_* / PBSn_* blocks in .env, if any. */
  envProblems: string[];
}

export interface SettingsDto {
  settings: Settings;
  username: string;
}

export interface NotificationTargetDto {
  id: string;
  kind: TargetKind;
  name: string;
  /** Where it sends, with the secret parts hidden. The full address never leaves the server. */
  address: string;
  /** An access token or Authorization header is stored (never shown). */
  hasToken: boolean;
  events: NotifyEvent[];
  details: boolean;
  enabled: boolean;
  warnings: string[];
  /** Set when its stored address can't be decrypted. */
  problem: string | null;
  lastSentAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

export interface NotificationsDto {
  /** HERA-PVE's own address, for links. Empty means notifications carry no link. */
  heraUrl: string;
  targets: NotificationTargetDto[];
}
