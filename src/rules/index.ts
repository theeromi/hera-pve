import type { Snapshot } from "../snapshot.ts";
import { backupServerOnProtectedHost, backupsOnlyLocal, lastBackupFailed, noRecentBackup, notInBackupJob } from "./backups.ts";
import { guestAgentNotRunning, oldSnapshot, onbootOff, secretInNotes, stoppedGuestUsingDisk, undocumentedGuest } from "./guests.ts";
import { certificateExpiring, duplicateIp, proxmoxSecurity, storageNearlyFull } from "./infra.ts";
import { Lab } from "./lab.ts";
import { backupsCollide, backupVerifyFailed, gcNotRunning, newestBackupMissing, verifyNotScheduled } from "./pbs.ts";
import { oldKernels, packageRepositories, rebootPending, updatesPending } from "./updates.ts";
import { DEFAULT_THRESHOLDS, SEVERITIES, type Finding, type Rule, type Thresholds } from "./types.ts";

/** In report order within each severity. */
export const RULES: Rule[] = [
  proxmoxSecurity,
  packageRepositories,
  noRecentBackup,
  backupServerOnProtectedHost,
  backupsCollide,
  newestBackupMissing,
  backupVerifyFailed,
  notInBackupJob,
  backupsOnlyLocal,
  storageNearlyFull,
  secretInNotes,
  lastBackupFailed,
  verifyNotScheduled,
  gcNotRunning,
  guestAgentNotRunning,
  oldSnapshot,
  certificateExpiring,
  rebootPending,
  duplicateIp,
  updatesPending,
  oldKernels,
  onbootOff,
  stoppedGuestUsingDisk,
  undocumentedGuest,
];

export function runRules(snapshot: Snapshot, thresholds: Partial<Thresholds> = {}, documented: Set<string> = new Set()): Finding[] {
  const ctx = {
    snapshot,
    lab: new Lab(snapshot),
    thresholds: { ...DEFAULT_THRESHOLDS, ...thresholds },
    now: Math.floor(Date.parse(snapshot.scannedAt) / 1000),
    documented,
  };
  const findings = RULES.flatMap((rule) => rule.run(ctx));
  const ruleOrder = new Map(RULES.map((r, i) => [r.id, i]));
  return findings
    .map((finding, i) => ({ finding, i }))
    .sort(
      (a, b) =>
        SEVERITIES.indexOf(a.finding.severity) - SEVERITIES.indexOf(b.finding.severity) ||
        ruleOrder.get(a.finding.ruleId)! - ruleOrder.get(b.finding.ruleId)! ||
        a.i - b.i,
    )
    .map(({ finding }) => finding);
}
