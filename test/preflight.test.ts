import { describe, expect, test } from "vitest";
import { AccessTracker } from "../src/collect/access.ts";
import { checkPrivileges, versionWarnings } from "../src/collect/preflight.ts";
import { agentEnabled } from "../src/collect/scan-connection.ts";

const AUDITOR_9 = {
  "/": { "Datastore.Audit": 1, "Mapping.Audit": 1, "Pool.Audit": 1, "SDN.Audit": 1, "Sys.Audit": 1, "VM.Audit": 1, "VM.GuestAgent.Audit": 1 },
  "/vms": { "VM.Audit": 1, "VM.GuestAgent.Audit": 1 },
};

describe("checkPrivileges", () => {
  test("PVEAuditor on 9.x passes", () => {
    expect(checkPrivileges(AUDITOR_9, 9).extra).toEqual([]);
  });

  test("VM.GuestAgent.Audit doesn't exist on 8.x, so it isn't accepted there", () => {
    expect(checkPrivileges(AUDITOR_9, 8).extra).toEqual(["VM.GuestAgent.Audit"]);
  });

  test("any non-audit privilege on any path is refused", () => {
    const perms = { ...AUDITOR_9, "/vms/100": { "VM.Monitor": 1, "VM.PowerMgmt": 0 }, "/storage/nas": { "Datastore.AllocateSpace": 1 } };
    expect(checkPrivileges(perms, 9).extra).toEqual(["Datastore.AllocateSpace", "VM.Monitor", "VM.PowerMgmt"]);
  });
});

describe("versionWarnings", () => {
  test("warns about CVE-2024-21545 before 8.2.7", () => {
    expect(versionWarnings("8.2.4")[0]).toContain("CVE-2024-21545");
    expect(versionWarnings("8.1.10")[0]).toContain("CVE-2024-21545");
  });

  test("is quiet on fixed and current versions", () => {
    expect(versionWarnings("8.2.7")).toEqual([]);
    expect(versionWarnings("9.2.21")).toEqual([]);
  });

  test("flags end-of-life releases", () => {
    expect(versionWarnings("7.4.3")[0]).toContain("end-of-life");
  });
});

describe("agentEnabled", () => {
  test.each([
    [undefined, false],
    ["0", false],
    ["1", true],
    ["1,type=virtio", true],
    ["enabled=1,fstrim_cloned_disks=1", true],
    ["fstrim_cloned_disks=1,enabled=0", false],
  ])("%s -> %s", (value, expected) => {
    expect(agentEnabled(value)).toBe(expected);
  });
});

describe("AccessTracker", () => {
  test("summarizes ok, partial, forbidden and skipped groups", () => {
    const access = new AccessTracker();
    access.record("certificates", "ok");
    access.record("guestAgent", "ok");
    access.record("guestAgent", "forbidden");
    access.record("vzdumpTasks", "forbidden");
    access.note("lxcInterfaces", "skipped", "no running containers");
    const summary = access.summary();
    expect(summary.certificates.status).toBe("ok");
    expect(summary.guestAgent.status).toBe("partial");
    expect(summary.vzdumpTasks.status).toBe("forbidden");
    expect(summary.lxcInterfaces).toMatchObject({ status: "skipped", reason: "no running containers" });
    expect(summary.backupJobs.status).toBe("skipped");
  });
});
