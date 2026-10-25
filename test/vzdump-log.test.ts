import { describe, expect, test } from "vitest";
import { parseVzdumpLog, validArchive } from "../src/collect/vzdump-log.ts";

// Synthetic logs in the shape vzdump writes. No real lab data.
const task = { node: "pve", upid: "UPID:pve:0001:0002:6700AA00:vzdump::root@pam:", starttime: 1_760_061_601, endtime: 1_760_061_800 };

describe("parseVzdumpLog", () => {
  test("splits a multi-guest job into one record per guest, with failures", () => {
    const log = [
      "INFO: starting new backup job: vzdump 100 101 102 --storage nas --mode snapshot --compress zstd --notes-template '{{guestname}}' --node pve",
      "INFO: Starting Backup of VM 100 (qemu)",
      "INFO: Backup started at 2026-10-10 02:00:01",
      "INFO: status = running",
      "INFO: VM Name: web",
      "INFO: creating vzdump archive '/mnt/pve/nas/dump/vzdump-qemu-100-2026_10_10-02_00_01.vma.zst'",
      "INFO: archive file size: 1.23GB",
      "INFO: Finished Backup of VM 100 (00:01:23)",
      "INFO: Backup finished at 2026-10-10 02:01:24",
      "INFO: Starting Backup of VM 101 (lxc)",
      "INFO: Backup started at 2026-10-10 02:01:24",
      "INFO: CT Name: dns",
      "INFO: creating vzdump archive '/mnt/pve/nas/dump/vzdump-lxc-101-2026_10_10-02_01_24.tar.zst'",
      "ERROR: Backup of VM 101 failed - command 'tar' failed: exit code 2",
      "ERROR: Backup of VM 102 failed - unable to find configuration file for VM 102 on node 'pve'",
      "INFO: Backup job finished with errors",
      "TASK ERROR: job errors",
    ];
    const parsed = parseVzdumpLog(log, task);
    expect(parsed.map((b) => [b.vmid, b.guestType, b.status, b.storage, b.target])).toEqual([
      [100, "qemu", "ok", "nas", "file"],
      [101, "lxc", "failed", "nas", "file"],
      [102, "qemu", "failed", "nas", null],
    ]);
    expect(parsed[0]).toMatchObject({
      guestName: "web",
      archive: "/mnt/pve/nas/dump/vzdump-qemu-100-2026_10_10-02_00_01.vma.zst",
      archiveSize: "1.23GB",
      startedAtLocal: "2026-10-10 02:00:01",
      duration: "00:01:23",
      node: "pve",
      taskUpid: task.upid,
      taskStart: task.starttime,
      taskEnd: task.endtime,
    });
    expect(parsed[1]).toMatchObject({ guestName: "dns", error: "command 'tar' failed: exit code 2" });
  });

  test("reads Proxmox Backup Server snapshots", () => {
    const log = [
      "INFO: starting new backup job: vzdump 200 --mode snapshot --storage pbs-main --node pve",
      "INFO: Starting Backup of VM 200 (qemu)",
      "INFO: creating Proxmox Backup Server archive 'vm/200/2026-10-10T02:00:01Z'",
      "INFO: Finished Backup of VM 200 (00:00:30)",
    ];
    expect(parseVzdumpLog(log, task)).toMatchObject([
      { vmid: 200, status: "ok", storage: "pbs-main", target: "pbs", archive: "vm/200/2026-10-10T02:00:01Z" },
    ]);
  });

  test("leaves an interrupted backup as unknown, and storage null when the log doesn't name one", () => {
    const log = ["INFO: starting new backup job: vzdump 300 --mode stop", "INFO: Starting Backup of VM 300 (qemu)"];
    expect(parseVzdumpLog(log, task)).toMatchObject([{ vmid: 300, status: "unknown", storage: null }]);
  });

  // The log also carries the guest's own output (tar warnings name files inside a container),
  // so text a guest controls must never become an archive name or a backup record.
  describe("text from inside the guest", () => {
    const lines = (...guestOutput: string[]) => [
      "INFO: starting new backup job: vzdump 100 101 --storage nas --mode snapshot",
      "INFO: Starting Backup of VM 100 (lxc)",
      "INFO: CT Name: web",
      ...guestOutput,
      "INFO: creating vzdump archive '/mnt/pve/nas/dump/vzdump-lxc-100-2026_10_10-02_00_01.tar.zst'",
      "INFO: Finished Backup of VM 100 (00:00:19)",
    ];

    test("can't replace the archive name that goes into the restore command", () => {
      const planted = "INFO: tar: ./tmp/creating vzdump archive '/x/$(touch pwned)': file changed as we read it";
      const exact = "INFO: creating vzdump archive '/mnt/pve/nas/dump/vzdump-lxc-100-$(touch pwned).tar'";
      const [b] = parseVzdumpLog(lines(planted, exact), task);
      expect(b?.archive).toBe("/mnt/pve/nas/dump/vzdump-lxc-100-2026_10_10-02_00_01.tar.zst");
    });

    test("can't create a backup record for another guest", () => {
      const fake = ["INFO: Starting Backup of VM 101 (qemu)", "INFO: creating Proxmox Backup Server archive 'vm/101/2026-10-10T02:00:00Z'", "INFO: Finished Backup of VM 101 (00:00:01)"];
      const parsed = parseVzdumpLog(lines(...fake), task);
      expect(parsed.map((b) => [b.vmid, b.status])).toEqual([[100, "ok"]]);
      // Nor one for a guest the job didn't list, even between guests.
      const after = [...lines(), "INFO: Starting Backup of VM 999 (qemu)", "INFO: Finished Backup of VM 999 (00:00:01)"];
      expect(parseVzdumpLog(after, task).map((b) => b.vmid)).toEqual([100]);
    });

    test("a huge line doesn't stall the parser", () => {
      const long = `ERROR: Backup of VM 100 failed - disk full${" ".repeat(1_000_000)}x`;
      const started = performance.now();
      const [b] = parseVzdumpLog([...lines().slice(0, 3), long], task);
      expect(performance.now() - started).toBeLessThan(200);
      expect(b).toMatchObject({ status: "failed", error: "disk full" });
    });
  });

  test("only vzdump's own names for this guest count as archives", () => {
    expect(validArchive("/mnt/pve/nas/dump/vzdump-qemu-101-2026_10_10-02_30_24.vma.zst", "file", 101, "qemu")).toBe(true);
    expect(validArchive("/mnt/pve/nas/dump/vzdump-qemu-101-2026_10_10-02_30_24.vma.zst", "file", 102, "qemu")).toBe(false);
    expect(validArchive("/mnt/pve/nas/dump/vzdump-lxc-101-2026_10_10-02_30_24.tar", "file", 101, "qemu")).toBe(false);
    expect(validArchive("/mnt/a b/vzdump-qemu-101-2026_10_10-02_30_24.vma", "file", 101, "qemu")).toBe(false);
    expect(validArchive("/mnt/../etc/vzdump-qemu-101-2026_10_10-02_30_24.vma", "file", 101, "qemu")).toBe(false);
    expect(validArchive("vm/101/2026-10-10T02:30:24Z", "pbs", 101, "qemu")).toBe(true);
    expect(validArchive("ct/101/2026-10-10T02:30:24Z", "pbs", 101, "qemu")).toBe(false);
    expect(validArchive("vm/101/2026-10-10T02:30:24Z;id", "pbs", 101, "qemu")).toBe(false);
  });
});
