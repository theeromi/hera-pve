import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import { ConfigError, loadConnections } from "../src/config.ts";

const fixtures = fileURLToPath(new URL("./fixtures/tls/", import.meta.url));
const SECRET = "00000000-0000-4000-8000-000000000000";

const block = (n: number, overrides: Record<string, string> = {}) => ({
  [`PVE${n}_HOST`]: `192.0.2.${10 + n}`,
  [`PVE${n}_TOKEN_ID`]: "hera-audit@pve!scan",
  [`PVE${n}_TOKEN_SECRET`]: SECRET,
  [`PVE${n}_CA_FILE`]: "ca.crt",
  ...overrides,
});

function problemsOf(env: Record<string, string>): string[] {
  try {
    loadConnections(env, fixtures);
  } catch (err) {
    if (err instanceof ConfigError) return err.problems;
    throw err;
  }
  return [];
}

describe("loadConnections", () => {
  test("reads numbered blocks and stops at the first empty HOST", () => {
    const connections = loadConnections({ ...block(1), ...block(2, { PVE2_NAME: "um890" }), PVE3_HOST: "" }, fixtures);
    expect(connections.map((c) => [c.id, c.name, c.host, c.port, c.tls.mode])).toEqual([
      ["pve1", undefined, "192.0.2.11", 8006, "ca"],
      ["pve2", "um890", "192.0.2.12", 8006, "ca"],
    ]);
  });

  test("reads Proxmox Backup Server blocks alongside, on port 8007 by default", () => {
    const pbs = { PBS1_HOST: "192.0.2.30", PBS1_TOKEN_ID: "hera-audit@pbs!scan", PBS1_TOKEN_SECRET: SECRET, PBS1_FINGERPRINT: "AB:".repeat(31) + "AB" };
    const connections = loadConnections({ ...block(1), ...pbs, PBS3_HOST: "" }, fixtures);
    expect(connections.map((c) => [c.id, c.kind, c.host, c.port, c.tls.mode])).toEqual([
      ["pve1", undefined, "192.0.2.11", 8006, "ca"],
      ["pbs1", "pbs", "192.0.2.30", 8007, "fingerprint"],
    ]);
    expect(problemsOf({ ...block(1), PBS2_HOST: "192.0.2.31" })).toEqual([
      "PBS2_HOST is set but PBS1_HOST is empty. Connection numbers must be consecutive; scanning stops at the first empty one.",
    ]);
  });

  test("a secret pasted into the token ID is never repeated in the error", () => {
    const pasted = `hera-audit@pve!scan=${SECRET}`;
    const problems = problemsOf({ ...block(1, { PVE1_TOKEN_ID: pasted }) });
    expect(problems.join("\n")).not.toContain(SECRET);
    expect(problems.join("\n")).toMatch(/put only the part before it here, and the secret in PVE1_TOKEN_SECRET/);
  });

  test("parses host:port and bracketed IPv6", () => {
    const [a] = loadConnections(block(1, { PVE1_HOST: "pve.lan:8443" }), fixtures);
    expect([a?.host, a?.port]).toEqual(["pve.lan", 8443]);
    const [b] = loadConnections(block(1, { PVE1_HOST: "[fd00::5]:8006" }), fixtures);
    expect([b?.host, b?.port]).toEqual(["fd00::5", 8006]);
  });

  test("describes a cut-off secret by its shape, never its characters", () => {
    const cutOff = "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3";
    const problems = problemsOf(block(1, { PVE1_TOKEN_SECRET: cutOff }));
    expect(problems.join("\n")).toContain("got 8-4-4-4-7");
    expect(problems.join("\n")).not.toContain(cutOff);
    expect(problems.join("\n")).not.toContain("0e1f2a3");
  });

  test("rejects a gap in the numbering", () => {
    expect(problemsOf({ ...block(1), ...block(3) })).toEqual([
      "PVE3_HOST is set but PVE2_HOST is empty. Connection numbers must be consecutive; scanning stops at the first empty one.",
    ]);
  });

  test("points unnumbered PVE_* keys at the new format", () => {
    expect(problemsOf({ PVE_HOST: "pve.lan" }).join("\n")).toContain("Rename the PVE_* keys to PVE1_*");
  });

  test("normalizes a fingerprint and refuses CA plus fingerprint together", () => {
    const fp = "AB:".repeat(31) + "AB";
    const [c] = loadConnections(block(1, { PVE1_CA_FILE: "", PVE1_FINGERPRINT: fp }), fixtures);
    expect(c?.tls).toEqual({ mode: "fingerprint", fingerprint: "ab".repeat(32) });
    expect(problemsOf(block(1, { PVE1_FINGERPRINT: fp }))[0]).toContain("not both");
  });

  test("reports a missing CA file and a bad token id", () => {
    const problems = problemsOf(block(1, { PVE1_CA_FILE: "nope.pem", PVE1_TOKEN_ID: "hera-audit@pve" }));
    expect(problems).toHaveLength(2);
    expect(problems.join("\n")).toMatch(/PVE1_TOKEN_ID must look like user@realm!tokenname/);
    expect(problems.join("\n")).toMatch(/PVE1_CA_FILE: can't read/);
  });

  test("uses the system trust store when no CA or fingerprint is set", () => {
    const [c] = loadConnections(block(1, { PVE1_CA_FILE: "" }), fixtures);
    expect(c?.tls).toEqual({ mode: "system", servername: undefined });
  });
});
