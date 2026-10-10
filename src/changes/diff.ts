import { agentEnabled } from "../collect/scan-connection.ts";
import { formatBytes, guestAddresses, guestDisks, guestLabel, isEnabled, Lab, parseOptions } from "../rules/lab.ts";
import type { Finding, Severity } from "../rules/types.ts";
import type { ConnectionSnapshot, GuestSnapshot, Raw, Snapshot } from "../snapshot.ts";

// What changed between two scans: the lab itself (guests, nodes, storage,
// backup jobs) and the findings about it.

export type ChangeKind =
  | "connection"
  | "guest-added"
  | "guest-removed"
  | "guest"
  | "node"
  | "storage"
  | "backup-job"
  | "finding-opened"
  | "finding-resolved"
  | "finding-severity";

export interface FieldChange {
  field: string;
  from: string;
  to: string;
}

export interface Change {
  kind: ChangeKind;
  connectionId: string;
  connectionName: string;
  label: string;
  /** One readable line, e.g. `RAM 4.0 GiB → 8.0 GiB; disk scsi0 80 GiB → 100 GiB`. */
  summary: string;
  fields: FieldChange[];
  severity?: Severity;
}

export interface ChangeSet {
  fromScannedAt: string;
  toScannedAt: string;
  changes: Change[];
  /** Successful guest backups that finished between the two scans. */
  newBackups: number;
}

/** How much a storage's usage must move, in percentage points, to count as a change. */
const STORAGE_DELTA_POINTS = 5;

export function diffScans(prev: Snapshot, curr: Snapshot, prevFindings: Finding[], currFindings: Finding[]): ChangeSet {
  const changes: Change[] = [];
  const prevConns = new Map(prev.connections.map((c) => [c.id, c]));

  for (const conn of curr.connections) {
    const before = prevConns.get(conn.id);
    if (!before) {
      changes.push(change("connection", conn, conn.name, "Server added to HERA-PVE."));
      continue;
    }
    if (before.status !== conn.status) {
      changes.push(
        change("connection", conn, conn.name, conn.status === "failed" ? `Scan failed: ${(conn.failure ?? "").split("\n")[0]}` : "Reachable again."),
      );
    }
    if (before.status === "failed" || conn.status === "failed") continue;
    changes.push(...diffGuests(before, conn, prev, curr), ...diffNodes(before, conn), ...diffStorage(before, conn), ...diffJobs(before, conn));
  }
  for (const before of prev.connections) {
    if (!curr.connections.some((c) => c.id === before.id)) changes.push(change("connection", before, before.name, "Server removed from HERA-PVE."));
  }

  changes.push(...diffFindings(prevFindings, currFindings, curr));

  const since = Date.parse(prev.scannedAt) / 1000;
  const newBackups = curr.connections
    .flatMap((c) => c.backups)
    .filter((b) => b.status === "ok" && (b.taskEnd ?? b.taskStart) > since).length;

  return { fromScannedAt: prev.scannedAt, toScannedAt: curr.scannedAt, changes, newBackups };
}

function diffGuests(before: ConnectionSnapshot, after: ConnectionSnapshot, prevSnap: Snapshot, currSnap: Snapshot): Change[] {
  const changes: Change[] = [];
  const old = new Map(before.guests.map((g) => [g.vmid, g]));
  const prevLab = new Lab(prevSnap);
  const currLab = new Lab(currSnap);

  for (const g of after.guests) {
    const was = old.get(g.vmid);
    if (!was || replaced(was, g)) {
      if (was) changes.push(change("guest-removed", after, guestLabel(was), `Removed; VMID ${g.vmid} now belongs to a new guest.`));
      changes.push(change("guest-added", after, guestLabel(g), `New ${g.type === "qemu" ? "VM" : "container"} on ${g.node}, ${g.status}${sizeNote(g)}.`));
      continue;
    }
    const fields = guestFields(was, g, prevLab.jobsCovering(before, was).enabled, currLab.jobsCovering(after, g).enabled);
    if (fields.length) changes.push(change("guest", after, guestLabel(g), fields.map(describe).join("; "), fields));
  }
  for (const was of before.guests) {
    const now = after.guests.find((g) => g.vmid === was.vmid);
    if (!now) changes.push(change("guest-removed", before, guestLabel(was), `Removed from ${was.node}.`));
  }
  return changes;
}

/** Same VMID, different guest: the VM was destroyed and the ID reused. */
function replaced(was: GuestSnapshot, now: GuestSnapshot): boolean {
  if (was.type !== now.type) return true;
  const ctime = (g: GuestSnapshot) => parseOptions(String(g.config?.meta ?? "")).ctime;
  return Boolean(ctime(was) && ctime(now) && ctime(was) !== ctime(now));
}

function guestFields(was: GuestSnapshot, now: GuestSnapshot, wasJobs: Raw[], nowJobs: Raw[]): FieldChange[] {
  const fields: FieldChange[] = [];
  const push = (field: string, from: unknown, to: unknown) => {
    if (String(from ?? "") !== String(to ?? "")) fields.push({ field, from: String(from ?? "none"), to: String(to ?? "none") });
  };

  push("name", was.name, now.name);
  push("status", was.status, now.status);
  push("node", was.node, now.node);
  push("vCPU", was.resource.maxcpu, now.resource.maxcpu);
  if (was.resource.maxmem !== now.resource.maxmem) push("RAM", formatBytes(Number(was.resource.maxmem)), formatBytes(Number(now.resource.maxmem)));
  if (was.template !== now.template) push("template", was.template ? "yes" : "no", now.template ? "yes" : "no");

  // Config-based fields only compare when both scans could read the config.
  if (was.config && now.config) {
    const disks = (g: GuestSnapshot) => new Map(guestDisks(g).map((d) => [d.key, d]));
    const [d0, d1] = [disks(was), disks(now)];
    for (const [key, d] of d1) {
      const old = d0.get(key);
      if (!old) push(`disk ${key}`, "none", `${formatBytes(d.bytes)} on ${d.storage}`);
      else if (old.bytes !== d.bytes) push(`disk ${key}`, formatBytes(old.bytes), formatBytes(d.bytes));
      else if (old.storage !== d.storage) push(`disk ${key} storage`, old.storage, d.storage);
    }
    for (const [key, d] of d0) if (!d1.has(key)) push(`disk ${key}`, `${formatBytes(d.bytes)} on ${d.storage}`, "removed");

    const nics = (g: GuestSnapshot) => new Map(Object.entries(g.config ?? {}).filter(([k]) => /^net\d+$/.test(k)).map(([k, v]) => [k, nicSummary(String(v))]));
    const [n0, n1] = [nics(was), nics(now)];
    for (const key of new Set([...n0.keys(), ...n1.keys()])) push(`NIC ${key}`, n0.get(key) ?? "none", n1.get(key) ?? "removed");

    push("start at boot", flag(was.config.onboot), flag(now.config.onboot));
    push("guest agent", agentFlag(was.config.agent, was.type), agentFlag(now.config.agent, now.type));
    if ((was.config.description ?? "") !== (now.config.description ?? "")) fields.push({ field: "notes", from: "", to: "edited" });
  }

  // Live addresses only compare when both scans heard from the guest.
  if (hasLiveAddresses(was) && hasLiveAddresses(now)) {
    const ips = (g: GuestSnapshot) => guestAddresses(g).map((a) => a.ip).filter((ip) => !ip.includes(":")).sort().join(", ");
    push("IP", ips(was), ips(now));
  }
  const os = (g: GuestSnapshot) => (g.agent?.osInfo as Raw | undefined)?.["pretty-name"];
  if (os(was) && os(now)) push("OS", os(was), os(now));

  const snaps = (g: GuestSnapshot) => new Set((g.snapshots ?? []).map((s) => String(s.name)));
  if (was.snapshots && now.snapshots) {
    const [s0, s1] = [snaps(was), snaps(now)];
    for (const s of s1) if (!s0.has(s)) fields.push({ field: "snapshot", from: "", to: `"${s}" taken` });
    for (const s of s0) if (!s1.has(s)) fields.push({ field: "snapshot", from: `"${s}"`, to: "deleted" });
  }

  const jobs = (list: Raw[]) => list.map((j) => String(j.id)).sort().join(", ") || "none";
  push("backup jobs", jobs(wasJobs), jobs(nowJobs));
  return fields;
}

function diffNodes(before: ConnectionSnapshot, after: ConnectionSnapshot): Change[] {
  const changes: Change[] = [];
  for (const node of after.nodes) {
    const was = before.nodes.find((n) => n.name === node.name);
    const label = `node ${node.name}`;
    if (!was) {
      changes.push(change("node", after, label, "Node joined."));
      continue;
    }
    const fields: FieldChange[] = [];
    if (was.online !== node.online) fields.push({ field: "status", from: was.online ? "online" : "offline", to: node.online ? "online" : "offline" });
    const pve = (n: typeof node) => String(n.status?.pveversion ?? "").split("/")[1];
    const kernel = (n: typeof node) => String(n.status?.kversion ?? "").split(" ")[1];
    if (pve(was) && pve(node) && pve(was) !== pve(node)) fields.push({ field: "Proxmox", from: pve(was)!, to: pve(node)! });
    if (kernel(was) && kernel(node) && kernel(was) !== kernel(node)) fields.push({ field: "kernel", from: kernel(was)!, to: kernel(node)! });
    const up = (n: typeof node) => Number(n.status?.uptime ?? NaN);
    if (up(node) < up(was)) fields.push({ field: "rebooted", from: "", to: `up ${formatUptime(up(node))}` });
    if (fields.length) changes.push(change("node", after, label, fields.map(describe).join("; "), fields));
  }
  for (const was of before.nodes) {
    if (!after.nodes.some((n) => n.name === was.name)) changes.push(change("node", before, `node ${was.name}`, "Node left."));
  }
  return changes;
}

function diffStorage(before: ConnectionSnapshot, after: ConnectionSnapshot): Change[] {
  const changes: Change[] = [];
  const ids = (c: ConnectionSnapshot) => new Set((c.storage.config ?? []).map((s) => String(s.storage)));
  const [s0, s1] = [ids(before), ids(after)];
  for (const id of s1) if (!s0.has(id) && before.storage.config) changes.push(change("storage", after, id, "Storage added."));
  for (const id of s0) if (!s1.has(id) && after.storage.config) changes.push(change("storage", after, id, "Storage removed."));

  const usage = (c: ConnectionSnapshot) =>
    new Map(
      c.storage.byNode.flatMap(({ node, entries }) =>
        (entries ?? []).filter((e) => Number(e.total) > 0 && e.active === 1).map((e) => [`${node}/${e.storage}`, (Number(e.used) / Number(e.total)) * 100] as const),
      ),
    );
  const [u0, u1] = [usage(before), usage(after)];
  for (const [key, pct] of u1) {
    const old = u0.get(key);
    if (old !== undefined && Math.abs(pct - old) >= STORAGE_DELTA_POINTS) {
      const id = key.split("/")[1]!;
      changes.push(change("storage", after, id, `Usage ${old.toFixed(0)}% → ${pct.toFixed(0)}%.`, [{ field: "usage", from: `${old.toFixed(0)}%`, to: `${pct.toFixed(0)}%` }]));
    }
  }
  return changes;
}

function diffJobs(before: ConnectionSnapshot, after: ConnectionSnapshot): Change[] {
  if (!before.backupJobs || !after.backupJobs) return [];
  const changes: Change[] = [];
  const describeJob = (j: Raw) => `${j.schedule ?? "?"} → ${j.storage ?? "?"}`;
  for (const job of after.backupJobs) {
    const was = before.backupJobs.find((j) => j.id === job.id);
    const label = `backup job ${job.id}`;
    if (!was) {
      changes.push(change("backup-job", after, label, `New job: ${describeJob(job)}${isEnabled(job) ? "" : ", disabled"}.`));
      continue;
    }
    const fields: FieldChange[] = [];
    const push = (field: string, from: unknown, to: unknown) => {
      if (String(from ?? "") !== String(to ?? "")) fields.push({ field, from: String(from ?? "none"), to: String(to ?? "none") });
    };
    push("enabled", isEnabled(was) ? "yes" : "no", isEnabled(job) ? "yes" : "no");
    push("schedule", was.schedule, job.schedule);
    push("storage", was.storage, job.storage);
    push("guests", was.all ? "all" : was.vmid, job.all ? "all" : job.vmid);
    push("excluded", was.exclude, job.exclude);
    if (fields.length) changes.push(change("backup-job", after, label, fields.map(describe).join("; "), fields));
  }
  for (const was of before.backupJobs) {
    if (!after.backupJobs.some((j) => j.id === was.id)) changes.push(change("backup-job", after, `backup job ${was.id}`, "Job deleted."));
  }
  return changes;
}

function diffFindings(prev: Finding[], curr: Finding[], snapshot: Snapshot): Change[] {
  const name = (id: string) => snapshot.connections.find((c) => c.id === id)?.name ?? id;
  const before = new Map(prev.map((f) => [f.key, f]));
  const after = new Map(curr.map((f) => [f.key, f]));
  const changes: Change[] = [];
  const make = (kind: ChangeKind, f: Finding, summary: string, severity: Severity): Change => ({
    kind,
    connectionId: f.target.connectionId,
    connectionName: name(f.target.connectionId),
    label: f.target.label,
    summary,
    fields: [],
    severity,
  });
  for (const f of curr) {
    const was = before.get(f.key);
    if (!was) changes.push(make("finding-opened", f, `${f.ruleTitle}: ${f.summary}`, f.severity));
    else if (was.severity !== f.severity) changes.push(make("finding-severity", f, `${f.ruleTitle}: ${was.severity} → ${f.severity}.`, f.severity));
  }
  for (const f of prev) if (!after.has(f.key)) changes.push(make("finding-resolved", f, `${f.ruleTitle}: resolved.`, f.severity));
  return changes;
}

function change(kind: ChangeKind, conn: ConnectionSnapshot, label: string, summary: string, fields: FieldChange[] = []): Change {
  return { kind, connectionId: conn.id, connectionName: conn.name, label, summary, fields };
}

function describe(f: FieldChange): string {
  if (f.field === "notes") return "notes edited";
  if (f.field === "rebooted") return `rebooted (${f.to})`;
  if (f.field === "snapshot") return f.to === "deleted" ? `snapshot ${f.from} deleted` : `snapshot ${f.to}`;
  return `${f.field} ${f.from} → ${f.to}`;
}

function nicSummary(value: string): string {
  const opts = parseOptions(value);
  const model = Object.keys(opts).find((k) => ["virtio", "e1000", "e1000e", "rtl8139", "vmxnet3"].includes(k));
  const mac = model ? opts[model] : opts.hwaddr;
  return [opts.bridge, opts.tag ? `VLAN ${opts.tag}` : "", mac ? `MAC ${mac}` : "", opts.link_down === "1" ? "link down" : ""].filter(Boolean).join(", ");
}

function flag(value: unknown): string {
  return value === 1 || value === "1" ? "on" : "off";
}

function agentFlag(value: unknown, type: GuestSnapshot["type"]): string {
  return type === "qemu" ? flag(agentEnabled(value) ? 1 : 0) : "";
}

function hasLiveAddresses(g: GuestSnapshot): boolean {
  return g.agent?.status === "ok" || g.interfaces?.status === "ok";
}

function sizeNote(g: GuestSnapshot): string {
  const bytes = guestDisks(g).reduce((sum, d) => sum + d.bytes, 0);
  const parts = [
    g.resource.maxcpu ? `${g.resource.maxcpu} vCPU` : "",
    g.resource.maxmem ? `${formatBytes(Number(g.resource.maxmem))} RAM` : "",
    bytes ? `${formatBytes(bytes)} disk` : "",
  ].filter(Boolean);
  return parts.length ? `, ${parts.join(", ")}` : "";
}

function formatUptime(seconds: number): string {
  const h = Math.floor(seconds / 3600);
  return h >= 24 ? `${Math.floor(h / 24)}d ${h % 24}h` : `${h}h ${Math.floor((seconds % 3600) / 60)}m`;
}
