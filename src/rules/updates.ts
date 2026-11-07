import type { ConnectionSnapshot, NodeSnapshot, Raw } from "../snapshot.ts";
import { onHost } from "./lab.ts";
import { shellArg } from "./shell.ts";
import { makeFinding, type Finding, type FindingTarget, type Rule } from "./types.ts";

// Node updates, read with Sys.Audit alone. /apt/versions lists Proxmox's own packages with
// the installed and the available version. Debian's packages, and the full update list
// (/apt/update), need Sys.Modify, so the findings say plainly what they can't see.

/** proxmox-kernel-7.0.14-28-pve-signed, pve-kernel-5.15.158-2-pve: one installed kernel. */
const KERNEL_IMAGE = /^(?:proxmox|pve)-kernel-(\d+\.\d+\.\d+-\d+-pve)(?:-signed)?$/;
/** proxmox-kernel-7.0: the package that pulls in the newest kernel of one series. */
const KERNEL_SERIES = /^(?:proxmox|pve)-kernel-(\d+\.\d+)$/;
/** Shown first when listing updates. */
const KEY_PACKAGES = ["pve-manager", "pve-qemu-kvm", "qemu-server", "pve-container", "corosync", "zfsutils-linux", "lxc-pve"];

export interface Kernel {
  release: string;
  /** Usually one; a release can be installed both signed and unsigned. */
  packages: string[];
  parts: number[];
}

export interface PendingUpdate {
  pkg: string;
  from: string;
  to: string;
}

function kernelParts(release: string): number[] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)-(\d+)-pve$/.exec(release);
  return match ? match.slice(1).map(Number) : undefined;
}

function compareParts(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const diff = (a[i] ?? 0) - (b[i] ?? 0);
    if (diff) return diff;
  }
  return 0;
}

const isInstalled = (p: Raw) => p.CurrentState === "Installed";

/** Installed kernels, newest first. */
export function installedKernels(node: NodeSnapshot): Kernel[] {
  const byRelease = new Map<string, Kernel>();
  for (const p of node.packages ?? []) {
    const release = KERNEL_IMAGE.exec(String(p.Package))?.[1];
    const parts = release ? kernelParts(release) : undefined;
    if (!release || !parts || !isInstalled(p)) continue;
    const kernel = byRelease.get(release) ?? { release, packages: [], parts };
    kernel.packages.push(String(p.Package));
    byRelease.set(release, kernel);
  }
  return [...byRelease.values()].sort((a, b) => compareParts(b.parts, a.parts));
}

export function runningKernel(node: NodeSnapshot): string | null {
  const fromStatus = (node.status?.["current-kernel"] as Raw | undefined)?.release;
  if (typeof fromStatus === "string" && fromStatus) return fromStatus;
  const fromPackages = node.packages?.find((p) => typeof p.RunningKernel === "string" && p.RunningKernel)?.RunningKernel;
  if (typeof fromPackages === "string") return fromPackages;
  // Proxmox VE 8 and older: kversion is "Linux 6.8.12-4-pve #1 SMP ...".
  return String(node.status?.kversion ?? "").split(" ")[1] || null;
}

/** A newer installed kernel than the running one, or undefined. */
export function kernelAfterReboot(node: NodeSnapshot): Kernel | undefined {
  const running = runningKernel(node);
  const runningParts = running ? kernelParts(running) : undefined;
  const newest = installedKernels(node)[0];
  return runningParts && newest && compareParts(newest.parts, runningParts) > 0 ? newest : undefined;
}

/** Proxmox packages whose available version differs from the installed one. */
export function pendingUpdates(node: NodeSnapshot): PendingUpdate[] {
  const updates = (node.packages ?? [])
    .filter((p) => isInstalled(p) && typeof p.OldVersion === "string" && typeof p.Version === "string" && p.OldVersion && p.Version && p.OldVersion !== p.Version)
    .map((p) => ({ pkg: String(p.Package), from: String(p.OldVersion), to: String(p.Version) }));
  const rank = (u: PendingUpdate) => (KERNEL_SERIES.test(u.pkg) ? 1 : KEY_PACKAGES.includes(u.pkg) ? 2 + KEY_PACKAGES.indexOf(u.pkg) : 100);
  return updates.sort((a, b) => rank(a) - rank(b) || a.pkg.localeCompare(b.pkg));
}

function nodeTarget(conn: ConnectionSnapshot, node: NodeSnapshot, suffix?: string): FindingTarget {
  return {
    kind: "node",
    connectionId: conn.id,
    connectionName: conn.name,
    id: suffix ? `${node.name}:${suffix}` : node.name,
    label: `node ${node.name}`,
    node: node.name,
  };
}

function forEachNode(connections: ConnectionSnapshot[], check: (conn: ConnectionSnapshot, node: NodeSnapshot) => Finding[]): Finding[] {
  return connections.flatMap((conn) => conn.nodes.filter((n) => n.online).flatMap((node) => check(conn, node)));
}

function duration(seconds: number): string {
  const days = Math.floor(seconds / 86_400);
  if (days >= 1) return days === 1 ? "1 day" : `${days} days`;
  const hours = Math.floor(seconds / 3600);
  return hours === 1 ? "1 hour" : `${hours} hours`;
}

export const rebootPending: Rule = {
  id: "node-reboot-pending",
  title: "Node needs a reboot",
  run({ lab }) {
    return forEachNode(lab.connections, (conn, node) => {
      const next = kernelAfterReboot(node);
      if (!next) return [];
      const uptime = Number(node.status?.uptime);
      return [
        makeFinding(this, "medium", nodeTarget(conn, node), {
          summary: `Running kernel ${runningKernel(node)}, but ${next.release} is installed. It only takes effect after a reboot.`,
          why: "Kernel updates carry security and stability fixes, and none of them apply until the node restarts.",
          details: [
            ...(uptime > 0 ? [`Up for ${duration(uptime)}.`] : []),
            "If you pinned an older kernel on purpose, the command below shows the pin, and you can mute this finding.",
          ],
          steps: [
            "Check which kernel boots next with the command below; it also shows a pinned kernel.",
            "Reboot the node when its guests can be stopped or moved (Node → Reboot). Guests set to start at boot come back on their own.",
          ],
          commands: [{ where: onHost(conn, node.name), lines: ["proxmox-boot-tool kernel list"] }],
        }),
      ];
    });
  },
};

export const updatesPending: Rule = {
  id: "proxmox-updates-pending",
  title: "Proxmox updates available",
  run({ lab }) {
    return forEachNode(lab.connections, (conn, node) => {
      const pending = pendingUpdates(node);
      if (!pending.length) return [];
      const manager = pending.find((u) => u.pkg === "pve-manager");
      const shown = pending.slice(0, 6).map((u) => `${u.pkg} ${u.from} → ${u.to}`);
      const more = pending.length - shown.length;
      return [
        makeFinding(this, "low", nodeTarget(conn, node), {
          summary: `${pending.length} Proxmox package${pending.length === 1 ? " has an update" : "s have updates"} waiting${manager ? `, including Proxmox VE ${manager.from} → ${manager.to}` : ""}.`,
          why: "Updates fix bugs and security holes in the hypervisor that every guest on it depends on.",
          details: [
            `Waiting: ${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`,
            ...(pending.some((u) => KERNEL_SERIES.test(u.pkg) || KERNEL_IMAGE.test(u.pkg)) ? ["One of them is a new kernel, so the node needs a reboot afterwards."] : []),
            ...(pending.some((u) => u.pkg === "pve-qemu-kvm") ? ["Running VMs keep the old QEMU until each one is shut down and started again, or migrated."] : []),
            "A read-only token sees only Proxmox's own packages, as of the node's last package refresh. Debian's updates (openssh, openssl and the rest) aren't listed here, so run the full upgrade rather than picking packages.",
          ],
          steps: ["Update through Node → Updates (Refresh, then Upgrade), or run the commands below."],
          commands: [{ where: onHost(conn, node.name), lines: ["apt update", "apt full-upgrade"] }],
        }),
      ];
    });
  },
};

export const oldKernels: Rule = {
  id: "old-kernels-installed",
  title: "Old kernels installed",
  run({ lab, thresholds }) {
    return forEachNode(lab.connections, (conn, node) => {
      const kernels = installedKernels(node);
      const running = runningKernel(node);
      const why = new Map<string, string>();
      const keep = (release: string | undefined, reason: string) => {
        if (release && kernels.some((k) => k.release === release) && !why.has(release)) why.set(release, reason);
      };
      keep(running ?? undefined, "running");
      for (const k of kernels.slice(0, thresholds.kernelKeepCount)) keep(k.release, "newest");
      // proxmox-kernel-7.0 depends on the newest 7.0 kernel, and proxmox-ve depends on it in
      // turn: removing that kernel would take Proxmox VE with it.
      for (const p of node.packages ?? []) {
        const series = KERNEL_SERIES.exec(String(p.Package))?.[1];
        if (series && isInstalled(p)) keep(kernels.find((k) => k.release.startsWith(`${series}.`))?.release, `newest ${series}`);
      }
      const old = kernels.filter((k) => !why.has(k.release));
      if (!old.length) return [];
      const kept = kernels.filter((k) => why.has(k.release)).map((k) => `${k.release} (${why.get(k.release)})`);
      return [
        makeFinding(this, "low", nodeTarget(conn, node), {
          summary: `${kernels.length} kernels are installed, and ${old.length} of them ${old.length === 1 ? "is" : "are"} old and unused.`,
          why: "Each takes a few hundred MB of the root disk, and Proxmox's upgrades don't remove them.",
          details: [`Kept: ${kept.join(", ")}.`, `Old: ${old.map((k) => k.release).join(", ")}.`],
          steps: [
            `Remove the old ones with the command below. It keeps the running kernel, the newest ${thresholds.kernelKeepCount}, and the newest of each kernel series installed.`,
            "apt lists what it will remove and asks before doing anything. If that list includes proxmox-ve, answer n.",
          ],
          commands: [{ where: onHost(conn, node.name), lines: [`apt purge ${old.flatMap((k) => k.packages).map(shellArg).join(" ")}`] }],
        }),
      ];
    });
  },
};

/** Proxmox's handles for its standard repositories, as people know them. */
function repoName(handle: string): string {
  return { enterprise: "pve-enterprise", "no-subscription": "pve-no-subscription", test: "pvetest" }[handle] ?? handle;
}

function list(names: string[]): string {
  return names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

export const packageRepositories: Rule = {
  id: "package-repositories",
  title: "Package repository problem",
  run({ lab }) {
    return forEachNode(lab.connections, (conn, node) => (node.repositories ? repositoryFindings(this, conn, node, node.repositories) : []));
  },
};

function repositoryFindings(rule: Rule, conn: ConnectionSnapshot, node: NodeSnapshot, repos: Raw): Finding[] {
  const findings: Finding[] = [];
  const where = onHost(conn, node.name);
  const standard = new Map(((repos["standard-repos"] as Raw[] | undefined) ?? []).map((r) => [String(r.handle), r.status]));
  const on = (handle: string) => standard.get(handle) === 1 || standard.get(handle) === true;
  const handles = [...standard.keys()].filter(on);

  // "new" is a key that hasn't been checked yet, and null means the status couldn't be read.
  const subscription = node.subscription;
  if (subscription && subscription !== "active" && subscription !== "new") {
    const enterprise = handles.filter((h) => h === "enterprise" || h.endsWith("-enterprise"));
    if (enterprise.length) {
      const blocked = on("enterprise") && !on("no-subscription") && !on("test");
      const names = enterprise.map(repoName);
      findings.push(
        makeFinding(rule, blocked ? "high" : "low", nodeTarget(conn, node, "enterprise"), {
          summary: blocked
            ? "Proxmox updates are blocked: the enterprise repository is on, but this node has no subscription."
            : `${list(names)} ${names.length > 1 ? "are" : "is"} on without a subscription, so every package refresh fails for ${names.length > 1 ? "them" : "it"}.`,
          why: blocked
            ? "Without a subscription the enterprise repository refuses every download, so Proxmox's packages never update, security fixes included, and nothing shows as waiting."
            : "The packages it carries never update, and the refresh error buries real problems in the update log.",
          details: [`Subscription status: ${subscription}.`],
          steps: [
            `In Node → Updates → Repositories, select ${list(names)} and click Disable.`,
            ...(blocked ? ["Click Add, choose No-Subscription, and click Add."] : []),
            ...(enterprise.some((h) => h.startsWith("ceph-")) ? ["If this node runs Ceph, add Ceph's No-Subscription repository the same way."] : []),
            "Then click Refresh on Node → Updates.",
          ],
        }),
      );
    }
  }

  const files = (repos.files as Raw[] | undefined) ?? [];
  const entries = files.flatMap((file) => ((file.repositories as Raw[] | undefined) ?? []).map((repo, index) => ({ path: String(file.path), repo, index })));
  const enabled = (repo: Raw) => repo.Enabled !== 0 && repo.Enabled !== false;
  const infos = (repos.infos as Raw[] | undefined) ?? [];
  const origin = (path: string, index: number) => infos.find((i) => i.kind === "origin" && i.path === path && Number(i.index) === index)?.message;
  const suites = (repo: Raw) => ((repo.Suites as unknown[] | undefined) ?? []).map(String);

  const debian = entries.filter((e) => enabled(e.repo) && origin(e.path, e.index) === "Debian");
  const security = entries.some((e) => enabled(e.repo) && suites(e.repo).some((s) => /-security$|\/updates$/.test(s)));
  if (debian.length && !security) {
    findings.push(
      makeFinding(rule, "medium", nodeTarget(conn, node, "debian-security"), {
        summary: "Debian's security repository isn't on, so the node gets no Debian security fixes.",
        why: "Most of the host's software (openssh, openssl, the C library) comes from Debian, and its fixes only arrive through that repository.",
        steps: ["Add the repository with the commands below, then upgrade."],
        commands: debianSecurityCommands(debian[0]!.repo, where),
      }),
    );
  }

  const testing = handles.filter((h) => h === "test" || h.endsWith("-test"));
  if (testing.length) {
    const names = testing.map(repoName);
    findings.push(
      makeFinding(rule, "low", nodeTarget(conn, node, "test"), {
        summary: `${list(names)} ${names.length > 1 ? "are" : "is"} on, so this node installs pre-release Proxmox packages.`,
        why: "Test packages haven't finished testing; a bad one can break the node.",
        steps: [
          `If that isn't on purpose: in Node → Updates → Repositories, select ${list(names)} and click Disable.`,
          "Packages already installed from it stay until newer stable ones replace them.",
        ],
      }),
    );
  }

  const errors = (repos.errors as Raw[] | undefined) ?? [];
  if (errors.length) {
    findings.push(
      makeFinding(rule, "medium", nodeTarget(conn, node, "errors"), {
        summary: `Proxmox can't read ${errors.length === 1 ? "a sources file" : `${errors.length} sources files`} on this node.`,
        why: "A sources file apt can't parse stops every package refresh, so the node stops seeing updates.",
        details: errors.slice(0, 10).map((e) => `${String(e.path)}: ${String(e.error ?? "").slice(0, 300)}`),
        steps: ["Fix or remove the file named above. Running apt update shows the exact line it rejects."],
        commands: [{ where, lines: ["apt update"] }],
      }),
    );
  }

  const warnings = infos.filter((i) => i.kind === "warning");
  if (warnings.length) {
    findings.push(
      makeFinding(rule, "medium", nodeTarget(conn, node, "warnings"), {
        summary: `Proxmox warns about ${warnings.length === 1 ? "one of this node's package sources" : `${warnings.length} of this node's package sources`}.`,
        why: "A source left over from an older release can pull in packages that don't belong, and break the next upgrade.",
        details: warnings.slice(0, 10).map((w) => `${String(w.path)}: ${String(w.message ?? "").slice(0, 300)}`),
        steps: ["Node → Updates → Repositories shows the same warning. Edit the file it names, usually to replace an old release's name with this one's."],
      }),
    );
  }
  return findings;
}

/**
 * Writes Debian's security repository in the node's own style: its release name, components
 * and signing key, taken from its main Debian entry when they look like what Debian ships.
 */
function debianSecurityCommands(main: Raw, where: string): Finding["fix"]["commands"] {
  const release = ((main.Suites as unknown[] | undefined) ?? []).map(String).find((s) => /^[a-z]+$/.test(s));
  if (!release) return [];
  const components = ((main.Components as unknown[] | undefined) ?? []).map(String).filter((c) => /^[a-z0-9-]+$/.test(c));
  const options = (main.Options as Raw[] | undefined) ?? [];
  const signedBy = ((options.find((o) => o.Key === "Signed-By")?.Values as unknown[] | undefined) ?? []).map(String).find((v) => /^\/[\w./-]+$/.test(v));
  const lines = [
    "Types: deb",
    "URIs: http://security.debian.org/debian-security/",
    `Suites: ${release}-security`,
    `Components: ${(components.length ? components : ["main"]).join(" ")}`,
    ...(signedBy ? [`Signed-By: ${signedBy}`] : []),
  ];
  return [{ where, lines: [`printf '%s\\n' ${lines.map(shellArg).join(" ")} > /etc/apt/sources.list.d/debian-security.sources`, "apt update"] }];
}
