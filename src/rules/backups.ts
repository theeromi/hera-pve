import { isIP } from "node:net";
import type { ConnectionSnapshot, GuestSnapshot, Raw } from "../snapshot.ts";
import {
  formatAge,
  formatDate,
  guestAddresses,
  guestLabel,
  guestTarget,
  isEnabled,
  newest,
  onHost,
} from "./lab.ts";
import { makeFinding, type Finding, type Rule, type RuleContext } from "./types.ts";
import { shellArg } from "./shell.ts";

export const noRecentBackup: Rule = {
  id: "no-recent-backup",
  title: "No recent backup",
  run({ lab, thresholds, now }) {
    return lab.connections.flatMap((conn) =>
      lab.guests(conn).flatMap((guest) => {
        const last = lab.newestOk(conn, guest);
        if (last && now - last.taskStart <= thresholds.backupMaxAgeDays * 86_400) return [];
        const storage = lab.backupStorageHint(conn, guest);
        const covered = lab.jobsCovering(conn, guest).enabled.length > 0;
        // A stopped guest isn't changing, so it's urgent but not an emergency.
        const severity = guest.status === "running" ? "critical" : "high";
        return [
          makeFinding(this, severity, guestTarget(conn, guest), {
            summary: last
              ? `Last successful backup was ${formatAge(now - last.taskStart)} (${formatDate(last.taskStart)}) on ${last.storage ?? "a dump directory"}.`
              : `No successful backup in the last ${lab.historyDays} days.`,
            why: "If this guest's disk or host fails, there is nothing recent to restore from.",
            details: [
              `The guest is ${guest.status}.`,
              ...(last
                ? []
                : [
                    `HERA-PVE reads backup history from Proxmox's task log (the last ${lab.historyDays} days). An older backup may still exist on storage; a read-only token can't list backup files.`,
                  ]),
            ],
            steps: [
              ...(covered ? [] : ["Add it to a scheduled backup job (see the \"Not in any backup job\" finding)."]),
              "Run one backup now and check that it finishes without errors.",
            ],
            commands: [{ where: onHost(conn, guest.node), lines: [`vzdump ${guest.vmid} --storage ${shellArg(storage)} --mode snapshot`] }],
          }),
        ];
      }),
    );
  },
};

export const notInBackupJob: Rule = {
  id: "not-in-backup-job",
  title: "Not in any backup job",
  run({ lab }) {
    return lab.connections.flatMap((conn) =>
      lab.guests(conn).flatMap((guest) => {
        const { enabled, disabled } = lab.jobsCovering(conn, guest);
        if (enabled.length > 0) return [];
        const proxmoxMissesIt = !(conn.notBackedUp ?? []).some((g) => Number(g.vmid) === guest.vmid);
        const enabledJobs = (conn.backupJobs ?? []).filter(isEnabled);
        // Never suggest adding a backup server to a job that backs up to itself.
        const listJob = enabledJobs.find((j) => typeof j.vmid === "string" && !j.all && !lab.servedBy(conn, String(j.storage), guest));
        const disabledJob = disabled[0];

        const commands = disabledJob
          ? [`pvesh set ${shellArg(`/cluster/backup/${disabledJob.id}`)} --enabled 1`]
          : listJob
            ? [`pvesh set ${shellArg(`/cluster/backup/${listJob.id}`)} --vmid ${shellArg(`${listJob.vmid},${guest.vmid}`)}`]
            : [
                `pvesh create /cluster/backup --schedule 02:00 --storage ${shellArg(lab.backupStorageHint(conn, guest))} --vmid ${guest.vmid} --mode snapshot --enabled 1`,
              ];
        return [
          makeFinding(this, "high", guestTarget(conn, guest), {
            summary: disabled.length
              ? `Only covered by disabled backup job${disabled.length > 1 ? "s" : ""} ${disabled.map(describeJob).join(", ")}.`
              : "No backup job includes it.",
            why: "Nothing will back it up on a schedule, so any backup it has will only get older.",
            details: [
              ...(disabled.length && proxmoxMissesIt
                ? ["Proxmox's own \"guests not covered by any backup job\" list counts disabled jobs as coverage, so it doesn't show this guest."]
                : []),
              ...(enabledJobs.length ? [`Enabled jobs on ${conn.name}: ${enabledJobs.map(describeJob).join(", ")}.`] : [`${conn.name} has no enabled backup jobs.`]),
            ],
            steps: [
              disabledJob
                ? "Re-enable the job in Datacenter → Backup, or run the command below."
                : listJob
                  ? "Add it to an existing job in Datacenter → Backup, or run the command below (it keeps the job's current guests)."
                  : "Create a backup job in Datacenter → Backup, or run the command below.",
            ],
            commands: [{ where: onHost(conn, guest.node), lines: commands }],
          }),
        ];
      }),
    );
  },
};

export const backupsOnlyLocal: Rule = {
  id: "backups-only-local",
  title: "Backups only on local disk",
  run({ lab, now }) {
    return lab.connections.flatMap((conn) =>
      lab.guests(conn).flatMap((guest) => {
        const ok = lab.backupsFor(conn, guest).filter((b) => b.status === "ok" && now - b.taskStart <= lab.historyDays * 86_400);
        if (ok.length === 0) return [];
        const storages = [...new Set(ok.map((b) => b.storage))];
        const locations = storages.map((s) => ({ storage: s, location: lab.storageLocation(conn, s) }));
        if (!locations.every((l) => l.location.kind === "local")) return [];
        const network = lab.backupStorageHint(conn, guest);
        const job = lab.jobsCovering(conn, guest).enabled[0];
        return [
          makeFinding(this, "high", guestTarget(conn, guest), {
            summary: `All ${ok.length} backups in the last ${lab.historyDays} days are on the same machine: ${locations.map((l) => `${l.storage ?? "dump directory"} (${l.location.reason})`).join(", ")}.`,
            why: "If the host's disks fail, the guest and its backups are lost together.",
            steps: [
              "Point the backup job at a NAS share or a Proxmox Backup Server on other hardware.",
              ...(network === "<backup-storage>" ? ["Add one first in Datacenter → Storage → Add (NFS, SMB/CIFS or Proxmox Backup Server)."] : []),
            ],
            commands: job
              ? [{ where: onHost(conn, guest.node), lines: [`pvesh set ${shellArg(`/cluster/backup/${job.id}`)} --storage ${shellArg(network)}`] }]
              : [],
          }),
        ];
      }),
    );
  },
};

export const lastBackupFailed: Rule = {
  id: "last-backup-failed",
  title: "Last backup failed",
  run({ lab }) {
    return lab.connections.flatMap((conn) => [
      ...lab.guests(conn).flatMap((guest) => {
        const attempts = lab.backupsFor(conn, guest);
        const last = newest(attempts);
        if (!last || last.status !== "failed") return [];
        const lastOk = newest(attempts.filter((b) => b.status === "ok"));
        return [
          makeFinding(this, "medium", guestTarget(conn, guest), {
            summary: `The most recent backup, on ${formatDate(last.taskStart)}, failed: ${last.error ?? "no reason logged"}.`,
            why: "A failing backup gives no warning until you need to restore.",
            details: [lastOk ? `Last successful backup: ${formatDate(lastOk.taskStart)} on ${lastOk.storage ?? "a dump directory"}.` : "No successful backup in the scanned history."],
            steps: ["Read the full task log (Node → Task History), fix the cause, then run the backup again."],
            commands: [{ where: onHost(conn, last.node), lines: [`pvenode task log ${shellArg(last.taskUpid)}`] }],
          }),
        ];
      }),
      ...runsThatNeverStarted(conn),
    ]);
  },
};

/** A run can fail before any guest starts (e.g. its storage is unreachable); only the task status shows it. */
function runsThatNeverStarted(conn: ConnectionSnapshot): Finding[] {
  return [...new Set(conn.vzdumpTasks.map((t) => t.node))].flatMap((node) => {
    const latest = conn.vzdumpTasks.filter((t) => t.node === node).sort((a, b) => b.starttime - a.starttime)[0];
    if (!latest || !latest.status || latest.status === "OK" || latest.status.startsWith("WARNINGS")) return [];
    if (conn.backups.some((b) => b.taskUpid === latest.upid)) return [];
    return [
      makeFinding(lastBackupFailed, "high", { kind: "node", connectionId: conn.id, connectionName: conn.name, id: node, label: `node ${node}`, node }, {
        summary: `The latest backup run, on ${formatDate(latest.starttime)}, failed before backing up any guest: ${latest.status}.`,
        why: "Every guest in that run was skipped.",
        steps: ["Check that the backup storage is reachable, then run the job again from Datacenter → Backup → Run now."],
        commands: [{ where: onHost(conn, node), lines: [`pvenode task log ${shellArg(String(latest.upid))}`] }],
      }),
    ];
  });
}

export const backupServerOnProtectedHost: Rule = {
  id: "backup-server-on-protected-host",
  title: "Backup server runs on a host it protects",
  run(ctx) {
    const { lab, now } = ctx;
    const servers = new Map<string, Array<{ conn: ConnectionSnapshot; storage: Raw }>>();
    for (const conn of lab.connections) {
      for (const storage of conn.storage.config ?? []) {
        if (storage.type !== "pbs" || typeof storage.server !== "string") continue;
        const key = storage.server.toLowerCase();
        servers.set(key, [...(servers.get(key) ?? []), { conn, storage }]);
      }
    }

    const findings: Finding[] = [];
    for (const [server, uses] of servers) {
      const host = findGuestServing(ctx, server);
      if (!host) continue;

      // Who actually sends backups there: enabled jobs, or successful backups in the scanned window.
      const dependents = uses.filter(({ conn, storage }) => {
        const id = String(storage.storage);
        return (
          (conn.backupJobs ?? []).some((j) => isEnabled(j) && j.storage === id) ||
          conn.backups.some((b) => b.status === "ok" && b.storage === id && now - b.taskStart <= lab.historyDays * 86_400)
        );
      });
      const sameHost = dependents.filter(({ conn }) => conn.id === host.conn.id);
      const guestsOnHost = lab
        .guests(host.conn)
        .filter((g) => g.node === host.guest.node && g.vmid !== host.guest.vmid)
        .filter((g) =>
          sameHost.some(({ storage }) =>
            lab.backupsFor(host.conn, g).some((b) => b.status === "ok" && b.storage === storage.storage),
          ),
        );
      if (sameHost.length === 0) continue;

      const ownBackup = lab.newestOk(host.conn, host.guest);
      const offHost = (host.conn.storage.config ?? []).find(
        (s) =>
          s.type !== "pbs" &&
          String(s.content ?? "").includes("backup") &&
          s.disable !== 1 &&
          lab.storageLocation(host.conn, String(s.storage)).kind === "network",
      );
      findings.push(
        makeFinding(this, "high", guestTarget(host.conn, host.guest), {
          summary: `Your Proxmox Backup Server (${server}) is ${guestLabel(host.guest)} on ${host.conn.name}, and ${host.conn.name} backs up to it.`,
          why: `If ${host.conn.name} fails, the backup server goes down with it, and PBS has to be rebuilt before anything can be restored.`,
          details: [
            `Servers sending backups to it: ${[...new Map(dependents.map((d) => [d.conn.id, d])).values()].map(({ conn }) => `${conn.name} (${dependents.filter((d) => d.conn.id === conn.id).map((d) => d.storage.storage).join(", ")})`).join("; ")}.`,
            ...(guestsOnHost.length
              ? [`Guests on the same host backed up to it: ${guestsOnHost.map(guestLabel).join(", ")}.`]
              : []),
            ownBackup
              ? `The backup server itself was last backed up ${formatAge(now - ownBackup.taskStart)} to ${ownBackup.storage ?? "a dump directory"}.`
              : `The backup server itself has no successful backup in the last ${lab.historyDays} days.`,
            ...datastoreHint(ctx, uses),
          ],
          steps: [
            `Back up the PBS VM itself to storage that isn't on ${host.conn.name}${offHost ? ` (for example ${offHost.storage})` : ""}, on a schedule.`,
            "Keep a second copy of the datastore away from this host: a sync job to another PBS, or a removable datastore.",
            "Write down how to reinstall PBS and re-attach its datastore, so a rebuild doesn't start from zero.",
            "Longer term, run PBS on hardware it doesn't back up.",
          ],
          commands: [
            {
              where: onHost(host.conn, host.guest.node),
              lines: [`vzdump ${host.guest.vmid} --storage ${shellArg(offHost ? String(offHost.storage) : "<off-host-storage>")} --mode snapshot`],
            },
          ],
        }),
      );
    }
    return findings;
  },
};

/** Finds the guest a PBS `server` value points at, by IP or by name. */
function findGuestServing({ lab }: RuleContext, server: string): { conn: ConnectionSnapshot; guest: GuestSnapshot } | undefined {
  for (const conn of lab.connections) {
    for (const guest of lab.guests(conn)) {
      if (isIP(server) ? guestAddresses(guest).some((a) => a.ip === server) : guest.name.toLowerCase() === server.split(".")[0]) {
        return { conn, guest };
      }
    }
  }
  return undefined;
}

/** A PBS datastore that reports the same size as a NAS share probably lives on that NAS. */
function datastoreHint({ lab }: RuleContext, uses: Array<{ conn: ConnectionSnapshot; storage: Raw }>): string[] {
  const statuses = lab.storageStatus();
  const pbsIds = new Set(uses.map(({ conn, storage }) => `${conn.id}:${storage.storage}`));
  const pbs = statuses.find(({ conn, entry }) => pbsIds.has(`${conn.id}:${entry.storage}`) && Number(entry.total) > 0);
  if (!pbs) return [];
  const twin = statuses.find(
    ({ entry }) =>
      entry.type !== "pbs" && entry.total === pbs.entry.total && entry.used === pbs.entry.used && (entry.type === "nfs" || entry.type === "cifs"),
  );
  return twin
    ? [
        `Its datastore reports exactly the same size as ${twin.entry.storage} (${twin.entry.type}) on ${twin.conn.name}, so the backup data probably lives on that NAS. The data may survive a host failure, but PBS itself would still need rebuilding first.`,
      ]
    : [];
}

function describeJob(job: Raw): string {
  return `${job.id} (${job.schedule ?? "no schedule"} → ${job.storage ?? "?"})`;
}
