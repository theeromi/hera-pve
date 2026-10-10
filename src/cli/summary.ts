import { ACCESS_GROUPS, ACCESS_LABELS } from "../collect/access.ts";
import type { ConnectionSnapshot, Snapshot } from "../snapshot.ts";

export function formatSummary(snapshot: Snapshot): string {
  const seconds = ((Date.parse(snapshot.finishedAt) - Date.parse(snapshot.scannedAt)) / 1000).toFixed(1);
  const blocks = snapshot.connections.map(formatConnection);
  return [`Scanned ${snapshot.connections.length} connection(s) in ${seconds}s`, ...blocks].join("\n\n");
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
