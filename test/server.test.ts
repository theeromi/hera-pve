import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, test } from "vitest";
import type { ConnectionConfig } from "../src/config.ts";
import { openDatabase, type Database } from "../src/db/database.ts";
import { buildApp } from "../src/server/app.ts";
import { MIN_PASSWORD_LENGTH, resetLogin } from "../src/server/auth.ts";
import { PRODUCT_VERSION } from "../src/product.ts";
import type { GuestDetailDto, OverviewDto, SessionDto } from "../src/server/dto.ts";
import { storeSnapshot } from "../src/service.ts";
import type { Snapshot } from "../src/snapshot.ts";

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/lab.scrubbed.json", import.meta.url), "utf8")) as Snapshot;
const CODE = "AAAA-BBBB-CCCC";
const PASSWORD = "correct horse battery";
const connections: ConnectionConfig[] = FIXTURE.connections.map((c) => ({
  id: c.id,
  host: c.host,
  port: 8006,
  tokenId: "hera-audit@pve!scan",
  tokenSecret: "00000000-0000-4000-8000-000000000000",
  tls: { mode: "system" },
}));

let db: Database;
let app: ReturnType<typeof buildApp>;

beforeEach(() => {
  db = openDatabase(":memory:");
  storeSnapshot(db, FIXTURE, "import");
  app = buildApp({ db, connections: () => connections.map((config) => ({ config })), setupCode: CODE, dataDir: "/data" });
});

const post = (url: string, payload: unknown, cookie?: string) =>
  app.inject({ method: "POST", url, payload: payload as object, headers: { "x-hera": "1", ...(cookie ? { cookie } : {}) } });

async function setup(): Promise<string> {
  const res = await post("/api/setup", { code: CODE, username: "admin", password: PASSWORD });
  expect(res.statusCode).toBe(200);
  return String(res.headers["set-cookie"]).split(";")[0]!;
}

describe("first run and login", () => {
  test("everything but the session check needs a login", async () => {
    expect((await app.inject("/api/overview")).statusCode).toBe(401);
    expect((await app.inject("/api/session")).json()).toEqual({ user: null, needsSetup: true, version: null });
  });

  test("the version is shown only once signed in", async () => {
    const cookie = await setup();
    expect((await app.inject("/api/session")).json<SessionDto>().version).toBeNull();
    expect((await app.inject({ url: "/api/session", headers: { cookie } })).json<SessionDto>().version).toBe(PRODUCT_VERSION);
    const login = await post("/api/login", { username: "admin", password: PASSWORD });
    expect(login.json<SessionDto>().version).toBe(PRODUCT_VERSION);
  });

  test("the login check can't be skipped by spelling the path differently", async () => {
    await setup();
    // The router decodes and normalises these to /api/...; the guard must go by the matched route.
    for (const url of ["/%61pi/overview", "/%61pi/connections", "/api/%6Fverview", "/%61%70%69/guests"]) {
      expect((await app.inject(url)).statusCode, url).toBe(401);
    }
    const encoded = await app.inject({ method: "PUT", url: "/%61pi/acks", payload: { key: "x", kind: "mute" } });
    expect(encoded.statusCode).toBe(403); // no X-Hera
    const absolute = await app.inject({ url: "http://other.example/api/overview", headers: { host: "192.0.2.10:8080" } });
    expect(absolute.statusCode).toBe(401);
  });

  test("changes need the X-Hera header, which cross-site forms can't send", async () => {
    const res = await app.inject({ method: "POST", url: "/api/login", payload: { username: "admin", password: PASSWORD } });
    expect(res.statusCode).toBe(403);
  });

  test("the admin account needs the setup code and a long enough password", async () => {
    expect((await post("/api/setup", { code: "WRONG-CODE-0000", username: "admin", password: PASSWORD })).statusCode).toBe(403);
    expect((await post("/api/setup", { code: CODE, username: "admin", password: "short" })).statusCode).toBe(400);
    const cookie = await setup();
    expect(cookie).toMatch(/^hera_session=[\w-]{43}$/);
    expect((await post("/api/setup", { code: CODE, username: "second", password: PASSWORD })).statusCode).toBe(409);
  });

  test("session cookies are HttpOnly and SameSite=Strict", async () => {
    const res = await post("/api/setup", { code: CODE, username: "admin", password: PASSWORD });
    expect(String(res.headers["set-cookie"])).toMatch(/HttpOnly; SameSite=Strict; Path=\/; Max-Age=604800$/);
  });

  test("logins are rate-limited after 10 failures", async () => {
    await setup();
    for (let i = 0; i < 10; i++) expect((await post("/api/login", { username: "admin", password: "nope" })).statusCode).toBe(401);
    const blocked = await post("/api/login", { username: "admin", password: PASSWORD });
    expect(blocked.statusCode).toBe(429);
    expect(blocked.headers["retry-after"]).toBeDefined();
  });

  test("changing the password ends other sessions", async () => {
    const first = await setup();
    const second = String((await post("/api/login", { username: "admin", password: PASSWORD })).headers["set-cookie"]).split(";")[0]!;
    expect((await post("/api/account/password", { current: "wrong", next: "another long password" }, first)).statusCode).toBe(403);
    const changed = await post("/api/account/password", { current: PASSWORD, next: "another long password" }, first);
    expect(changed.statusCode).toBe(200);
    expect((await app.inject({ url: "/api/overview", headers: { cookie: second } })).statusCode).toBe(401);
    expect((await post("/api/login", { username: "admin", password: "another long password" })).statusCode).toBe(200);
  });

  test("a forgotten login is reset from the command line: new password, every session ended", async () => {
    expect(await resetLogin(db)).toBeUndefined(); // no account yet: first-run setup still applies
    const cookie = await setup();
    const reset = await resetLogin(db);
    expect(reset?.username).toBe("admin");
    expect(reset!.password).toMatch(/^[a-z2-9]{5}(-[a-z2-9]{5}){3}$/);
    expect(reset!.password.length).toBeGreaterThanOrEqual(MIN_PASSWORD_LENGTH);
    expect((await app.inject({ url: "/api/overview", headers: { cookie } })).statusCode).toBe(401);
    expect((await post("/api/login", { username: "admin", password: PASSWORD })).statusCode).toBe(401);
    expect((await post("/api/login", { username: "admin", password: reset!.password })).statusCode).toBe(200);
  });

  test("logging out ends the session", async () => {
    const cookie = await setup();
    await post("/api/logout", {}, cookie);
    expect((await app.inject({ url: "/api/overview", headers: { cookie } })).statusCode).toBe(401);
  });
});

describe("the lab API", () => {
  let cookie: string;
  beforeEach(async () => {
    cookie = await setup();
  });
  const get = (url: string) => app.inject({ url, headers: { cookie } });
  const put = (url: string, payload: unknown) => app.inject({ method: "PUT", url, payload: payload as object, headers: { cookie, "x-hera": "1" } });

  test("overview counts the lab", async () => {
    const o = (await get("/api/overview")).json() as OverviewDto;
    expect(o.counts).toEqual({ servers: 3, backupServers: 0, nodes: 3, vms: 10, containers: 3, templates: 0 });
    expect(o.backupServers).toEqual([]);
    expect(o.findings).toEqual({ critical: 1, high: 12, medium: 6, low: 14 });
    expect(o.servers.map((s) => [s.name, s.guests, s.backedUpRecently])).toEqual([
      ["server-a", 6, 4],
      ["server-b", 3, 3],
      ["server-c", 4, 0],
    ]);
    expect(o.topFindings[0]?.ruleId).toBe("no-recent-backup");
  });

  test("overview lists backup servers and their datastores", async () => {
    const withPbs = JSON.parse(readFileSync(new URL("./fixtures/lab-pbs.scrubbed.json", import.meta.url), "utf8")) as Snapshot;
    storeSnapshot(db, withPbs, "import");
    const o = (await get("/api/overview")).json() as OverviewDto;
    expect(o.counts.backupServers).toBe(1);
    const [pbs] = o.backupServers;
    expect(pbs).toMatchObject({ status: "ok", version: "4.2.8", findings: { critical: 0, high: 0, medium: 0, low: 0 } });
    expect(pbs!.datastores.map((d) => [d.name, d.backups, d.verified, d.failed, d.copyOf])).toEqual([
      ["datastore-1", 112, 66, 0, null],
      ["datastore-3", 112, 69, 0, "datastore-1"],
    ]);
    expect(pbs!.datastores.every((d) => d.totalBytes! > d.usedBytes! && d.usedBytes! > 0)).toBe(true);
  });

  test("security headers are set", async () => {
    const res = await get("/api/overview");
    expect(res.headers["content-security-policy"]).toContain("default-src 'self'");
    expect(res.headers["x-frame-options"]).toBe("DENY");
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  test("guests list and detail, with the recovery sheet", async () => {
    expect((await get("/api/guests")).json().guests).toHaveLength(13);
    const g = (await get("/api/guests/pve1/101")).json() as GuestDetailDto;
    expect(g.row).toMatchObject({ name: "guest-02", connectionName: "server-a", lastBackup: { storage: "store-3" } });
    expect(g.recovery.steps.map((s) => s.title)).toContain("Restore over the original ID");
    expect((await get("/api/guests/pve1/999")).statusCode).toBe(404);
  });

  test("a purpose written in HERA-PVE resolves the undocumented finding", async () => {
    const undocumented = async () => (await get("/api/findings")).json().findings.filter((f: { ruleId: string }) => f.ruleId === "undocumented-guest").length;
    expect(await undocumented()).toBe(9);
    expect((await put("/api/guests/pve2/100/notes", { purpose: "Public website", owner: "me" })).statusCode).toBe(200);
    expect(await undocumented()).toBe(8);
    expect(((await get("/api/guests/pve2/100")).json() as GuestDetailDto).purpose).toBe("Public website");
  });

  test("muting a finding removes it from the counts until unmuted", async () => {
    const key = (await get("/api/findings")).json().findings[0].key as string;
    expect((await put("/api/acks", { key, kind: "mute", days: 30, note: "practice lab" })).statusCode).toBe(200);
    let o = (await get("/api/overview")).json() as OverviewDto;
    expect([o.findings.critical, o.muted]).toEqual([0, 1]);
    await app.inject({ method: "DELETE", url: `/api/acks?key=${encodeURIComponent(key)}`, headers: { cookie, "x-hera": "1" } });
    o = (await get("/api/overview")).json() as OverviewDto;
    expect([o.findings.critical, o.muted]).toEqual([1, 0]);
  });

  test("new thresholds re-evaluate the latest scan; invalid ones are refused", async () => {
    const settings = (await get("/api/settings")).json().settings;
    const res = await put("/api/settings", { ...settings, thresholds: { ...settings.thresholds, snapshotMaxAgeDays: 365 } });
    expect(res.statusCode).toBe(200);
    expect((await get("/api/overview")).json().findings.medium).toBe(0);
    expect((await put("/api/settings", { ...settings, thresholds: { ...settings.thresholds, storageCriticalPct: 80 } })).statusCode).toBe(400);
    expect((await put("/api/settings", { ...settings, scanIntervalMinutes: 1 })).statusCode).toBe(400);
  });

  test("downloads: recovery sheet and redacted report", async () => {
    const sheet = await get("/api/guests/pve1/100/recovery.md");
    expect(sheet.headers["content-disposition"]).toBe('attachment; filename="recovery-server-a-100.md"');
    expect(sheet.body).toContain("pct restore 100 ");
    const report = await get("/api/report.md?redact=1");
    expect(report.body).toContain("**redacted**");
  });

  test("connections show their checks but never the token secret", async () => {
    const res = await get("/api/connections");
    expect(res.json().connections[0]).toMatchObject({ id: "pve1", tokenId: "hera-audit@pve!scan", status: "ok", privsep: 1 });
    expect(res.body).not.toContain("00000000-0000-4000-8000-000000000000");
  });

  test("scan now needs a scheduler", async () => {
    expect((await app.inject({ method: "POST", url: "/api/scans", headers: { cookie, "x-hera": "1" } })).statusCode).toBe(503);
  });

  test("unknown API paths are 404s, and the UI path never escapes its folder", async () => {
    expect((await get("/api/nope")).statusCode).toBe(404);
    const traversal = await app.inject("/../../etc/passwd");
    expect(traversal.body).not.toContain("root:");
  });
});
