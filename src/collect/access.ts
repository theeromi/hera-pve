// Records what each endpoint group could read, so a scan can say plainly
// "the token could see X but not Y" on this Proxmox version.

export const ACCESS_GROUPS = ["guestAgent", "vzdumpTasks", "lxcInterfaces", "certificates", "backupJobs", "updates"] as const;
export type AccessGroup = (typeof ACCESS_GROUPS)[number];

export const ACCESS_LABELS: Record<AccessGroup, string> = {
  guestAgent: "guest agent",
  vzdumpTasks: "vzdump tasks",
  lxcInterfaces: "LXC interfaces",
  certificates: "certificates",
  backupJobs: "backup jobs",
  updates: "node updates",
};

export type Outcome = "ok" | "forbidden" | "unsupported" | "error";

export interface AccessEntry {
  status: "ok" | "partial" | "forbidden" | "unsupported" | "skipped" | "error";
  reason: string;
  counts: Record<Outcome, number>;
}

export class AccessTracker {
  readonly #counts = new Map<AccessGroup, Record<Outcome, number>>();
  readonly #notes = new Map<AccessGroup, { status: "skipped" | "unsupported"; reason: string }>();

  record(group: AccessGroup, outcome: Outcome): void {
    const counts = this.#counts.get(group) ?? { ok: 0, forbidden: 0, unsupported: 0, error: 0 };
    counts[outcome]++;
    this.#counts.set(group, counts);
  }

  /** Explains why a group made no calls (skipped) or can't work here (unsupported). */
  note(group: AccessGroup, status: "skipped" | "unsupported", reason: string): void {
    this.#notes.set(group, { status, reason });
  }

  summary(): Record<AccessGroup, AccessEntry> {
    return Object.fromEntries(ACCESS_GROUPS.map((group) => [group, this.#entry(group)])) as Record<AccessGroup, AccessEntry>;
  }

  #entry(group: AccessGroup): AccessEntry {
    const counts = this.#counts.get(group) ?? { ok: 0, forbidden: 0, unsupported: 0, error: 0 };
    const total = counts.ok + counts.forbidden + counts.unsupported + counts.error;
    const note = this.#notes.get(group);
    if (total === 0) {
      return { status: note?.status ?? "skipped", reason: note?.reason ?? "nothing to check", counts };
    }
    const failed = counts.error > 0 ? `; ${counts.error} call(s) failed, see errors` : "";
    if (counts.forbidden > 0 && counts.ok > 0) {
      return { status: "partial", reason: `${counts.ok} allowed, ${counts.forbidden} forbidden${failed}`, counts };
    }
    if (counts.forbidden > 0) return { status: "forbidden", reason: `all ${counts.forbidden} call(s) returned 403`, counts };
    if (counts.ok > 0) return { status: "ok", reason: `${counts.ok} call(s) succeeded${failed}`, counts };
    if (counts.unsupported > 0) {
      return { status: "unsupported", reason: note?.reason ?? "endpoint not available on this Proxmox version", counts };
    }
    return { status: "error", reason: `all ${counts.error} call(s) failed, see errors`, counts };
  }
}
