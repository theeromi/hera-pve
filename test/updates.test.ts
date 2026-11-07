import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { trimPackages, trimRepositories, withoutLogin } from "../src/collect/scan-connection.ts";
import { runRules } from "../src/rules/index.ts";
import type { Finding } from "../src/rules/types.ts";
import { installedKernels, kernelAfterReboot, pendingUpdates, runningKernel } from "../src/rules/updates.ts";
import { scrubSnapshot } from "../src/scrub.ts";
import type { NodeSnapshot, Raw, Snapshot } from "../src/snapshot.ts";

// The dev lab on 2026-11-07, scrubbed: server-a had just upgraded (kernel 7.0.14-28 installed,
// 7.0.14-25 still running); server-b and server-c hadn't (28 and 25 Proxmox packages behind).
// None of them had ever removed an old kernel. All three had their repositories set up right.
const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/lab-updates.scrubbed.json", import.meta.url), "utf8")) as Snapshot;
const OLD_FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/lab.scrubbed.json", import.meta.url), "utf8")) as Snapshot;
const UPDATE_RULES = ["node-reboot-pending", "proxmox-updates-pending", "old-kernels-installed", "package-repositories"];

const byRule = (findings: Finding[], id: string) => findings.filter((f) => f.ruleId === id);
const node = (s: Snapshot, conn: string): NodeSnapshot => s.connections.find((c) => c.name === conn)!.nodes[0]!;
const repos = (n: NodeSnapshot) => n.repositories as Raw & { "standard-repos": Raw[]; files: Raw[]; infos: Raw[]; errors: Raw[] };
const setStandard = (n: NodeSnapshot, handle: string, status: number | undefined) => {
  const list = repos(n)["standard-repos"];
  const entry = list.find((r) => r.handle === handle);
  if (entry) entry.status = status;
  else list.push({ handle, status });
};

describe("node updates on the real lab", () => {
  const findings = runRules(FIXTURE);

  test("finds the reboot server-a owes after its upgrade", () => {
    const reboot = byRule(findings, "node-reboot-pending");
    expect(reboot.map((f) => [f.target.connectionName, f.severity, f.summary])).toEqual([
      ["server-a", "medium", "Running kernel 7.0.14-25-pve, but 7.0.14-28-pve is installed. It only takes effect after a reboot."],
    ]);
    expect(reboot[0]!.fix.commands[0]!.lines).toEqual(["proxmox-boot-tool kernel list"]);
    expect(reboot[0]!.details[0]).toMatch(/^Up for \d+ days\.$/);
  });

  test("lists what server-b and server-c are behind on, Proxmox VE first", () => {
    const updates = byRule(findings, "proxmox-updates-pending");
    expect(updates.map((f) => [f.target.connectionName, f.severity, f.summary])).toEqual([
      ["server-b", "low", "28 Proxmox packages have updates waiting, including Proxmox VE 9.2.24 → 9.2.26."],
      ["server-c", "low", "25 Proxmox packages have updates waiting, including Proxmox VE 9.2.25 → 9.2.26."],
    ]);
    const b = updates[0]!;
    expect(b.details[0]).toMatch(/^Waiting: proxmox-kernel-7\.0 7\.0\.14-26 → 7\.0\.14-28, pve-manager 9\.2\.24 → 9\.2\.26, pve-qemu-kvm/);
    expect(b.details).toContain("One of them is a new kernel, so the node needs a reboot afterwards.");
    expect(b.details.some((d) => d.startsWith("Running VMs keep the old QEMU"))).toBe(true);
    // server-c already has the new QEMU.
    expect(updates[1]!.details.some((d) => d.startsWith("Running VMs keep the old QEMU"))).toBe(false);
    expect(b.details.at(-1)).toMatch(/Debian's updates .* aren't listed here/);
    expect(b.fix.commands[0]!.lines).toEqual(["apt update", "apt full-upgrade"]);
  });

  test("an upgraded node has nothing waiting", () => {
    expect(pendingUpdates(node(FIXTURE, "server-a"))).toEqual([]);
  });

  test("removes old kernels but keeps the running one, the newest three, and each series' newest", () => {
    const old = byRule(findings, "old-kernels-installed");
    expect(old.map((f) => [f.target.connectionName, f.summary])).toEqual([
      ["server-a", "29 kernels are installed, and 25 of them are old and unused."],
      ["server-b", "11 kernels are installed, and 7 of them are old and unused."],
      ["server-c", "26 kernels are installed, and 22 of them are old and unused."],
    ]);
    const a = old[0]!;
    expect(a.details[0]).toBe("Kept: 7.0.14-28-pve (newest), 7.0.14-25-pve (running), 7.0.14-24-pve (newest), 6.17.13-21-pve (newest 6.17).");
    const purge = a.fix.commands[0]!.lines[0]!;
    expect(purge).toMatch(/^apt purge proxmox-kernel-7\.0\.14-23-pve-signed /);
    for (const kept of ["7.0.14-28", "7.0.14-25", "7.0.14-24", "6.17.13-21"]) expect(purge).not.toContain(`proxmox-kernel-${kept}-pve`);
    // The series packages (proxmox-kernel-7.0) and proxmox-ve itself are never on the list.
    expect(purge).not.toMatch(/proxmox-kernel-\d+\.\d+ |proxmox-ve|helper/);
    expect(purge.split(" ").length).toBe(2 + 25);
  });

  test("the number kept follows the threshold", () => {
    const keepTen = byRule(runRules(FIXTURE, { kernelKeepCount: 10 }), "old-kernels-installed");
    expect(keepTen.map((f) => f.summary)).toEqual([
      "29 kernels are installed, and 18 of them are old and unused.",
      "11 kernels are installed, and 1 of them is old and unused.",
      "26 kernels are installed, and 15 of them are old and unused.",
    ]);
  });

  test("correctly set-up repositories raise nothing", () => {
    expect(byRule(findings, "package-repositories")).toEqual([]);
  });

  test("scans from before HERA-PVE read packages raise none of these", () => {
    const old = runRules(OLD_FIXTURE);
    for (const id of UPDATE_RULES) expect(byRule(old, id)).toEqual([]);
  });
});

describe("kernels", () => {
  test("reads the running kernel from status, then packages, then kversion", () => {
    const n = structuredClone(node(FIXTURE, "server-a"));
    expect(runningKernel(n)).toBe("7.0.14-25-pve");
    delete n.status!["current-kernel"];
    expect(runningKernel(n)).toBe("7.0.14-25-pve");
    n.packages = [];
    n.status!.kversion = "Linux 6.8.12-4-pve #1 SMP PREEMPT_DYNAMIC PMX 6.8.12-4 (2024-11-06T15:04Z)";
    expect(runningKernel(n)).toBe("6.8.12-4-pve");
  });

  test("compares versions as numbers, and knows the older pve-kernel names", () => {
    const n: NodeSnapshot = {
      name: "pve",
      ip: null,
      online: true,
      status: { "current-kernel": { release: "5.15.158-2-pve" } },
      certificates: null,
      packages: [
        { Package: "pve-kernel-5.15.158-2-pve", CurrentState: "Installed" },
        { Package: "pve-kernel-5.15.9-1-pve", CurrentState: "Installed" },
        { Package: "proxmox-kernel-6.8.12-10-pve-signed", CurrentState: "Installed" },
        { Package: "proxmox-kernel-6.8.12-9-pve-signed", CurrentState: "Installed" },
        { Package: "proxmox-kernel-6.8.12-11-pve-signed", CurrentState: "ConfigFiles" },
      ],
    };
    expect(installedKernels(n).map((k) => k.release)).toEqual(["6.8.12-10-pve", "6.8.12-9-pve", "5.15.158-2-pve", "5.15.9-1-pve"]);
    expect(kernelAfterReboot(n)?.release).toBe("6.8.12-10-pve");
  });

  test("a custom or unknown running kernel isn't second-guessed", () => {
    const n = structuredClone(node(FIXTURE, "server-a"));
    (n.status!["current-kernel"] as Raw).release = "6.1.0-custom";
    expect(kernelAfterReboot(n)).toBeUndefined();
  });
});

describe("package repositories", () => {
  const findingsFor = (edit: (n: NodeSnapshot) => void) => {
    const s = structuredClone(FIXTURE);
    edit(node(s, "server-a"));
    return byRule(runRules(s), "package-repositories");
  };

  test("the enterprise repository without a subscription blocks Proxmox updates", () => {
    const blocked = findingsFor((n) => {
      setStandard(n, "enterprise", 1);
      setStandard(n, "no-subscription", 0);
    });
    expect(blocked.map((f) => [f.target.id, f.severity, f.summary])).toEqual([
      ["pve:enterprise", "high", "Proxmox updates are blocked: the enterprise repository is on, but this node has no subscription."],
    ]);
    expect(blocked[0]!.fix.steps).toEqual([
      "In Node → Updates → Repositories, select pve-enterprise and click Disable.",
      "Click Add, choose No-Subscription, and click Add.",
      "Then click Refresh on Node → Updates.",
    ]);
  });

  test("next to the no-subscription repository it's only noise", () => {
    const noisy = findingsFor((n) => {
      setStandard(n, "enterprise", 1);
      setStandard(n, "ceph-squid-enterprise", 1);
    });
    expect(noisy.map((f) => [f.severity, f.summary])).toEqual([
      ["low", "pve-enterprise and ceph-squid-enterprise are on without a subscription, so every package refresh fails for them."],
    ]);
    expect(noisy[0]!.fix.steps).toContain("If this node runs Ceph, add Ceph's No-Subscription repository the same way.");
  });

  test("a subscription, or a status that couldn't be read, raises nothing", () => {
    for (const subscription of ["active", "new", null]) {
      expect(
        findingsFor((n) => {
          setStandard(n, "enterprise", 1);
          setStandard(n, "no-subscription", 0);
          n.subscription = subscription;
        }),
      ).toEqual([]);
    }
  });

  test("Debian's security repository turned off, with the fix in the node's own style", () => {
    const off = findingsFor((n) => {
      for (const file of repos(n).files) for (const r of file.repositories as Raw[]) if ((r.Suites as string[]).includes("trixie-security")) r.Enabled = 0;
    });
    expect(off.map((f) => [f.target.id, f.severity])).toEqual([["pve:debian-security", "medium"]]);
    expect(off[0]!.fix.commands[0]!.lines).toEqual([
      "printf '%s\\n' 'Types: deb' 'URIs: http://security.debian.org/debian-security/' 'Suites: trixie-security' 'Components: main contrib non-free-firmware' 'Signed-By: /usr/share/keyrings/debian-archive-keyring.gpg' > /etc/apt/sources.list.d/debian-security.sources",
      "apt update",
    ]);
  });

  test("odd values in the Debian entry never reach the command", () => {
    const off = findingsFor((n) => {
      for (const file of repos(n).files) {
        for (const r of file.repositories as Raw[]) {
          if ((r.Suites as string[]).includes("trixie-security")) r.Enabled = 0;
          else if ((r.URIs as string[])[0]?.includes("deb.debian.org")) {
            r.Components = ["main", "x'\n EOF; rm -rf /"];
            r.Options = [{ Key: "Signed-By", Values: ["/tmp/$(id).gpg"] }];
          }
        }
      }
    });
    const line = off[0]!.fix.commands[0]!.lines[0]!;
    expect(line).toContain("'Components: main'");
    expect(line).not.toMatch(/rm -rf|\$\(id\)|Signed-By/);
  });

  test("the test repository, unreadable sources files and Proxmox's own warnings", () => {
    const found = findingsFor((n) => {
      setStandard(n, "test", 1);
      repos(n).errors.push({ path: "/etc/apt/sources.list.d/old.list", error: "malformed line 3" });
      repos(n).infos.push({ path: "/etc/apt/sources.list.d/old.list", index: 0, kind: "warning", message: "old suite 'bookworm' configured!" });
    });
    expect(found.map((f) => [f.target.id, f.severity, f.summary])).toEqual([
      ["pve:errors", "medium", "Proxmox can't read a sources file on this node."],
      ["pve:warnings", "medium", "Proxmox warns about one of this node's package sources."],
      ["pve:test", "low", "pvetest is on, so this node installs pre-release Proxmox packages."],
    ]);
    expect(found[0]!.details).toEqual(["/etc/apt/sources.list.d/old.list: malformed line 3"]);
    expect(found[1]!.details).toEqual(["/etc/apt/sources.list.d/old.list: old suite 'bookworm' configured!"]);
  });
});

describe("collecting", () => {
  test("logins in repository URIs and in parse errors are dropped, and so are comments", () => {
    expect(withoutLogin("https://user:s3cret@repo.example.com/debian")).toBe("https://repo.example.com/debian");
    expect(withoutLogin("http://deb.debian.org/debian/")).toBe("http://deb.debian.org/debian/");
    const trimmed = trimRepositories({
      digest: "abc",
      files: [{ path: "/etc/apt/sources.list.d/vendor.list", "file-type": "list", repositories: [{ URIs: ["https://me:pw@vendor.example/apt"], Comment: "key ABCD", Enabled: 1 }] }],
      errors: [{ path: "/etc/apt/sources.list.d/bad.list", error: "malformed entry 'deb https://me:pw@vendor.example/apt x'" }],
      infos: [],
      "standard-repos": [],
    });
    const text = JSON.stringify(trimmed);
    expect(text).not.toMatch(/pw@|me:|key ABCD|digest/);
    expect(text).toContain("https://vendor.example/apt");
  });

  test("package entries keep the version fields and drop the descriptions", () => {
    expect(trimPackages([{ Package: "pve-manager", OldVersion: "9.2.24", Version: "9.2.26", CurrentState: "Installed", Description: "long text", Title: "t" }])).toEqual([
      { Package: "pve-manager", OldVersion: "9.2.24", Version: "9.2.26", CurrentState: "Installed" },
    ]);
  });

  test("a package mirror on the LAN is scrubbed; public repositories stay readable", () => {
    const s = structuredClone(FIXTURE);
    const files = repos(node(s, "server-a")).files;
    files.push({ path: "/etc/apt/sources.list.d/cache.list", repositories: [{ URIs: ["http://aptcache.lan:3142/debian"], Suites: ["trixie"], Enabled: 1 }] });
    for (const level of ["share", "fixture"] as const) {
      const { snapshot, leaks } = scrubSnapshot(s, level);
      expect(leaks).toEqual([]);
      const text = JSON.stringify(snapshot.connections[0]!.nodes[0]!.repositories);
      expect(text).not.toContain("aptcache");
      expect(text).toContain("mirror-1.example.internal");
      expect(text).toContain("http://security.debian.org/debian-security/");
    }
  });
});
