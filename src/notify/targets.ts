import type { NotificationTarget, TargetSecret } from "../db/notifications.ts";
import type { NotificationTargetDto } from "../server/dto.ts";
import type { TargetKind } from "./catalog.ts";
import { checkUrl, maskedOrigin, maskUrl, PLAIN_HTTP_WARNING } from "./url.ts";

// Turning what the user typed into a target, and a target into what the browser may see.

export interface TargetInput {
  kind: TargetKind;
  /** The webhook or Discord URL, or the ntfy server (https://ntfy.sh when empty). */
  url: string;
  topic?: string;
  token?: string;
}

export const NTFY_DEFAULT_SERVER = "https://ntfy.sh";
const NTFY_TOPIC = /^[-_A-Za-z0-9]{1,64}$/;
/** Header values: printable ASCII, no line breaks, so nothing can add a header of its own. */
const HEADER_VALUE = /^[\x21-\x7e][\x20-\x7e]*$/;
const DISCORD_PATH = /^\/api\/(?:v\d+\/)?webhooks\/\d+\/[\w-]+\/?$/;

export type ParsedTarget = { secret: TargetSecret; warnings: string[] } | { error: string };

export function parseTarget(input: TargetInput): ParsedTarget {
  const token = input.token?.trim() ?? "";
  if (token && !HEADER_VALUE.test(token)) return { error: "The token can only hold printable characters, on one line." };

  if (input.kind === "ntfy") {
    const checked = checkUrl(input.url.trim() || NTFY_DEFAULT_SERVER, "ntfy server");
    if ("error" in checked) return checked;
    // ntfy takes JSON at its root; a path here is usually the topic pasted along with the server.
    if (checked.url.search || checked.url.pathname !== "/") return { error: "Give the ntfy server's address on its own, such as https://ntfy.sh. The topic has its own field." };
    const topic = input.topic?.trim() ?? "";
    if (!NTFY_TOPIC.test(topic)) return { error: "An ntfy topic is 1 to 64 letters, digits, - or _." };
    const secret: TargetSecret = { url: checked.url.href.replace(/\/+$/, ""), topic, ...(token ? { token } : {}) };
    return { secret, warnings: targetWarnings("ntfy", secret) };
  }

  const checked = checkUrl(input.url, input.kind === "discord" ? "Discord webhook URL" : "webhook URL");
  if ("error" in checked) return checked;
  if (input.kind === "discord") {
    if (!DISCORD_PATH.test(checked.url.pathname)) return { error: "That isn't a Discord webhook URL. Copy it from the channel's Integrations → Webhooks: https://discord.com/api/webhooks/…" };
    if (token) return { error: "Discord webhooks don't take a token; it's part of the URL." };
  }
  const secret: TargetSecret = { url: checked.url.href, ...(token ? { token } : {}) };
  return { secret, warnings: targetWarnings(input.kind, secret) };
}

export function targetWarnings(kind: TargetKind, secret: TargetSecret): string[] {
  const warnings: string[] = [];
  let url: URL | undefined;
  try {
    url = new URL(secret.url);
  } catch {
    return warnings;
  }
  if (url.protocol === "http:") warnings.push(PLAIN_HTTP_WARNING);
  if (kind === "ntfy" && url.hostname === "ntfy.sh" && !secret.token) {
    warnings.push("Topics on ntfy.sh are public: anyone who guesses this one can read these notifications. Use a long, random topic, or reserve it and add an access token.");
  }
  return warnings;
}

/** Where a target sends, with the secret parts hidden: webhook paths, Discord tokens and most of an ntfy topic. */
export function describeAddress(target: NotificationTarget): string {
  if (!target.secret) return "Can't be read";
  let url: URL;
  try {
    url = new URL(target.secret.url);
  } catch {
    return "Can't be read";
  }
  if (target.kind === "ntfy") {
    const topic = target.secret.topic ?? "";
    return `${maskedOrigin(url)}/${topic.slice(0, 2)}…`;
  }
  return maskUrl(url);
}

/** A target as the browser sees it: masked, with no URL path, topic or token. */
export function targetView(t: NotificationTarget): NotificationTargetDto {
  return {
    id: t.id,
    kind: t.kind,
    name: t.name,
    address: describeAddress(t),
    hasToken: Boolean(t.secret?.token),
    events: t.events,
    details: t.details,
    enabled: t.enabled,
    warnings: t.secret ? targetWarnings(t.kind, t.secret) : [],
    problem: t.secret ? null : "Its address can't be decrypted (the encryption key changed). Delete it and add it again.",
    lastSentAt: t.lastSentAt,
    lastError: t.lastError,
    lastErrorAt: t.lastErrorAt,
  };
}

/** HERA-PVE's own address for links: http or https, nothing after the path. Empty clears it. */
export function parseHeraUrl(raw: string): { url: string } | { error: string } {
  const text = raw.trim();
  if (!text) return { url: "" };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { error: "That isn't a URL. Use the address you open HERA-PVE at, such as http://hera.lan:8080" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return { error: "Use an http:// or https:// address." };
  if (url.username || url.password) return { error: "Leave the user name and password out of the address." };
  if (url.search || url.hash) return { error: "Use the address without ? or #." };
  return { url: `${url.origin}${url.pathname.replace(/\/+$/, "")}` };
}
