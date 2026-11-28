import { setImmediate as nextTurn } from "node:timers/promises";
import type { Database } from "../db/database.ts";
import { findingAcks } from "../db/notes.ts";
import { getHeraUrl, getNotifyState, getTarget, listTargets, recordDigest, recordSend, setNotifyState, type NotificationTarget } from "../db/notifications.ts";
import { loadFindings, loadSnapshot, previousScan } from "../db/scans.ts";
import { SEVERITIES, type Severity } from "../rules/types.ts";
import type { SecretBox } from "../secrets.ts";
import type { ScanOutcome } from "../service.ts";
import type { Finding } from "../rules/types.ts";
import type { Snapshot } from "../snapshot.ts";
import { failingServers, scannedServers, scanNotices, type ServerProblem } from "./events.ts";
import { buildRequest, type Digest, type Notification, type NotifyItem } from "./message.ts";
import { postJson, type SendOptions, type SendResult } from "./send.ts";
import { hostSecret } from "./url.ts";

// Sends notifications after a scan has been saved. It runs beside the scan, never inside
// it: nothing here can delay a scan or make it fail, and one target failing doesn't
// affect the others.

export interface NotifierOptions {
  log?: (message: string) => void;
  now?: () => Date;
  /** Replaced in tests. */
  send?: (url: URL, body: unknown, options: SendOptions) => Promise<SendResult>;
  timeoutMs?: number;
  retryDelayMs?: number;
}

const FAILING_KEY = "failing-servers";
/** How far back to look for a returning server's last successful scan: five days of 6-hour scans. */
const BASELINE_SCANS = 20;

export class Notifier {
  readonly #db: Database;
  readonly #box: SecretBox;
  readonly #log: (message: string) => void;
  readonly #now: () => Date;
  readonly #send: NonNullable<NotifierOptions["send"]>;
  readonly #sendOptions: SendOptions;
  readonly #pending = new Set<Promise<void>>();
  /** Targets with a weekly summary on its way, so a scan right after can't send a second. */
  readonly #digesting = new Set<string>();

  constructor(db: Database, box: SecretBox, options: NotifierOptions = {}) {
    this.#db = db;
    this.#box = box;
    this.#log = options.log ?? ((message) => console.log(message));
    this.#now = options.now ?? (() => new Date());
    this.#send = options.send ?? postJson;
    this.#sendOptions = { timeoutMs: options.timeoutMs ?? 10_000, retryDelayMs: options.retryDelayMs ?? 3_000 };
  }

  /**
   * Call after a scan is saved, without awaiting it. The returned promise always
   * resolves; it's there for tests and the CLI, which wait for sends to finish.
   */
  afterScan(outcome: ScanOutcome, problems: ServerProblem[] = []): Promise<void> {
    const work = this.#afterScan(outcome, problems).catch((err: unknown) => this.#log(`Notifications failed: ${messageOf(err)}`));
    this.#pending.add(work);
    void work.finally(() => this.#pending.delete(work));
    return work;
  }

  /** Waits for sends in flight (each is bounded by its own timeout), or at most `maxMs`, for a clean shutdown. */
  async idle(maxMs = Infinity): Promise<void> {
    const all = Promise.allSettled([...this.#pending]);
    if (!Number.isFinite(maxMs)) {
      await all;
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([all, new Promise((resolve) => (timer = setTimeout(resolve, maxMs)))]);
    clearTimeout(timer);
  }

  async sendTest(id: string): Promise<SendResult | undefined> {
    const target = getTarget(this.#db, this.#box, id);
    if (!target) return undefined;
    const n = this.#notification("test", [], null, null, target.details);
    return this.#deliver(target, n);
  }

  async #afterScan(outcome: ScanOutcome, problems: ServerProblem[]): Promise<void> {
    // Imported scans are history, not news.
    if (outcome.record.trigger === "import") return;
    // Let the scan's own work finish first; everything below happens after it.
    await nextTurn();
    const targets = listTargets(this.#db, this.#box).filter((t) => t.enabled);
    if (targets.length === 0) {
      // Still remembered, so turning a target on later doesn't report old outages as new.
      setNotifyState(this.#db, FAILING_KEY, failingServers(outcome.snapshot, problems));
      return;
    }
    const items = this.#notices(outcome, problems);
    const scan = { id: outcome.record.id, startedAt: outcome.record.startedAt, status: outcome.record.status };
    const now = this.#now();
    const digest = targets.some((t) => t.events.includes("digest")) ? digestOf(this.#db, outcome, problems) : null;
    await Promise.allSettled(
      targets.map(async (target) => {
        const mine = items.filter((i) => i.events.some((e) => target.events.includes(e)));
        if (mine.length > 0) await this.#deliver(target, this.#notification("scan", mine, scan, null, target.details));
        if (digest && target.events.includes("digest") && !this.#digesting.has(target.id) && digestDue(now, new Date(target.lastDigestAt ?? target.createdAt))) {
          this.#digesting.add(target.id);
          try {
            const result = await this.#deliver(target, this.#notification("digest", [], scan, digest, target.details));
            if (result.ok) recordDigest(this.#db, target.id, now);
          } finally {
            this.#digesting.delete(target.id);
          }
        }
      }),
    );
  }

  /** What this scan has to say; the failures are remembered for the next one. */
  #notices(outcome: ScanOutcome, problems: ServerProblem[]): NotifyItem[] {
    const prevRecord = previousScan(this.#db, outcome.record.id);
    const previous = prevRecord ? { snapshot: loadSnapshot(this.#db, prevRecord.id), findings: loadFindings(this.#db, prevRecord.id) } : undefined;
    const baselines = prevRecord && previous ? this.#baselines(outcome, prevRecord.id, previous.snapshot) : undefined;
    const muted = new Set([...findingAcks(this.#db)].filter(([, a]) => a.kind === "mute").map(([key]) => key));
    const { items, failing } = scanNotices({
      snapshot: outcome.snapshot,
      findings: outcome.findings,
      previous,
      muted,
      problems,
      failingBefore: getNotifyState<string[]>(this.#db, FAILING_KEY),
      baselines,
    });
    setNotifyState(this.#db, FAILING_KEY, failing);
    return items;
  }

  /**
   * For servers scanned now but not in the scan before, the findings of the last scan that
   * reached each one, looking back at most BASELINE_SCANS scans. Runs only after an outage
   * or when a server was added.
   */
  #baselines(outcome: ScanOutcome, prevId: number, prevSnapshot: Snapshot): Map<string, Finding[]> {
    const before = scannedServers(prevSnapshot);
    const wanted = new Set([...scannedServers(outcome.snapshot)].filter((id) => !before.has(id)));
    const found = new Map<string, Finding[]>();
    let id = prevId;
    for (let i = 0; i < BASELINE_SCANS && wanted.size > 0; i++) {
      const record = previousScan(this.#db, id);
      if (!record) break;
      id = record.id;
      const scanned = scannedServers(loadSnapshot(this.#db, id));
      const reached = [...wanted].filter((server) => scanned.has(server));
      if (reached.length === 0) continue;
      const findings = loadFindings(this.#db, id);
      for (const server of reached) {
        found.set(server, findings);
        wanted.delete(server);
      }
    }
    return found;
  }

  #notification(kind: Notification["kind"], items: NotifyItem[], scan: Notification["scan"], digest: Digest | null, details: boolean): Notification {
    const base = getHeraUrl(this.#db).replace(/\/+$/, "");
    return { kind, sentAt: this.#now().toISOString(), scan, items, digest, baseUrl: base || null, details };
  }

  async #deliver(target: NotificationTarget, n: Notification): Promise<SendResult> {
    let result: SendResult;
    if (!target.secret) {
      result = { ok: false, attempts: 0, error: "Its address can't be decrypted (the encryption key changed). Delete it and add it again." };
    } else {
      try {
        const request = buildRequest(target.kind, target.secret, n);
        const secrets = [target.secret.url, target.secret.topic ?? "", target.secret.token ?? "", hostSecret(request.url.hostname) ?? ""];
        result = await this.#send(request.url, request.body, { ...this.#sendOptions, headers: request.headers, secrets });
      } catch (err) {
        result = { ok: false, attempts: 0, error: `Couldn't send: ${messageOf(err)}` };
      }
    }
    try {
      recordSend(this.#db, target.id, result, this.#now());
    } catch {
      // The target was deleted while sending.
    }
    if (!result.ok) this.#log(`Notification to "${target.name}" failed: ${result.error ?? "unknown error"}`);
    return result;
  }
}

/** Open findings by severity, leaving out muted ones, and how many servers are failing. */
export function digestOf(db: Database, outcome: ScanOutcome, problems: ServerProblem[]): Digest {
  const acks = findingAcks(db);
  const open = outcome.findings.filter((f) => acks.get(f.key)?.kind !== "mute");
  const servers = [...outcome.snapshot.connections, ...(outcome.snapshot.backupServers ?? [])];
  return {
    findings: Object.fromEntries(SEVERITIES.map((s) => [s, open.filter((f) => f.severity === s).length])) as Record<Severity, number>,
    muted: outcome.findings.length - open.length,
    servers: servers.length + problems.length,
    failing: servers.filter((s) => s.status === "failed").length + problems.length,
  };
}

/**
 * The weekly summary goes with the first scan after 08:00 on Monday (local time, like
 * the scan schedule), once per week. `last` is the previous summary, or when it was turned on.
 */
export function digestDue(now: Date, last: Date): boolean {
  const slot = new Date(now);
  slot.setDate(slot.getDate() - ((slot.getDay() + 6) % 7));
  slot.setHours(8, 0, 0, 0);
  if (slot > now) slot.setDate(slot.getDate() - 7);
  return last < slot;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
