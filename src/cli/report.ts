import { mkdir, writeFile } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { renderMarkdown } from "../report/markdown.ts";
import { runRules } from "../rules/index.ts";
import { SEVERITIES } from "../rules/types.ts";
import { scrubSnapshot } from "../scrub.ts";
import { loadSnapshot } from "./snapshot-file.ts";

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { redact: { type: "boolean", default: false }, out: { type: "string" } },
});

const cwd = process.cwd();
const loaded = loadSnapshot(cwd, positionals[0]);
let snapshot = loaded.snapshot;
if (values.redact) {
  const scrubbed = scrubSnapshot(snapshot, "share");
  if (scrubbed.leaks.length > 0) {
    console.error(`Redaction left ${scrubbed.leaks.length} original value(s) in place, so no report was written.`);
    process.exit(1);
  }
  snapshot = scrubbed.snapshot;
}

const findings = runRules(snapshot);
const markdown = renderMarkdown(snapshot, findings, { redacted: values.redact });
const stamp = snapshot.scannedAt.replace(/[:.]/g, "-");
const out = values.out ? resolve(cwd, values.out) : resolve(cwd, "reports", `report-${stamp}${values.redact ? "-redacted" : ""}.md`);
await mkdir(resolve(out, ".."), { recursive: true });
await writeFile(out, markdown, { mode: 0o600 });

const counts = SEVERITIES.map((s) => `${findings.filter((f) => f.severity === s).length} ${s}`).join(", ");
console.log(`Report from ${relative(cwd, loaded.path)}: ${findings.length} findings (${counts})`);
console.log(`Written to ${relative(cwd, out)}${values.redact ? " (redacted)" : ""}`);
