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

const JOB_STORAGE = /starting new backup job: vzdump .*?--storage[ =]'?([^\s']+)/;
const START = /Starting Backup of VM (\d+) \((qemu|lxc)\)/;
const STARTED_AT = /Backup started at (.+?)\s*$/;
const GUEST_NAME = /(?:VM|CT) Name: (.+?)\s*$/;
const ARCHIVE_SIZE = /archive file size: (\S+)/;
const FILE_ARCHIVE = /creating vzdump archive '([^']+)'/;
const PBS_ARCHIVE = /creating Proxmox Backup Server archive '([^']+)'/;
const FINISHED = /Finished Backup of VM (\d+) \(([^)]+)\)/;
const FAILED = /Backup of VM (\d+) failed - (.*?)\s*$/;

export function parseVzdumpLog(lines: string[], task: TaskContext): ParsedBackup[] {
  const storage = lines.map((line) => JOB_STORAGE.exec(line)?.[1]).find((s) => s !== undefined) ?? null;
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
      open(Number(m[1]), m[2] as "qemu" | "lxc");
    } else if ((m = FAILED.exec(line))) {
      const vmid = Number(m[1]);
      const entry = byVmid(vmid);
      if (entry) {
        entry.status = "failed";
        entry.error = m[2];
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
          error: m[2],
          taskUpid: task.upid,
          taskStart: task.starttime,
          taskEnd: task.endtime,
        });
      }
    } else if (!current) {
      continue;
    } else if ((m = STARTED_AT.exec(line))) {
      current.startedAtLocal = m[1];
    } else if ((m = GUEST_NAME.exec(line))) {
      current.guestName = m[1];
    } else if ((m = ARCHIVE_SIZE.exec(line))) {
      current.archiveSize = m[1];
    } else if ((m = FILE_ARCHIVE.exec(line))) {
      current.archive = m[1] ?? null;
      current.target = "file";
    } else if ((m = PBS_ARCHIVE.exec(line))) {
      current.archive = m[1] ?? null;
      current.target = "pbs";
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
