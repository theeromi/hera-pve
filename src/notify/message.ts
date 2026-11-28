import type { TargetSecret } from "../db/notifications.ts";
import { PRODUCT_NAME } from "../product.ts";
import type { Severity } from "../rules/types.ts";
import { redactText } from "../scrub.ts";
import type { NotifyEvent, TargetKind } from "./catalog.ts";

// What a notification says, and how each channel carries it. A notification holds only
// what's listed in NotifyItem: never notes, IPs, MACs, tokens or a finding's details.

export interface NotifyItem {
  /** What happened. */
  event: Exclude<NotifyEvent, "digest">;
  /** Every event this answers to: a new high "Last backup failed" is a new finding and a failed backup. */
  events: NotifyEvent[];
  about: "finding" | "server";
  severity: Severity | null;
  /** For a finding that got worse: its severity at the scan before. */
  was: Severity | null;
  /** The rule's title ("Not in any backup job"), or for a server, what went wrong ("Token rejected"). */
  title: string;
  /** The server's name in HERA-PVE. */
  server: string;
  /** The guest, node or storage, e.g. `VM 102 "web"`. Null for a server, and for a finding about an IP address. */
  target: string | null;
  /** One line on why it matters. Sent only by targets with details on. */
  why: string;
  /** The HERA-PVE page about it, e.g. /guests/pve1/102. */
  path: string;
  /** Stable for the same finding or server, so automations can match "fixed" to "new". */
  id: string;
}

export interface Digest {
  findings: Record<Severity, number>;
  muted: number;
  servers: number;
  failing: number;
}

export interface Notification {
  kind: "scan" | "digest" | "test";
  sentAt: string;
  scan: { id: number; startedAt: string; status: "ok" | "partial" | "failed" } | null;
  items: NotifyItem[];
  digest: Digest | null;
  /** HERA-PVE's address, without a trailing slash. Null: no links. */
  baseUrl: string | null;
  /** Adds each item's why-it-matters line. */
  details: boolean;
}

export interface OutgoingRequest {
  url: URL;
  body: unknown;
  headers: Record<string, string>;
}

export const WEBHOOK_SCHEMA = "hera-pve.notification.v1";
const SEVERITY_WORD: Record<Severity, string> = { critical: "Critical", high: "High", medium: "Medium", low: "Low" };
/** Items listed in one ntfy message before "and N more". */
const NTFY_MAX_ITEMS = 15;
/** Discord allows 10 embeds per message. */
const DISCORD_MAX_EMBEDS = 10;

export function buildRequest(kind: TargetKind, secret: TargetSecret, n: Notification): OutgoingRequest {
  const clean = redacted(n);
  if (kind === "ntfy") return ntfyRequest(secret, clean);
  if (kind === "discord") return { url: new URL(secret.url), body: discordBody(clean), headers: {} };
  return { url: new URL(secret.url), body: webhookBody(clean), headers: secret.token ? { authorization: secret.token } : {} };
}

/** A last guard: every text field passes through address redaction, whatever the rules put in it. */
export function redacted(n: Notification): Notification {
  return {
    ...n,
    items: n.items.map((i) => ({
      ...i,
      title: redactText(i.title),
      server: redactText(i.server),
      target: i.target === null ? null : redactText(i.target),
      why: n.details ? redactText(i.why) : "",
    })),
  };
}

// --- Text shared by every channel ------------------------------------------------

export function headline(n: Notification): string {
  if (n.kind === "test") return `${PRODUCT_NAME} test notification`;
  if (n.kind === "digest") return `${PRODUCT_NAME} weekly summary`;
  if (n.items.length === 1) return itemLine(n.items[0]!);
  const count = (event: NotifyItem["event"]) => n.items.filter((i) => i.event === event).length;
  const parts = [
    [count("server-failed"), "server not scanned", "servers not scanned"],
    [count("finding-new"), "new finding", "new findings"],
    [count("backup-failed"), "failed backup", "failed backups"],
    [count("resolved"), "fixed", "fixed"],
  ] as const;
  return parts
    .filter(([c]) => c > 0)
    .map(([c, one, many]) => `${c} ${c === 1 ? one : many}`)
    .join(", ");
}

export function itemLine(i: NotifyItem): string {
  const where = i.target ? `${i.target} on ${i.server}` : i.server;
  if (i.about === "server") return i.event === "resolved" ? `${i.server} scans again` : `Couldn't scan ${i.server}: ${lowerFirst(i.title)}`;
  if (i.event === "resolved") return `Fixed: ${i.title} (${where})`;
  const severity = i.severity ? SEVERITY_WORD[i.severity] : "Finding";
  return `${severity}${i.was ? ` (was ${i.was})` : ""}: ${i.title} (${where})`;
}

export function bodyLines(n: Notification, max = Infinity): string[] {
  if (n.kind === "test") return ["Notifications from HERA-PVE reach this target. Real ones name the severity, the finding, the guest and its server."];
  if (n.kind === "digest" && n.digest) return digestLines(n.digest);
  const lines = n.items.slice(0, max).flatMap((i) => [itemLine(i), ...(n.details && i.why ? [`  ${i.why}`] : [])]);
  if (n.items.length > max) lines.push(`And ${n.items.length - max} more.`);
  return lines;
}

function digestLines(d: Digest): string[] {
  const open = (["critical", "high", "medium", "low"] as const).map((s) => `${d.findings[s]} ${s}`).join(", ");
  return [
    `Open findings: ${open}${d.muted ? ` (${d.muted} muted)` : ""}.`,
    d.failing ? `${d.failing} of ${d.servers} servers couldn't be scanned.` : `All ${d.servers} servers scanned.`,
  ];
}

/** The page a notification as a whole points at. */
export function notificationPath(n: Notification): string {
  if (n.kind === "test") return "/settings";
  if (n.kind === "digest") return "/";
  if (n.items.length === 1) return n.items[0]!.path;
  return n.scan ? `/changes/${n.scan.id}` : "/";
}

export function linkFor(n: Notification, path: string): string | null {
  return n.baseUrl ? `${n.baseUrl}${path}` : null;
}

function worst(n: Notification): Severity | null {
  for (const s of ["critical", "high", "medium", "low"] as const) if (n.items.some((i) => i.severity === s && i.event !== "resolved")) return s;
  return null;
}

// --- Generic webhook --------------------------------------------------------------

/** The documented JSON (docs/notifications.md). Fields are always present; null when they don't apply. */
export function webhookBody(n: Notification) {
  return {
    schema: WEBHOOK_SCHEMA,
    source: PRODUCT_NAME,
    kind: n.kind,
    sentAt: n.sentAt,
    title: headline(n),
    text: bodyLines(n).join("\n"),
    link: linkFor(n, notificationPath(n)),
    scan: n.scan,
    items: n.items.map((i) => ({
      id: i.id,
      event: i.event,
      about: i.about,
      severity: i.severity,
      was: i.was,
      title: i.title,
      server: i.server,
      target: i.target,
      why: n.details ? i.why : null,
      link: linkFor(n, i.path),
    })),
    digest: n.digest,
  };
}

// --- ntfy -------------------------------------------------------------------------

const NTFY_PRIORITY: Record<Severity, number> = { critical: 5, high: 4, medium: 3, low: 2 };

export function ntfyRequest(secret: TargetSecret, n: Notification): OutgoingRequest {
  // JSON publishing: POST to the server's root with the topic in the body, which carries
  // any text safely (headers can't hold UTF-8).
  const url = new URL(`${secret.url.replace(/\/+$/, "")}/`);
  const link = linkFor(n, notificationPath(n));
  const sev = worst(n);
  const serverDown = n.items.some((i) => i.event === "server-failed");
  const onlyFixed = n.items.length > 0 && n.items.every((i) => i.event === "resolved");
  let priority = 3;
  let tag = "test_tube";
  if (n.kind === "digest") [priority, tag] = [2, "bar_chart"];
  else if (n.kind === "scan" && onlyFixed) [priority, tag] = [2, "white_check_mark"];
  else if (n.kind === "scan") {
    // A server that can't be scanned is at least "high": nothing about it is being checked.
    priority = Math.max(sev ? NTFY_PRIORITY[sev] : 3, serverDown ? 4 : 0);
    tag = sev === "critical" ? "rotating_light" : serverDown ? "electric_plug" : "warning";
  }
  const body = {
    topic: secret.topic ?? "",
    title: headline(n),
    message: bodyLines(n, NTFY_MAX_ITEMS).join("\n"),
    priority,
    tags: [tag, "hera-pve"],
    ...(link ? { click: link, actions: [{ action: "view", label: `Open ${PRODUCT_NAME}`, url: link }] } : {}),
  };
  return { url, body, headers: secret.token ? { authorization: `Bearer ${secret.token}` } : {} };
}

// --- Discord ----------------------------------------------------------------------

const COLORS = { critical: 0xc81e1e, high: 0xd9480f, medium: 0xb7791f, low: 0x5b6472, fixed: 0x15803d, info: 0x0f766e };

export function discordBody(n: Notification) {
  const embed = (title: string, description: string, color: number, path: string) => {
    const url = linkFor(n, path);
    // Titles are plain text in Discord, so they aren't escaped.
    return { title: clip(title, 256), ...(description ? { description: clip(description, 4000) } : {}), color, ...(url ? { url } : {}) };
  };
  let embeds: Array<ReturnType<typeof embed>>;
  if (n.kind !== "scan") {
    embeds = [embed(headline(n), bodyLines(n).map(escapeDiscord).join("\n"), COLORS.info, notificationPath(n))];
  } else {
    const shown = n.items.length > DISCORD_MAX_EMBEDS ? n.items.slice(0, DISCORD_MAX_EMBEDS - 1) : n.items;
    embeds = shown.map((i) => {
      const where = i.target ? `${i.target} on ${i.server}` : i.server;
      const title = i.about === "server" ? itemLine(i) : i.event === "resolved" ? `Fixed: ${i.title}` : `${i.severity ? SEVERITY_WORD[i.severity] : "Finding"}${i.was ? ` (was ${i.was})` : ""}: ${i.title}`;
      const description = [i.about === "finding" ? escapeDiscord(where) : "", n.details && i.why ? escapeDiscord(i.why) : ""].filter(Boolean).join("\n");
      const color = i.event === "resolved" ? COLORS.fixed : i.severity ? COLORS[i.severity] : COLORS.critical;
      return embed(title, description, color, i.path);
    });
    if (shown.length < n.items.length) embeds.push(embed(`And ${n.items.length - shown.length} more`, "", COLORS.info, notificationPath(n)));
  }
  return {
    username: PRODUCT_NAME,
    content: clip(escapeDiscord(headline(n)), 2000),
    embeds,
    // Names come from Proxmox and HERA-PVE's own settings; none of them may ping anyone.
    allowed_mentions: { parse: [] },
  };
}

/** Discord renders Markdown in messages and embed descriptions; names are shown as typed. */
function escapeDiscord(text: string): string {
  return text.replace(/([\\*_~`|[\]<>])/g, "\\$1").replace(/^([#>-])/gm, "\\$1");
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function lowerFirst(text: string): string {
  return text.charAt(0).toLowerCase() + text.slice(1);
}
