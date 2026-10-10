import { describe, expect, test } from "vitest";
import { parseVzdumpLog } from "../src/collect/vzdump-log.ts";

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
});
