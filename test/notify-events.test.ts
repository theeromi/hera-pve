import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { scanNotices, reasonOf } from "../src/notify/events.ts";
import { digestDue } from "../src/notify/notifier.ts";
import { runRules } from "../src/rules/index.ts";
import type { Finding } from "../src/rules/types.ts";
import type { Snapshot } from "../src/snapshot.ts";

const load = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.scrubbed.json`, import.meta.url), "utf8")) as Snapshot;
const LAB = load("lab-updates");
const FINDINGS = runRules(LAB);
const none = new Set<string>();

const serious = FINDINGS.filter((f) => f.severity === "critical" || f.severity === "high");
const without = (keys: string[]) => FINDINGS.filter((f) => !keys.includes(f.key));
const failed = (snapshot: Snapshot, id: string, failure: string): Snapshot => {
  const copy = structuredClone(snapshot);
  for (const s of [...copy.connections, ...(copy.backupServers ?? [])]) if (s.id === id) Object.assign(s, { status: "failed", failure });
  return copy;
};
/** What the rules see when a server fails: none of its findings. */
const findingsOf = (snapshot: Snapshot): Finding[] => {
  const down = new Set([...snapshot.connections, ...(snapshot.backupServers ?? [])].filter((s) => s.status === "failed").map((s) => s.id));
  return FINDINGS.filter((f) => !down.has(f.target.connectionId));
};

describe("which events a scan sends", () => {
  test("the first scan only sets the baseline for findings", () => {
    const { items, failing } = scanNotices({ snapshot: LAB, findings: FINDINGS, muted: none, problems: [] });
    expect(serious.length).toBeGreaterThan(5);
    expect(items).toEqual([]);
    expect(failing).toEqual([]);
  });

  test("an unchanged scan sends nothing", () => {
    const { items } = scanNotices({ snapshot: LAB, findings: FINDINGS, previous: { snapshot: LAB, findings: FINDINGS }, muted: none, problems: [], failingBefore: [] });
    expect(items).toEqual([]);
  });

  test("a new critical or high finding is sent once, when it appears", () => {
    const fresh = serious[0]!;
    const first = scanNotices({ snapshot: LAB, findings: FINDINGS, previous: { snapshot: LAB, findings: without([fresh.key]) }, muted: none, problems: [], failingBefore: [] });
    expect(first.items).toHaveLength(1);
    expect(first.items[0]).toMatchObject({ event: "finding-new", events: ["finding-new"], about: "finding", severity: fresh.severity, title: fresh.ruleTitle, server: fresh.target.connectionName });
    // The next scan still has it: nothing new.
    const second = scanNotices({ snapshot: LAB, findings: FINDINGS, previous: { snapshot: LAB, findings: FINDINGS }, muted: none, problems: [], failingBefore: [] });
    expect(second.items).toEqual([]);
  });

  test("new medium and low findings aren't sent", () => {
    const minor = FINDINGS.filter((f) => (f.severity === "medium" || f.severity === "low") && f.ruleId !== "last-backup-failed");
    expect(minor.length).toBeGreaterThan(0);
    const { items } = scanNotices({ snapshot: LAB, findings: FINDINGS, previous: { snapshot: LAB, findings: without(minor.map((f) => f.key)) }, muted: none, problems: [], failingBefore: [] });
    expect(items).toEqual([]);
  });

  test("a finding that gets worse is sent, with what it was", () => {
    const f = serious[0]!;
    const before = FINDINGS.map((x) => (x.key === f.key ? { ...x, severity: "medium" as const } : x));
    const { items } = scanNotices({ snapshot: LAB, findings: FINDINGS, previous: { snapshot: LAB, findings: before }, muted: none, problems: [], failingBefore: [] });
    expect(items).toEqual([expect.objectContaining({ event: "finding-new", severity: f.severity, was: "medium" })]);
  });

  test("muted findings never notify, new or fixed", () => {
    const f = serious[0]!;
    const muted = new Set([f.key]);
    expect(scanNotices({ snapshot: LAB, findings: FINDINGS, previous: { snapshot: LAB, findings: without([f.key]) }, muted, problems: [], failingBefore: [] }).items).toEqual([]);
    expect(scanNotices({ snapshot: LAB, findings: without([f.key]), previous: { snapshot: LAB, findings: FINDINGS }, muted, problems: [], failingBefore: [] }).items).toEqual([]);
  });

  test("a failed backup is its own event, and a high one is a new finding too", () => {
    const guest = { ...structuredClone(FINDINGS.find((f) => f.target.kind === "guest")!), ruleId: "last-backup-failed", ruleTitle: "Last backup failed", severity: "medium" as const, key: "last-backup-failed:pve1:guest:100" };
    const run = { ...guest, severity: "high" as const, key: "last-backup-failed:pve1:node:pve", target: { ...guest.target, kind: "node" as const, id: "pve", label: "node pve" } };
    const { items } = scanNotices({ snapshot: LAB, findings: [...FINDINGS, guest, run], previous: { snapshot: LAB, findings: FINDINGS }, muted: none, problems: [], failingBefore: [] });
    expect(items.map((i) => [i.event, i.events])).toEqual([
      ["backup-failed", ["backup-failed"]],
      ["finding-new", ["finding-new", "backup-failed"]],
    ]);
  });

  test("a fixed critical or high finding is sent as resolved", () => {
    const f = serious[0]!;
    const { items } = scanNotices({ snapshot: LAB, findings: without([f.key]), previous: { snapshot: LAB, findings: FINDINGS }, muted: none, problems: [], failingBefore: [] });
    expect(items).toEqual([expect.objectContaining({ event: "resolved", events: ["resolved"], title: f.ruleTitle, severity: f.severity })]);
  });

  test("a server that fails is sent once, and again when it's back", () => {
    const down = failed(LAB, "pve2", "Proxmox rejected the token (401 authentication failure). Check PVE2_TOKEN_ID and PVE2_TOKEN_SECRET.");
    const first = scanNotices({ snapshot: down, findings: findingsOf(down), previous: { snapshot: LAB, findings: FINDINGS }, muted: none, problems: [], failingBefore: [] });
    // Its findings vanished because it wasn't scanned, not because they were fixed.
    expect(first.items).toEqual([expect.objectContaining({ event: "server-failed", about: "server", title: "Token rejected", server: "server-b", path: "/setup" })]);
    expect(first.failing).toEqual(["pve2"]);

    const still = scanNotices({ snapshot: down, findings: findingsOf(down), previous: { snapshot: down, findings: findingsOf(down) }, muted: none, problems: [], failingBefore: first.failing });
    expect(still.items).toEqual([]);

    // Back: one "scans again", and its findings aren't news.
    const back = scanNotices({ snapshot: LAB, findings: FINDINGS, previous: { snapshot: down, findings: findingsOf(down) }, muted: none, problems: [], failingBefore: still.failing });
    expect(back.items).toEqual([expect.objectContaining({ event: "resolved", about: "server", server: "server-b", title: "Scanning again" })]);
    expect(back.failing).toEqual([]);
  });

  test("a backup server coming back doesn't resend findings that depend on it", () => {
    const down = failed(LAB, "pbs1", "Couldn't connect to 10.77.0.50:8007: connect ECONNREFUSED.");
    // Seen again only because the backup server answers again: not news.
    const base = serious.find((f) => f.target.connectionId === "pve1" && f.target.kind === "guest")!;
    const missing = { ...structuredClone(base), ruleId: "newest-backup-missing", ruleTitle: "Newest backup missing", key: `newest-backup-missing:pve1:guest:${base.target.id}` };
    // Genuinely new on a server that was scanned both times: still sent.
    const unrelated = serious.find((f) => f.target.connectionId === "pve3")!;
    const { items } = scanNotices({
      snapshot: LAB,
      findings: [...FINDINGS, missing],
      previous: { snapshot: down, findings: without([unrelated.key]) },
      muted: none,
      problems: [],
      failingBefore: ["pbs1"],
    });
    expect(items.map((i) => [i.event, i.title])).toEqual([
      ["finding-new", unrelated.ruleTitle],
      ["resolved", "Scanning again"],
    ]);
  });

  test("what happened while a server was down is sent when it's back", () => {
    // The node rebooted for updates, so one scan missed it; that night's backup had failed.
    const down = failed(LAB, "pve3", "Couldn't connect to 10.77.0.3:8006: connect ECONNREFUSED.");
    const base = FINDINGS.find((f) => f.target.connectionId === "pve3" && f.target.kind === "guest")!;
    const backup = { ...structuredClone(base), ruleId: "last-backup-failed", ruleTitle: "Last backup failed", severity: "medium" as const, key: `last-backup-failed:pve3:guest:${base.target.id}` };
    const fixedMeanwhile = serious.find((f) => f.target.connectionId === "pve3")!;
    const { items } = scanNotices({
      snapshot: LAB,
      findings: [...without([fixedMeanwhile.key]), backup],
      previous: { snapshot: down, findings: findingsOf(down) },
      muted: none,
      problems: [],
      failingBefore: ["pve3"],
      baselines: new Map([["pve3", FINDINGS]]),
    });
    expect(items.map((i) => [i.event, i.title, i.server])).toEqual([
      ["backup-failed", "Last backup failed", "server-c"],
      ["resolved", "Scanning again", "server-c"],
      ["resolved", fixedMeanwhile.ruleTitle, "server-c"],
    ]);
  });

  test("a store shared by two servers doesn't come and go with one of them", () => {
    // One NAS seen by server-a and server-b; the finding is keyed on whichever server sees it first.
    const base = { ...structuredClone(serious[0]!), ruleId: "storage-nearly-full", ruleTitle: "Storage nearly full", severity: "high" as const };
    const onA = { ...base, key: "storage-nearly-full:pve1:storage:nas", target: { ...base.target, kind: "storage" as const, connectionId: "pve1", connectionName: "server-a", id: "nas", label: "nas" } };
    const onB = { ...onA, key: "storage-nearly-full:pve2:storage:nas", target: { ...onA.target, connectionId: "pve2", connectionName: "server-b" } };
    const down = failed(LAB, "pve1", "Couldn't connect");
    const gone = scanNotices({ snapshot: down, findings: [...findingsOf(down), onB], previous: { snapshot: LAB, findings: [...FINDINGS, onA] }, muted: none, problems: [], failingBefore: [] });
    expect(gone.items.map((i) => i.event)).toEqual(["server-failed"]);
    const back = scanNotices({
      snapshot: LAB,
      findings: [...FINDINGS, onA],
      previous: { snapshot: down, findings: [...findingsOf(down), onB] },
      muted: none,
      problems: [],
      failingBefore: gone.failing,
      baselines: new Map([["pve1", [...FINDINGS, onA]]]),
    });
    expect(back.items.map((i) => i.event)).toEqual(["resolved"]);
    expect(back.items[0]!.about).toBe("server");
  });

  test("a server's first successful scan only sets its baseline", () => {
    const absent = structuredClone(LAB);
    absent.connections = absent.connections.filter((c) => c.id !== "pve3");
    const { items } = scanNotices({ snapshot: LAB, findings: FINDINGS, previous: { snapshot: absent, findings: findingsOf(absent).filter((f) => f.target.connectionId !== "pve3") }, muted: none, problems: [], failingBefore: [] });
    expect(items).toEqual([]);
  });

  test("a server that needs attention in Setup counts as failing", () => {
    const problems = [{ id: "c-0000abcd", name: "server-d", problem: "The token secret can't be decrypted (the encryption key changed)." }];
    const { items, failing } = scanNotices({ snapshot: LAB, findings: FINDINGS, previous: { snapshot: LAB, findings: FINDINGS }, muted: none, problems, failingBefore: [] });
    expect(items).toEqual([expect.objectContaining({ event: "server-failed", server: "server-d", title: "Needs attention in Setup" })]);
    expect(failing).toEqual(["c-0000abcd"]);
  });

  test("without remembered failures (an upgrade), the scan before stands in, so nothing is resent", () => {
    const down = failed(LAB, "pve3", "Couldn't connect to 10.77.0.3:8006: timed out after 15s.");
    const { items } = scanNotices({ snapshot: down, findings: findingsOf(down), previous: { snapshot: down, findings: findingsOf(down) }, muted: none, problems: [] });
    expect(items).toEqual([]);
  });

  test("a scan's failure text names hosts, so only a fixed reason is sent", () => {
    expect(reasonOf("Couldn't connect to 10.0.0.5:8006: connect ECONNREFUSED 10.0.0.5:8006.")).toBe("Can't be reached");
    expect(reasonOf("The Proxmox Backup Server rejected the token (401 Unauthorized).")).toBe("Token rejected");
    expect(reasonOf("Token hera@pve!scan is not read-only. It holds: VM.Allocate.")).toBe("Token isn't read-only");
    expect(reasonOf("Internal error while scanning: boom at /etc/pve")).toBe("Scan failed");
  });

  test("a finding about an IP address doesn't name it, and guests link to their page", () => {
    const ip = { ...structuredClone(serious[0]!), ruleId: "duplicate-ip", ruleTitle: "Duplicate IP", key: "dup:pve1:ip:10.77.0.9", severity: "high" as const };
    ip.target = { ...ip.target, kind: "ip", id: "10.77.0.9", label: "10.77.0.9" };
    const { items } = scanNotices({ snapshot: LAB, findings: [...FINDINGS, ip], previous: { snapshot: LAB, findings: FINDINGS }, muted: none, problems: [], failingBefore: [] });
    expect(items[0]!.target).toBeNull();
    expect(JSON.stringify(items)).not.toContain("10.77.0.9");
    const guest = serious.find((f) => f.target.kind === "guest")!;
    const g = scanNotices({ snapshot: LAB, findings: FINDINGS, previous: { snapshot: LAB, findings: without([guest.key]) }, muted: none, problems: [], failingBefore: [] });
    expect(g.items[0]!.path).toBe(`/guests/${guest.target.connectionId}/${guest.target.id}`);
    expect(g.items[0]!.id).toMatch(/^[0-9a-f]{16}$/);
  });
});

describe("the weekly summary", () => {
  // Local time, like the scan schedule.
  const at = (y: number, m: number, d: number, h: number) => new Date(y, m - 1, d, h);

  test("goes with the first scan after 08:00 on Monday, once a week", () => {
    const turnedOn = at(2026, 11, 26, 15); // Thursday
    expect(digestDue(at(2026, 11, 28, 12), turnedOn)).toBe(false); // Saturday
    expect(digestDue(at(2026, 11, 30, 6), turnedOn)).toBe(false); // Monday, too early
    expect(digestDue(at(2026, 11, 30, 12), turnedOn)).toBe(true);
    expect(digestDue(at(2026, 11, 30, 18), at(2026, 11, 30, 12))).toBe(false); // already sent
    expect(digestDue(at(2026, 12, 1, 0), turnedOn)).toBe(true); // daily scans at midnight: Tuesday
    expect(digestDue(at(2026, 12, 7, 12), at(2026, 11, 30, 12))).toBe(true);
  });
});
