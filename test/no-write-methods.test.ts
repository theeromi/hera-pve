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
