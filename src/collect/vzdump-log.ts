// Turns a vzdump task log into one record per guest it backed up. PVEAuditor
// can't list backup files (storage content comes back empty), but it can read
// task logs, which name the archive or PBS snapshot each run produced.

export interface ParsedBackup {
  vmid: number;
  guestType: "qemu" | "lxc";
  /**
   * Name at backup time. VMIDs get reused and guests move between servers, so
   * an old backup's VMID alone may point at a different guest today.
   */
  guestName?: string;
  node: string;
  /** Target storage from the job's --storage option, when the log shows it. */
  storage: string | null;
  /** Archive path for file storage, or the snapshot name on Proxmox Backup Server. */
  archive: string | null;
  target: "file" | "pbs" | null;
  /** As logged for file archives, e.g. "1.23GB". PBS logs don't state a single size. */
  archiveSize?: string;
  status: "ok" | "failed" | "unknown";
  error?: string;
  /** "Backup started at" as logged, in the node's local time. */
  startedAtLocal?: string;
  /** Duration from "Finished Backup of VM", e.g. "00:01:23". */
  duration?: string;
  taskUpid: string;
  /** Task start and end, Unix seconds. */
  taskStart: number;
  taskEnd: number | null;
}

export interface TaskContext {
  node: string;
  upid: string;
  starttime: number;
  endtime: number | null;
}

// Every pattern matches a whole line, exactly as vzdump writes it. The log also carries
// output from inside the guest (tar warnings name the guest's own files), so a pattern
// that matched anywhere in a line would let a guest plant its own "archive" name, which
// ends up in a restore command someone pastes as root.
const JOB_STORAGE = /^INFO: starting new backup job: vzdump .*?--storage[ =]'?([a-z][a-z0-9_.-]*)'?(?:\s|$)/i;
const JOB_GUESTS = /^INFO: starting new backup job: vzdump ((?:\d+ )*\d+)(?: |$)/;
const START = /^INFO: Starting Backup of VM (\d+) \((qemu|lxc)\)$/;
const STARTED_AT = /^INFO: Backup started at (\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)$/;
const GUEST_NAME = /^INFO: (?:VM|CT) Name: (\S{1,255})$/;
const ARCHIVE_SIZE = /^INFO: archive file size: (\d+(?:\.\d+)?[KMGTP]?i?B)$/;
const FILE_ARCHIVE = /^INFO: creating vzdump archive '([^']+)'$/;
const PBS_ARCHIVE = /^INFO: creating Proxmox Backup Server archive '([^']+)'$/;
const FINISHED = /^INFO: Finished Backup of VM (\d+) \((\d+:\d\d:\d\d)\)$/;
const FAILED = /^ERROR: Backup of VM (\d+) failed - (.*)$/;

/** Longer lines are cut before matching; vzdump's own lines are short. */
const MAX_LINE = 4096;
const MAX_ERROR = 500;
/** vzdump's own file names: vzdump-qemu-101-2026_10_10-02_30_24.vma.zst */
const FILE_NAME = /^vzdump-(qemu|lxc)-(\d+)-\d{4}_\d\d_\d\d-\d\d_\d\d_\d\d\.(?:vma|tar)(?:\.(?:zst|gz|lzo))?$/;
const FILE_PATH = /^\/[A-Za-z0-9_.+/-]+$/;
/** PBS snapshot names: vm/101/2026-10-10T02:30:24Z */
const PBS_NAME = /^(vm|ct)\/(\d+)\/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/;

/** Whether an archive name is vzdump's own, for this guest. */
export function validArchive(archive: string, target: "file" | "pbs", vmid: number, guestType: "qemu" | "lxc"): boolean {
  if (target === "pbs") {
    const m = PBS_NAME.exec(archive);
    return m !== null && m[1] === (guestType === "qemu" ? "vm" : "ct") && Number(m[2]) === vmid;
  }
  const m = FILE_PATH.test(archive) && !archive.split("/").includes("..") ? FILE_NAME.exec(archive.slice(archive.lastIndexOf("/") + 1)) : null;
  return m !== null && m[1] === guestType && Number(m[2]) === vmid;
}

export function parseVzdumpLog(rawLines: string[], task: TaskContext): ParsedBackup[] {
  const lines = rawLines.map((line) => line.slice(0, MAX_LINE).trimEnd());
  const storage = lines.map((line) => JOB_STORAGE.exec(line)?.[1]).find((s) => s !== undefined) ?? null;
  // A job naming its guests ("vzdump 100 101 --storage x") backs up only those.
  const listed = lines.map((line) => JOB_GUESTS.exec(line)?.[1]).find((s) => s !== undefined);
  const allowed = listed ? new Set(listed.split(" ").map(Number)) : undefined;
  const backups: ParsedBackup[] = [];
  let current: ParsedBackup | undefined;

  const open = (vmid: number, guestType: "qemu" | "lxc") => {
    current = {
      vmid,
      guestType,
      node: task.node,
      storage,
      archive: null,
      target: null,
      status: "unknown",
      taskUpid: task.upid,
      taskStart: task.starttime,
      taskEnd: task.endtime,
    };
    backups.push(current);
  };
  const byVmid = (vmid: number) => (current?.vmid === vmid ? current : backups.findLast((b) => b.vmid === vmid));

  for (const line of lines) {
    let m: RegExpExecArray | null;
    if ((m = START.exec(line))) {
      const vmid = Number(m[1]);
      // vzdump backs up one guest at a time: a "Starting" line while the current guest
      // hasn't finished came from that guest's own output, as did a guest the job didn't list.
      if ((current && current.status === "unknown") || (allowed && !allowed.has(vmid))) continue;
      open(vmid, m[2] as "qemu" | "lxc");
    } else if ((m = FAILED.exec(line))) {
      const vmid = Number(m[1]);
      if (allowed && !allowed.has(vmid)) continue;
      const entry = byVmid(vmid);
      const error = m[2]!.slice(0, MAX_ERROR);
      if (entry) {
        entry.status = "failed";
        entry.error = error;
      } else {
        // A guest can fail before its "Starting Backup" line (e.g. it no longer exists).
        backups.push({
          vmid,
          guestType: "qemu",
          node: task.node,
          storage,
          archive: null,
          target: null,
          status: "failed",
          error,
          taskUpid: task.upid,
          taskStart: task.starttime,
          taskEnd: task.endtime,
        });
      }
    } else if (!current) {
      continue;
    } else if (current.status !== "unknown") {
      // Between guests: nothing here describes a backup.
      continue;
    } else if ((m = STARTED_AT.exec(line))) {
      current.startedAtLocal ??= m[1];
    } else if ((m = GUEST_NAME.exec(line))) {
      current.guestName ??= m[1];
    } else if ((m = ARCHIVE_SIZE.exec(line))) {
      current.archiveSize ??= m[1];
    } else if ((m = FILE_ARCHIVE.exec(line) ?? PBS_ARCHIVE.exec(line))) {
      // The first archive line is vzdump's; anything that isn't its own name for this guest is dropped.
      const target = FILE_ARCHIVE.test(line) ? "file" : "pbs";
      if (current.archive === null && validArchive(m[1]!, target, current.vmid, current.guestType)) {
        current.archive = m[1]!;
        current.target = target;
      }
    } else if ((m = FINISHED.exec(line))) {
      const entry = byVmid(Number(m[1]));
      if (entry && entry.status !== "failed") {
        entry.status = "ok";
        entry.duration = m[2];
      }
    }
  }
  return backups;
}
