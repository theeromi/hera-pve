import { isIP } from "node:net";
import { LAN_SUFFIXES } from "../server/network.ts";

// Which addresses a notification may go to. Only http and https; https everywhere
// except your own network, where a self-hosted n8n or ntfy often has no certificate.

export type CheckedUrl = { url: URL; warnings: string[] } | { error: string };

export const PLAIN_HTTP_WARNING = "This target uses plain http, so its notifications cross your network unencrypted. Use https if it supports it.";

export function checkUrl(raw: string, what = "address"): CheckedUrl {
  const text = raw.trim();
  if (!text) return { error: `Enter the ${what}.` };
  if (text.length > 2048) return { error: `That ${what} is too long.` };
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return { error: `That ${what} isn't a URL. It should start with https://` };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return { error: `Only http:// and https:// addresses work, not ${url.protocol}//.` };
  if (url.username || url.password) return { error: "Leave the user name and password out of the address." };
  if (!url.hostname) return { error: `That ${what} has no host name.` };
  if (unusableHost(url.hostname)) return { error: `That ${what} is a link-local or unspecified IP address, which no notification service uses.` };
  url.hash = "";
  const warnings: string[] = [];
  if (url.protocol === "http:") {
    if (!isLanHost(url.hostname)) return { error: "Use https:// for a target outside your network. Plain http is only allowed for LAN addresses." };
    warnings.push(PLAIN_HTTP_WARNING);
  }
  return { url, warnings };
}

/**
 * Link-local (169.254.0.0/16, fe80::/10, where cloud metadata services live) and unspecified
 * (0.0.0.0/8, ::) addresses: no notification service listens there, so they're refused outright.
 */
export function unusableHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  const family = isIP(host);
  if (family === 4) {
    const [a = 0, b = 0] = host.split(".").map(Number);
    return a === 0 || (a === 169 && b === 254);
  }
  return family === 6 && (host === "::" || /^fe[89ab]/.test(host));
}

/** Private and loopback addresses, and names only a LAN resolves (one word, .lan, .home.arpa...). */
export function isLanHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1").replace(/\.$/, "");
  const family = isIP(host);
  if (family === 4) {
    const [a = 0, b = 0] = host.split(".").map(Number);
    return a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (family === 6) return host === "::1" || /^f[cd]/.test(host);
  return host === "localhost" || !host.includes(".") || LAN_SUFFIXES.some((suffix) => host.endsWith(suffix));
}

/** The address with everything after the host hidden: paths and queries often carry the secret part. */
export function maskUrl(url: URL): string {
  const rest = url.pathname !== "/" || url.search ? "/…" : "";
  return `${maskedOrigin(url)}${rest}`;
}

/** The origin, with a host name's first label shortened when it may be a key (abc123.m.pipedream.net). */
export function maskedOrigin(url: URL): string {
  const secret = hostSecret(url.hostname);
  const host = secret ? `${secret.slice(0, 2)}…${url.hostname.slice(secret.length)}` : url.hostname;
  return `${url.protocol}//${host}${url.port ? `:${url.port}` : ""}`;
}

/**
 * The part of a host name that may work as a password: some services put the key in the
 * first label. Only names with three or more labels; IPs and names like ntfy.sh are kept.
 */
export function hostSecret(hostname: string): string | undefined {
  if (isIP(hostname.replace(/^\[(.*)\]$/, "$1"))) return undefined;
  const labels = hostname.split(".");
  return labels.length >= 3 && labels[0]!.length > 2 ? labels[0] : undefined;
}
