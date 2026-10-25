import { shellArg } from "../rules/shell.ts";

// Is a Proxmox Backup Server token read-only? Same rule as for Proxmox VE: the
// union of everything it holds, on any path, must be audit privileges only.

/**
 * Metadata-only privileges: what the Audit, DatastoreAudit, RemoteAudit and TapeAudit roles hold.
 * Datastore.Read is not here (it downloads backup contents), nor Datastore.Verify (it starts verify jobs).
 */
export const PBS_AUDIT_PRIVILEGES = ["Datastore.Audit", "Remote.Audit", "Sys.Audit", "Tape.Audit"];

/**
 * A dedicated read-only user and token, as the Setup screen and .env.example show them.
 * DatastoreAudit (Datastore.Audit only) covers everything the scan reads. The broader
 * Audit role adds Sys.Audit, which on PBS can read the system report, remote passwords included.
 */
export const PBS_TOKEN_COMMANDS = [
  "proxmox-backup-manager user create hera-audit@pbs",
  "proxmox-backup-manager acl update / DatastoreAudit --auth-id hera-audit@pbs",
  "proxmox-backup-manager user generate-token hera-audit@pbs scan",
  "proxmox-backup-manager acl update / DatastoreAudit --auth-id 'hera-audit@pbs!scan'",
];

/** `permissions` is the GET /access/permissions response: path -> { privilege: propagate }. */
export function checkPbsPrivileges(permissions: Record<string, Record<string, unknown>>): { privileges: string[]; extra: string[] } {
  const held = new Set(Object.values(permissions).flatMap((privs) => Object.keys(privs)));
  const allowed = new Set(PBS_AUDIT_PRIVILEGES);
  return {
    privileges: [...held].sort(),
    extra: [...held].filter((p) => !allowed.has(p)).sort(),
  };
}

/** Why a token can't be used, or "" when it can. */
export function pbsTokenProblem(tokenId: string, privileges: string[], extra: string[]): string {
  if (extra.length > 0) return `Token ${tokenId} is not read-only. It holds: ${extra.join(", ")}.\n${pbsTokenHelp(tokenId)}`;
  if (privileges.length === 0) {
    return `Token ${tokenId} has no permissions, so it can't see anything. On a Proxmox Backup Server a token doesn't get its user's permissions; it needs its own.\n${pbsTokenHelp(tokenId)}`;
  }
  return "";
}

export function pbsTokenWarnings(tokenId: string, privileges: string[]): string[] {
  const [user] = tokenId.split("!");
  const warnings: string[] = [];
  if (user === "root@pam") {
    warnings.push(
      "This token belongs to root@pam, so one wrong permission later would give it full control of your backups. A token of a dedicated hera-audit@pbs user can never hold more than that user's role.",
    );
  }
  if (privileges.includes("Sys.Audit")) {
    warnings.push(
      `This token holds Sys.Audit (the Audit role). On a Proxmox Backup Server that's enough to read the system report, which includes the stored passwords of any remotes this server syncs with. HERA-PVE never reads it and doesn't need Sys.Audit. Switch to DatastoreAudit:\n  proxmox-backup-manager acl update / DatastoreAudit --auth-id ${shellArg(tokenId)}\n  proxmox-backup-manager acl update / Audit --auth-id ${shellArg(tokenId)} --delete${user === "root@pam" ? "" : `\n  (and the same two lines for ${user})`}`,
    );
  }
  return warnings;
}

export function pbsTokenHelp(tokenId: string): string {
  const [user] = tokenId.split("!");
  if (user === "root@pam") {
    return [
      "Use a dedicated read-only user instead of a root token. On the Proxmox Backup Server, as root:",
      ...PBS_TOKEN_COMMANDS.map((line) => `  ${line}`),
      "Then use hera-audit@pbs!scan, with the value the third command prints as the secret.",
    ].join("\n");
  }
  return [
    "Give the user and the token only the DatastoreAudit role. On the Proxmox Backup Server, as root:",
    `  proxmox-backup-manager acl update / DatastoreAudit --auth-id ${shellArg(user!)}`,
    `  proxmox-backup-manager acl update / DatastoreAudit --auth-id ${shellArg(tokenId)}`,
    "Then remove any other roles granted to the user or the token (Configuration → Access Control → Permissions in the web UI).",
  ].join("\n");
}
