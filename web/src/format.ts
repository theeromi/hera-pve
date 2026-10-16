import type { Severity } from "../../src/server/dto.ts";

export const SEVERITIES: Severity[] = ["critical", "high", "medium", "low"];

export function bytes(n: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let value = n;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** "3 days ago", "in 2 hours". */
export function relative(date: string | number | Date): string {
  const ms = new Date(typeof date === "number" ? date * 1000 : date).getTime() - Date.now();
  const abs = Math.abs(ms);
  const [value, unit] =
    abs < 60_000 ? [Math.round(ms / 1000), "second"] :
    abs < 3_600_000 ? [Math.round(ms / 60_000), "minute"] :
    abs < 86_400_000 ? [Math.round(ms / 3_600_000), "hour"] :
    [Math.round(ms / 86_400_000), "day"];
  return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(value, unit as Intl.RelativeTimeFormatUnit);
}

export function dateTime(date: string | number): string {
  return new Date(typeof date === "number" ? date * 1000 : date).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** "Oct 15, 10:30 PM" this year, with the year for older dates: short enough for a table column. */
export function shortDateTime(date: number): string {
  const d = new Date(date * 1000);
  const year = d.getFullYear() === new Date().getFullYear() ? {} : { year: "numeric" as const };
  return d.toLocaleString(undefined, { month: "short", day: "numeric", ...year, hour: "numeric", minute: "2-digit" });
}

export function day(date: string | number): string {
  return new Date(typeof date === "number" ? date * 1000 : date).toLocaleDateString(undefined, { dateStyle: "medium" });
}

export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export function guestPath(connectionId: string, vmid: number | string): string {
  return `/guests/${encodeURIComponent(connectionId)}/${vmid}`;
}

/** "local · server-a" for a single server's store; every name for a shared one. */
export function storeTitle(s: { names: Array<{ storage: string; connectionName: string }> }): string {
  const ids = [...new Set(s.names.map((n) => n.storage))].join(", ");
  const servers = [...new Set(s.names.map((n) => n.connectionName))];
  return servers.length === 1 ? `${ids} · ${servers[0]}` : ids;
}
