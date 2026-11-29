import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { openDatabase, type Database } from "../src/db/database.ts";
import { guestNotes, saveGuestNote } from "../src/db/notes.ts";
import { exportStatus } from "../src/db/recovery-export.ts";
import { allRecoverySheets, fileSlug, recoveryBundleMarkdown, SHEET_FILE, sheetFileNames, sheetGuests } from "../src/recovery/bundle.ts";
import { MARKER, readFully, RecoveryExporter, writeAtomic } from "../src/recovery/export.ts";
import { buildRecoverySheet, recoveryMarkdown } from "../src/recovery/sheet.ts";
import { Lab } from "../src/rules/lab.ts";
import { buildApp } from "../src/server/app.ts";
import type { RecoveryExportDto, RecoverySheetsDto } from "../src/server/dto.ts";
import { storeSnapshot, type ScanOutcome } from "../src/service.ts";
import type { Snapshot } from "../src/snapshot.ts";

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/lab-updates.scrubbed.json", import.meta.url), "utf8")) as Snapshot;
const GUESTS = FIXTURE.connections.reduce((n, c) => n + c.guests.filter((g) => !g.template).length, 0);
const later = (s: Snapshot, hours: number): Snapshot => ({ ...s, scannedAt: new Date(Date.parse(s.scannedAt) + hours * 3_600_000).toISOString() });

describe("every recovery sheet at once", () => {
  const lab = new Lab(FIXTURE);
  const entries = allRecoverySheets(lab, new Map());

  test("one sheet per guest, server by server, then by VMID", () => {
    expect(entries).toHaveLength(GUESTS);
    expect(entries.map((e) => `${e.conn.id}:${e.guest.vmid}`)).toEqual(FIXTURE.connections.flatMap((c) => c.guests.map((g) => `${c.id}:${g.vmid}`)));
    // The same sheet as the guest's own page.
    const first = entries[0]!;
    expect(first.sheet).toEqual(buildRecoverySheet(lab, first.conn, first.guest, undefined));
  });

  test("the Markdown file nests every sheet under one title, with a contents list", () => {
    const md = recoveryBundleMarkdown(lab, entries);
    expect(md.startsWith("# Recovery sheets\n\nFrom the scan on 2026-11-07 02:31 UTC: 14 guests on 3 servers.")).toBe(true);
    expect(md.match(/^# /gm)).toHaveLength(1);
    expect(md).toContain(`## Contents\n\n1. ${entries[0]!.sheet.title.replace(/"/g, '"')}`);
    for (const e of entries) expect(md).toContain(`---\n\n${recoveryMarkdown(e.sheet, 2)}`);
    expect(md).toContain('## Recovery sheet: VM 101 "guest-02" on server-a\n');
    expect(md).toContain("\n### Restore\n\n#### 1. ");
    // A sheet on its own is unchanged.
    expect(recoveryMarkdown(entries[0]!.sheet).split("\n")[0]).toMatch(/^# Recovery sheet: /);
  });

  test("templates are left out and said to be, and so is a server that wasn't reached", () => {
    const s = structuredClone(FIXTURE);
    s.connections[0]!.guests[0]!.template = true;
    Object.assign(s.connections[2]!, { status: "failed", failure: "unreachable", guests: [] });
    const l = new Lab(s);
    const md = recoveryBundleMarkdown(l, allRecoverySheets(l, new Map()));
    expect(md).toContain("9 guests on 2 servers. 1 template is left out.");
    expect(md).toContain("- ⚠ server-c wasn't reached in this scan, so its guests aren't in this file.");
    expect(md).not.toContain("on server-c\n");
  });

  test("names from the scan stay text, and Proxmox notes never appear", () => {
    const s = structuredClone(FIXTURE);
    s.connections[0]!.name = "evil](https://example.com) <img src=x>";
    s.connections[0]!.guests[1]!.name = "web`$(reboot)`";
    for (const c of s.connections) for (const g of c.guests) if (g.config) g.config.description = "root password: hunter2-NOTE-SECRET";
    const l = new Lab(s);
    const notes = new Map([["pve1:101", { purpose: "Runs [the](javascript:alert(1)) wiki", owner: "<b>me</b>", updatedAt: "" }]]);
    const md = recoveryBundleMarkdown(l, allRecoverySheets(l, notes));
    expect(md).not.toContain("NOTE-SECRET");
    // Only escaped brackets: nothing can become a link, an image or HTML.
    expect(md).not.toMatch(/(?<!\\)\]\(|(?<!\\)<(img|b)/);
    expect(md).toContain("evil\\](https://example.com) \\<img src=x\\>");
    expect(md).toContain("**Purpose:** Runs \\[the\\](javascript:alert(1)) wiki");
  });

  test("file names are safe, stable and unique, even when server names clash", () => {
    const s = structuredClone(FIXTURE);
    s.connections[1]!.name = "Server A";
    s.connections[2]!.name = "../../etc/passwd";
    s.connections[2]!.guests[0]!.name = "Ünïcode ☃ name";
    s.connections[2]!.guests[1]!.name = "";
    const l = new Lab(s);
    const names = [...sheetFileNames(s, sheetGuests(l)).values()];
    for (const name of names) expect(name).toMatch(SHEET_FILE);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toContain("server-a-pve1-101-guest-02.md");
    expect(names).toContain("server-a-pve2-100-guest-09.md");
    expect(names).toContain("etc-passwd-200-unicode-name.md");
    expect(names).toContain("etc-passwd-201.md");
    expect(fileSlug("..")).toBe("");
    expect(fileSlug(".hidden..name--")).toBe("hidden-name");
    // Naming every server, reached or not: a server going down doesn't rename another's files.
    const down = structuredClone(s);
    Object.assign(down.connections[1]!, { status: "failed", guests: [] });
    const reached = sheetGuests(new Lab(down));
    expect(sheetFileNames(down, reached).get(reached[0]!)).toBe("server-a-pve1-100-guest-01.md");
  });
});

describe("copying the sheets to a folder after each scan", () => {
  let db: Database;
  let root: string;
  let dir: string;
  const logs: string[] = [];
  const exporter = (folder = dir, options = {}) => new RecoveryExporter(db, folder, { log: (m) => logs.push(m), ...options });
  const scan = (s: Snapshot): ScanOutcome => storeSnapshot(db, s, "manual");
  const files = () => readdirSync(dir).filter((f) => f !== MARKER).sort();

  beforeEach(() => {
    db = openDatabase(":memory:");
    root = mkdtempSync(join(tmpdir(), "hera-export-"));
    dir = join(root, "share");
    mkdirSync(dir);
    writeFileSync(join(dir, MARKER), "");
    logs.length = 0;
  });
  afterEach(() => {
    chmodSync(dir, 0o755);
    rmSync(root, { recursive: true, force: true });
  });

  test("off by default, and off without HERA_RECOVERY_DIR", async () => {
    const e = exporter();
    await e.afterScan(scan(FIXTURE));
    expect(files()).toEqual([]);
    expect(e.view()).toMatchObject({ dir, enabled: false, last: null });
    const unset = exporter("");
    unset.setEnabled(true);
    expect(unset.enabled).toBe(false);
    expect(exporter("relative/dir").problem).toMatch(/must be an absolute path/);
  });

  test("writes one sheet per guest, exactly as its download, and leaves no temporary files", async () => {
    const e = exporter();
    e.setEnabled(true);
    saveGuestNote(db, "pve1", 101, "Home Assistant", "me");
    await e.afterScan(scan(FIXTURE));
    expect(files()).toHaveLength(GUESTS);
    expect(files().every((f) => SHEET_FILE.test(f))).toBe(true);
    const lab = new Lab(FIXTURE);
    const conn = lab.connections[0]!;
    const guest = conn.guests.find((g) => g.vmid === 101)!;
    const expected = recoveryMarkdown(buildRecoverySheet(lab, conn, guest, guestNotes(db).get("pve1:101")));
    expect(readFileSync(join(dir, "server-a-101-guest-02.md"), "utf8")).toBe(expected);
    expect(expected).toContain("**Purpose:** Home Assistant");
    expect(e.view().last).toMatchObject({ ok: true, written: GUESTS, kept: 0, removed: 0, error: null, dir });
    expect(e.view().running).toBe(false);
  });

  test("removes only the files it wrote for guests that are gone, and only while they're still sheets", async () => {
    const e = exporter();
    e.setEnabled(true);
    await e.afterScan(scan(FIXTURE));
    writeFileSync(join(dir, "my-notes.md"), "# Mine\n");
    writeFileSync(join(dir, "server-a-999-old.md"), "# Recovery sheet: not HERA's, same pattern\n");
    // The user replaced one HERA-PVE file with their own text.
    writeFileSync(join(dir, "server-a-102-guest-03.md"), "My own notes now.\n");

    const next = structuredClone(later(FIXTURE, 6));
    next.connections[0]!.guests = next.connections[0]!.guests.filter((g) => g.vmid !== 101 && g.vmid !== 102);
    await e.afterScan(scan(next));
    expect(existsSync(join(dir, "server-a-101-guest-02.md"))).toBe(false);
    expect(readFileSync(join(dir, "server-a-102-guest-03.md"), "utf8")).toBe("My own notes now.\n");
    expect(existsSync(join(dir, "my-notes.md"))).toBe(true);
    expect(existsSync(join(dir, "server-a-999-old.md"))).toBe(true);
    expect(e.view().last).toMatchObject({ ok: true, written: GUESTS - 2, removed: 1 });
    // No longer HERA-PVE's to answer for.
    expect(Object.keys(exportStatus(db)!.files)).not.toContain("server-a-102-guest-03.md");
  });

  test("a renamed guest's old file goes, its new one comes", async () => {
    const e = exporter();
    e.setEnabled(true);
    await e.afterScan(scan(FIXTURE));
    const next = structuredClone(later(FIXTURE, 6));
    next.connections[1]!.guests[0]!.name = "renamed";
    await e.afterScan(scan(next));
    expect(files()).toContain("server-b-100-renamed.md");
    expect(files()).not.toContain("server-b-100-guest-09.md");
    expect(files()).toHaveLength(GUESTS);
  });

  test("a server the scan couldn't reach keeps its sheets as they were", async () => {
    const e = exporter();
    e.setEnabled(true);
    await e.afterScan(scan(FIXTURE));
    const before = Object.fromEntries(files().filter((f) => f.startsWith("server-c-")).map((f) => [f, readFileSync(join(dir, f), "utf8")]));
    expect(Object.keys(before)).toHaveLength(4);

    const down = structuredClone(later(FIXTURE, 6));
    Object.assign(down.connections[2]!, { status: "failed", failure: "unreachable", guests: [], nodes: [] });
    await e.afterScan(scan(down));
    for (const [f, text] of Object.entries(before)) expect(readFileSync(join(dir, f), "utf8")).toBe(text);
    expect(e.view().last).toMatchObject({ ok: true, written: GUESTS - 4, kept: 4, removed: 0 });

    // A server removed from HERA-PVE altogether keeps them too, and they stay tracked.
    const gone = structuredClone(later(FIXTURE, 12));
    gone.connections = gone.connections.slice(0, 2);
    await e.afterScan(scan(gone));
    expect(files()).toHaveLength(GUESTS);
    expect(e.view().last).toMatchObject({ kept: 4 });
  });

  test("a guest on an offline node keeps last scan's sheet instead of an empty one", async () => {
    const e = exporter();
    e.setEnabled(true);
    await e.afterScan(scan(FIXTURE));
    const good = readFileSync(join(dir, "server-b-101-guest-10.md"), "utf8");
    const offline = structuredClone(later(FIXTURE, 6));
    const conn = offline.connections[1]!;
    conn.nodes[0]!.online = false;
    for (const g of conn.guests) g.config = null;
    conn.backups = [];
    expect(readFully(conn, conn.guests[1]!)).toBe(false);
    await e.afterScan(scan(offline));
    expect(readFileSync(join(dir, "server-b-101-guest-10.md"), "utf8")).toBe(good);
    expect(e.view().last).toMatchObject({ ok: true, kept: 3 });
  });

  test("a folder that isn't there is never created, and the error says what to do", async () => {
    const missing = join(root, "not-mounted");
    const e = exporter(missing);
    e.setEnabled(true);
    const outcome = scan(FIXTURE);
    await e.afterScan(outcome);
    expect(existsSync(missing)).toBe(false);
    expect(e.view().last).toMatchObject({ ok: false, written: 0, error: expect.stringMatching(/doesn't exist\. Mount the folder there/) });
    expect(e.view().running).toBe(false);
    expect(logs.join("\n")).toContain("doesn't exist");
    // The scan itself is untouched.
    expect(outcome.record.status).not.toBe("failed");
  });

  test("an empty folder with no marker file is never written to: it may be Docker's stand-in for an unmounted share", async () => {
    rmSync(join(dir, MARKER));
    const e = exporter();
    e.setEnabled(true);
    await e.afterScan(scan(FIXTURE));
    expect(readdirSync(dir)).toEqual([]);
    expect(e.view().last?.error).toMatch(/has no \.hera-pve-recovery file, so HERA-PVE won't write there/);
  });

  test("a server that's down doesn't rename another server's files", async () => {
    const twins = structuredClone(FIXTURE);
    twins.connections[0]!.name = "pve";
    twins.connections[1]!.name = "pve";
    const e = exporter();
    e.setEnabled(true);
    await e.afterScan(scan(twins));
    const before = files();
    expect(before).toContain("pve-pve1-101-guest-02.md");
    expect(before).toContain("pve-pve2-100-guest-09.md");
    // Down, an unnamed server's snapshot carries only its id as its name.
    const down = structuredClone(later(twins, 6));
    Object.assign(down.connections[1]!, { name: "pve2", status: "failed", failure: "unreachable", guests: [], nodes: [] });
    await e.afterScan(scan(down));
    expect(files()).toEqual(before);
    expect(e.view().last).toMatchObject({ ok: true, removed: 0, kept: 3 });
  });

  test("after a failed copy, a guest that isn't read keeps both its files, and the newer one survives", async () => {
    let failOn: string | undefined;
    const e = exporter(dir, {
      write: async (d: string, name: string, content: string) => {
        if (name === failOn) throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
        await writeAtomic(d, name, content);
      },
    });
    e.setEnabled(true);
    await e.afterScan(scan(FIXTURE));
    // Renamed, then the copy fails part-way: both names are tracked for VMID 100.
    const renamed = structuredClone(later(FIXTURE, 6));
    renamed.connections[0]!.guests[0]!.name = "renamed";
    failOn = "server-a-101-guest-02.md";
    await e.afterScan(scan(renamed));
    expect(e.view().last).toMatchObject({ ok: false, error: expect.stringMatching(/is full/) });
    expect(files()).toEqual(expect.arrayContaining(["server-a-100-guest-01.md", "server-a-100-renamed.md"]));
    // Next scan can't read it: nothing of it is removed.
    failOn = undefined;
    const unread = structuredClone(later(renamed, 6));
    unread.connections[0]!.guests[0]!.config = null;
    await e.afterScan(scan(unread));
    expect(files()).toEqual(expect.arrayContaining(["server-a-100-guest-01.md", "server-a-100-renamed.md"]));
    // Read again: the old name goes, the new one stays.
    await e.afterScan(scan(later(renamed, 18)));
    expect(files()).toContain("server-a-100-renamed.md");
    expect(files()).not.toContain("server-a-100-guest-01.md");
  });

  test("a backup server listing that failed part-way leaves the sheets as they were", async () => {
    const e = exporter();
    e.setEnabled(true);
    await e.afterScan(scan(FIXTURE));
    const good = readFileSync(join(dir, "server-a-100-guest-01.md"), "utf8");
    const partial = structuredClone(later(FIXTURE, 6));
    const pbs = partial.backupServers![0]!;
    pbs.errors.push({ path: `/admin/datastore/${pbs.datastores[0]!.name}/snapshots?ns=x`, status: 500, message: "timeout" });
    for (const d of pbs.datastores) d.snapshots = [];
    await e.afterScan(scan(partial));
    expect(readFileSync(join(dir, "server-a-100-guest-01.md"), "utf8")).toBe(good);
    expect(e.view().last).toMatchObject({ ok: true, written: 0, kept: GUESTS });
  });

  test("a hung share: callers stop waiting at the deadline, it stops showing as running, and what was asked for meanwhile runs after", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const e = exporter(dir, {
      deadlineMs: 50,
      write: async (d: string, name: string, content: string) => {
        await gate;
        await writeAtomic(d, name, content);
      },
    });
    e.setEnabled(true);
    await e.afterScan(scan(FIXTURE));
    expect(e.busy).toBe(true);
    expect(e.view()).toMatchObject({ running: false, last: { ok: false, error: expect.stringMatching(/has taken more than 0 s\. Check that the share is reachable/) } });
    // Asked again while stuck: returns at once, runs once the share answers.
    const next = structuredClone(later(FIXTURE, 6));
    next.connections[1]!.guests[0]!.name = "renamed";
    await e.afterScan(scan(next));
    expect(e.busy).toBe(true);
    release();
    await e.idle();
    expect(e.busy).toBe(false);
    expect(files()).toContain("server-b-100-renamed.md");
    expect(files()).toHaveLength(GUESTS);
    expect(e.view().last).toMatchObject({ ok: true });
  });

  test.skipIf(process.getuid?.() === 0)("a folder it can't write to is reported, with the user to give access to", async () => {
    chmodSync(dir, 0o500);
    const e = exporter();
    e.setEnabled(true);
    await e.afterScan(scan(FIXTURE));
    expect(e.view().last?.error).toMatch(new RegExp(`can't write to .*Give user ${process.getuid?.()}`));
  });

  test("a link planted under a sheet's name is replaced, never written through", async () => {
    const outside = join(root, "outside.txt");
    writeFileSync(outside, "untouched\n");
    symlinkSync(outside, join(dir, "server-a-100-guest-01.md"));
    const e = exporter();
    e.setEnabled(true);
    await e.afterScan(scan(FIXTURE));
    expect(readFileSync(outside, "utf8")).toBe("untouched\n");
    expect(lstatSync(join(dir, "server-a-100-guest-01.md")).isFile()).toBe(true);
  });

  test("tidies its own leftover temporary files, and nothing else", async () => {
    const old = join(dir, ".hera-pve-0123456789ab.tmp");
    const fresh = join(dir, ".hera-pve-ba9876543210.tmp");
    const other = join(dir, ".hera-pve-notes.tmp");
    for (const f of [old, fresh, other]) writeFileSync(f, "x");
    utimesSync(old, new Date(Date.now() - 3_600_000), new Date(Date.now() - 3_600_000));
    const e = exporter();
    e.setEnabled(true);
    await e.afterScan(scan(FIXTURE));
    expect([existsSync(old), existsSync(fresh), existsSync(other)]).toEqual([false, true, true]);
  });

  test("one copy at a time: asking again while one runs writes once more, from the newest scan", async () => {
    const e = exporter();
    e.setEnabled(true);
    scan(FIXTURE);
    const first = e.runNow();
    expect(e.view().running).toBe(true);
    const next = structuredClone(later(FIXTURE, 6));
    next.connections[1]!.guests[0]!.name = "renamed";
    const second = e.afterScan(scan(next));
    await Promise.all([first, second]);
    expect(e.view().running).toBe(false);
    expect(files()).toContain("server-b-100-renamed.md");
    expect(files()).toHaveLength(GUESTS);
  });
});

describe("the API", () => {
  const CODE = "AAAA-BBBB-CCCC";
  let db: Database;
  let dir: string;
  let app: ReturnType<typeof buildApp>;
  let cookie: string;
  let exporter: RecoveryExporter;

  beforeEach(async () => {
    db = openDatabase(":memory:");
    storeSnapshot(db, FIXTURE, "import");
    dir = mkdtempSync(join(tmpdir(), "hera-export-api-"));
    writeFileSync(join(dir, MARKER), "");
    exporter = new RecoveryExporter(db, dir, { log: () => undefined });
    app = buildApp({ db, connections: () => [], setupCode: CODE, dataDir: "/data", exporter });
    const res = await app.inject({ method: "POST", url: "/api/setup", payload: { code: CODE, username: "admin", password: "correct horse battery" }, headers: { "x-hera": "1" } });
    cookie = String(res.headers["set-cookie"]).split(";")[0]!;
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("needs a login, however the path is spelled", async () => {
    for (const url of ["/api/recovery", "/api/recovery.md", "/api/recovery-export", "/%61pi/recovery.md", "/api/%72ecovery"]) {
      expect((await app.inject(url)).statusCode, url).toBe(401);
    }
  });

  test("every sheet for the print view, and one Markdown download", async () => {
    const view = (await app.inject({ url: "/api/recovery", headers: { cookie } })).json<RecoverySheetsDto>();
    expect(view).toMatchObject({ scannedAt: FIXTURE.scannedAt, unreached: [], templates: 0 });
    expect(view.sheets).toHaveLength(GUESTS);
    const md = await app.inject({ url: "/api/recovery.md", headers: { cookie } });
    expect(md.statusCode).toBe(200);
    expect(md.headers["content-type"]).toBe("text/markdown; charset=utf-8");
    expect(md.headers["content-disposition"]).toBe('attachment; filename="hera-pve-recovery-sheets-2026-11-07.md"');
    expect(md.body.startsWith("# Recovery sheets\n")).toBe(true);
  });

  test("turning the copy on needs X-Hera, and writes straight away", async () => {
    const put = (headers: Record<string, string>) => app.inject({ method: "PUT", url: "/api/recovery-export", payload: { enabled: true }, headers: { cookie, ...headers } });
    expect((await put({})).statusCode).toBe(403);
    expect(readdirSync(dir)).toEqual([MARKER]);
    const res = await put({ "x-hera": "1" });
    expect(res.statusCode).toBe(200);
    expect(res.json<RecoveryExportDto>()).toMatchObject({ dir, enabled: true, running: false, last: { ok: true, written: GUESTS } });
    expect(res.json<RecoveryExportDto>().last).not.toHaveProperty("files");
    expect(readdirSync(dir)).toHaveLength(GUESTS + 1);

    const run = await app.inject({ method: "POST", url: "/api/recovery-export/run", headers: { cookie, "x-hera": "1" } });
    expect(run.json<RecoveryExportDto>().last).toMatchObject({ ok: true, written: GUESTS });
    const off = await app.inject({ method: "PUT", url: "/api/recovery-export", payload: { enabled: false }, headers: { cookie, "x-hera": "1" } });
    expect(off.json<RecoveryExportDto>().enabled).toBe(false);
    expect((await app.inject({ method: "POST", url: "/api/recovery-export/run", headers: { cookie, "x-hera": "1" } })).statusCode).toBe(409);
  });

  test("without HERA_RECOVERY_DIR it can't be turned on", async () => {
    const bare = buildApp({ db, connections: () => [], dataDir: "/data", exporter: new RecoveryExporter(db, undefined) });
    const res = await bare.inject({ method: "PUT", url: "/api/recovery-export", payload: { enabled: true }, headers: { cookie, "x-hera": "1" } });
    expect(res.statusCode).toBe(409);
    expect((await bare.inject({ url: "/api/recovery-export", headers: { cookie } })).json<RecoveryExportDto>()).toMatchObject({ dir: null, enabled: false });
  });
});
