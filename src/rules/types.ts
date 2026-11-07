import type { Snapshot } from "../snapshot.ts";
import type { Lab } from "./lab.ts";

export type Severity = "critical" | "high" | "medium" | "low";
export const SEVERITIES: Severity[] = ["critical", "high", "medium", "low"];

/** Defaults; the Settings screen will make these editable. */
export interface Thresholds {
  backupMaxAgeDays: number;
  storageHighPct: number;
  storageCriticalPct: number;
  snapshotMaxAgeDays: number;
  certWarnDays: number;
  /** The cluster CA is harder to rotate, so it warns earlier. */
  caWarnDays: number;
  /** Old kernels: the newest this many stay installed, besides the running one. */
  kernelKeepCount: number;
}

export const DEFAULT_THRESHOLDS: Thresholds = {
  backupMaxAgeDays: 7,
  storageHighPct: 85,
  storageCriticalPct: 95,
  snapshotMaxAgeDays: 30,
  certWarnDays: 30,
  caWarnDays: 180,
  kernelKeepCount: 3,
};

export interface FindingTarget {
  kind: "guest" | "node" | "storage" | "connection" | "ip";
  connectionId: string;
  connectionName: string;
  /** VMID, node name, storage key or IP, unique within the connection and kind. */
  id: string;
  /** Human label, e.g. `VM 102 "pbs"`. */
  label: string;
  node?: string;
}

export interface CommandBlock {
  /** Where to run it, e.g. "On server-a (node pve), as root" or "Inside the VM". */
  where: string;
  lines: string[];
}

export interface Finding {
  /** Stable across scans: rule + target. Acks and change tracking key on this. */
  key: string;
  ruleId: string;
  ruleTitle: string;
  severity: Severity;
  target: FindingTarget;
  /** One specific line about this target. */
  summary: string;
  /** One line on why it matters. */
  why: string;
  details: string[];
  fix: { steps: string[]; commands: CommandBlock[] };
}

export interface RuleContext {
  snapshot: Snapshot;
  lab: Lab;
  thresholds: Thresholds;
  /** Scan time in Unix seconds; rules never read the wall clock. */
  now: number;
  /** "connectionId:vmid" of guests with a purpose written in HERA-PVE. */
  documented: Set<string>;
}

export interface Rule {
  id: string;
  title: string;
  run(ctx: RuleContext): Finding[];
}

export function makeFinding(
  rule: Pick<Rule, "id" | "title">,
  severity: Severity,
  target: FindingTarget,
  parts: { summary: string; why: string; details?: string[]; steps?: string[]; commands?: CommandBlock[] },
): Finding {
  return {
    key: `${rule.id}:${target.connectionId}:${target.kind}:${target.id}`,
    ruleId: rule.id,
    ruleTitle: rule.title,
    severity,
    target,
    summary: parts.summary,
    why: parts.why,
    details: parts.details ?? [],
    fix: { steps: parts.steps ?? [], commands: (parts.commands ?? []).filter((c) => c.lines.length > 0) },
  };
}
