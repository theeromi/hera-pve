import { describe, expect, it } from "vitest";
import { PRODUCT_REPO_URL } from "../src/product.ts";
import { reportProblemUrl } from "../src/report-link.ts";

describe("Report a problem link", () => {
  it("opens the bug report form with the version filled in", () => {
    const url = new URL(reportProblemUrl("0.7.1"));
    expect(`${url.origin}${url.pathname}`).toBe(`${PRODUCT_REPO_URL}/issues/new`);
    expect(Object.fromEntries(url.searchParams)).toEqual({ template: "bug_report.yml", version: "0.7.1" });
  });

  it("leaves the version out when it isn't known", () => {
    for (const version of [undefined, null, ""]) {
      expect(Object.fromEntries(new URL(reportProblemUrl(version)).searchParams)).toEqual({ template: "bug_report.yml" });
    }
  });

  it("only ever carries a plain version number", () => {
    // Nothing from a scan or an error belongs in an address GitHub sees.
    for (const version of ["0.7.1&title=10.0.0.5", "pve.lan", "0.7.1 token=abc", "1.2"]) {
      const params = Object.fromEntries(new URL(reportProblemUrl(version)).searchParams);
      expect(params).toEqual({ template: "bug_report.yml" });
    }
  });

  it("points at the form that exists in this repo", async () => {
    const { readFile } = await import("node:fs/promises");
    const form = await readFile(new URL("../.github/ISSUE_TEMPLATE/bug_report.yml", import.meta.url), "utf8");
    expect(form).toMatch(/^\s+id: version$/m);
  });
});
