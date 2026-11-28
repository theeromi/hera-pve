import { isIP } from "node:net";

// Who HERA-PVE answers, and whose address it believes.

/**
 * HERA_TRUST_PROXY: unset or 0 trusts no proxy headers. A number trusts that many proxy
 * hops (1 = the X-Forwarded-For entry your one proxy added). Otherwise it's the proxy's
 * own addresses or CIDRs, comma-separated, and only requests from those are believed.
 * It never trusts every hop: the leftmost X-Forwarded-For entry is whatever the client wrote.
 */
export function trustProxySetting(value: string | undefined): false | string[] | ((address: string, hop: number) => boolean) {
  const v = (value ?? "").trim();
  if (v === "" || v === "0") return false;
  if (/^\d+$/.test(v)) {
    // Hop 0 is the peer that connected; trusting n hops reads the address n proxies vouch for.
    const hops = Number(v);
    return (_address, hop) => hop < hops;
  }
  return v
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/** Names only a LAN can resolve; a public website can't point one of these at you. */
export const LAN_SUFFIXES = [".local", ".lan", ".home", ".home.arpa", ".internal", ".localdomain", ".localhost", ".intranet", ".private", ".corp"];

/**
 * Whether to answer a request for this Host. A DNS-rebinding page reaches the server
 * under its own public name, so public names are refused unless HERA_HOSTNAMES lists
 * them (as a reverse proxy's name would be). Entries may start with "*." for subdomains.
 */
export function hostAllowed(hostHeader: string | undefined, extra: string[] = []): boolean {
  if (!hostHeader) return true; // only non-browser clients omit it
  const host = hostHeader
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, "")
    .replace(/^\[(.*)\]$/, "$1")
    .replace(/\.$/, "");
  if (isIP(host) || host === "localhost" || !host.includes(".")) return true;
  if (LAN_SUFFIXES.some((suffix) => host.endsWith(suffix))) return true;
  return extra.some((name) => {
    const n = name.trim().toLowerCase();
    return n.startsWith("*.") ? host.endsWith(n.slice(1)) : host === n;
  });
}

export function hostnamesSetting(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}
