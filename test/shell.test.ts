import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { buildRecoverySheet } from "../src/recovery/sheet.ts";
import { runRules } from "../src/rules/index.ts";
import { Lab } from "../src/rules/lab.ts";
import { namespaceFor, shellArg } from "../src/rules/shell.ts";
import type { Snapshot } from "../src/snapshot.ts";

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/lab.scrubbed.json", import.meta.url), "utf8")) as Snapshot;

/**
 * Where a POSIX shell would do something other than pass a literal word: an unquoted
 * metacharacter. Single-quoted text is literal. Returns the offending character, or "".
 */
function unquotedMeta(line: string): string {
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "'") quoted = !quoted;
    else if (!quoted && ch === "\\") i++; // outside quotes a backslash makes the next character literal
    else if (!quoted && /[;&|`$()<>\n"*?[\]{}!#~]/.test(ch)) return ch;
  }
  return quoted ? "unclosed quote" : "";
}

describe("shellArg", () => {
  test("leaves plain values alone and quotes everything else as one word", () => {
    expect(shellArg("pbs-terramaster")).toBe("pbs-terramaster");
    expect(shellArg("store-3:backup/vm/101/2026-10-10T02:30:24Z")).toBe("store-3:backup/vm/101/2026-10-10T02:30:24Z");
    expect(shellArg(101)).toBe("101");
    expect(shellArg("hera-audit@pbs!scan")).toBe("'hera-audit@pbs!scan'"); // ! is history expansion
    expect(shellArg("a b")).toBe("'a b'");
    expect(shellArg("x'; rm -rf / #")).toBe("'x'\\''; rm -rf / #'");
    expect(shellArg("-rf")).toBe("'-rf'");
    expect(shellArg("<local-storage>")).toBe("'<local-storage>'");
    expect(unquotedMeta(`cmd ${shellArg("$(id)`id`;|&<>")}`)).toBe("");
  });

  test("turns a display name into a valid namespace", () => {
    expect(namespaceFor("Lenovo m920q", "pve3")).toBe("lenovo-m920q");
    expect(namespaceFor("Romi's lab!", "pve1")).toBe("romi-s-lab");
    expect(namespaceFor("--- ", "pve2")).toBe("pve2");
  });
});

describe("node update commands from a hostile server", () => {
  const UPDATES = JSON.parse(readFileSync(new URL("./fixtures/lab-updates.scrubbed.json", import.meta.url), "utf8")) as Snapshot;
  const EVIL = "x'\"; $(touch /tmp/p) `id` | a&b <c >d";

  test("package names and repository values can't add shell syntax", () => {
    const s = structuredClone(UPDATES);
    for (const c of s.connections) {
      for (const n of c.nodes) {
        n.packages!.push({ Package: `proxmox-kernel-1.0.0-1-pve${EVIL}`, CurrentState: "Installed" }, { Package: `proxmox-kernel-0.1.0-1-pve-signed`, CurrentState: "Installed" });
        for (const file of (n.repositories!.files as Array<{ repositories: Array<Record<string, unknown>> }>)) {
          for (const r of file.repositories) {
            if ((r.Suites as string[]).some((x) => x.endsWith("-security"))) r.Enabled = 0;
            r.Components = [...(r.Components as string[]), EVIL];
            r.Suites = [...(r.Suites as string[]), EVIL];
            r.Options = [{ Key: "Signed-By", Values: [EVIL] }];
          }
        }
      }
    }
    const lines = runRules(s).filter((f) => ["old-kernels-installed", "package-repositories", "node-reboot-pending", "proxmox-updates-pending"].includes(f.ruleId)).flatMap((f) => f.fix.commands.flatMap((c) => c.lines));
    expect(lines.some((l) => l.startsWith("printf "))).toBe(true);
    expect(lines.some((l) => l.includes("proxmox-kernel-0.1.0-1-pve-signed"))).toBe(true);
    // The one redirect is ours.
    for (const line of lines) expect(unquotedMeta(line.replace(/ > \/etc\/apt\/sources\.list\.d\/debian-security\.sources$/, "")), line).toBe("");
    expect(lines.join("\n")).not.toContain("touch /tmp/p");
  });
});

describe("commands built from hostile names", () => {
  // Values a Proxmox user, a guest or the HERA-PVE admin could set, with shell syntax in them.
  const EVIL = "x'\"; $(touch /tmp/p) `id` | a&b <c >d";
  const hostile = () => {
    const s = structuredClone(FIXTURE);
    for (const c of s.connections) {
      c.name = `${c.name} ${EVIL}`;
      for (const st of c.storage.config ?? []) {
        if (st.type === "pbs") {
          st.datastore = `${st.datastore}${EVIL}`;
          if (st.namespace) st.namespace = `${st.namespace}${EVIL}`;
        }
      }
      for (const g of c.guests) for (const snap of g.snapshots ?? []) snap.name = `${snap.name}${EVIL}`;
      for (const b of c.backups) b.taskUpid = `${b.taskUpid}${EVIL}`;
      for (const t of c.vzdumpTasks) t.upid = `${t.upid}${EVIL}`;
    }
    // Two servers' VM 101 in one namespace, so "Backups collide" names a namespace too.
    delete s.connections.find((c) => c.id === "pve2")!.storage.config!.find((x) => x.storage === "store-5")!.namespace;
    return s;
  };

  test("every value stays one literal word in every fix and restore command", () => {
    const s = hostile();
    const lab = new Lab(s);
    const lines = [
      ...runRules(s).flatMap((f) => f.fix.commands.flatMap((c) => c.lines)),
      ...lab.connections.flatMap((c) => c.guests.flatMap((g) => buildRecoverySheet(lab, c, g).steps.flatMap((step) => step.lines))),
    ];
    // The test copy-restore uses a shell variable on purpose.
    const ours = (line: string) => line === "NEWID=$(pvesh get /cluster/nextid)" || line.includes(" $NEWID ");
    const checked = lines.filter((l) => !ours(l));
    expect(checked.filter((l) => l.includes("touch /tmp/p")).length).toBeGreaterThan(3); // the hostile values really are in there
    for (const line of checked) expect(unquotedMeta(line), line).toBe("");
    for (const line of lines.filter(ours)) expect(unquotedMeta(line.replace("$(pvesh get /cluster/nextid)", "").replace(" $NEWID ", " NEWID ")), line).toBe("");
  });
});
