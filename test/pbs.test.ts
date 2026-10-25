import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { checkPbsPrivileges, pbsTokenProblem, pbsTokenWarnings } from "../src/collect/preflight-pbs.ts";
import { buildRecoverySheet } from "../src/recovery/sheet.ts";
import { scrubSnapshot } from "../src/scrub.ts";
import { runRules } from "../src/rules/index.ts";
import { Lab, parseArchiveName, pbsBackupName, pbsUpidStart } from "../src/rules/lab.ts";
import type { Finding } from "../src/rules/types.ts";
import type { BackupServerSnapshot, Raw, Snapshot } from "../src/snapshot.ts";

// The scrubbed dev lab backs up to one PBS (10.77.0.50): server-a to datastore-1's
// root namespace, server-b and server-c to namespace datastore-2. These tests add
// that backup server's own view, built from the fixture's backup history.
const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/lab.scrubbed.json", import.meta.url), "utf8")) as Snapshot;
const NOW = Math.floor(Date.parse(FIXTURE.scannedAt) / 1000);
const DAY = 86_400;
const FINGERPRINT = FIXTURE.connections[0]!.storage.config!.find((s) => s.type === "pbs")!.fingerprint as string;

const upid = (time: number, type: string, id: string) => `UPID:pbs:00000001:00000002:00000003:${time.toString(16).toUpperCase()}:${type}:${id}:root@pam:`;

/** A backup as /admin/datastore/{store}/snapshots lists it. */
function snap(archive: string, ns: string, verification?: "ok" | "failed", comment = ""): Raw & { ns: string } {
  const { type, id, time } = parseArchiveName(archive)!;
  return {
    ns,
    "backup-type": type,
    "backup-id": id,
    "backup-time": time,
    comment,
    owner: "[scrubbed]",
    size: 1_000_000,
    ...(verification ? { verification: { state: verification, upid: upid(time + 3600, "verify_snapshot", "x") } } : {}),
  };
}

/** The PBS's view: every backup the fixture's history says was made, all verified. */
function backupServer(): BackupServerSnapshot {
  const history = FIXTURE.connections.flatMap((c) =>
    c.backups.filter((b) => b.target === "pbs" && b.status === "ok" && b.archive).map((b) => ({ conn: c, b })),
  );
  const nsOf = (connId: string, storage: string | null) => {
    const cfg = FIXTURE.connections.find((c) => c.id === connId)!.storage.config!.find((s) => s.storage === storage)!;
    return { datastore: String(cfg.datastore), ns: String(cfg.namespace ?? "") };
  };
  const snapshots = (store: string) =>
    history
      .filter(({ conn, b }) => nsOf(conn.id, b.storage).datastore === store)
      .map(({ conn, b }) => snap(b.archive!, nsOf(conn.id, b.storage).ns, "ok", b.guestName))
      .filter((s, i, all) => all.findIndex((o) => o.ns === s.ns && o["backup-time"] === s["backup-time"] && o["backup-id"] === s["backup-id"]) === i);
  return {
    id: "pbs1",
    name: "pbs",
    host: "10.77.0.50",
    port: 8007,
    tlsMode: "fingerprint",
    status: "ok",
    version: "4.0.14",
    fingerprint: FINGERPRINT,
    token: { id: "hera-audit@pbs!scan", privileges: ["Datastore.Audit", "Sys.Audit"] },
    warnings: [],
    nodeStatus: null,
    datastores: ["datastore-1", "datastore-3"].map((name) => ({
      name,
      config: { name, "gc-schedule": "daily" },
      usage: null,
      gc: { upid: upid(NOW - DAY, "garbage_collection", name) },
      namespaces: name === "datastore-1" ? ["", "datastore-2"] : [""],
      snapshots: snapshots(name),
    })),
    jobs: { verify: [{ id: "v1", store: "datastore-1", schedule: "daily" }, { id: "v3", store: "datastore-3", schedule: "daily" }], prune: [], sync: [] },
    errors: [],
  };
}

function withPbs(change: (pbs: BackupServerSnapshot, s: Snapshot) => void = () => {}): Snapshot {
  const s = structuredClone(FIXTURE);
  const pbs = backupServer();
  change(pbs, s);
  s.backupServers = [pbs];
  return s;
}

const byRule = (findings: Finding[], ruleId: string) => findings.filter((f) => f.ruleId === ruleId);
const datastore = (pbs: BackupServerSnapshot, name: string) => pbs.datastores.find((d) => d.name === name)!;

describe("linking Proxmox VE to its backup server", () => {
  test("names, times and task ids round-trip", () => {
    expect(parseArchiveName("vm/101/2026-10-10T02:30:24Z")).toEqual({ type: "vm", id: "101", time: Date.parse("2026-10-10T02:30:24Z") / 1000 });
    expect(pbsBackupName(parseArchiveName("ct/100/2026-10-10T02:30:05Z")!)).toBe("ct/100/2026-10-10T02:30:05Z");
    expect(pbsUpidStart(upid(1791599405, "verify_snapshot", "x"))).toBe(1791599405);
  });

  test("finds each guest's backups on the server, matched by fingerprint, namespace, ID and name", () => {
    const lab = new Lab(withPbs());
    const a = lab.connections.find((c) => c.id === "pve1")!;
    const b = lab.connections.find((c) => c.id === "pve2")!;
    // Both servers have a VM 101, in different namespaces: each sees only its own.
    const a101 = lab.pbsBackupsFor(a, a.guests.find((g) => g.vmid === 101)!);
    const b101 = lab.pbsBackupsFor(b, b.guests.find((g) => g.vmid === 101)!);
    expect(a101.length).toBeGreaterThan(0);
    expect(b101.length).toBeGreaterThan(0);
    expect(a101.every((x) => x.ns === "")).toBe(true);
    expect(b101.every((x) => x.ns === "datastore-2")).toBe(true);
    const newest = a.backups.filter((x) => x.vmid === 101 && x.status === "ok").sort((x, y) => y.taskStart - x.taskStart)[0]!;
    expect(lab.onPbs(a, newest)?.backup?.verification).toBe("ok");
  });

  test("a fully healthy backup server adds no findings", () => {
    const before = runRules(FIXTURE).map((f) => f.key);
    expect(runRules(withPbs()).map((f) => f.key)).toEqual(before);
  });

  test("the newest backup failing verification is High, and points at the last good one", () => {
    const findings = runRules(
      withPbs((pbs) => {
        const ds = datastore(pbs, "datastore-1");
        const newest = ds.snapshots!.filter((s) => s.ns === "" && s["backup-id"] === "101").sort((x, y) => Number(y["backup-time"]) - Number(x["backup-time"]))[0]!;
        newest.verification = { state: "failed", upid: upid(Number(newest["backup-time"]) + 60, "verify_snapshot", "x") };
      }),
    );
    const [f] = byRule(findings, "backup-verify-failed");
    expect(f).toMatchObject({ severity: "high", target: { connectionId: "pve1", id: "101" } });
    expect(f!.details.join(" ")).toMatch(/newest backup that passed verification is from/);
    expect(f!.fix.commands[0]!.lines[0]).toBe("vzdump 101 --storage store-3 --mode snapshot");
  });

  test("a backup Proxmox VE made that's no longer on the server is High", () => {
    const findings = runRules(
      withPbs((pbs) => {
        const ds = datastore(pbs, "datastore-1");
        ds.snapshots = ds.snapshots!.filter((s) => !(s.ns === "" && s["backup-type"] === "ct" && s["backup-id"] === "103"));
      }),
    );
    const [f] = byRule(findings, "newest-backup-missing");
    expect(f).toMatchObject({ severity: "high", target: { connectionId: "pve1", id: "103" } });
    expect(f!.summary).toMatch(/^Its newest backup, ct\/103\/\S+ from .*, is no longer on pbs, datastore datastore-1\.$/);
    expect(f!.details[0]).toBe("No backup of this guest is left there.");
  });

  test("datastores without verification or garbage collection get Medium findings", () => {
    const findings = runRules(
      withPbs((pbs) => {
        pbs.jobs.verify = pbs.jobs.verify!.filter((j) => j.store !== "datastore-3");
        datastore(pbs, "datastore-3").config = { name: "datastore-3" };
        datastore(pbs, "datastore-1").gc = { upid: upid(NOW - 30 * DAY, "garbage_collection", "datastore-1") };
      }),
    );
    expect(byRule(findings, "pbs-verify-not-scheduled").map((f) => [f.severity, f.target.connectionName, f.target.label])).toEqual([["medium", "pbs", "datastore datastore-3"]]);
    expect(byRule(findings, "pbs-gc-not-running").map((f) => f.summary)).toEqual([
      expect.stringMatching(/^Garbage collection on datastore datastore-1 last ran 30 days ago\.$/),
      "Datastore datastore-3 has no garbage collection schedule.",
    ]);
  });

  test("verifying new backups on arrival counts as verified", () => {
    const findings = runRules(
      withPbs((pbs) => {
        pbs.jobs.verify = [];
        for (const ds of pbs.datastores) ds.config = { ...ds.config, "verify-new": true };
      }),
    );
    expect(byRule(findings, "pbs-verify-not-scheduled")).toEqual([]);
  });
});

describe("backups that collide in one backup group", () => {
  // server-b's VM 101 moves out of its namespace into datastore-1's root, where server-a's VM 101 already backs up.
  const colliding = () => {
    const s = structuredClone(FIXTURE);
    delete s.connections.find((c) => c.id === "pve2")!.storage.config!.find((x) => x.storage === "store-5")!.namespace;
    return s;
  };

  test("is High for both guests, from Proxmox VE's config alone", () => {
    const findings = byRule(runRules(colliding()), "pbs-backups-collide");
    expect(findings.map((f) => [f.target.connectionName, f.target.id])).toEqual([
      ["server-a", "101"],
      ["server-b", "101"],
    ]);
    expect(findings[0]!.summary).toMatch(/^Backs up into vm\/101 in datastore datastore-1 \(root namespace\) on 10\.77\.0\.50, the same backup group as VM 101 "guest-08" on server-b\.$/);
    expect(findings[1]!.fix.commands[0]!.lines).toEqual(["pvesm set store-5 --namespace server-b"]);
  });

  test("separate namespaces don't collide", () => {
    expect(byRule(runRules(FIXTURE), "pbs-backups-collide")).toEqual([]);
  });

  test("recovery sheets stop trusting the server's listing, which mixes both guests' backups", () => {
    const s = colliding();
    s.backupServers = [backupServer()];
    const lab = new Lab(s);
    const a = lab.connections.find((c) => c.id === "pve1")!;
    const sheet = buildRecoverySheet(lab, a, a.guests.find((g) => g.vmid === 101)!);
    expect(sheet.warnings[0]).toMatch(/^VM 101 "guest-08" on server-b backs up into the same backup group, so this sheet only uses backups server-a's own task log names/);
    expect(sheet.backup?.verifiedFallback).toBeUndefined();
    // The backup it does restore is the one server-a's own log names.
    expect(sheet.backup?.archive).toBe(a.backups.filter((b) => b.vmid === 101 && b.status === "ok").sort((x, y) => y.taskStart - x.taskStart)[0]!.archive);
  });

  test("a backup note must name the guest as a whole word", () => {
    const s = withPbs((pbs) => {
      for (const snap of pbs.datastores[0]!.snapshots!) if (snap["backup-id"] === "101" && snap.ns === "") snap.comment = "guest-022";
    });
    const lab = new Lab(s);
    const a = lab.connections.find((c) => c.id === "pve1")!;
    expect(lab.pbsBackupsFor(a, a.guests.find((g) => g.vmid === 101)!)).toEqual([]); // "guest-022" isn't "guest-02"
  });
});

describe("the backup server's read-only check", () => {
  test("accepts the Audit role and refuses anything that can read backup contents or change things", () => {
    expect(checkPbsPrivileges({ "/": { "Sys.Audit": 1, "Datastore.Audit": 1 }, "/datastore/x": { "Datastore.Audit": 0 } })).toEqual({
      privileges: ["Datastore.Audit", "Sys.Audit"],
      extra: [],
    });
    expect(checkPbsPrivileges({ "/datastore/x": { "Datastore.Read": 1, "Datastore.Prune": 1, "Datastore.Audit": 1 } }).extra).toEqual([
      "Datastore.Prune",
      "Datastore.Read",
    ]);
  });

  test("a token with no permissions of its own is refused, with the commands for a dedicated user", () => {
    // As seen on the dev lab: a root@pam token without an ACL entry holds nothing at all.
    const problem = pbsTokenProblem("root@pam!x", [], []);
    expect(problem).toMatch(/^Token root@pam!x has no permissions/);
    expect(problem).toContain("proxmox-backup-manager acl update / DatastoreAudit --auth-id 'hera-audit@pbs!scan'");
    expect(pbsTokenProblem("hera-audit@pbs!scan", ["Datastore.Audit", "Sys.Audit"], [])).toBe("");
    expect(pbsTokenProblem("hera-audit@pbs!scan", [], [])).toContain("proxmox-backup-manager acl update / DatastoreAudit --auth-id 'hera-audit@pbs!scan'");
  });

  test("a read-only root token works, with a warning", () => {
    expect(pbsTokenWarnings("root@pam!x", ["Datastore.Audit"])).toHaveLength(1);
    expect(pbsTokenWarnings("hera-audit@pbs!scan", ["Datastore.Audit"])).toEqual([]);
  });

  test("Sys.Audit works, with a warning about the system report and the commands to drop it", () => {
    const [warning] = pbsTokenWarnings("hera-audit@pbs!scan", ["Datastore.Audit", "Sys.Audit"]);
    expect(warning).toMatch(/stored passwords of any remotes/);
    expect(warning).toContain("proxmox-backup-manager acl update / Audit --auth-id 'hera-audit@pbs!scan' --delete");
  });
});

// A scrubbed scan of the dev lab with its real backup server (PBS 4.2.8, Oct 16): two
// datastores, the second a sync copy of the first, weekly verify and GC, a prune job.
describe("the real lab with its backup server (scrubbed)", () => {
  const REAL = JSON.parse(readFileSync(new URL("./fixtures/lab-pbs.scrubbed.json", import.meta.url), "utf8")) as Snapshot;
  const lab = new Lab(REAL);
  const conn = (id: string) => lab.connections.find((c) => c.id === id)!;

  test("a well-kept backup server adds no findings", () => {
    const findings = runRules(REAL);
    const counts = Object.fromEntries([...new Set(findings.map((f) => f.ruleId))].map((id) => [id, byRule(findings, id).length]));
    expect(counts).toEqual({ "no-recent-backup": 6, "not-in-backup-job": 6, "old-snapshot": 6, "stopped-guest-disk": 5, "undocumented-guest": 8 });
  });

  test("every guest backed up to it is found there, newest backup included", () => {
    const linked = lab.connections.flatMap((c) =>
      lab.guests(c).flatMap((g) => {
        const last = lab.newestOk(c, g);
        return last?.target === "pbs" ? [{ c, g, last }] : [];
      }),
    );
    expect(linked).toHaveLength(7);
    for (const { c, g, last } of linked) {
      expect(lab.onPbs(c, last)?.backup, `${c.name} ${g.vmid}`).toBeDefined();
      expect(lab.pbsBackupsFor(c, g)[0]!.time).toBe(Date.parse(last.archive!.split("/")[2]!) / 1000);
    }
  });

  test("two servers' VM 101s stay apart: one in the root namespace, one in its own", () => {
    const a = lab.pbsBackupsFor(conn("pve1"), conn("pve1").guests.find((g) => g.vmid === 101)!);
    const b = lab.pbsBackupsFor(conn("pve2"), conn("pve2").guests.find((g) => g.vmid === 101)!);
    expect([a.length, new Set(a.map((x) => x.ns))]).toEqual([20, new Set([""])]);
    expect([b.length, new Set(b.map((x) => x.ns))]).toEqual([15, new Set(["datastore-2"])]);
  });

  test("the synced copy, owned by root@pam, isn't mistaken for a guest's own backups", () => {
    // datastore-3 is the sync target; Proxmox VE's storage for it points at its root namespace.
    const all = lab.connections.flatMap((c) => lab.guests(c).flatMap((g) => lab.pbsBackupsFor(c, g)));
    expect(all.every((b) => b.datastore.name === "datastore-1")).toBe(true);
  });

  test("recovery sheets restore the newest backup and name the newest verified one as a fallback", () => {
    const c = conn("pve1");
    const sheet = buildRecoverySheet(lab, c, c.guests.find((g) => g.vmid === 101)!);
    expect(sheet.backup?.verification).toBe("none");
    expect(sheet.backup?.verifiedFallback?.volid).toMatch(/^store-\d+:backup\/vm\/101\/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    // A weekly verify job covers it, so being unverified for a few days isn't a warning.
    expect(sheet.warnings.join(" ")).not.toMatch(/verif/);
  });

  test("the fixture is scrubbed: scrubbing again changes nothing and finds no leaks", () => {
    const again = scrubSnapshot(REAL, "fixture");
    expect(again.leaks).toEqual([]);
    expect(again.snapshot).toEqual(REAL);
  });
});
