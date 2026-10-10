import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { renderMarkdown } from "../src/report/markdown.ts";
import { runRules } from "../src/rules/index.ts";
import { scrubSnapshot } from "../src/scrub.ts";
import type { Snapshot } from "../src/snapshot.ts";

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/lab.scrubbed.json", import.meta.url), "utf8")) as Snapshot;

/** A small made-up lab with every kind of identifying value the scrubber handles. */
function sampleLab(): Snapshot {
  const lab = structuredClone(FIXTURE);
  const c = lab.connections[0]!;
  c.name = "basement-rack";
  c.host = "192.168.50.10";
  c.nodes[0]!.ip = "192.168.50.10";
  c.nodes[0]!.certificates = [
    {
      filename: "pve-ssl.pem",
      san: ["IP Address:192.168.50.10", "DNS:pve", "DNS:pve.smithfamily.lan"],
      fingerprint: "AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89:AB:CD:EF:01:23:45:67:89",
      pem: "-----BEGIN CERTIFICATE-----\nMIIBfake\n-----END CERTIFICATE-----",
    },
  ];
  const g = c.guests[1]!;
  g.name = "nextcloud-smith";
  g.config = { ...g.config, name: "nextcloud-smith", description: "Family photos. root password: hunter2", net0: "virtio=BC:24:11:AA:BB:CC,bridge=vmbr0", sshkeys: "ssh-ed25519%20AAAAC3fake" };
  g.agent = {
    status: "ok",
    networkInterfaces: [
      { name: "eth0", "ip-addresses": [{ "ip-address": "192.168.50.21", "ip-address-type": "ipv4" }, { "ip-address": "2a01:4f8:1:2::21", "ip-address-type": "ipv6" }] },
      { name: "docker0", "ip-addresses": [{ "ip-address": "172.17.0.1", "ip-address-type": "ipv4" }] },
    ],
  };
  const other = c.guests[2]!;
  other.agent = { status: "ok", networkInterfaces: [{ name: "docker0", "ip-addresses": [{ "ip-address": "172.17.0.1", "ip-address-type": "ipv4" }] }] };
  return lab;
}

describe("scrubSnapshot", () => {
  test("fixture level removes every identifying value and reports no leaks", () => {
    const { snapshot, leaks } = scrubSnapshot(sampleLab(), "fixture");
    const text = JSON.stringify(snapshot);
    expect(leaks).toEqual([]);
    for (const secret of ["basement-rack", "192.168.50", "smithfamily", "nextcloud", "smith", "hunter2", "BC:24:11", "2a01:4f8", "AAAAC3fake", "MIIBfake", "AB:CD:EF:01"]) {
      expect(text).not.toContain(secret);
    }
  });

  test("keeps relationships: one address maps to one fake, and interface names survive", () => {
    const { snapshot } = scrubSnapshot(sampleLab(), "fixture");
    const c = snapshot.connections[0]!;
    expect(c.host).toBe(c.nodes[0]!.ip);
    const docker = (g: number) => (c.guests[g]!.agent!.networkInterfaces as Array<{ name: string; "ip-addresses": Array<{ "ip-address": string }> }>).find((i) => i.name === "docker0")!["ip-addresses"][0]!["ip-address"];
    expect(docker(1)).toBe(docker(2));
    expect(c.guests[1]!.config!.description).toBe("[scrubbed notes]");
    expect(c.guests[1]!.config!.name).toBe(c.guests[1]!.name);
  });

  test("share level hides network identity but keeps names readable", () => {
    const { snapshot, leaks } = scrubSnapshot(sampleLab(), "share");
    const text = JSON.stringify(snapshot);
    expect(leaks).toEqual([]);
    expect(text).not.toContain("192.168.50");
    expect(text).not.toContain("smithfamily");
    expect(text).not.toContain("hunter2");
    expect(snapshot.connections[0]!.name).toBe("basement-rack");
    expect(snapshot.connections[0]!.guests[1]!.name).toBe("nextcloud-smith");
  });

  test("scrubbing the committed fixture again changes nothing that matters to the rules", () => {
    const again = scrubSnapshot(FIXTURE, "fixture").snapshot;
    expect(runRules(again).map((f) => [f.ruleId, f.severity, f.target.id])).toEqual(runRules(FIXTURE).map((f) => [f.ruleId, f.severity, f.target.id]));
  });
});

describe("renderMarkdown", () => {
  const md = renderMarkdown(FIXTURE, runRules(FIXTURE));

  test("renders every section without placeholder junk", () => {
    for (const heading of ["# HERA-PVE report", "## Critical (1)", "## High (12)", "## Medium (6)", "## Low (14)", "## Inventory", "## Scan coverage"]) {
      expect(md).toContain(heading);
    }
    expect(md).not.toMatch(/undefined|NaN|\[object Object\]/);
  });

  test("puts fix commands in copyable blocks, and low findings in tables", () => {
    expect(md).toContain("```bash\nvzdump 102 --storage store-1 --mode snapshot\n```");
    expect(md).toMatch(/### Undocumented guest · 9\n\n\*Why it matters:\*.*\n\n\| Server \| Target \| Finding \| Fix \|/);
  });
});
