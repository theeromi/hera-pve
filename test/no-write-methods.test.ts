import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

const proxmoxDir = fileURLToPath(new URL("../src/proxmox", import.meta.url));

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sourceFiles(path) : [path];
  });
}

test("no write method appears anywhere in src/proxmox", () => {
  const offenders = sourceFiles(proxmoxDir).flatMap((file) =>
    readFileSync(file, "utf8")
      .split("\n")
      .flatMap((line, i) => (/\b(post|put|patch|delete)\b/i.test(line) ? [`${file}:${i + 1}: ${line.trim()}`] : [])),
  );
  expect(offenders).toEqual([]);
});

test("the client sends GET and only GET", () => {
  const source = readFileSync(join(proxmoxDir, "client.ts"), "utf8");
  const methods = [...source.matchAll(/method:\s*["'`](\w+)/g)].map((m) => m[1]);
  expect(methods).toEqual(["GET"]);
});

test("the backup server scan never calls endpoints that leak secrets or touch hardware", () => {
  // /report includes remote.cfg (stored remote credentials) with only Sys.Audit; remote scans log in
  // to the remote with those credentials; tape status endpoints lock the drive and send it commands.
  const source = readFileSync(fileURLToPath(new URL("../src/collect/scan-pbs.ts", import.meta.url)), "utf8");
  // Comments explain what's avoided, and import paths ("./scan-connection.ts") aren't endpoints.
  const code = source
    .split("\n")
    .filter((line) => !line.trim().startsWith("//") && !line.startsWith("import "))
    .join("\n");
  for (const forbidden of ["/report", "/certificates", "/config/remote", "/tape", "/scan"]) expect(code).not.toContain(forbidden);
});

test("the Proxmox VE scan never asks for the full update list", () => {
  // /apt/update needs Sys.Modify, so a read-only token gets a 403; HERA-PVE uses /apt/versions instead.
  const source = readFileSync(fileURLToPath(new URL("../src/collect/scan-connection.ts", import.meta.url)), "utf8");
  const code = source
    .split("\n")
    .filter((line) => !line.trim().startsWith("//") && !line.startsWith("import "))
    .join("\n");
  expect(code).toContain("/apt/versions");
  for (const forbidden of ["/apt/update", "/apt/changelog"]) expect(code).not.toContain(forbidden);
});

test("notifications live outside src/proxmox and never use the Proxmox client", () => {
  // Notifications POST to the targets the user adds; that code must not be able to reach a Proxmox server.
  const notifyDir = fileURLToPath(new URL("../src/notify", import.meta.url));
  const imports = sourceFiles(notifyDir).flatMap((file) => [...readFileSync(file, "utf8").matchAll(/from\s+["']([^"']+)["']/g)].map((m) => m[1]!));
  expect(imports.length).toBeGreaterThan(0);
  expect(imports.filter((path) => path.includes("proxmox/") || path.includes("/collect/"))).toEqual([]);
});
