import { isIP } from "node:net";
import { versionWarnings } from "../collect/preflight.ts";
import type { ConnectionSnapshot, Raw } from "../snapshot.ts";
import { type Address, formatBytes, formatDate, guestAddresses, guestDisks, guestLabel, onHost } from "./lab.ts";
import { makeFinding, type Finding, type Rule } from "./types.ts";

export const storageNearlyFull: Rule = {
  id: "storage-nearly-full",
  title: "Storage nearly full",
  run({ lab, thresholds }) {
    // One physical store often appears under several storage IDs (a NAS mounted as
    // NFS on one server, CIFS on another, and behind PBS). Entries reporting the
    // exact same size and usage are the same filesystem, so report it once.
    const groups = new Map<string, Array<{ conn: ConnectionSnapshot; node: string; entry: Raw }>>();
    for (const item of lab.storageStatus()) {
      const total = Number(item.entry.total);
      if (item.entry.active !== 1 || !(total > 0)) continue;
      const key = `${total}:${Number(item.entry.used)}`;
      groups.set(key, [...(groups.get(key) ?? []), item]);
    }

    const findings: Finding[] = [];
    for (const items of groups.values()) {
      const first = items[0]!;
      const pct = (Number(first.entry.used) / Number(first.entry.total)) * 100;
      if (pct < thresholds.storageHighPct) continue;
      const names = [...new Set(items.map(({ conn, entry }) => `${entry.storage} on ${conn.name}`))];
      const ids = new Set(items.map(({ conn, entry }) => `${conn.id}:${entry.storage}`));

      const disks = lab.connections
        .flatMap((conn) => lab.guests(conn).flatMap((g) => guestDisks(g).filter((d) => ids.has(`${conn.id}:${d.storage}`)).map((d) => ({ conn, g, d }))))
        .sort((a, b) => b.d.bytes - a.d.bytes)
        .slice(0, 5);
      const backups = lab.connections.flatMap((conn) => conn.backups.filter((b) => b.status === "ok" && ids.has(`${conn.id}:${b.storage}`)));
      const oldest = backups.reduce<number | undefined>((min, b) => (min === undefined || b.taskStart < min ? b.taskStart : min), undefined);

      findings.push(
        makeFinding(this, pct >= thresholds.storageCriticalPct ? "critical" : "high", {
          kind: "storage",
          connectionId: first.conn.id,
          connectionName: first.conn.name,
          id: String(first.entry.storage),
          label: names.join(", "),
          node: first.node,
        }, {
          summary: `${pct.toFixed(0)}% full: ${formatBytes(Number(first.entry.used))} of ${formatBytes(Number(first.entry.total))} used.`,
          why: "When it fills up, backups fail and guests writing to it can freeze or corrupt data.",
          details: [
            ...(names.length > 1 ? [`The same storage is configured as: ${names.join("; ")}.`] : []),
            ...(disks.length ? [`Largest guest disks on it: ${disks.map(({ conn, g, d }) => `${conn.name} ${guestLabel(g)} ${d.key} ${formatBytes(d.bytes)}`).join(", ")}.`] : []),
            ...(backups.length && oldest !== undefined ? [`${backups.length} backups found on it in the scanned history; the oldest is from ${formatDate(oldest)}.`] : []),
          ],
          steps: [
            "Tighten backup retention (Datacenter → Storage → Backup Retention, or the job's retention), then let pruning run.",
            "Delete old snapshots and unused disks, or move large disks to emptier storage.",
          ],
        }),
      );
    }
    return findings;
  },
};

export const certificateExpiring: Rule = {
  id: "certificate-expiring",
  title: "Node certificate expiring",
  run({ lab, thresholds, now }) {
    return lab.connections.flatMap((conn) =>
      conn.nodes.flatMap((node) => {
        const certs = node.certificates ?? [];
        const leaf = certs.find((c) => c.filename === "pveproxy-ssl.pem") ?? certs.find((c) => c.filename === "pve-ssl.pem");
        const ca = certs.find((c) => c.filename === "pve-root-ca.pem");
        const target = { kind: "node" as const, connectionId: conn.id, connectionName: conn.name, id: node.name, label: `node ${node.name}`, node: node.name };
        const findings: Finding[] = [];

        if (leaf && typeof leaf.notafter === "number") {
          const days = Math.floor((leaf.notafter - now) / 86_400);
          if (days <= thresholds.certWarnDays) {
            const acme = leaf.filename === "pveproxy-ssl.pem";
            findings.push(
              makeFinding(this, days < 0 ? "high" : "medium", target, {
                summary: days < 0 ? `The web/API certificate expired on ${formatDate(leaf.notafter)}.` : `The web/API certificate expires in ${days} days (${formatDate(leaf.notafter)}).`,
                why: "Browsers and API clients, HERA-PVE included, will refuse to connect once it expires.",
                details: [`Certificate: ${leaf.filename}.`],
                steps: [acme ? "Renew it through ACME (Node → System → Certificates), or replace the custom certificate." : "Regenerate the node certificate from the cluster CA."],
                commands: [{ where: onHost(conn, node.name), lines: [acme ? "pvenode acme cert renew" : "pvecm updatecerts --force", "systemctl restart pveproxy"] }],
              }),
            );
          }
        }
        if (ca && typeof ca.notafter === "number") {
          const days = Math.floor((ca.notafter - now) / 86_400);
          if (days <= thresholds.caWarnDays) {
            findings.push(
              makeFinding(this, days <= thresholds.certWarnDays ? "high" : "medium", { ...target, id: `${node.name}:ca`, label: `cluster CA on ${node.name}` }, {
                summary: `The cluster CA expires in ${days} days (${formatDate(ca.notafter)}). Proxmox never renews it automatically.`,
                why: "Once fewer than 14 days are left, Proxmox can no longer renew node certificates, and access breaks when they expire.",
                steps: ["Plan a CA rotation following the Proxmox certificate management guide, and test it on one node first."],
              }),
            );
          }
        }
        return findings;
      }),
    );
  },
};

export const duplicateIp: Rule = {
  id: "duplicate-ip",
  title: "Duplicate IP",
  run({ lab }) {
    type Holder = { key: string; label: string; conn: ConnectionSnapshot; address?: Address; status?: string };
    const byIp = new Map<string, Holder[]>();
    const add = (ip: string, holder: Holder) => {
      const holders = byIp.get(ip) ?? [];
      if (!holders.some((h) => h.key === holder.key)) byIp.set(ip, [...holders, holder]);
    };

    for (const conn of lab.connections) {
      for (const node of conn.nodes) {
        for (const ip of new Set([node.ip, conn.nodes.length === 1 && isIP(conn.host) ? conn.host : null])) {
          if (ip) add(ip, { key: `node:${conn.id}:${node.name}`, label: `${conn.name} host (node ${node.name})`, conn });
        }
      }
      for (const guest of lab.guests(conn)) {
        for (const address of guestAddresses(guest)) {
          add(address.ip, { key: `guest:${conn.id}:${guest.vmid}`, label: `${conn.name} ${guestLabel(guest)}`, conn, address, status: guest.status });
        }
      }
    }

    return [...byIp.entries()]
      .filter(([, holders]) => holders.length > 1)
      .map(([ip, holders]) =>
        makeFinding(this, "medium", { kind: "ip", connectionId: holders[0]!.conn.id, connectionName: holders[0]!.conn.name, id: ip, label: ip }, {
          summary: `${ip} is claimed by ${holders.length} machines.`,
          why: "Two machines answering on one address causes intermittent, hard-to-trace connection failures.",
          details: holders.map(
            (h) => `${h.label}${h.address ? ` on ${h.address.iface} (${sourceLabel(h.address.source)})` : ""}${h.status && h.status !== "running" ? `, currently ${h.status}` : ""}`,
          ),
          steps: ["Give each one a unique address: fix the static IP inside the guest, or the DHCP reservation on your router."],
        }),
      );
  },
};

function sourceLabel(source: Address["source"]): string {
  return { agent: "reported by the guest agent", lxc: "live container address", config: "static config" }[source];
}

export const proxmoxSecurity: Rule = {
  id: "proxmox-security-update",
  title: "Proxmox needs a security update",
  run({ lab }) {
    return lab.connections.flatMap((conn) =>
      versionWarnings(conn.pveVersion ?? "").map((warning) =>
        makeFinding(this, warning.includes("CVE-") ? "critical" : "high", {
          kind: "connection",
          connectionId: conn.id,
          connectionName: conn.name,
          id: conn.id,
          label: conn.name,
        }, {
          summary: warning,
          why: "Known security holes in the hypervisor put every guest on it at risk.",
          steps: ["Update through Node → Updates, or run the commands below, then reboot if a new kernel was installed."],
          commands: [{ where: onHost(conn, conn.nodes[0]?.name ?? ""), lines: ["apt update", "apt full-upgrade"] }],
        }),
      ),
    );
  },
};
