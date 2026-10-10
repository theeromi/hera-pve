import { writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { scrubSnapshot } from "../scrub.ts";
import { loadSnapshot } from "./snapshot-file.ts";

// Turns a real snapshot into a test fixture that's safe to commit.

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { out: { type: "string", default: "test/fixtures/lab.scrubbed.json" } },
});

const cwd = process.cwd();
const loaded = loadSnapshot(cwd, positionals[0]);
const { snapshot, leaks } = scrubSnapshot(loaded.snapshot, "fixture");
if (leaks.length > 0) {
  console.error(`Scrubbing left ${leaks.length} original value(s) in the output, so nothing was written:`);
  for (const leak of leaks) console.error(`  - ${leak}`);
  process.exit(1);
}

const out = resolve(cwd, values.out);
const text = `${JSON.stringify(snapshot, null, 2)}\n`;
await writeFile(out, text);
console.log(`Scrubbed ${relative(cwd, loaded.path)} → ${relative(cwd, out)} (${(text.length / 1024).toFixed(0)} KB). Review it before committing.`);
