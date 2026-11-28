// What a notification target can be and what it can be sent. Shared with the web UI,
// so nothing here imports Node modules.

export type TargetKind = "webhook" | "ntfy" | "discord";

export const TARGET_KINDS: Array<{ kind: TargetKind; label: string }> = [
  { kind: "webhook", label: "Webhook" },
  { kind: "ntfy", label: "ntfy" },
  { kind: "discord", label: "Discord" },
];

export type NotifyEvent = "finding-new" | "backup-failed" | "server-failed" | "resolved" | "digest";

export const NOTIFY_EVENTS: Array<{ id: NotifyEvent; label: string; hint: string }> = [
  { id: "finding-new", label: "New critical or high finding", hint: "Sent once, by the scan that first finds it, or when a finding gets worse." },
  { id: "backup-failed", label: "A backup failed", hint: "A guest's latest backup failed, or a backup run failed before it started." },
  { id: "server-failed", label: "A server couldn't be scanned", hint: "It can't be reached, its token was rejected, or it needs attention in Setup." },
  { id: "resolved", label: "Fixed", hint: "A critical or high finding is gone, or a server scans again." },
  { id: "digest", label: "Weekly summary", hint: "Open findings by severity, with the first scan after 08:00 on Monday." },
];

export const DEFAULT_EVENTS: NotifyEvent[] = ["finding-new", "backup-failed", "server-failed"];

export const EVENT_IDS: NotifyEvent[] = NOTIFY_EVENTS.map((e) => e.id);
