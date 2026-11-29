import { randomBytes } from "node:crypto";
import { lstat, open, readdir, rename, stat, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import type { Database } from "../db/database.ts";
import { guestNotes } from "../db/notes.ts";
import { exportEnabled, exportStatus, saveExportStatus, setExportEnabled, type ExportedFile, type ExportStatus } from "../db/recovery-export.ts";
import { listScans, loadSnapshot, type ScanRecord } from "../db/scans.ts";
import { Lab } from "../rules/lab.ts";
import type { ConnectionSnapshot, GuestSnapshot, Snapshot } from "../snapshot.ts";
import { SHEET_FILE, serverBases, sheetFileNames, sheetFor, sheetGuests } from "./bundle.ts";
import { recoveryMarkdown } from "./sheet.ts";

// After each scan, a copy of every recovery sheet goes to a folder the user mounted
// (a NAS share, say), so the sheets outlive the machine HERA-PVE runs on.
//
// - The folder comes from HERA_RECOVERY_DIR, never from the browser, and is never created
//   here. It must hold a MARKER file the user made once on the share: Docker creates a missing
//   bind-mount folder on the local disk, and an empty folder there is never written to.
// - Each file is written to a temporary name in the same folder, synced, then renamed, so a
//   reader never sees half a sheet. File names are checked against SHEET_FILE: no paths.
// - Only files HERA-PVE recorded writing, that still read as recovery sheets, are removed.
// - A server the scan didn't reach keeps its sheets as they were. So does a guest that wasn't
//   read fully: a sheet with no disks or backups would be worse than last scan's.
// - It runs beside the scan, never inside it: it can't fail or delay a scan, and only one
//   copy runs at a time, writing one file at a time.

export const MARKER = ".hera-pve-recovery";

export interface ExporterOptions {
  log?: (message: string) => void;
  now?: () => Date;
  /** A copy still going after this is reported as stuck (a hung share), and callers stop waiting for it. */
  deadlineMs?: number;
  /** Writes one file; replaced in tests to stand in for a slow share. */
  write?: (dir: string, name: string, content: string) => Promise<void>;
}

export interface ExportView {
  /** The folder, when HERA_RECOVERY_DIR is set and usable. */
  dir: string | null;
  /** Why HERA_RECOVERY_DIR can't be used. */
  problem: string | null;
  enabled: boolean;
  /** A copy is being written (and hasn't passed its deadline). */
  running: boolean;
  last: Omit<ExportStatus, "files" | "servers"> | null;
}

type Source = { record: ScanRecord; snapshot: Snapshot };

const TEMP_FILE = /^\.hera-pve-[0-9a-f]{12}\.tmp$/;
const TEMP_MAX_AGE_MS = 10 * 60_000;
const SHEET_START = "# Recovery sheet: ";

export class RecoveryExporter {
  readonly dir: string | null;
  readonly problem: string | null;
  readonly #db: Database;
  readonly #log: (message: string) => void;
  readonly #now: () => Date;
  readonly #deadlineMs: number;
  readonly #write: NonNullable<ExporterOptions["write"]>;
  /** The copy being written, even past its deadline: a second one never starts beside it. */
  #inflight: Promise<void> | undefined;
  /** The copy in flight passed its deadline. */
  #late = false;
  /** Another copy was asked for meanwhile; it runs from the newest scan once this one is done. */
  #followUp: { promise: Promise<void>; resolve: () => void } | undefined;

  constructor(db: Database, dir: string | undefined, options: ExporterOptions = {}) {
    this.#db = db;
    this.#log = options.log ?? ((message) => console.log(message));
    this.#now = options.now ?? (() => new Date());
    this.#deadlineMs = options.deadlineMs ?? 60_000;
    this.#write = options.write ?? writeAtomic;
    const value = dir?.trim();
    if (!value) {
      this.dir = null;
      this.problem = null;
    } else if (!isAbsolute(value)) {
      this.dir = null;
      this.problem = `HERA_RECOVERY_DIR must be an absolute path, such as /recovery. It's set to "${value.slice(0, 200)}".`;
    } else {
      this.dir = resolve(value);
      this.problem = null;
    }
  }

  /** A copy is still being written, possibly stuck past its deadline on a hung share. */
  get busy(): boolean {
    return this.#inflight !== undefined;
  }

  get enabled(): boolean {
    return this.dir !== null && exportEnabled(this.#db);
  }

  setEnabled(enabled: boolean): void {
    setExportEnabled(this.#db, enabled);
  }

  view(): ExportView {
    const status = exportStatus(this.#db);
    const last = status ? (({ files: _files, servers: _servers, ...rest }) => rest)(status) : null;
    return { dir: this.dir, problem: this.problem, enabled: this.enabled, running: this.#inflight !== undefined && !this.#late, last };
  }

  /**
   * Call after a scan is saved, without awaiting it. It yields before doing anything and never
   * throws. The promise resolves when the copy is done or has passed its deadline.
   */
  afterScan(outcome: Source): Promise<void> {
    return (async () => {
      await nextTurn();
      if (this.enabled) await this.#request(outcome);
    })().catch((err: unknown) => this.#log(`Recovery sheet copy failed: ${messageOf(err)}`));
  }

  /** A copy from the newest scan now: Settings' "Write now", or turning the copy on. */
  runNow(): Promise<void> {
    return this.enabled ? this.#request() : Promise.resolve();
  }

  /** Waits for copies in progress, or at most `maxMs` in all, for a clean shutdown. */
  async idle(maxMs = Infinity): Promise<void> {
    const until = Date.now() + maxMs;
    while (this.#inflight) {
      const left = until - Date.now();
      if (left <= 0) return;
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([this.#inflight, ...(Number.isFinite(left) ? [new Promise((r) => (timer = setTimeout(r, left)))] : [])]);
      clearTimeout(timer);
    }
  }

  #request(source?: Source): Promise<void> {
    if (!this.#inflight) return this.#start(source);
    if (!this.#followUp) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => (resolve = r));
      this.#followUp = { promise, resolve };
    }
    // Behind a stuck copy, nobody waits: the follow-up runs whenever the share answers.
    return this.#late ? Promise.resolve() : this.#followUp.promise;
  }

  /** One copy, with its deadline. Resolves when it's done or late, whichever comes first. */
  #start(source?: Source): Promise<void> {
    this.#late = false;
    const work = (async () => {
      await nextTurn();
      await this.#copy(source);
    })().catch((err: unknown) => this.#log(`Recovery sheet copy failed: ${messageOf(err)}`));
    this.#inflight = work;

    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((r) => {
      timer = setTimeout(() => {
        this.#late = true;
        const error = `Writing to ${this.dir} has taken more than ${Math.round(this.#deadlineMs / 1000)} s. Check that the share is reachable; the copy carries on when it answers.`;
        this.#record({ ok: false, error });
        this.#log(`Recovery sheet copy: ${error}`);
        r();
      }, this.#deadlineMs);
    });
    void work.finally(() => {
      clearTimeout(timer);
      this.#inflight = undefined;
      this.#late = false;
      const follow = this.#followUp;
      this.#followUp = undefined;
      if (follow) void (this.enabled ? this.#start() : Promise.resolve()).then(follow.resolve);
    });
    return Promise.race([work, late]);
  }

  /** The newest scan's sheets into the folder. Never throws: problems are recorded for Settings. */
  async #copy(source?: Source): Promise<void> {
    const dir = this.dir!;
    const counts = { written: 0, kept: 0, removed: 0 };
    const problems: string[] = [];
    let base: Partial<ExportStatus> = {};
    let before: Record<string, ExportedFile> = {};
    const files: Record<string, ExportedFile> = {};
    let servers: Record<string, string> = {};

    try {
      const record = source?.record ?? listScans(this.#db, 1)[0];
      if (!record) return;
      const snapshot = source?.snapshot ?? loadSnapshot(this.#db, record.id);
      const previous = exportStatus(this.#db);
      before = previous?.dir === dir ? previous.files : {};
      servers = previous?.dir === dir ? (previous.servers ?? {}) : {};
      base = { scanId: record.id, scanStartedAt: record.startedAt, dir };

      await checkFolder(dir);
      await sweepTemp(dir, this.#now());

      const lab = new Lab(snapshot);
      const notes = guestNotes(this.#db);
      const guests = sheetGuests(lab);
      const names = sheetFileNames(snapshot, guests, servers);
      const backupsComplete = backupServersListed(snapshot);
      const tracked = (g: { conn: ConnectionSnapshot; guest: GuestSnapshot }) =>
        Object.entries(before).filter(([, f]) => f.connectionId === g.conn.id && f.vmid === g.guest.vmid);

      for (const g of guests) {
        const earlier = tracked(g);
        // Not read fully: keep whatever was written for it before, all of it.
        if (earlier.length && !(readFully(g.conn, g.guest) && backupsComplete)) {
          for (const [name, file] of earlier) files[name] = file;
          counts.kept++;
          continue;
        }
        let markdown: string;
        try {
          markdown = recoveryMarkdown(sheetFor(lab, g, notes).sheet);
        } catch (err) {
          // One guest's sheet failing to build doesn't stop the others; its old file stays.
          problems.push(`Couldn't build the sheet for ${g.guest.type === "qemu" ? "VM" : "CT"} ${g.guest.vmid} on ${g.conn.name}: ${messageOf(err)}`);
          for (const [name, file] of earlier) files[name] = file;
          continue;
        }
        const name = names.get(g)!;
        await this.#write(dir, name, markdown);
        files[name] = { connectionId: g.conn.id, vmid: g.guest.vmid };
        counts.written++;
      }

      // Files from the last copy that weren't written or kept this time.
      const reached = new Set(lab.connections.map((c) => c.id));
      for (const [name, file] of Object.entries(before)) {
        if (files[name]) continue;
        if (!reached.has(file.connectionId)) {
          // Its server wasn't reached, or isn't in HERA-PVE any more: keep the sheet. That's what it's for.
          files[name] = file;
          counts.kept++;
          continue;
        }
        // The guest is gone, renamed, or a template now. Remove the file only if it's still a sheet.
        if (await isSheetFile(dir, name)) {
          await unlink(join(dir, name)).catch((err: NodeJS.ErrnoException) => {
            if (err.code !== "ENOENT") throw err;
          });
          counts.removed++;
        }
      }
      servers = Object.fromEntries(serverBases(snapshot, servers));
      const error = problems.length ? problems.join(" ") : null;
      this.#record({ ...base, ok: error === null, error, ...counts, files, servers });
      if (error) this.#log(`Recovery sheet copy: ${error}`);
    } catch (err) {
      const error = describeError(err, dir);
      // Whatever was written stays HERA-PVE's to tidy later; nothing more is removed after a failure.
      this.#record({ ...base, ok: false, error, ...counts, files: { ...before, ...files }, servers });
      this.#log(`Recovery sheet copy: ${error}`);
    }
  }

  #record(status: Partial<ExportStatus> & { ok: boolean; error: string | null }): void {
    try {
      const previous = exportStatus(this.#db);
      const same = previous?.dir === this.dir;
      saveExportStatus(this.#db, {
        scanId: previous?.scanId ?? 0,
        scanStartedAt: previous?.scanStartedAt ?? "",
        written: 0,
        kept: 0,
        removed: 0,
        files: same ? previous.files : {},
        servers: same ? previous.servers : {},
        ...status,
        dir: this.dir ?? "",
        at: this.#now().toISOString(),
      });
    } catch (err) {
      this.#log(`Recovery sheet copy: couldn't record its status (${messageOf(err)}).`);
    }
  }
}

/**
 * Whether this scan read everything a guest's sheet is built from: its server, its node,
 * its config and its node's backup tasks. If not, last scan's sheet is the better one.
 */
export function readFully(conn: ConnectionSnapshot, guest: GuestSnapshot): boolean {
  const node = conn.nodes.find((n) => n.name === guest.node);
  const tasks = `/nodes/${encodeURIComponent(guest.node)}/tasks`;
  return conn.status === "ok" && node?.online === true && guest.config !== null && !conn.errors.some((e) => e.path.startsWith(tasks));
}

/**
 * Whether every backup server that was reached listed all its backups. A listing that failed
 * part-way would make sheets skip backups as "no longer on the backup server".
 */
export function backupServersListed(snapshot: Snapshot): boolean {
  return (snapshot.backupServers ?? [])
    .filter((b) => b.status === "ok")
    .every((b) => !b.errors.some((e) => /^\/admin\/datastore\/[^/]+\/(snapshots|namespace)\b/.test(e.path)));
}

class FolderProblem extends Error {}

/** The folder must exist, be a folder, and hold the marker the user made on the share. */
async function checkFolder(dir: string): Promise<void> {
  const info = await stat(dir).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") {
      throw new FolderProblem(`${dir} doesn't exist. Mount the folder there (see the README). HERA-PVE never creates it.`);
    }
    throw err;
  });
  if (!info.isDirectory()) throw new FolderProblem(`${dir} isn't a folder.`);
  const marker = await lstat(join(dir, MARKER)).catch(() => undefined);
  if (!marker?.isFile()) {
    throw new FolderProblem(
      `${dir} has no ${MARKER} file, so HERA-PVE won't write there. If the share isn't mounted, this may be an empty folder Docker made on this machine's disk. Once the share is mounted, create that file in the folder on the share (see the README).`,
    );
  }
}

function inside(dir: string, name: string): string {
  const path = join(dir, name);
  if (!SHEET_FILE.test(name) || dirname(path) !== dir) throw new Error(`refused to write "${name.slice(0, 100)}" outside ${dir}`);
  return path;
}

/** Written under a temporary name that can't already exist (so never through a link), synced, then renamed into place. */
export async function writeAtomic(dir: string, name: string, content: string): Promise<void> {
  const target = inside(dir, name);
  const temp = join(dir, `.hera-pve-${randomBytes(6).toString("hex")}.tmp`);
  const handle = await open(temp, "wx", 0o644);
  try {
    try {
      await handle.writeFile(content, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp, target);
  } catch (err) {
    await unlink(temp).catch(() => undefined);
    throw err;
  }
}

/** A plain file (not a link) that still starts the way every sheet does. */
async function isSheetFile(dir: string, name: string): Promise<boolean> {
  if (!SHEET_FILE.test(name)) return false;
  const path = join(dir, name);
  try {
    if (!(await lstat(path)).isFile()) return false;
    const handle = await open(path, "r");
    try {
      const buffer = Buffer.alloc(SHEET_START.length);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return buffer.subarray(0, bytesRead).toString("utf8") === SHEET_START;
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
}

/** Temporary files a crash left behind. Only HERA-PVE's own names, and only old ones, in case another copy is mid-write. */
async function sweepTemp(dir: string, now: Date): Promise<void> {
  for (const name of await readdir(dir)) {
    if (!TEMP_FILE.test(name)) continue;
    const path = join(dir, name);
    const info = await lstat(path).catch(() => undefined);
    if (info?.isFile() && now.getTime() - info.mtimeMs > TEMP_MAX_AGE_MS) await unlink(path).catch(() => undefined);
  }
}

function describeError(err: unknown, dir: string): string {
  if (err instanceof FolderProblem) return err.message;
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const uid = process.getuid?.();
  switch (code) {
    case "EACCES":
    case "EPERM":
      return `HERA-PVE can't write to ${dir}.${uid !== undefined ? ` Give user ${uid}${uid === 1000 ? " (the node user in the Docker image)" : ""} write access to it.` : ""}`;
    case "EROFS":
      return `${dir} is read-only. In Docker, mount a writable folder there (see the README).`;
    case "ENOSPC":
    case "EDQUOT":
      return `${dir} is full.`;
    default:
      return `Couldn't write to ${dir}: ${messageOf(err)}`;
  }
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
