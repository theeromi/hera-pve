import { ACCESS_GROUPS, ACCESS_LABELS } from "../collect/access.ts";
import type { BackupServerSnapshot, ConnectionSnapshot, Snapshot } from "../snapshot.ts";

export function formatSummary(snapshot: Snapshot): string {
  const seconds = ((Date.parse(snapshot.finishedAt) - Date.parse(snapshot.scannedAt)) / 1000).toFixed(1);
  const blocks = [...snapshot.connections.map(formatConnection), ...(snapshot.backupServers ?? []).map(formatBackupServer)];
  return [`Scanned ${blocks.length} connection(s) in ${seconds}s`, ...blocks].join("\n\n");
}

function formatBackupServer(b: BackupServerSnapshot): string {
  const where = `${b.name} (${b.host}:${b.port})`;
  if (b.status === "failed") {
    return [`✗ ${where}: scan stopped`, ...indent(b.failure ?? "unknown failure")].join("\n");
  }
  const lines = [`✓ ${where}: Proxmox Backup Server ${b.version}, ${b.datastores.length} datastore(s)`];
  for (const d of b.datastores) {
    const snaps = d.snapshots ?? [];
    const verified = snaps.filter((s) => (s.verification as { state?: string } | undefined)?.state === "ok").length;
    const failed = snaps.filter((s) => (s.verification as { state?: string } | undefined)?.state === "failed").length;
    const groups = new Set(snaps.map((s) => `${s.ns}/${s["backup-type"]}/${s["backup-id"]}`)).size;
    lines.push(
      `    ${d.name}: ${d.snapshots ? `${snaps.length} backups in ${groups} groups across ${d.namespaces?.length ?? 1} namespace(s), ${verified} verified${failed ? `, ${failed} FAILED verification` : ""}` : "backups not readable"}`,
    );
  }
  lines.push(`    jobs: ${b.jobs.verify?.length ?? "?"} verify, ${b.jobs.prune?.length ?? "?"} prune, ${b.jobs.sync?.length ?? "?"} sync`);
  lines.push(`    token holds: ${b.token.privileges.join(", ") || "nothing"}`);
  for (const warning of b.warnings) lines.push(...indent(`! ${warning}`));
  lines.push(`    errors: ${b.errors.length}`);
  for (const e of b.errors.slice(0, 8)) lines.push(`      ${e.status} ${e.path}: ${e.message}`);
  return lines.join("\n");
}

function formatConnection(c: ConnectionSnapshot): string {
  const where = `${c.name} (${c.host}:${c.port})`;
  if (c.status === "failed") {
    return [`✗ ${where}: scan stopped`, ...indent(c.failure ?? "unknown failure")].join("\n");
  }

  const nodeNames = c.nodes.map((n) => (n.online ? n.name : `${n.name} (offline)`)).join(", ");
  const kind = c.clusterName ? `cluster "${c.clusterName}" (${nodeNames})` : `standalone node "${nodeNames}"`;
  const guests = c.guests.filter((g) => !g.template);
  const vms = guests.filter((g) => g.type === "qemu").length;
  const containers = guests.filter((g) => g.type === "lxc").length;
  const templates = c.guests.length - guests.length;

  // Same VMID isn't enough: IDs get reused and guests move between servers.
  const okBackups = c.backups.filter((b) => b.status === "ok");
  const withBackup = guests.filter((g) =>
    okBackups.some((b) => b.vmid === g.vmid && (!b.guestName || !g.name || b.guestName === g.name)),
  ).length;
  const failedRuns = c.backups.filter((b) => b.status === "failed").length;

  const agentEligible = c.guests.filter((g) => g.agent && g.agent.status !== "skipped");
  const agentOk = agentEligible.filter((g) => g.agent?.status === "ok").length;

  const lines = [
    `✓ ${where}: Proxmox ${c.pveVersion}, ${kind}`,
    `    ${vms} VMs, ${containers} containers${templates ? `, ${templates} templates` : ""}, ${c.storage.config?.length ?? "?"} storage`,
    `    backups found for ${withBackup} of ${guests.length} guests (${c.vzdumpTasks.length} vzdump runs read${failedRuns ? `, ${failedRuns} failed guest backup${failedRuns === 1 ? "" : "s"}` : ""})`,
    agentEligible.length > 0
      ? `    guest agent answered for ${agentOk} of ${agentEligible.length} running VMs with it enabled`
      : "    no running VMs with the guest agent enabled",
    "    access:",
    ...ACCESS_GROUPS.map((group) => {
      const entry = c.access?.[group];
      return `      ${ACCESS_LABELS[group].padEnd(15)} ${entry ? `${entry.status}: ${entry.reason}` : "n/a"}`;
    }),
  ];
  if (c.token.privsep !== 1) lines.push(`    token privsep: ${c.token.privsep ?? "unknown"}`);
  for (const warning of c.warnings) lines.push(...indent(`! ${warning}`));
  lines.push(`    errors: ${c.errors.length}`);
  return lines.join("\n");
}

function indent(text: string): string[] {
  return text.split("\n").map((line) => `    ${line}`);
}
