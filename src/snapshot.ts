import type { AccessEntry, AccessGroup } from "./collect/access.ts";
import type { ParsedBackup } from "./collect/vzdump-log.ts";

// Raw Proxmox responses are kept as returned (typed loosely) so later rules can
// run against old snapshots without re-scanning.
export type Raw = Record<string, unknown>;

export interface Snapshot {
  schemaVersion: 1;
  tool: { name: string; version: string };
  scannedAt: string;
  finishedAt: string;
  /** How many days of vzdump task history the scan read. */
  backupHistoryDays: number;
  connections: ConnectionSnapshot[];
  /** Proxmox Backup Servers. Absent in scans made before HERA-PVE could connect to PBS. */
  backupServers?: BackupServerSnapshot[];
}

export interface BackupServerSnapshot {
  id: string;
  name: string;
  host: string;
  port: number;
  tlsMode: "system" | "ca" | "fingerprint";
  /** "failed" means preflight stopped the scan (unreachable, bad token, not read-only). */
  status: "ok" | "failed";
  failure?: string;
  version: string | null;
  /** SHA-256 of its certificate in Proxmox's "AB:CD:..." form, which Proxmox VE storage config pins. */
  fingerprint: string | null;
  token: { id: string; privileges: string[] };
  warnings: string[];
  nodeStatus: Raw | null;
  datastores: DatastoreSnapshot[];
  jobs: { verify: Raw[] | null; prune: Raw[] | null; sync: Raw[] | null };
  errors: ScanError[];
}

export interface DatastoreSnapshot {
  name: string;
  config: Raw | null;
  /** From /status/datastore-usage: total, used, and Proxmox's estimate of when it fills. */
  usage: Raw | null;
  /** Garbage collection: schedule, next run, and the last run's state, end time and task id. */
  gc: Raw | null;
  /** "" is the root namespace. */
  namespaces: string[] | null;
  /** Every backup in every namespace, as listed, minus the per-file list. */
  snapshots: Array<Raw & { ns: string }> | null;
}

export interface ScanError {
  path: string;
  status: number;
  message: string;
}

export interface ConnectionSnapshot {
  id: string;
  name: string;
  host: string;
  port: number;
  tlsMode: "system" | "ca" | "fingerprint";
  /** "failed" means preflight stopped the scan (unreachable, bad token, not read-only). */
  status: "ok" | "failed";
  failure?: string;
  pveVersion: string | null;
  /** null for a standalone node. */
  clusterName: string | null;
  token: { id: string; privsep: number | null; privileges: string[] };
  access: Record<AccessGroup, AccessEntry> | null;
  warnings: string[];
  nodes: NodeSnapshot[];
  guests: GuestSnapshot[];
  storage: { config: Raw[] | null; byNode: Array<{ node: string; entries: Raw[] | null }> };
  backups: Array<ParsedBackup & { connectionId: string }>;
  backupJobs: Raw[] | null;
  notBackedUp: Raw[] | null;
  vzdumpTasks: VzdumpTask[];
  errors: ScanError[];
}

export interface NodeSnapshot {
  name: string;
  /** The node address from /cluster/status. */
  ip: string | null;
  online: boolean;
  status: Raw | null;
  certificates: Raw[] | null;
  /**
   * /apt/versions: Proxmox's own packages, each with the installed version (OldVersion)
   * and the one apt would install now (Version). Debian's packages aren't listed, and the
   * full update list (/apt/update) needs Sys.Modify. Absent in scans before HERA-PVE 0.4.
   */
  packages?: Raw[] | null;
  /** /apt/repositories: sources files, Proxmox's standard repos and its warnings. Passwords in URIs are removed. */
  repositories?: Raw | null;
  /** The node's subscription status ("active", "notfound"...). Never the key. */
  subscription?: string | null;
}

export interface GuestSnapshot {
  connectionId: string;
  vmid: number;
  type: "qemu" | "lxc";
  node: string;
  name: string;
  status: string;
  template: boolean;
  /** The guest's /cluster/resources entry. */
  resource: Raw;
  config: Raw | null;
  /** Real snapshots only; Proxmox's "current" pseudo-entry is dropped. */
  snapshots: Raw[] | null;
  agent?: AgentData;
  interfaces?: InterfacesData;
}

export interface AgentData {
  status: "ok" | "skipped" | "not-responding" | "forbidden" | "error";
  reason?: string;
  networkInterfaces?: unknown;
  osInfo?: unknown;
}

export interface InterfacesData {
  status: "ok" | "skipped" | "unsupported" | "forbidden" | "error";
  reason?: string;
  data?: Raw[];
}

export interface VzdumpTask {
  node: string;
  upid: string;
  starttime: number;
  endtime: number | null;
  status: string | null;
  /** Guest id for single-guest runs; empty for jobs covering several guests. */
  id: string;
  user: string;
  log: string[] | null;
}
