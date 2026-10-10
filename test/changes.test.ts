import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { diffScans, type Change } from "../src/changes/diff.ts";
import { formatChangesMarkdown, formatChangesText } from "../src/changes/format.ts";
import { runRules } from "../src/rules/index.ts";
import { scrubSnapshots } from "../src/scrub.ts";
import type { GuestSnapshot, Snapshot } from "../src/snapshot.ts";

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/lab.scrubbed.json", import.meta.url), "utf8")) as Snapshot;
const GiB = 1024 ** 3;

/** The fixture as "before", a modified copy six hours later as "after". */
function diff(modify: (after: Snapshot) => void, before: Snapshot = FIXTURE) {
  const after = structuredClone(before);
  after.scannedAt = new Date(Date.parse(before.scannedAt) + 6 * 3600_000).toISOString();
  modify(after);
  return diffScans(before, after, runRules(before), runRules(after));
}
const conn = (s: Snapshot, id: string) => s.connections.find((c) => c.id === id)!;
const guest = (s: Snapshot, connId: string, vmid: number): GuestSnapshot => conn(s, connId).guests.find((g) => g.vmid === vmid)!;
const labChanges = (changes: Change[]) => changes.filter((c) => !c.kind.startsWith("finding"));

describe("diffScans", () => {
  test("two identical scans have no changes", () => {
    const set = diff(() => {});
    expect(set.changes).toEqual([]);
    expect(formatChangesText(set)).toContain("Nothing else changed.");
  });

  test("resized, moved and reconfigured guests", () => {
    const { changes } = diff((s) => {
      const vm = guest(s, "pve1", 101);
      vm.resource.maxmem = 16 * GiB;
      vm.resource.maxcpu = 4;
      vm.config!.scsi0 = String(vm.config!.scsi0).replace(/size=\d+G/, "size=120G");
      vm.config!.scsi1 = "local-lvm:vm-101-disk-9,size=20G";
      vm.config!.net0 = `${vm.config!.net0},tag=30`;
      vm.config!.onboot = 0;
      vm.config!.description = "now documented";
    });
    const [c, ...rest] = labChanges(changes);
    expect(rest).toEqual([]);
    expect(c).toMatchObject({ kind: "guest", connectionName: "server-a", label: 'VM 101 "guest-02"' });
    expect(c?.fields.map((f) => f.field)).toEqual(["vCPU", "RAM", "disk scsi0", "disk scsi1", "NIC net0", "start at boot", "notes"]);
    expect(c?.summary).toContain("RAM 8.0 GiB → 16.0 GiB");
    expect(c?.summary).toContain("disk scsi0 80.0 GiB → 120 GiB");
    expect(c?.summary).toContain("VLAN 30");
    expect(c?.summary).toContain("notes edited");
    expect(c?.summary).not.toContain("now documented"); // notes content never appears
  });

  test("migration, power state, IPs, OS and snapshots", () => {
    const { changes } = diff((s) => {
      const vm = guest(s, "pve2", 100);
      vm.status = "stopped";
      vm.node = "node-9";
      const lan = (vm.agent!.networkInterfaces as Array<{ name: string; "ip-addresses": Array<{ "ip-address": string }> }>)
        .find((i) => i.name === "enp6s18")!["ip-addresses"].find((a) => a["ip-address"].includes("."))!;
      lan["ip-address"] = "10.77.9.9";
      (vm.agent!.osInfo as Record<string, string>)["pretty-name"] = "Ubuntu 26.04 LTS";
      vm.snapshots = [{ name: "pre-upgrade", snaptime: 1 }];
    });
    const fields = labChanges(changes)[0]?.fields.map((f) => `${f.field}: ${f.from} → ${f.to}`);
    expect(fields).toEqual(
      expect.arrayContaining([
        "status: running → stopped",
        "node: node-1 → node-9",
        "OS: Ubuntu 24.04.5 LTS → Ubuntu 26.04 LTS",
        'snapshot:  → "pre-upgrade" taken',
      ]),
    );
    expect(fields?.find((f) => f.startsWith("IP:"))).toMatch(/→ .*10\.77\.9\.9/);
  });

  test("IPs aren't compared when the guest agent didn't answer in one of the scans", () => {
    const { changes } = diff((s) => {
      guest(s, "pve2", 100).agent = { status: "not-responding", reason: "QEMU guest agent is not running" };
    });
    expect(labChanges(changes)).toEqual([]);
  });

  test("guests added, removed, and a VMID reused by a new VM", () => {
    const { changes } = diff((s) => {
      const c = conn(s, "pve3");
      const clone = structuredClone(c.guests[0]!);
      clone.vmid = 300;
      clone.name = "guest-new";
      c.guests.push(clone);
      c.guests = c.guests.filter((g) => g.vmid !== 202);
      const reused = guest(s, "pve1", 101);
      reused.config!.meta = "creation-qemu=10.0.2,ctime=1999999999";
    });
    expect(labChanges(changes).map((c) => `${c.kind} ${c.label}`)).toEqual([
      'guest-removed VM 101 "guest-02"',
      'guest-added VM 101 "guest-02"',
      'guest-added VM 300 "guest-new"',
      'guest-removed VM 202 "guest-12"',
    ]);
  });

  test("node upgrade, new kernel and reboot", () => {
    const { changes } = diff((s) => {
      const status = conn(s, "pve1").nodes[0]!.status!;
      status.pveversion = "pve-manager/9.3.1/abcdef";
      status.kversion = "Linux 7.1.2-1-pve #1 SMP PREEMPT_DYNAMIC";
      status.uptime = 600;
    });
    expect(labChanges(changes)).toEqual([
      expect.objectContaining({ kind: "node", label: "node pve", summary: "Proxmox 9.2.21 → 9.3.1; kernel 7.0.14-20-pve → 7.1.2-1-pve; rebooted (up 0h 10m)" }),
    ]);
  });

  test("storage usage jumps of 5 points or more, and storage added", () => {
    const { changes } = diff((s) => {
      const entry = conn(s, "pve2").storage.byNode[0]!.entries!.find((e) => e.storage === "local-lvm")!;
      entry.used = Number(entry.used) + Number(entry.total) * 0.06;
      conn(s, "pve2").storage.config!.push({ storage: "new-nfs", type: "nfs", content: "backup" });
    });
    expect(labChanges(changes).map((c) => `${c.label}: ${c.summary}`)).toEqual(["new-nfs: Storage added.", "local-lvm: Usage 13% → 19%."]);
  });

  test("backup job edits, and the coverage change they cause", () => {
    const { changes } = diff((s) => {
      for (const job of conn(s, "pve3").backupJobs!) if (job.storage === "store-5") job.enabled = 1;
    });
    const jobs = labChanges(changes).filter((c) => c.kind === "backup-job");
    expect(jobs).toHaveLength(1);
    expect(jobs[0]?.summary).toBe("enabled no → yes");
    expect(labChanges(changes).filter((c) => c.kind === "guest").every((c) => c.summary.startsWith("backup jobs none → "))).toBe(true);
    // Enabling the job resolves the "not in any backup job" findings on server-c.
    const resolved = changes.filter((c) => c.kind === "finding-resolved");
    expect(resolved.map((c) => c.summary)).toEqual(Array(4).fill("Not in any backup job: resolved."));
  });

  test("a server that stops answering is reported, and its guests aren't marked removed", () => {
    const { changes } = diff((s) => {
      Object.assign(conn(s, "pve2"), { status: "failed", failure: "Couldn't connect to 10.77.0.74:8006: connect ECONNREFUSED.", guests: [] });
    });
    expect(labChanges(changes)).toEqual([
      expect.objectContaining({ kind: "connection", connectionName: "server-b", summary: "Scan failed: Couldn't connect to 10.77.0.74:8006: connect ECONNREFUSED." }),
    ]);
  });

  test("findings opened, and backups that ran in between are counted", () => {
    const set = diff((s) => {
      guest(s, "pve1", 104).config!.onboot = 0;
      const b = conn(s, "pve1").backups.find((x) => x.status === "ok")!;
      conn(s, "pve1").backups.push({ ...b, taskStart: Date.parse(s.scannedAt) / 1000 - 60, taskEnd: Date.parse(s.scannedAt) / 1000 - 30 });
    });
    expect(set.changes.filter((c) => c.kind === "finding-opened").map((c) => [c.label, c.severity])).toEqual([['CT 104 "guest-05"', "low"]]);
    expect(set.newBackups).toBe(1);
    expect(formatChangesText(set)).toMatch(/1 finding opened · 1 guest changed · 1 new backup/);
    expect(formatChangesMarkdown(set).join("\n")).toContain('| server-a | + | CT 104 "guest-05" | **low** Start at boot off:');
  });

  test("redacted scans scrubbed together still line up", () => {
    const before = structuredClone(FIXTURE);
    const after = structuredClone(FIXTURE);
    after.connections[0]!.host = "192.168.1.250";
    before.connections[0]!.host = "192.168.1.250";
    const { snapshots } = scrubSnapshots([after, before], "share");
    expect(snapshots[0]!.connections[0]!.host).toBe(snapshots[1]!.connections[0]!.host);
    expect(diffScans(snapshots[1]!, snapshots[0]!, [], []).changes).toEqual([]);
  });
});
