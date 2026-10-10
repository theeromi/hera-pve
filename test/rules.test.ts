import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { runRules } from "../src/rules/index.ts";
import type { Finding } from "../src/rules/types.ts";
import type { GuestSnapshot, Snapshot } from "../src/snapshot.ts";

// A scrubbed copy of the real dev lab: three standalone PVE 9.2 servers, 13
// guests. server-a hosts the PBS VM (guest-03) that all three back up to.
const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/lab.scrubbed.json", import.meta.url), "utf8")) as Snapshot;
const lab = () => structuredClone(FIXTURE);
const NOW = Math.floor(Date.parse(FIXTURE.scannedAt) / 1000);
const DAY = 86_400;

const byRule = (findings: Finding[], ruleId: string) => findings.filter((f) => f.ruleId === ruleId);
const conn = (s: Snapshot, id: string) => s.connections.find((c) => c.id === id)!;
const guest = (s: Snapshot, connId: string, vmid: number): GuestSnapshot => conn(s, connId).guests.find((g) => g.vmid === vmid)!;

describe("the real lab (scrubbed)", () => {
  const findings = runRules(FIXTURE);

  test("produces the expected findings per rule", () => {
    const counts = Object.fromEntries([...new Set(findings.map((f) => f.ruleId))].map((id) => [id, byRule(findings, id).length]));
    expect(counts).toEqual({
      "no-recent-backup": 6,
      "backup-server-on-protected-host": 1,
      "not-in-backup-job": 6,
      "old-snapshot": 6,
      "stopped-guest-disk": 5,
      "undocumented-guest": 9,
    });
  });

  test("sorts by severity, and keys are unique", () => {
    expect(findings.map((f) => f.severity)).toEqual([...findings.map((f) => f.severity)].sort((a, b) => ["critical", "high", "medium", "low"].indexOf(a) - ["critical", "high", "medium", "low"].indexOf(b)));
    expect(new Set(findings.map((f) => f.key)).size).toBe(findings.length);
  });

  test("flags the PBS VM that backs up its own host", () => {
    const [f] = byRule(findings, "backup-server-on-protected-host");
    expect(f?.target).toMatchObject({ connectionName: "server-a", id: "102" });
    expect(f?.details.join("\n")).toContain("server-a (store-3); server-b (store-5); server-c (store-5)");
    expect(f?.details.join("\n")).toContain("The backup server itself has no successful backup");
    expect(f?.details.join("\n")).toMatch(/same size as store-6 \(nfs\) on server-b/);
    expect(f?.fix.commands[0]?.lines).toEqual(["vzdump 102 --storage store-1 --mode snapshot"]);
  });

  test("the backup server is never told to back up to itself", () => {
    const forPbs = findings.filter((f) => f.target.connectionId === "pve1" && f.target.id === "102");
    const commands = forPbs.flatMap((f) => f.fix.commands.flatMap((c) => c.lines)).join("\n");
    expect(commands).not.toContain("store-3");
    expect(byRule(forPbs, "not-in-backup-job")[0]?.fix.commands[0]?.lines[0]).toMatch(/^pvesh create \/cluster\/backup .*--storage store-1 --vmid 102 /);
  });

  test("a running guest without backups is critical; stopped ones are high", () => {
    const missing = byRule(findings, "no-recent-backup");
    expect(missing.filter((f) => f.severity === "critical").map((f) => f.target.label)).toEqual(['VM 102 "guest-03"']);
    expect(missing.filter((f) => f.severity === "high")).toHaveLength(5);
  });

  test("guests only in disabled jobs are caught, even though Proxmox's own list misses them", () => {
    const disabledOnly = byRule(findings, "not-in-backup-job").filter((f) => f.target.connectionId === "pve3");
    expect(disabledOnly).toHaveLength(4);
    for (const f of disabledOnly) {
      expect(f.summary).toMatch(/^Only covered by disabled backup jobs/);
      expect(f.details[0]).toContain("counts disabled jobs as coverage");
      expect(f.fix.commands[0]?.lines[0]).toMatch(/^pvesh set \/cluster\/backup\/\S+ --enabled 1$/);
    }
  });

  test("Docker bridges shared by many guests aren't reported as duplicate IPs", () => {
    expect(byRule(findings, "duplicate-ip")).toEqual([]);
  });

  test("lists stopped guests by disk size, largest first", () => {
    const sizes = byRule(findings, "stopped-guest-disk").map((f) => f.target.label);
    expect(sizes[0]).toBe('VM 901 "guest-06"');
  });
});

describe("rules on modified copies of the lab", () => {
  test("secrets in notes are reported without echoing them", () => {
    const s = lab();
    guest(s, "pve1", 101).config!.description = "Admin panel\nadmin password: hunter2-very-secret\napi_key = abcd1234efgh5678";
    const [f] = byRule(runRules(s), "secret-in-notes");
    expect(f?.details).toEqual(["Line 2 looks like it contains a password.", "Line 3 looks like it contains an API key, token or secret."]);
    expect(JSON.stringify(f)).not.toContain("hunter2");
    expect(JSON.stringify(f)).not.toContain("abcd1234");
  });

  test("storage at 90% is high and at 96% critical, reported once per physical store", () => {
    const s = lab();
    for (const pct of [0.9, 0.96]) {
      for (const c of s.connections) {
        for (const { entries } of c.storage.byNode) {
          for (const e of entries ?? []) if (e.storage === "local-lvm" && c.id === "pve2") e.used = Math.floor(Number(e.total) * pct);
        }
      }
      const found = byRule(runRules(s), "storage-nearly-full");
      expect(found.map((f) => [f.target.label, f.severity])).toEqual([["local-lvm on server-b", pct === 0.9 ? "high" : "critical"]]);
    }
  });

  test("a store seen under several IDs is reported once, naming every ID", () => {
    const s = lab();
    // Fill the NAS behind server-a's PBS storage. Every entry reporting the same
    // size and usage is that same filesystem, as on the real NAS.
    const entries = s.connections.flatMap((c) => c.storage.byNode.flatMap((b) => b.entries ?? []));
    const pbs = conn(s, "pve1").storage.byNode[0]!.entries!.find((e) => e.storage === "store-3")!;
    const [total, used] = [pbs.total, pbs.used];
    for (const e of entries) if (e.total === total && e.used === used) e.used = Math.floor(Number(total) * 0.9);
    const [f, ...rest] = byRule(runRules(s), "storage-nearly-full");
    expect(rest).toEqual([]);
    expect(f?.details[0]).toMatch(/configured as: .*store-3 on server-a.*store-5 on server-c/);
  });

  test("views of one NAS that differ by a few MB still count as one store, but separate hosts' local disks never merge", () => {
    const s = lab();
    const entries = s.connections.flatMap((c) => c.storage.byNode.flatMap((b) => b.entries ?? []));
    const pbs = conn(s, "pve1").storage.byNode[0]!.entries!.find((e) => e.storage === "store-3")!;
    const [total, used] = [Number(pbs.total), Number(pbs.used)];
    // PBS measures from inside its VM: a slightly different total and usage.
    pbs.total = total + 909_312;
    pbs.used = used - 16_000_000;
    for (const e of entries) if (Number(e.total) === total && Number(e.used) === used) e.used = Math.floor(total * 0.9);
    pbs.used = Math.floor(total * 0.9) - 16_000_000;
    const found = byRule(runRules(s), "storage-nearly-full");
    expect(found).toHaveLength(1);
    // Two hosts' "local" storages with identical numbers stay separate.
    const t2 = lab();
    const [a, b] = [conn(t2, "pve1"), conn(t2, "pve2")].map((c) => c.storage.byNode[0]!.entries!.find((e) => e.storage === "local")!);
    Object.assign(b!, { total: a!.total, used: Math.floor(Number(a!.total) * 0.9) });
    Object.assign(a!, { used: Math.floor(Number(a!.total) * 0.9) });
    expect(byRule(runRules(t2), "storage-nearly-full").map((f) => f.target.label)).toEqual(["local on server-a", "local on server-b"]);
  });

  test("certificates: the leaf warns at 30 days, the CA at 180", () => {
    const s = lab();
    const certs = conn(s, "pve1").nodes[0]!.certificates!;
    certs.find((c) => c.filename === "pve-ssl.pem")!.notafter = NOW + 10 * DAY;
    certs.find((c) => c.filename === "pve-root-ca.pem")!.notafter = NOW + 100 * DAY;
    const found = byRule(runRules(s), "certificate-expiring");
    expect(found.map((f) => [f.target.label, f.severity])).toEqual([
      ["node pve", "medium"],
      ["cluster CA on pve", "medium"],
    ]);
    expect(found[0]?.fix.commands[0]?.lines).toEqual(["pvecm updatecerts --force", "systemctl restart pveproxy"]);
  });

  test("a real duplicate IP across servers is reported with both holders", () => {
    const s = lab();
    const a = guest(s, "pve1", 101).agent!.networkInterfaces as Array<{ name: string; "ip-addresses": Array<{ "ip-address": string }> }>;
    const b = guest(s, "pve2", 100).agent!.networkInterfaces as typeof a;
    const lanA = a.find((i) => i.name === "enp6s18")!["ip-addresses"].find((x) => x["ip-address"].includes("."))!;
    const lanB = b.find((i) => i.name === "enp6s18")!["ip-addresses"].find((x) => x["ip-address"].includes("."))!;
    lanB["ip-address"] = lanA["ip-address"];
    const [f, ...rest] = byRule(runRules(s), "duplicate-ip");
    expect(rest).toEqual([]);
    expect(f?.details).toEqual([
      'server-a VM 101 "guest-02" on enp6s18 (reported by the guest agent)',
      'server-b VM 100 "guest-07" on enp6s18 (reported by the guest agent)',
    ]);
  });

  test("start at boot, guest agent, and Proxmox version rules", () => {
    const s = lab();
    guest(s, "pve1", 103).config!.onboot = 0;
    guest(s, "pve2", 101).config!.agent = "0";
    guest(s, "pve2", 102).agent = { status: "not-responding", reason: "QEMU guest agent is not running" };
    conn(s, "pve3").pveVersion = "8.2.4";
    const findings = runRules(s);
    expect(byRule(findings, "onboot-off").map((f) => f.fix.commands[0]?.lines)).toEqual([["pct set 103 --onboot 1"]]);
    expect(byRule(findings, "guest-agent-not-running").map((f) => f.summary)).toEqual([
      "The QEMU guest agent is turned off in the VM's options.",
      "The guest agent is enabled but isn't answering.",
    ]);
    expect(byRule(findings, "proxmox-security-update").map((f) => [f.target.label, f.severity])).toEqual([["server-c", "critical"]]);
  });

  test("backups kept only on the host's own disk are flagged", () => {
    const s = lab();
    for (const b of conn(s, "pve2").backups) if (b.vmid === 101) b.storage = "local";
    const [f] = byRule(runRules(s), "backups-only-local");
    expect(f?.target.label).toBe('VM 101 "guest-08"');
    expect(f?.summary).toContain("local (a directory on the node");
  });

  test("a directory inside a NAS mount doesn't count as local", () => {
    const s = lab();
    // Move server-c's CIFS mount, and a dir storage inside it, over to server-b.
    const config = conn(s, "pve3").storage.config!;
    const cifs = config.find((x) => x.type === "cifs")!;
    const inside = config.find((x) => x.type === "dir" && String(x.path).startsWith(`${cifs.path}/`))!;
    for (const b of conn(s, "pve2").backups) if (b.vmid === 101) b.storage = String(inside.storage);
    conn(s, "pve2").storage.config!.push(cifs, inside);
    expect(byRule(runRules(s), "backups-only-local")).toEqual([]);
  });

  test("the newest backup attempt failing is reported, older failures aren't", () => {
    const s = lab();
    const backups = conn(s, "pve2").backups;
    const newestOk = backups.filter((b) => b.vmid === 100 && b.status === "ok").sort((a, b) => b.taskStart - a.taskStart)[0]!;
    backups.push({ ...newestOk, status: "failed", error: "connection refused", taskStart: newestOk.taskStart + 3600, taskUpid: "UPID:fake" });
    const found = byRule(runRules(s), "last-backup-failed");
    expect(found.map((f) => [f.target.label, f.severity])).toEqual([['VM 100 "guest-07"', "medium"]]);
    expect(found[0]?.summary).toContain("failed: connection refused");
  });

  test("thresholds can be changed", () => {
    expect(byRule(runRules(FIXTURE, { snapshotMaxAgeDays: 365 }), "old-snapshot")).toEqual([]);
  });
});
