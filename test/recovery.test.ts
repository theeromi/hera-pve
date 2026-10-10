import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { buildRecoverySheet, recoveryMarkdown } from "../src/recovery/sheet.ts";
import { Lab } from "../src/rules/lab.ts";
import type { Snapshot } from "../src/snapshot.ts";

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/lab.scrubbed.json", import.meta.url), "utf8")) as Snapshot;
const lab = new Lab(FIXTURE);
const sheetFor = (connId: string, vmid: number, s: Snapshot = FIXTURE, l: Lab = lab) => {
  const conn = l.connections.find((c) => c.id === connId)!;
  return buildRecoverySheet(l, conn, conn.guests.find((g) => g.vmid === vmid)!, { purpose: "Dashboards", owner: "me", updatedAt: "" });
};

describe("recovery sheets", () => {
  test("a VM backed up to PBS gets the real restore command and the PBS details", () => {
    const sheet = sheetFor("pve1", 101);
    expect(sheet.backup).toMatchObject({ storage: "store-3", target: "pbs" });
    expect(sheet.backup?.volid).toMatch(/^store-3:backup\/vm\/101\/2026-10-10T\d\d:\d\d:\d\dZ$/);
    const restore = sheet.steps.find((s) => s.title === "Restore over the original ID")!;
    expect(restore.lines).toEqual([`qmrestore ${sheet.backup!.volid} 101 --storage local-lvm --force`]);
    expect(sheet.pbs).toMatchObject({ storage: "store-3", server: "10.77.0.50" });
    expect(sheet.steps.at(-1)?.lines[0]).toMatch(/^pvesm add pbs store-3 --server 10\.77\.0\.50 --datastore \S+ .*--password '<password>'$/);
  });

  test("warns when the backup server runs on the same host", () => {
    expect(sheetFor("pve1", 101).warnings.join("\n")).toContain('The backup server (10.77.0.50) is VM 102 "guest-03" on this same host.');
    expect(sheetFor("pve2", 100).warnings.join("\n")).not.toContain("same host");
  });

  test("containers restore with pct, and a copy alongside uses a fresh ID and MACs", () => {
    const sheet = sheetFor("pve1", 100);
    expect(sheet.hardware.kind).toBe("Container");
    expect(sheet.steps.find((s) => s.title === "Restore over the original ID")?.lines[0]).toMatch(/^pct restore 100 store-3:backup\/ct\/100\/\S+ --storage local-lvm --force$/);
    const copy = sheet.steps.find((s) => s.title.startsWith("Or: restore a copy"))!;
    expect(copy.lines[0]).toBe("NEWID=$(pvesh get /cluster/nextid)");
    expect(copy.lines[1]).toContain("--unique");
  });

  test("a guest with no backup says so and offers the backup command instead", () => {
    const sheet = sheetFor("pve1", 102);
    expect(sheet.backup).toBeNull();
    expect(sheet.warnings[0]).toMatch(/^No successful backup in the last 60 days/);
    // Never to store-3: that's the PBS this guest runs.
    expect(sheet.steps).toEqual([expect.objectContaining({ title: "Take a backup now", lines: ["vzdump 102 --storage store-1 --mode snapshot"] })]);
    expect(sheet.checks.join("\n")).toContain("This is your backup server");
  });

  test("a backup on the host's own disk carries a warning", () => {
    const s = structuredClone(FIXTURE);
    for (const b of s.connections[1]!.backups) if (b.vmid === 101) Object.assign(b, { storage: "local", target: "file", archive: "/var/lib/vz/dump/vzdump-qemu-101-2026_10_10-01_00_00.vma.zst" });
    const sheet = sheetFor("pve2", 101, s, new Lab(s));
    expect(sheet.backup?.volid).toBe("local:backup/vzdump-qemu-101-2026_10_10-01_00_00.vma.zst");
    expect(sheet.warnings.join("\n")).toContain("If server-b itself is lost, so is the backup.");
  });

  test("network cards list their bridge, MAC and live IPs", () => {
    const [nic] = sheetFor("pve2", 100).network;
    expect(nic).toMatchObject({ key: "net0", bridge: "vmbr0", model: "virtio" });
    expect(nic?.mac).toMatch(/^02:00:00:00:[0-9A-F]{2}:[0-9A-F]{2}$/);
    expect(nic?.ips.length).toBeGreaterThan(0);
  });

  test("the Markdown version is printable and complete", () => {
    const md = recoveryMarkdown(sheetFor("pve1", 101));
    expect(md).toMatch(/^# Recovery sheet: VM 101 "guest-02" on server-a/);
    for (const heading of ["## What it is", "## Newest backup", "## Before you start", "## Restore", "## After restoring, check"]) expect(md).toContain(heading);
    expect(md).toContain("- **Purpose:** Dashboards");
    expect(md).toContain("- [ ] It boots and shows as running");
  });
});
