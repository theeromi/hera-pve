import type { BackupServerSnapshot, ConnectionSnapshot, DatastoreSnapshot, GuestSnapshot, Raw } from "../snapshot.ts";
import { formatAge, formatDate, guestLabel, guestTarget, onHost, pbsBackupName, pbsUpidStart, type PbsBackup } from "./lab.ts";
import { makeFinding, type FindingTarget, type Rule } from "./types.ts";

// Rules that need a Proxmox Backup Server's own view: whether a backup still
// exists and passed verification, and whether the datastore is maintained.
// "Backups collide" also works from Proxmox VE's storage config alone.

/** Garbage collection older than this means it isn't really running. */
const GC_MAX_AGE_DAYS = 14;

export const backupVerifyFailed: Rule = {
  id: "backup-verify-failed",
  title: "Backup failed verification",
  run({ lab }) {
    return lab.connections.flatMap((conn) =>
      lab.guests(conn).flatMap((guest) => {
        const backups = lab.pbsBackupsFor(conn, guest);
        const latest = backups[0];
        if (latest?.verification !== "failed") return [];
        const good = backups.find((b) => b.verification === "ok");
        const failedCount = backups.filter((b) => b.verification === "failed").length;
        return [
          makeFinding(this, "high", guestTarget(conn, guest), {
            summary: `The newest backup (${formatDate(latest.time)}) failed verification on ${where(latest)}.`,
            why: "Verification found missing or damaged data, so this backup may not restore.",
            details: [
              `${failedCount} of its ${backups.length} backups on the backup server failed verification.`,
              good ? `The newest backup that passed verification is from ${formatDate(good.time)}.` : "None of its backups has passed verification.",
              "Damaged chunks often come from a failing disk or an interrupted copy under the datastore. Every backup that shares those chunks is affected.",
            ],
            steps: [
              "Run a new backup now; Proxmox Backup Server re-uploads any chunk it knows is damaged.",
              `Then verify it: in the Proxmox Backup Server web UI, open Datastore → ${latest.datastore.name} → Content, select the new backup and click Verify.`,
              "Check the datastore's disks (SMART, and the filesystem's own scrub) if more than one backup failed.",
            ],
            commands: [{ where: onHost(conn, guest.node), lines: [`vzdump ${guest.vmid} --storage ${pbsStorageFor(lab, conn, latest)} --mode snapshot`] }],
          }),
        ];
      }),
    );
  },
};

export const newestBackupMissing: Rule = {
  id: "newest-backup-missing",
  title: "Newest backup is gone",
  run({ lab }) {
    return lab.connections.flatMap((conn) =>
      lab.guests(conn).flatMap((guest) => {
        const last = lab.newestOk(conn, guest);
        if (!last) return [];
        const found = lab.onPbs(conn, last);
        if (!found || found.backup) return [];
        // A newer backup of the guest on the server means nothing was lost.
        const onServer = lab.pbsBackupsFor(conn, guest);
        if (onServer[0] && onServer[0].time >= last.taskStart) return [];
        const store = `${found.target.server.name}, datastore ${found.target.datastore!.name}${found.target.ns ? `, namespace ${found.target.ns}` : ""}`;
        return [
          makeFinding(this, "high", guestTarget(conn, guest), {
            summary: `Its newest backup, ${last.archive} from ${formatDate(last.taskStart)}, is no longer on ${store}.`,
            why: "The backup Proxmox VE reported as successful can't be restored, because it isn't there any more.",
            details: [
              onServer[0]
                ? `The newest backup still there is from ${formatDate(onServer[0].time)} (${formatAge(last.taskStart - onServer[0].time).replace(/ ago$/, "")} older).`
                : "No backup of this guest is left there.",
              "Pruning never removes a group's newest backup, so this one was deleted by hand, by a retention setting that counts several guests together (see \"Backups collide\"), or the datastore was replaced.",
            ],
            steps: ["Run a new backup now, then find out what removed the old one: the Proxmox Backup Server task log shows deletions and prune runs."],
            commands: [{ where: onHost(conn, guest.node), lines: [`vzdump ${guest.vmid} --storage ${last.storage ?? "<pbs-storage>"} --mode snapshot`] }],
          }),
        ];
      }),
    );
  },
};

export const backupsCollide: Rule = {
  id: "pbs-backups-collide",
  title: "Backups collide on the backup server",
  run({ lab }) {
    // Backup groups are named by type and VMID only (vm/101), within a datastore namespace.
    // Several Proxmox VE servers writing to one namespace each get their own VM 101 into one group.
    const groups = new Map<string, Array<{ conn: ConnectionSnapshot; guest: GuestSnapshot; storage: string; owner: string | null }>>();
    for (const conn of lab.connections) {
      for (const guest of lab.guests(conn)) {
        for (const storage of pbsStoragesUsedBy(lab, conn, guest)) {
          const cfg = lab.storageConfig(conn, storage)!;
          const key = [serverKey(cfg), cfg.datastore, cfg.namespace ?? "", guest.type === "qemu" ? "vm" : "ct", guest.vmid].join("/");
          const writers = groups.get(key) ?? [];
          if (!writers.some((w) => w.conn.id === conn.id && w.guest.vmid === guest.vmid)) {
            writers.push({ conn, guest, storage, owner: typeof cfg.username === "string" ? cfg.username : null });
          }
          groups.set(key, writers);
        }
      }
    }
    return [...groups.values()]
      .filter((writers) => writers.length > 1)
      .flatMap((writers) => {
        const first = writers[0]!;
        const cfg = lab.storageConfig(first.conn, first.storage)!;
        const group = `${first.guest.type === "qemu" ? "vm" : "ct"}/${first.guest.vmid}`;
        const place = `datastore ${cfg.datastore}${cfg.namespace ? `, namespace ${cfg.namespace}` : " (root namespace)"} on ${cfg.server}`;
        const sameOwner = new Set(writers.map((w) => w.owner)).size === 1;
        return writers.map(({ conn, guest, storage }) => {
          const others = writers.filter((w) => w.conn.id !== conn.id || w.guest.vmid !== guest.vmid);
          return makeFinding(this, "high", guestTarget(conn, guest), {
            summary: `Backs up into ${group} in ${place}, the same backup group as ${others.map((o) => `${guestLabel(o.guest)} on ${o.conn.name}`).join(" and ")}.`,
            why: sameOwner
              ? "Their backups land in one group, so retention counts them together and can delete one guest's backups to keep the other's, and a restore of the \"latest\" backup may restore the wrong guest."
              : "Proxmox Backup Server lets only the group's owner add to it, so backups from the other server fail with \"backup owner check failed\".",
            details: [
              `${writers.map((w) => `${w.conn.name} (storage ${w.storage}, PBS user ${w.owner ?? "unknown"})`).join(" and ")} both write to ${place}.`,
              "Backup groups are named only by type and ID, so two servers with the same VMID share a group unless each uses its own namespace.",
            ],
            steps: [
              `Give each Proxmox VE server its own namespace: in the Proxmox Backup Server web UI, open Datastore → ${cfg.datastore} → Content → Add Namespace, and create one per server (e.g. ${writers.map((w) => w.conn.name).join(", ")}).`,
              `Then point each server's storage at its namespace (Datacenter → Storage → ${storage} → Namespace), or run the command below on ${conn.name}.`,
              "New backups go to the namespace. The old shared group stays where it is until it's pruned; check which guest each of its backups belongs to before restoring from it.",
            ],
            commands: [{ where: `On ${conn.name}, as root`, lines: [`pvesm set ${storage} --namespace ${conn.name}`] }],
          });
        });
      });
  },
};

export const verifyNotScheduled: Rule = {
  id: "pbs-verify-not-scheduled",
  title: "Backups aren't verified",
  run({ lab }) {
    return lab.backupServers.flatMap((server) =>
      server.datastores.flatMap((datastore) => {
        if (server.jobs.verify === null || !datastore.config) return [];
        const jobs = server.jobs.verify.filter((j) => j.store === datastore.name && j.disable !== true && j.disable !== 1);
        const verifyNew = datastore.config["verify-new"] === true || datastore.config["verify-new"] === 1;
        if (jobs.length > 0 || verifyNew) return [];
        const snaps = datastore.snapshots ?? [];
        const verified = snaps.filter((s) => (s.verification as Raw | undefined)?.state === "ok").length;
        return [
          makeFinding(this, "medium", datastoreTarget(server, datastore), {
            summary: `No verify job covers datastore ${datastore.name}, and new backups aren't verified when they arrive.`,
            why: "Verification is how Proxmox Backup Server notices damaged or missing data. Without it, a broken backup is only discovered when you try to restore it.",
            details: [`${verified} of its ${snaps.length} backups have been verified, by hand or by an earlier job.`],
            steps: [
              `In the Proxmox Backup Server web UI, open Datastore → ${datastore.name} → Verify Jobs → Add.`,
              "Schedule it daily, tick \"Skip verified\", and set \"Re-verify after\" to 30 days, so each backup is checked once and then monthly.",
            ],
          }),
        ];
      }),
    );
  },
};

export const gcNotRunning: Rule = {
  id: "pbs-gc-not-running",
  title: "Garbage collection isn't running",
  run({ lab, now }) {
    return lab.backupServers.flatMap((server) =>
      server.datastores.flatMap((datastore) => {
        if (!datastore.config) return [];
        const schedule = String(datastore.config["gc-schedule"] ?? datastore.gc?.schedule ?? "");
        const last = lastGc(datastore);
        const stale = last && now - last.time > GC_MAX_AGE_DAYS * 86_400;
        const failed = last && last.status !== "OK";
        if (schedule && last && !stale && !failed) return [];
        if (schedule && !last) return []; // a new datastore whose first run hasn't come yet
        const summary = !schedule
          ? `Datastore ${datastore.name} has no garbage collection schedule.`
          : failed
            ? `The last garbage collection on datastore ${datastore.name} (${formatDate(last.time)}) failed: ${last.status}.`
            : `Garbage collection on datastore ${datastore.name} last ran ${formatAge(now - last!.time)}.`;
        return [
          makeFinding(this, "medium", datastoreTarget(server, datastore), {
            summary,
            why: "Pruning only marks old backups as removable; garbage collection is what frees their space. Without it the datastore keeps growing until it's full, and then backups stop.",
            details: [
              schedule ? `Schedule: ${schedule}.` : "Proxmox Backup Server doesn't schedule garbage collection unless you set one.",
              ...(last ? [`Last run: ${formatDate(last.time)}${last.status === "OK" ? "" : `, ${last.status}`}.`] : ["No garbage collection run was found."]),
            ],
            steps: ["Set a daily schedule, at a time when backups aren't running.", ...(failed ? ["Read the failed run's task log on the backup server: it usually names a missing chunk or a full disk."] : [])],
            commands: [{ where: `On ${server.name}, as root`, lines: [`proxmox-backup-manager datastore update ${datastore.name} --gc-schedule daily`] }],
          }),
        ];
      }),
    );
  },
};

export function datastoreTarget(server: BackupServerSnapshot, datastore: DatastoreSnapshot): FindingTarget {
  return { kind: "storage", connectionId: server.id, connectionName: server.name, id: `datastore/${datastore.name}`, label: `datastore ${datastore.name}` };
}

/** The last finished garbage collection, from the datastore's GC job status. */
function lastGc(datastore: DatastoreSnapshot): { time: number; status: string } | undefined {
  const gc = datastore.gc;
  if (!gc) return undefined;
  const end = Number(gc["last-run-endtime"]);
  const started = typeof gc.upid === "string" ? pbsUpidStart(gc.upid) : null;
  const time = end > 0 ? end : started;
  return time ? { time, status: typeof gc["last-run-state"] === "string" ? gc["last-run-state"] : "OK" } : undefined;
}

/** pbs storages a guest backs up to: from enabled jobs that cover it, and from its backup history. */
function pbsStoragesUsedBy(lab: RuleLab, conn: ConnectionSnapshot, guest: GuestSnapshot): string[] {
  const isPbs = (id: unknown): id is string => typeof id === "string" && lab.storageConfig(conn, id)?.type === "pbs";
  const fromJobs = lab.jobsCovering(conn, guest).enabled.map((j) => j.storage).filter(isPbs);
  const fromHistory = lab.backupsFor(conn, guest).map((b) => b.storage).filter(isPbs);
  return [...new Set([...fromJobs, ...fromHistory])];
}

/** One backup server, however each Proxmox VE server names it: by pinned fingerprint, else address. */
function serverKey(cfg: Raw): string {
  const fingerprint = typeof cfg.fingerprint === "string" ? cfg.fingerprint.replace(/[:\s]/g, "").toLowerCase() : "";
  return fingerprint || `${String(cfg.server).toLowerCase()}:${cfg.port ?? 8007}`;
}

/** The pbs storage on this connection that holds a backup, for a re-run command. */
function pbsStorageFor(lab: RuleLab, conn: ConnectionSnapshot, backup: PbsBackup): string {
  const match = (conn.storage.config ?? []).find((s) => {
    const target = lab.pbsTarget(conn, String(s.storage));
    return target?.server.id === backup.server.id && target.datastore?.name === backup.datastore.name && target.ns === backup.ns;
  });
  return match ? String(match.storage) : "<pbs-storage>";
}

function where(b: PbsBackup): string {
  return `${b.server.name} (${b.datastore.name}${b.ns ? `/${b.ns}` : ""}, ${pbsBackupName(b)})`;
}

type RuleLab = Parameters<Rule["run"]>[0]["lab"];
