import { shellArg } from "../rules/shell.ts";

// Checks that run before a connection is scanned: is the token read-only, and
// is this Proxmox version one we should warn about?

const AUDIT_PRIVILEGES = ["Datastore.Audit", "Mapping.Audit", "Pool.Audit", "SDN.Audit", "Sys.Audit", "VM.Audit"];

export interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
}

export function parseVersion(version: string): ParsedVersion | undefined {
  const match = /^(\d+)\.(\d+)(?:\.(\d+))?/.exec(version);
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] ?? 0) };
}

/** The privileges PVEAuditor holds on this major version, and nothing else is accepted. */
export function allowedPrivileges(major: number): Set<string> {
  return new Set(major >= 9 ? [...AUDIT_PRIVILEGES, "VM.GuestAgent.Audit"] : AUDIT_PRIVILEGES);
}

/** `permissions` is the GET /access/permissions response: path -> { privilege: propagate }. */
export function checkPrivileges(
  permissions: Record<string, Record<string, number>>,
  major: number,
): { privileges: string[]; extra: string[] } {
  const held = new Set(Object.values(permissions).flatMap((privs) => Object.keys(privs)));
  const allowed = allowedPrivileges(major);
  return {
    privileges: [...held].sort(),
    extra: [...held].filter((p) => !allowed.has(p)).sort(),
  };
}

export function readOnlyFixHelp(tokenId: string): string {
  const [user, token] = tokenId.split("!");
  return [
    "Give the token only the PVEAuditor role. On the Proxmox node, as root:",
    `  pveum user token permissions ${shellArg(user!)} ${shellArg(token!)}     # shows what it holds now`,
    `  pveum acl modify / --users ${shellArg(user!)} --roles PVEAuditor`,
    `  pveum acl modify / --tokens ${shellArg(tokenId)} --roles PVEAuditor`,
    "Then remove any other roles granted to the user or token (Datacenter > Permissions in the web UI),",
    `and keep privilege separation on: pveum user token modify ${shellArg(user!)} ${shellArg(token!)} --privsep 1`,
  ].join("\n");
}

export function versionWarnings(version: string): string[] {
  const v = parseVersion(version);
  if (!v) return [`Couldn't parse the Proxmox version "${version}", so version-specific checks were skipped.`];
  if (v.major < 8) {
    return [`Proxmox VE ${version} is end-of-life and no longer receives security fixes. Upgrade to a supported release.`];
  }
  if (v.major === 8 && (v.minor < 2 || (v.minor === 2 && v.patch < 7))) {
    return [
      `Proxmox VE ${version} is affected by CVE-2024-21545 (PSA-2024-00009-1): any token with Sys.Audit, including this read-only one, can read arbitrary files on the host. Update to 8.2.7 or later.`,
    ];
  }
  return [];
}
