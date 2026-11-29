import { basename } from "node:path";
import type { GuestNote } from "../db/notes.ts";
import {
  type Backup,
  cliFor,
  formatBytes,
  formatDate,
  guestAddresses,
  guestDisks,
  guestLabel,
  guestOs,
  type Lab,
  onHost,
  parseOptions,
  pbsBackupName,
  type PbsBackup,
  type StorageLocation,
} from "../rules/lab.ts";
import { codeSpan, fence, mdSafe, mdText } from "../report/md.ts";
import { shellArg } from "../rules/shell.ts";
import type { CommandBlock } from "../rules/types.ts";
import type { ConnectionSnapshot, GuestSnapshot, Raw } from "../snapshot.ts";

// Everything needed to bring one guest back: what it is, where its newest
// backup lives, the exact restore command, and what to check afterwards.

export interface RecoveryStep extends CommandBlock {
  title: string;
  note?: string;
}

export interface RecoverySheet {
  title: string;
  scannedAt: string;
  purpose: string;
  owner: string;
  location: { connectionName: string; host: string; node: string; clusterName: string | null };
  hardware: { kind: "VM" | "Container"; vcpu: number; memoryBytes: number; os: string; bios?: string; machine?: string };
  disks: Array<{ key: string; storage: string | null; bytes: number }>;
  network: Array<{ key: string; bridge: string; vlan?: string; mac?: string; model?: string; ips: string[] }>;
  backup: null | {
    taskStart: number;
    storage: string | null;
    location: StorageLocation;
    target: "file" | "pbs" | null;
    archive: string;
    volid: string;
    size?: string;
    /** On a backup server HERA-PVE scans: whether it passed verification. */
    verification?: "ok" | "none";
    /** When this one isn't verified yet: the newest backup that is. */
    verifiedFallback?: { taskStart: number; volid: string };
  };
  /** How to reach the backup from a fresh Proxmox host, when it's on PBS. */
  pbs?: { storage: string; server: string; datastore: string; namespace?: string; fingerprint?: string };
  warnings: string[];
  steps: RecoveryStep[];
  checks: string[];
}

/**
 * The newest backup worth restoring. With the backup server scanned, one that's been
 * deleted or failed verification is passed over (and said so), and backups older than
 * Proxmox VE's task history still count.
 */
function restorableBackup(
  lab: Lab,
  conn: ConnectionSnapshot,
  guest: GuestSnapshot,
): { last: Backup | undefined; verification: "ok" | "none" | undefined; skipped: string[]; fallback?: PbsBackup } {
  const skipped: string[] = [];
  // Another server's guest with this VMID in the same backup group: the server's listing mixes
  // both, so only backups this server's own task log names are safe to restore with --force.
  const sharers = lab.groupSharers(conn, guest);
  if (sharers.length) {
    skipped.push(
      `${sharers.map((w) => `${guestLabel(w.guest)} on ${w.conn.name}`).join(" and ")} backs up into the same backup group, so this sheet only uses backups ${conn.name}'s own task log names. See "Backups collide".`,
    );
  }
  const fromServer = sharers.length ? [] : lab.pbsBackupsFor(conn, guest);
  // The newest verified backup, to fall back on if the newest one won't restore.
  const fallback = fromServer.find((b) => b.verification === "ok");
  const history = lab
    .backupsFor(conn, guest)
    .filter((b) => b.status === "ok")
    .sort((a, b) => b.taskStart - a.taskStart);
  for (const b of history) {
    const found = lab.onPbs(conn, b);
    if (found && !found.backup) {
      skipped.push(`Skipped the backup from ${formatDate(b.taskStart)}: it's no longer on the backup server.`);
      continue;
    }
    if (found?.backup?.verification === "failed") {
      skipped.push(`Skipped the backup from ${formatDate(b.taskStart)}: it failed verification on the backup server.`);
      continue;
    }
    return { last: b, verification: found?.backup ? (found.backup.verification ?? "none") : undefined, skipped, fallback };
  }
  // Nothing usable in the task history: the backup server may still hold older ones.
  const older = fromServer.find((b) => b.verification !== "failed");
  if (older) {
    const storage = (conn.storage.config ?? []).find((s) => {
      const t = lab.pbsTarget(conn, String(s.storage));
      return t !== undefined && t.server.id === older.server.id && t.datastore?.name === older.datastore.name && t.ns === older.ns;
    });
    if (storage) {
      const last: Backup = {
        vmid: guest.vmid,
        guestType: guest.type,
        guestName: guest.name,
        node: guest.node,
        storage: String(storage.storage),
        archive: pbsBackupName(older),
        target: "pbs",
        status: "ok",
        taskUpid: "",
        taskStart: older.time,
        taskEnd: null,
        connectionId: conn.id,
      };
      return { last, verification: older.verification === "ok" ? "ok" : "none", skipped, fallback };
    }
  }
  return { last: undefined, verification: undefined, skipped };
}

export function buildRecoverySheet(lab: Lab, conn: ConnectionSnapshot, guest: GuestSnapshot, note?: GuestNote): RecoverySheet {
  const cli = cliFor(guest);
  const isVm = guest.type === "qemu";
  const config = guest.config ?? {};
  const disks = guestDisks(guest).filter((d) => !d.key.startsWith("unused"));
  const mainDisk = disks.find((d) => /^(scsi0|virtio0|sata0|ide0|rootfs)$/.test(d.key)) ?? disks[0];
  const target = mainDisk?.storage ?? "local-lvm";
  const network = nics(guest);
  const { last, verification, skipped, fallback } = restorableBackup(lab, conn, guest);
  const where = onHost(conn, guest.node);
  const now = Math.floor(Date.parse(lab.snapshot.scannedAt) / 1000);
  const warnings: string[] = [...skipped];
  const steps: RecoveryStep[] = [];
  const hostName = conn.nodes.length > 1 ? `node ${guest.node}` : conn.name;

  let backup: RecoverySheet["backup"] = null;
  let pbs: RecoverySheet["pbs"];
  if (last?.archive) {
    const location = lab.storageLocation(conn, last.storage);
    const volid = last.storage ? `${last.storage}:backup/${last.target === "pbs" ? last.archive : basename(last.archive)}` : last.archive;
    backup = { taskStart: last.taskStart, storage: last.storage, location, target: last.target, archive: last.archive, volid, size: last.archiveSize, verification };
    if (verification === "none" && last.storage) {
      if (fallback) backup.verifiedFallback = { taskStart: fallback.time, volid: `${last.storage}:backup/${pbsBackupName(fallback)}` };
      const target = lab.pbsTarget(conn, last.storage);
      if (target && !lab.verifiesNewBackups(target)) {
        warnings.push("Nothing on the backup server verifies new backups, so nothing has checked this one is readable. Add a verify job, or restore a copy alongside the original once.");
      }
    }

    const ageDays = Math.floor((now - last.taskStart) / 86_400);
    if (ageDays > 7) warnings.push(`The newest backup is ${ageDays} days old; anything changed since ${formatDate(last.taskStart)} would be lost.`);
    if (location.kind === "local") {
      warnings.push(`This backup is on ${last.storage ?? "a dump directory"}, ${location.reason}. If ${hostName} itself is lost, so is the backup.`);
    }
    const store = lab.storageConfig(conn, last.storage);
    if (store?.type === "pbs") {
      pbs = {
        storage: String(store.storage),
        server: String(store.server),
        datastore: String(store.datastore),
        namespace: typeof store.namespace === "string" ? store.namespace : undefined,
        fingerprint: typeof store.fingerprint === "string" ? store.fingerprint : undefined,
      };
      const host = pbsHost(lab, pbs.server);
      if (host && host.conn.id === conn.id && host.guest.node === guest.node && host.guest.vmid !== guest.vmid) {
        warnings.push(
          `The backup server (${pbs.server}) is ${guestLabel(host.guest)} on this same host. If ${hostName} fails, restore that one first, from a copy kept elsewhere.`,
        );
      }
    }

    steps.push(
      {
        title: "If the original still exists, stop it",
        where,
        lines: [`${cli} stop ${guest.vmid}`],
        note: "Skip this when the guest is gone.",
      },
      {
        title: "Restore over the original ID",
        where,
        lines: [isVm ? `qmrestore ${shellArg(volid)} ${guest.vmid} --storage ${shellArg(target)} --force` : `pct restore ${guest.vmid} ${shellArg(volid)} --storage ${shellArg(target)} --force`],
        note: `--force replaces the existing ${isVm ? "VM" : "container"} with ID ${guest.vmid}. Keeps its MAC address${network.length > 1 ? "es" : ""}, so DHCP reservations still match.`,
      },
      {
        title: "Start it",
        where,
        lines: [`${cli} start ${guest.vmid}`],
      },
      {
        title: "Or: restore a copy alongside it, to test the backup without touching the original",
        where,
        lines: [
          "NEWID=$(pvesh get /cluster/nextid)",
          isVm ? `qmrestore ${shellArg(volid)} $NEWID --storage ${shellArg(target)} --unique` : `pct restore $NEWID ${shellArg(volid)} --storage ${shellArg(target)} --unique`,
        ],
        note: "--unique gives the copy new MAC addresses so it doesn't clash with the original. Leave its network unplugged, or change its IP, before starting it.",
      },
    );
    if (pbs) {
      steps.push({
        title: `If ${conn.name} is gone: restore from any other Proxmox host`,
        where: "On the new host, as root",
        lines: [
          `pvesm add pbs ${shellArg(pbs.storage)} --server ${shellArg(pbs.server)} --datastore ${shellArg(pbs.datastore)}${pbs.namespace ? ` --namespace ${shellArg(pbs.namespace)}` : ""}${pbs.fingerprint ? ` --fingerprint ${shellArg(pbs.fingerprint)}` : ""} --username ${shellArg("<user@pbs>")} --password ${shellArg("<password>")}`,
          isVm ? `qmrestore ${shellArg(volid)} ${guest.vmid} --storage ${shellArg("<local-storage>")}` : `pct restore ${guest.vmid} ${shellArg(volid)} --storage ${shellArg("<local-storage>")}`,
        ],
        note: "Add the PBS storage first. Datacenter → Storage → Add → Proxmox Backup Server does the same and keeps the password out of your shell history. It needs a PBS user or API token that can read the datastore.",
      });
    }
  } else {
    warnings.push(
      `No successful backup in the last ${lab.historyDays} days, so there is nothing to restore from. Back it up first, then reprint this sheet.`,
    );
    steps.push({ title: "Take a backup now", where, lines: [`vzdump ${guest.vmid} --storage ${shellArg(lab.backupStorageHint(conn, guest))} --mode snapshot`] });
  }

  const ips = network.flatMap((n) => n.ips);
  const job = lab.jobsCovering(conn, guest).enabled[0];
  const servesBackups = isBackupServer(lab, guest);
  const checks = [
    `It boots and shows as running: \`${cli} status ${guest.vmid}\`.`,
    ...(isVm && config.agent ? [`The guest agent answers: \`qm agent ${guest.vmid} ping\`.`] : []),
    ...(ips.length ? [`It's reachable on ${ips.join(", ")} again.`] : []),
    ...(note?.purpose ? [`What it runs works again: ${note.purpose}.`] : []),
    ...(config.onboot === 1 ? [`Start at boot is still on: \`${cli} config ${guest.vmid} | grep onboot\`.`] : []),
    job ? `It's still in backup job ${job.id}, so the next scheduled backup includes it.` : "Add it to a backup job; it wasn't in one.",
    ...(servesBackups
      ? ["This is your backup server: on every Proxmox host that uses it, check its storage shows as active with `pvesm status`, and run a test backup."]
      : []),
  ];

  return {
    title: `${guestLabel(guest)} on ${conn.name}`,
    scannedAt: lab.snapshot.scannedAt,
    purpose: note?.purpose ?? "",
    owner: note?.owner ?? "",
    location: { connectionName: conn.name, host: conn.host, node: guest.node, clusterName: conn.clusterName },
    hardware: {
      kind: isVm ? "VM" : "Container",
      vcpu: Number(guest.resource.maxcpu ?? 0),
      memoryBytes: Number(guest.resource.maxmem ?? 0),
      os: guestOs(guest),
      bios: typeof config.bios === "string" ? config.bios : undefined,
      machine: typeof config.machine === "string" ? config.machine : undefined,
    },
    disks: disks.map((d) => ({ key: d.key, storage: d.storage, bytes: d.bytes })),
    network,
    backup,
    pbs,
    warnings,
    steps,
    checks,
  };
}

/** NICs from the config, with the addresses seen on each (matched by MAC). */
function nics(guest: GuestSnapshot): RecoverySheet["network"] {
  const live = new Map<string, string[]>();
  const ifaces = [
    ...(Array.isArray(guest.agent?.networkInterfaces) ? (guest.agent.networkInterfaces as Raw[]) : []),
    ...(guest.interfaces?.data ?? []),
  ];
  const usable = new Set(guestAddresses(guest).map((a) => a.ip));
  for (const iface of ifaces) {
    const mac = String(iface["hardware-address"] ?? iface.hwaddr ?? "").toLowerCase();
    const addresses = ((iface["ip-addresses"] as Raw[] | undefined) ?? []).map((a) => String(a["ip-address"])).filter((ip) => usable.has(ip) && !ip.includes(":"));
    if (mac && addresses.length) live.set(mac, [...(live.get(mac) ?? []), ...addresses]);
  }
  return Object.entries(guest.config ?? {})
    .filter(([key, value]) => /^net\d+$/.test(key) && typeof value === "string")
    .map(([key, value]) => {
      const opts = parseOptions(String(value));
      const model = Object.keys(opts).find((k) => ["virtio", "e1000", "e1000e", "rtl8139", "vmxnet3"].includes(k));
      const mac = (model ? opts[model] : opts.hwaddr)?.toLowerCase();
      const configured = opts.ip && opts.ip !== "dhcp" && opts.ip !== "manual" ? [opts.ip.split("/")[0]!] : [];
      return {
        key,
        bridge: opts.bridge ?? "?",
        vlan: opts.tag,
        mac: mac?.toUpperCase(),
        model: model ?? opts.type,
        ips: [...new Set([...(mac ? (live.get(mac) ?? []) : []), ...configured])],
      };
    });
}

function pbsHost(lab: Lab, server: string): { conn: ConnectionSnapshot; guest: GuestSnapshot } | undefined {
  for (const conn of lab.connections) {
    for (const guest of lab.guests(conn)) {
      if (guestAddresses(guest).some((a) => a.ip === server) || guest.name.toLowerCase() === server.toLowerCase().split(".")[0]) return { conn, guest };
    }
  }
  return undefined;
}

function isBackupServer(lab: Lab, guest: GuestSnapshot): boolean {
  return lab.connections.some((conn) =>
    (conn.storage.config ?? []).some((s) => s.type === "pbs" && typeof s.server === "string" && pbsHost(lab, s.server)?.guest === guest),
  );
}

/** One sheet as Markdown. `depth` 2 nests it under a heading of its own, as in the all-sheets file. */
export function recoveryMarkdown(sheet: RecoverySheet, depth = 1): string {
  const h = (level: number) => "#".repeat(level + depth - 1);
  const out = [
    `${h(1)} Recovery sheet: ${mdText(sheet.title)}`,
    "",
    `From the scan on ${sheet.scannedAt.slice(0, 16).replace("T", " ")} UTC. Print it, or keep it somewhere that isn't this lab.`,
    "",
    `${h(2)} What it is`,
    "",
    `- **Purpose:** ${mdText(sheet.purpose) || "not written down yet"}`,
    `- **Owner:** ${mdText(sheet.owner) || "not written down yet"}`,
    `- **Runs on:** ${mdText(sheet.location.connectionName)} (${mdText(sheet.location.host)}), node ${mdText(sheet.location.node)}${sheet.location.clusterName ? `, cluster ${mdText(sheet.location.clusterName)}` : ""}`,
    // The OS name comes from the guest agent, so from inside the guest.
    `- **${sheet.hardware.kind}:** ${sheet.hardware.vcpu} vCPU, ${formatBytes(sheet.hardware.memoryBytes)} RAM, ${mdText(sheet.hardware.os)}${sheet.hardware.bios ? `, ${mdText(sheet.hardware.bios.toUpperCase())}` : ""}${sheet.hardware.machine ? `, ${mdText(sheet.hardware.machine)}` : ""}`,
    `- **Disks:** ${mdText(sheet.disks.map((d) => `${d.key} ${formatBytes(d.bytes)} on ${d.storage ?? "?"}`).join(", ")) || "none"}`,
    ...sheet.network.map((n) => `- **${mdText(n.key)}:** ${mdText([n.bridge, n.vlan ? `VLAN ${n.vlan}` : "", n.mac ? `MAC ${n.mac}` : "", n.ips.length ? `IP ${n.ips.join(", ")}` : ""].filter(Boolean).join(", "))}`),
    "",
    `${h(2)} Newest backup`,
    "",
    sheet.backup
      ? `${formatDate(sheet.backup.taskStart)} on **${mdText(sheet.backup.storage ?? "a dump directory")}** (${sheet.backup.location.kind}: ${mdSafe(sheet.backup.location.reason)})${sheet.backup.size ? `, ${sheet.backup.size}` : ""}${sheet.backup.verification === "ok" ? ", verified by the backup server" : sheet.backup.verification === "none" ? ", not verified yet" : ""}.\n\n${codeSpan(sheet.backup.volid)}${sheet.backup.verifiedFallback ? `\n\nIf it won't restore, use the newest verified backup, from ${formatDate(sheet.backup.verifiedFallback.taskStart)}: ${codeSpan(sheet.backup.verifiedFallback.volid)}` : ""}`
      : "None found.",
    "",
  ];
  if (sheet.warnings.length) out.push(`${h(2)} Before you start`, "", ...sheet.warnings.map((w) => `- ⚠ ${mdSafe(w)}`), "");
  out.push(`${h(2)} Restore`, "");
  sheet.steps.forEach((s, i) => {
    out.push(`${h(3)} ${i + 1}. ${mdSafe(s.title)}`, "", `${mdSafe(s.where)}:`, "", ...fence("bash", s.lines), "");
    if (s.note) out.push(mdSafe(s.note), "");
  });
  out.push(`${h(2)} After restoring, check`, "", ...sheet.checks.map((c) => `- [ ] ${mdSafe(c)}`), "");
  return out.join("\n");
}
