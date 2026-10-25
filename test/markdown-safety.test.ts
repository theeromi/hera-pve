import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { buildRecoverySheet, recoveryMarkdown } from "../src/recovery/sheet.ts";
import { codeSpan, fence, mdSafe } from "../src/report/md.ts";
import { renderMarkdown } from "../src/report/markdown.ts";
import { runRules } from "../src/rules/index.ts";
import { Lab } from "../src/rules/lab.ts";
import type { Snapshot } from "../src/snapshot.ts";

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/lab.scrubbed.json", import.meta.url), "utf8")) as Snapshot;

// The guest agent's OS name is set inside the guest; a connection name is typed into HERA-PVE.
const EVIL = "Debian](https://evil.example/x) <img src=https://evil.example/p.png> | ```";

describe("Markdown exports", () => {
  test("text from scans can't add links, images, HTML or table columns", () => {
    const s = structuredClone(FIXTURE);
    const conn = s.connections[0]!;
    conn.name = `rack ${EVIL}`;
    const guest = conn.guests.find((g) => g.type === "qemu" && g.agent)!;
    guest.agent = { ...guest.agent!, status: "ok", osInfo: { "pretty-name": EVIL } };
    const lab = new Lab(s);
    const outputs = [renderMarkdown(s, runRules(s)), recoveryMarkdown(buildRecoverySheet(lab, lab.connections[0]!, guest))];
    for (const md of outputs) {
      // Escaped brackets (\[ \]) can't form a link, and an escaped < can't open a tag.
      expect(md).not.toMatch(/(?<!\\)\[[^\]]*(?<!\\)\]\(https:\/\/evil/);
      expect(md).not.toMatch(/(?<!\\)<img/);
      expect(md).not.toMatch(/\\\\/); // and nothing is escaped twice
    }
  });

  test("code blocks and spans can't be closed by their content", () => {
    expect(fence("bash", ["echo '```'"])).toEqual(["````bash", "echo '```'", "````"]);
    expect(codeSpan("a `b` c")).toBe("``a `b` c``");
    expect(mdSafe("[x](y) <b>|")).toBe("\\[x\\](y) \\<b\\>\\|");
  });
});
