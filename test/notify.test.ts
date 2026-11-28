import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { openDatabase, type Database } from "../src/db/database.ts";
import { createTarget, getTarget, listTargets, recordSend, setHeraUrl, updateTarget } from "../src/db/notifications.ts";
import { saveFindingAck } from "../src/db/notes.ts";
import { listScans } from "../src/db/scans.ts";
import { getSettings } from "../src/db/settings.ts";
import { Notifier } from "../src/notify/notifier.ts";
import { parseTarget, targetView } from "../src/notify/targets.ts";
import { Scheduler } from "../src/scheduler.ts";
import { secretBox } from "../src/secrets.ts";
import { storeSnapshot } from "../src/service.ts";
import type { Snapshot } from "../src/snapshot.ts";

const LAB = JSON.parse(readFileSync(new URL("./fixtures/lab-updates.scrubbed.json", import.meta.url), "utf8")) as Snapshot;
const KEY = { HERA_SECRET_KEY: "a".repeat(64) };
const box = secretBox("/nonexistent", KEY);

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c();
});

interface Received {
  path: string;
  headers: IncomingMessage["headers"];
  body: unknown;
}

async function receiver(answer: (req: IncomingMessage, res: ServerResponse) => void = (_q, res) => res.writeHead(200).end()) {
  const requests: Received[] = [];
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      requests.push({ path: req.url ?? "", headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8") || "null") });
      answer(req, res);
    });
  });
  server.on("connection", (s) => (sockets.add(s), s.on("close", () => sockets.delete(s))));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const close = () =>
    new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    });
  cleanup.push(close);
  return { base, requests, close };
}

function quiet() {
  const lines: string[] = [];
  return { lines, log: (m: string) => lines.push(m) };
}

describe("storing targets", () => {
  test("the address, topic and token are encrypted at rest, and come back intact", () => {
    const db = openDatabase(":memory:");
    const secret = { url: "https://ntfy.example.internal", topic: "hera-7f3k2q9x", token: "tk_0123456789abcdef" };
    createTarget(db, box, { kind: "ntfy", name: "Phone", secret, events: ["finding-new"], details: false });
    const raw = JSON.stringify(db.prepare("SELECT * FROM notification_targets").all());
    for (const value of ["ntfy.example.internal", "hera-7f3k2q9x", "tk_0123456789abcdef"]) expect(raw).not.toContain(value);
    expect(raw).toMatch(/"secret":"v1:/);
    expect(listTargets(db, box)[0]!.secret).toEqual(secret);
  });

  test("the browser only ever sees a masked address", () => {
    const db = openDatabase(":memory:");
    const made = [
      createTarget(db, box, { kind: "discord", name: "D", secret: { url: "https://discord.com/api/webhooks/123456789/AbC-secret_token" }, events: [], details: false }),
      createTarget(db, box, { kind: "webhook", name: "W", secret: { url: "http://n8n.lan:5678/webhook/3f2a9c1e?key=zzz", token: "Bearer hidden-value" }, events: [], details: false }),
      createTarget(db, box, { kind: "ntfy", name: "N", secret: { url: "https://ntfy.sh", topic: "hera-7f3k2q9x" }, events: [], details: false }),
    ];
    const views = made.map(targetView);
    expect(views.map((v) => v.address)).toEqual(["https://discord.com/…", "http://n8n.lan:5678/…", "https://ntfy.sh/he…"]);
    expect(views.map((v) => v.hasToken)).toEqual([false, true, false]);
    const json = JSON.stringify(views);
    for (const secret of ["123456789", "AbC-secret_token", "3f2a9c1e", "zzz", "hidden-value", "7f3k2q9x"]) expect(json).not.toContain(secret);
    expect(views[1]!.warnings[0]).toMatch(/plain http/);
    expect(views[2]!.warnings[0]).toMatch(/public/);
  });

  test("a host name that works as a key is shortened too, on the card and in errors", async () => {
    const db = openDatabase(":memory:");
    const t = createTarget(db, box, { kind: "webhook", name: "P", secret: { url: "https://eo1a2b3c4d5e6f.m.pipedream.net" }, events: [], details: false });
    expect(targetView(t).address).toBe("https://eo….m.pipedream.net");
    expect(JSON.stringify(targetView(t))).not.toContain("eo1a2b3c4d5e6f");
    let secrets: string[] = [];
    const notifier = new Notifier(db, box, { ...quiet(), send: async (_url, _body, options) => ((secrets = options.secrets ?? []), { ok: false, attempts: 1, error: "x" }) });
    await notifier.sendTest(t.id);
    expect(secrets).toContain("eo1a2b3c4d5e6f");
  });

  test("with a different key, a target can't be read, and says so instead of failing", () => {
    const db = openDatabase(":memory:");
    createTarget(db, box, { kind: "webhook", name: "W", secret: { url: "https://hooks.example.internal/x" }, events: [], details: false });
    const other = secretBox("/nonexistent", { HERA_SECRET_KEY: "b".repeat(64) });
    const [t] = listTargets(db, other);
    expect(t!.secret).toBeUndefined();
    expect(targetView(t!).problem).toMatch(/can't be decrypted/);
  });

  test("other keys in the settings table don't leak into Settings", () => {
    const db = openDatabase(":memory:");
    setHeraUrl(db, "http://hera.lan:8080");
    expect(Object.keys(getSettings(db)).sort()).toEqual(["backupHistoryDays", "retentionDays", "scanIntervalMinutes", "thresholds"]);
  });
});

describe("checking what the user typed", () => {
  test.each([
    [{ kind: "webhook", url: "ftp://files.example.internal/x" }, /Only http/],
    [{ kind: "webhook", url: "https://user:pass@hooks.example.internal/x" }, /user name and password/],
    [{ kind: "webhook", url: "http://hooks.example.com/x" }, /Use https/],
    [{ kind: "webhook", url: "not a url" }, /isn't a URL/],
    [{ kind: "webhook", url: "https://hooks.example.com/x", token: "Bearer a\r\nX-Evil: 1" }, /one line/],
    [{ kind: "discord", url: "https://discord.com/channels/1/2" }, /Discord webhook URL/],
    [{ kind: "ntfy", url: "https://ntfy.sh", topic: "has spaces" }, /topic/],
    [{ kind: "ntfy", url: "https://ntfy.sh", topic: "" }, /topic/],
    [{ kind: "ntfy", url: "https://ntfy.sh/hera-7f3k2q9x", topic: "hera-7f3k2q9x" }, /on its own/],
  ] as const)("%o is refused", (input, message) => {
    const parsed = parseTarget(input);
    expect("error" in parsed && parsed.error).toMatch(message);
  });

  test("plain http is allowed on the LAN, with a warning", () => {
    for (const url of ["http://10.0.0.5:5678/webhook/x", "http://n8n.lan/x", "http://homeassistant:8123/api/webhook/x", "http://192.168.1.2/x", "http://[fd00::5]/x"]) {
      const parsed = parseTarget({ kind: "webhook", url });
      expect("secret" in parsed && parsed.warnings, url).toEqual([expect.stringMatching(/plain http/)]);
    }
  });

  test("ntfy defaults to ntfy.sh, and keeps a token apart from the address", () => {
    expect(parseTarget({ kind: "ntfy", url: "", topic: "alerts_1", token: "tk_abc" })).toEqual({
      secret: { url: "https://ntfy.sh", topic: "alerts_1", token: "tk_abc" },
      warnings: [],
    });
  });
});

describe("notifying after a scan", () => {
  test("all three channels, end to end, each with its own format", async () => {
    const db = openDatabase(":memory:");
    const hook = await receiver();
    const ntfy = await receiver();
    const discord = await receiver((_q, res) => res.writeHead(204).end());
    setHeraUrl(db, "http://hera.lan:8080");
    const events = ["finding-new", "backup-failed", "server-failed", "resolved"] as const;
    createTarget(db, box, { kind: "webhook", name: "n8n", secret: { url: `${hook.base}/webhook/abc`, token: "Bearer s3cret" }, events: [...events], details: true });
    createTarget(db, box, { kind: "ntfy", name: "Phone", secret: { url: ntfy.base, topic: "hera-test", token: "tk_test" }, events: [...events], details: false });
    createTarget(db, box, { kind: "discord", name: "Discord", secret: { url: `${discord.base}/api/webhooks/1/tok` }, events: [...events], details: false });

    storeSnapshot(db, LAB, "import");
    // A server goes down in the next scan.
    const down = structuredClone(LAB);
    Object.assign(down.connections[1]!, { status: "failed", failure: "Couldn't connect to 10.77.0.2:8006: connect ECONNREFUSED 10.77.0.2:8006." });
    down.scannedAt = "2026-11-07T08:31:41.037Z";
    const outcome = storeSnapshot(db, down, "schedule");
    const log = quiet();
    await new Notifier(db, box, { ...log, retryDelayMs: 10 }).afterScan(outcome);

    expect(hook.requests).toHaveLength(1);
    expect(hook.requests[0]!.path).toBe("/webhook/abc");
    expect(hook.requests[0]!.headers.authorization).toBe("Bearer s3cret");
    expect(hook.requests[0]!.body).toMatchObject({
      schema: "hera-pve.notification.v1",
      kind: "scan",
      title: "Couldn't scan server-b: can't be reached",
      link: "http://hera.lan:8080/setup",
      scan: { id: outcome.record.id, status: "partial" },
      items: [{ event: "server-failed", server: "server-b", why: expect.any(String) }],
    });

    expect(ntfy.requests).toHaveLength(1);
    expect(ntfy.requests[0]!.path).toBe("/");
    expect(ntfy.requests[0]!.headers.authorization).toBe("Bearer tk_test");
    expect(ntfy.requests[0]!.body).toMatchObject({ topic: "hera-test", title: "Couldn't scan server-b: can't be reached", priority: 4, click: "http://hera.lan:8080/setup" });

    expect(discord.requests).toHaveLength(1);
    expect(discord.requests[0]!.path).toBe("/api/webhooks/1/tok");
    expect(discord.requests[0]!.body).toMatchObject({ username: "HERA-PVE", allowed_mentions: { parse: [] }, embeds: [{ title: "Couldn't scan server-b: can't be reached" }] });

    // The scan's failure text named the host; no target got it.
    const all = JSON.stringify([hook.requests, ntfy.requests, discord.requests]);
    expect(all).not.toContain("10.77.0.2");
    expect(listTargets(db, box).every((t) => t.lastSentAt && !t.lastError)).toBe(true);
    expect(log.lines).toEqual([]);
  });

  test("each target gets only the events it chose; disabled targets and muted findings get nothing", async () => {
    const db = openDatabase(":memory:");
    const wantsFindings = await receiver();
    const wantsServers = await receiver();
    const off = await receiver();
    createTarget(db, box, { kind: "webhook", name: "a", secret: { url: `${wantsFindings.base}/a` }, events: ["finding-new"], details: false });
    createTarget(db, box, { kind: "webhook", name: "b", secret: { url: `${wantsServers.base}/b` }, events: ["server-failed"], details: false });
    const disabled = createTarget(db, box, { kind: "webhook", name: "c", secret: { url: `${off.base}/c` }, events: ["finding-new"], details: false });
    updateTarget(db, disabled.id, { name: "c", events: ["finding-new"], details: false, enabled: false });

    // The first scan lacks two high findings, so the second has them new; one of them is muted.
    const findings = storeSnapshot(db, LAB, "import").findings.filter((f) => f.severity === "high");
    db.prepare("DELETE FROM findings WHERE key IN (?, ?)").run(findings[0]!.key, findings[1]!.key);
    saveFindingAck(db, findings[1]!.key, "mute", null, "");
    const outcome = storeSnapshot(db, { ...structuredClone(LAB), scannedAt: "2026-11-07T08:31:41.037Z" }, "manual");
    await new Notifier(db, box, quiet()).afterScan(outcome);

    expect(wantsFindings.requests).toHaveLength(1);
    expect((wantsFindings.requests[0]!.body as { items: Array<{ title: string }> }).items).toEqual([expect.objectContaining({ title: findings[0]!.ruleTitle })]);
    expect(wantsServers.requests).toEqual([]);
    expect(off.requests).toEqual([]);
  });

  test("imported scans never notify", async () => {
    const db = openDatabase(":memory:");
    const hook = await receiver();
    createTarget(db, box, { kind: "webhook", name: "a", secret: { url: `${hook.base}/a` }, events: ["server-failed"], details: false });
    const down = structuredClone(LAB);
    Object.assign(down.connections[0]!, { status: "failed", failure: "Couldn't connect" });
    await new Notifier(db, box, quiet()).afterScan(storeSnapshot(db, down, "import"));
    expect(hook.requests).toEqual([]);
  });

  test("a failing target doesn't affect the others, and its error is recorded", async () => {
    const db = openDatabase(":memory:");
    const good = await receiver();
    const broken = await receiver((_q, res) => res.writeHead(500).end());
    const gone = await receiver();
    await gone.close();
    const events = ["server-failed"] as const;
    const a = createTarget(db, box, { kind: "webhook", name: "broken", secret: { url: `${broken.base}/x` }, events: [...events], details: false });
    const b = createTarget(db, box, { kind: "webhook", name: "gone", secret: { url: `${gone.base}/x` }, events: [...events], details: false });
    const c = createTarget(db, box, { kind: "webhook", name: "good", secret: { url: `${good.base}/x` }, events: [...events], details: false });
    // One whose address can't be decrypted any more.
    const d = createTarget(db, box, { kind: "webhook", name: "unreadable", secret: { url: `${good.base}/y` }, events: [...events], details: false });
    db.prepare("UPDATE notification_targets SET secret = 'v1:AAAA' WHERE id = ?").run(d.id);

    const down = structuredClone(LAB);
    Object.assign(down.connections[0]!, { status: "failed", failure: "Couldn't connect" });
    const outcome = storeSnapshot(db, down, "schedule");
    const log = quiet();
    await expect(new Notifier(db, box, { ...log, retryDelayMs: 10 }).afterScan(outcome)).resolves.toBeUndefined();

    expect(good.requests.map((r) => r.path)).toEqual(["/x"]);
    expect(broken.requests).toHaveLength(2); // one retry
    const by = (id: string) => getTarget(db, box, id)!;
    expect(by(a.id).lastError).toMatch(/HTTP 500/);
    expect(by(b.id).lastError).toMatch(/ECONNREFUSED/);
    expect(by(c.id)).toMatchObject({ lastError: null, lastSentAt: expect.any(String) });
    expect(by(d.id).lastError).toMatch(/can't be decrypted/);
    expect(log.lines).toHaveLength(3);
    // The scan itself was saved before any of this, and stays saved.
    expect(listScans(db)[0]!.id).toBe(outcome.record.id);
  });

  test("a scan never waits for its notifications", async () => {
    const db = openDatabase(":memory:");
    // Holds every request until the test lets go.
    let release: () => void = () => {};
    const held = new Promise<void>((resolve) => (release = resolve));
    const slow = await receiver((_q, res) => void held.then(() => res.writeHead(200).end()));
    createTarget(db, box, { kind: "webhook", name: "slow", secret: { url: `${slow.base}/x` }, events: ["server-failed"], details: false });
    const notifier = new Notifier(db, box, { ...quiet(), timeoutMs: 5_000 });
    const down = structuredClone(LAB);
    Object.assign(down.connections[0]!, { status: "failed", failure: "Couldn't connect" });

    // The same shape as `pnpm start`: scan, save, hand off to the notifier, carry on.
    let finished = false;
    const scheduler = new Scheduler({
      intervalMinutes: 360,
      checkEveryMs: 3_600_000,
      run: async () => {
        const outcome = storeSnapshot(db, down, "schedule");
        void notifier.afterScan(outcome);
        finished = true;
      },
    });
    expect(scheduler.runNow()).toBe(true);
    await scheduler.stop();
    expect(finished).toBe(true);
    expect(scheduler.running).toBe(false);
    // The scan is done while its notification is still on its way.
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(slow.requests).toHaveLength(1);
    expect(getTarget(db, box, listTargets(db, box)[0]!.id)!.lastSentAt).toBeNull();
    release();
    await notifier.idle();
    expect(listTargets(db, box)[0]!.lastSentAt).not.toBeNull();
  });

  test("a server that's back is compared with its last good scan, so news from the outage isn't lost", async () => {
    const db = openDatabase(":memory:");
    const hook = await receiver();
    createTarget(db, box, { kind: "webhook", name: "a", secret: { url: `${hook.base}/a` }, events: ["finding-new"], details: false });
    const notifier = new Notifier(db, box, quiet());
    const at = (hours: number) => new Date(Date.parse(LAB.scannedAt) + hours * 3_600_000).toISOString();
    await notifier.afterScan(storeSnapshot(db, { ...structuredClone(LAB), scannedAt: at(0) }, "schedule"));
    // server-b can't be reached: a failed scan holds nothing about it.
    const down = { ...structuredClone(LAB), scannedAt: at(6) };
    Object.assign(down.connections[1]!, { status: "failed", failure: "Couldn't connect", guests: [], nodes: [], backups: [], vzdumpTasks: [], backupJobs: null, notBackedUp: null, storage: { config: null, byNode: [] } });
    await notifier.afterScan(storeSnapshot(db, down, "schedule"));
    // Back, but meanwhile its backup jobs were deleted.
    const back = { ...structuredClone(LAB), scannedAt: at(12) };
    back.connections[1]!.backupJobs = [];
    const outcome = storeSnapshot(db, back, "schedule");
    const expected = outcome.findings.filter((f) => f.target.connectionId === "pve2" && f.ruleId === "not-in-backup-job");
    expect(expected.length).toBeGreaterThan(0);
    await notifier.afterScan(outcome);
    expect(hook.requests).toHaveLength(1);
    const items = (hook.requests[0]!.body as { items: Array<{ title: string; server: string }> }).items;
    expect(items).toEqual(expected.map((f) => expect.objectContaining({ title: f.ruleTitle, server: "server-b" })));
  });

  test("a server that stays down is sent once, across scans", async () => {
    const db = openDatabase(":memory:");
    const hook = await receiver();
    createTarget(db, box, { kind: "webhook", name: "a", secret: { url: `${hook.base}/a` }, events: ["server-failed", "resolved"], details: false });
    const notifier = new Notifier(db, box, quiet());
    const scan = (hours: number, failed: boolean) => {
      const s = { ...structuredClone(LAB), scannedAt: new Date(Date.parse(LAB.scannedAt) + hours * 3_600_000).toISOString() };
      if (failed) Object.assign(s.connections[2]!, { status: "failed", failure: "Couldn't connect" });
      return notifier.afterScan(storeSnapshot(db, s, "schedule"));
    };
    await scan(0, false);
    await scan(6, true);
    await scan(12, true);
    await scan(18, false);
    expect(hook.requests.map((r) => (r.body as { title: string }).title)).toEqual(["Couldn't scan server-c: can't be reached", "server-c scans again"]);
  });

  test("the weekly summary goes once a week, counting from when it was turned on", async () => {
    const db = openDatabase(":memory:");
    const hook = await receiver();
    // Turned on on a Thursday.
    createTarget(db, box, { kind: "webhook", name: "a", secret: { url: `${hook.base}/a` }, events: ["digest"], details: false }, new Date(2026, 10, 26, 15));
    let now = new Date(2026, 10, 28, 12);
    const notifier = new Notifier(db, box, { ...quiet(), now: () => now });
    const scan = async (at: Date) => {
      now = at;
      const outcome = storeSnapshot(db, { ...structuredClone(LAB), scannedAt: at.toISOString() }, "schedule");
      await notifier.afterScan(outcome);
      return outcome;
    };
    await scan(new Date(2026, 10, 28, 12)); // Saturday
    const monday = await scan(new Date(2026, 10, 30, 12));
    await scan(new Date(2026, 10, 30, 18)); // Monday again
    expect(hook.requests).toHaveLength(1);
    expect(hook.requests[0]!.body).toMatchObject({
      kind: "digest",
      title: "HERA-PVE weekly summary",
      digest: { findings: monday.record.summary.findings, muted: 0, servers: 4, failing: 0 },
    });
  });

  test("a test send records its outcome like any other", async () => {
    const db = openDatabase(":memory:");
    const hook = await receiver((_q, res) => res.writeHead(401).end());
    const t = createTarget(db, box, { kind: "ntfy", name: "a", secret: { url: hook.base, topic: "x1" }, events: [], details: false });
    const result = await new Notifier(db, box, quiet()).sendTest(t.id);
    expect(result).toMatchObject({ ok: false, status: 401 });
    expect(hook.requests[0]!.body).toMatchObject({ topic: "x1", title: "HERA-PVE test notification", priority: 3 });
    expect(getTarget(db, box, t.id)!.lastError).toMatch(/refused/);
    recordSend(db, t.id, { ok: true });
    expect(getTarget(db, box, t.id)!.lastSentAt).not.toBeNull();
  });

  test("with a key file, targets survive a restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "hera-notify-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const db = openDatabase(join(dir, "hera-pve.db"));
    createTarget(db, secretBox(dir, {}), { kind: "webhook", name: "a", secret: { url: "https://hooks.example.internal/a" }, events: [], details: false });
    db.close();
    const again = openDatabase(join(dir, "hera-pve.db"));
    expect(listTargets(again, secretBox(dir, {}))[0]!.secret).toEqual({ url: "https://hooks.example.internal/a" });
    again.close();
  });
});


describe("with no targets", () => {
  test("outages are still remembered, so a target added later isn't told about old ones", async () => {
    const db = openDatabase(":memory:");
    const notifier = new Notifier(db, box, quiet());
    const down = structuredClone(LAB);
    Object.assign(down.connections[0]!, { status: "failed", failure: "Couldn't connect" });
    await notifier.afterScan(storeSnapshot(db, down, "schedule"));
    const hook = await receiver();
    createTarget(db, box, { kind: "webhook", name: "a", secret: { url: `${hook.base}/a` }, events: ["server-failed"], details: false });
    await notifier.afterScan(storeSnapshot(db, { ...structuredClone(down), scannedAt: "2026-11-07T08:31:41.037Z" }, "schedule"));
    expect(hook.requests).toEqual([]);
  });
});
