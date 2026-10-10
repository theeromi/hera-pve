import { isIP } from "node:net";
import type { ParsedBackup } from "../collect/vzdump-log.ts";
import type { ConnectionSnapshot, GuestSnapshot, Raw, Snapshot } from "../snapshot.ts";
import type { FindingTarget } from "./types.ts";

// Read-side helpers shared by the rules: addresses, backups, job coverage,
// storage location and disk sizes, all derived from one snapshot.

export type Backup = ParsedBackup & { connectionId: string };

export interface Address {
  ip: string;
  iface: string;
  source: "agent" | "lxc" | "config";
}

export interface Disk {
  key: string;
  storage: string | null;
  bytes: number;
}

export interface PhysicalStore {
  key: string;
  items: Array<{ conn: ConnectionSnapshot; node: string; entry: Raw }>;
  total: number;
  used: number;
}

export interface StorageLocation {
  kind: "network" | "local" | "unknown";
  /** Plain-language explanation, e.g. "a directory inside OpenMediaVault (cifs)". */
  reason: string;
}

/** Interfaces that belong to container runtimes or overlays, not to the guest's own network identity. */
const VIRTUAL_IFACE = /^(docker\d*|br-[0-9a-f]{6,}|veth|cni|flannel|cali|podman|virbr|lxcbr|kube|vxlan|cilium|weave|tun\d)/i;
const NETWORK_TYPES = new Set(["nfs", "cifs", "pbs", "cephfs", "rbd", "glusterfs", "iscsi", "iscsidirect", "zfs", "drbd"]);
const MOUNT_TYPES = new Set(["nfs", "cifs", "cephfs", "glusterfs"]);

export class Lab {
  readonly snapshot: Snapshot;
  /** Connections that scanned successfully. */
  readonly connections: ConnectionSnapshot[];

  constructor(snapshot: Snapshot) {
    this.snapshot = snapshot;
    this.connections = snapshot.connections.filter((c) => c.status === "ok");
  }

  get historyDays(): number {
    return this.snapshot.backupHistoryDays ?? 60;
  }

  /** Guests that matter for most rules: everything except templates. */
  guests(conn: ConnectionSnapshot): GuestSnapshot[] {
    return conn.guests.filter((g) => !g.template);
  }

  /**
   * Backups of this guest. VMID alone isn't enough: IDs get reused and guests
   * move between servers, so a name recorded at backup time must match too.
   */
  backupsFor(conn: ConnectionSnapshot, guest: GuestSnapshot): Backup[] {
    return conn.backups.filter(
      (b) => b.vmid === guest.vmid && (!b.guestName || !guest.name || b.guestName === guest.name),
    );
  }

  newestOk(conn: ConnectionSnapshot, guest: GuestSnapshot): Backup | undefined {
    return newest(this.backupsFor(conn, guest).filter((b) => b.status === "ok"));
  }

  jobsCovering(conn: ConnectionSnapshot, guest: GuestSnapshot): { enabled: Raw[]; disabled: Raw[] } {
    const covering = (conn.backupJobs ?? []).filter((job) => jobCovers(job, guest));
    return { enabled: covering.filter(isEnabled), disabled: covering.filter((j) => !isEnabled(j)) };
  }

  storageConfig(conn: ConnectionSnapshot, id: string | null): Raw | undefined {
    return id === null ? undefined : conn.storage.config?.find((s) => s.storage === id);
  }

  /** Where a storage physically lives, as far as Proxmox's config can tell. */
  storageLocation(conn: ConnectionSnapshot, id: string | null): StorageLocation {
    if (id === null) return { kind: "local", reason: "a directory given with --dumpdir on the node" };
    const cfg = this.storageConfig(conn, id);
    if (!cfg) return { kind: "unknown", reason: `storage ${id} is no longer configured` };
    const type = String(cfg.type);
    if (NETWORK_TYPES.has(type) || cfg.shared === 1) return { kind: "network", reason: `${type} storage` };
    if (type === "dir" && typeof cfg.path === "string") {
      const path = cfg.path;
      const mount = typeof cfg.is_mountpoint === "string" && cfg.is_mountpoint.startsWith("/") ? cfg.is_mountpoint : path;
      const parent = (conn.storage.config ?? []).find(
        (s) =>
          MOUNT_TYPES.has(String(s.type)) &&
          typeof s.path === "string" &&
          (path === s.path || path.startsWith(`${s.path}/`) || mount === s.path),
      );
      if (parent) return { kind: "network", reason: `a directory inside ${parent.storage} (${parent.type})` };
      const mounted = cfg.is_mountpoint !== undefined && cfg.is_mountpoint !== 0 && cfg.is_mountpoint !== "0";
      return { kind: "local", reason: mounted ? `a disk mounted on the node at ${path}` : `a directory on the node (${path})` };
    }
    return { kind: "local", reason: `${type} storage on the node` };
  }

  /** Storage status entries across every node, with the connection they came from. */
  storageStatus(): Array<{ conn: ConnectionSnapshot; node: string; entry: Raw }> {
    return this.connections.flatMap((conn) =>
      conn.storage.byNode.flatMap(({ node, entries }) => (entries ?? []).map((entry) => ({ conn, node, entry }))),
    );
  }

  /**
   * Physical stores. One filesystem often appears under several storage IDs (a
   * NAS mounted as NFS on one server, CIFS on another, and behind PBS); entries
   * reporting exactly the same size and usage are the same filesystem.
   */
  physicalStores(): PhysicalStore[] {
    // Usage is sampled per storage, and PBS measures its datastore from inside its
    // own VM, so two views of one filesystem can differ by a few MB. Size and usage
    // within 0.01% count as the same store; local storage only matches on the same host.
    const stores: PhysicalStore[] = [];
    // Network storage includes a `dir` storage that lives inside a NAS mount.
    const networked = (it: PhysicalStore["items"][number]) =>
      it.entry.shared === 1 || this.storageLocation(it.conn, String(it.entry.storage)).kind === "network";
    for (const item of this.storageStatus()) {
      const total = Number(item.entry.total);
      const used = Number(item.entry.used);
      if (item.entry.active !== 1 || !(total > 0)) continue;
      const store = stores.find(
        (s) =>
          Math.abs(s.total - total) <= total * 0.0001 &&
          Math.abs(s.used - used) <= total * 0.0001 &&
          s.items.some((other) => (other.conn.id === item.conn.id && other.node === item.node) || (networked(other) && networked(item))),
      );
      if (store) store.items.push(item);
      else stores.push({ key: `${total}:${used}`, items: [item], total, used });
    }
    return stores;
  }

  /** A preferred place to send backups on this connection: an enabled job's storage, else any network backup storage. */
  backupStorageHint(conn: ConnectionSnapshot, guest?: GuestSnapshot): string {
    // A backup server must never be pointed at itself.
    const usable = (id: unknown) => typeof id === "string" && !(guest && this.servedBy(conn, id, guest));
    const jobs = guest ? this.jobsCovering(conn, guest).enabled : [];
    const fromJob = [...jobs, ...(conn.backupJobs ?? []).filter(isEnabled)].find((j) => usable(j.storage));
    if (fromJob) return String(fromJob.storage);
    const network = (conn.storage.config ?? []).find(
      (s) =>
        usable(s.storage) &&
        String(s.content ?? "").includes("backup") &&
        s.disable !== 1 &&
        this.storageLocation(conn, String(s.storage)).kind === "network",
    );
    return network ? String(network.storage) : "<backup-storage>";
  }

  /** Whether this storage is a Proxmox Backup Server running as this guest. */
  servedBy(conn: ConnectionSnapshot, storageId: string, guest: GuestSnapshot): boolean {
    const s = this.storageConfig(conn, storageId);
    if (s?.type !== "pbs" || typeof s.server !== "string") return false;
    const server = s.server.toLowerCase();
    return guestAddresses(guest).some((a) => a.ip === server) || guest.name.toLowerCase() === server.split(".")[0];
  }
}

export function guestAddresses(guest: GuestSnapshot): Address[] {
  const found = new Map<string, Address>();
  const add = (raw: unknown, iface: string, source: Address["source"]) => {
    if (typeof raw !== "string") return;
    const ip = raw.split("/")[0]?.trim() ?? "";
    if (!isIP(ip) || ignoredAddress(ip) || iface === "lo" || VIRTUAL_IFACE.test(iface)) return;
    if (!found.has(ip)) found.set(ip, { ip, iface, source });
  };

  const agentIfaces = Array.isArray(guest.agent?.networkInterfaces) ? (guest.agent.networkInterfaces as Raw[]) : [];
  for (const iface of agentIfaces) {
    for (const a of (iface["ip-addresses"] as Raw[] | undefined) ?? []) add(a["ip-address"], String(iface.name), "agent");
  }
  for (const iface of guest.interfaces?.data ?? []) {
    const addresses = iface["ip-addresses"] as Raw[] | undefined;
    if (addresses) for (const a of addresses) add(a["ip-address"], String(iface.name), "lxc");
    else for (const key of ["inet", "inet6"]) add(iface[key], String(iface.name), "lxc");
  }
  for (const [key, value] of Object.entries(guest.config ?? {})) {
    if (typeof value !== "string") continue;
    if (guest.type === "lxc" && /^net\d+$/.test(key)) {
      const opts = parseOptions(value);
      for (const k of ["ip", "ip6"]) add(opts[k], opts.name ?? key, "config");
    } else if (guest.type === "qemu" && /^ipconfig\d+$/.test(key)) {
      const opts = parseOptions(value);
      for (const k of ["ip", "ip6"]) add(opts[k], key, "config");
    }
  }
  return [...found.values()];
}

function ignoredAddress(ip: string): boolean {
  if (isIP(ip) === 4) return ip.startsWith("127.") || ip.startsWith("169.254.") || ip === "0.0.0.0";
  const lower = ip.toLowerCase();
  return lower === "::1" || lower === "::" || /^fe[89ab]/.test(lower) || lower.startsWith("ff");
}

export function guestDisks(guest: GuestSnapshot): Disk[] {
  const pattern = guest.type === "qemu" ? /^(scsi|sata|ide|virtio|efidisk|tpmstate|unused)\d+$/ : /^(rootfs|mp\d+|unused\d+)$/;
  const disks: Disk[] = [];
  for (const [key, value] of Object.entries(guest.config ?? {})) {
    if (!pattern.test(key) || typeof value !== "string" || value.includes("media=cdrom") || value === "none") continue;
    const [volume = "", ...rest] = value.split(",");
    const size = rest.find((o) => o.startsWith("size="))?.slice(5);
    disks.push({ key, storage: volume.includes(":") ? (volume.split(":")[0] ?? null) : null, bytes: size ? parseSize(size) : 0 });
  }
  return disks;
}

export function parseSize(size: string): number {
  const match = /^(\d+(?:\.\d+)?)([KMGT]?)$/i.exec(size.trim());
  if (!match) return 0;
  const power = { "": 0, K: 1, M: 2, G: 3, T: 4 }[match[2]!.toUpperCase() as "" | "K" | "M" | "G" | "T"];
  return Number(match[1]) * 1024 ** power;
}

/** "name=eth0,bridge=vmbr0,ip=10.0.0.5/24" -> { name: "eth0", bridge: "vmbr0", ip: "10.0.0.5/24" } */
export function parseOptions(value: string): Record<string, string> {
  return Object.fromEntries(
    value.split(",").flatMap((part) => {
      const i = part.indexOf("=");
      return i > 0 ? [[part.slice(0, i), part.slice(i + 1)]] : [];
    }),
  );
}

function jobCovers(job: Raw, guest: GuestSnapshot): boolean {
  if (typeof job.node === "string" && job.node !== "" && job.node !== guest.node) return false;
  const list = (v: unknown) => String(v ?? "").split(/[,\s]+/).filter(Boolean).map(Number);
  if (job.all === 1 || job.all === "1") return !list(job.exclude).includes(guest.vmid);
  if (job.vmid !== undefined) return list(job.vmid).includes(guest.vmid);
  if (typeof job.pool === "string") return guest.resource.pool === job.pool;
  return false;
}

export function isEnabled(job: Raw): boolean {
  return job.enabled !== 0 && job.enabled !== "0";
}

export function newest<T extends { taskStart: number }>(items: T[]): T | undefined {
  return items.reduce<T | undefined>((best, b) => (!best || b.taskStart > best.taskStart ? b : best), undefined);
}

export function guestLabel(guest: GuestSnapshot): string {
  return `${guest.type === "qemu" ? "VM" : "CT"} ${guest.vmid}${guest.name ? ` "${guest.name}"` : ""}`;
}

export function guestTarget(conn: ConnectionSnapshot, guest: GuestSnapshot): FindingTarget {
  return {
    kind: "guest",
    connectionId: conn.id,
    connectionName: conn.name,
    id: String(guest.vmid),
    label: guestLabel(guest),
    node: guest.node,
  };
}

/** "On server-a (node pve), as root" */
export function onHost(conn: ConnectionSnapshot, node: string): string {
  return `On ${conn.name}${node && node !== conn.name ? ` (node ${node})` : ""}, as root`;
}

export function cliFor(guest: GuestSnapshot): "qm" | "pct" {
  return guest.type === "qemu" ? "qm" : "pct";
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

export function formatDate(unixSeconds: number): string {
  return new Date(unixSeconds * 1000).toISOString().slice(0, 10);
}

export function formatAge(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  if (days >= 1) return `${days} day${days === 1 ? "" : "s"} ago`;
  const hours = Math.floor(seconds / 3600);
  return hours >= 1 ? `${hours} hour${hours === 1 ? "" : "s"} ago` : "less than an hour ago";
}

const OSTYPE: Record<string, string> = {
  l26: "Linux",
  l24: "Linux 2.4",
  win11: "Windows 11",
  win10: "Windows 10",
  win8: "Windows 8",
  win7: "Windows 7",
  wxp: "Windows XP",
  other: "Other",
};

/** The OS as the guest agent reports it, or a readable form of the config's ostype. */
export function guestOs(g: GuestSnapshot): string {
  const info = g.agent?.osInfo as Raw | undefined;
  if (info && typeof info["pretty-name"] === "string") return info["pretty-name"];
  const ostype = typeof g.config?.ostype === "string" ? g.config.ostype : "";
  return OSTYPE[ostype] ?? (ostype ? ostype[0]!.toUpperCase() + ostype.slice(1) : "–");
}
