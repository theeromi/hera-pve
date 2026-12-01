import { PRODUCT_REPO_URL } from "./product.ts";

/**
 * The address of the bug report form on GitHub, for the web UI's "Report a problem" links.
 * Only the version goes into it, never error text, host names, IPs or anything else from a scan:
 * GitHub sees the address, and the form asks for a redacted report instead.
 */
export function reportProblemUrl(version?: string | null): string {
  const url = new URL(`${PRODUCT_REPO_URL}/issues/new`);
  url.searchParams.set("template", "bug_report.yml");
  if (version && /^\d+\.\d+\.\d+$/.test(version)) url.searchParams.set("version", version);
  return url.toString();
}
