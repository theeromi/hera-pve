import { X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { connectionRegistry } from "../src/connections.ts";
import { storedConnections } from "../src/db/connections.ts";
import { openDatabase, type Database } from "../src/db/database.ts";
import { secretBox } from "../src/secrets.ts";
import { buildApp } from "../src/server/app.ts";
import { probeCertificate, serverKind, testConnection } from "../src/server/connect.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/tls/${name}`, import.meta.url), "utf8");
const CA = fixture("ca.crt");
const CERT = fixture("server.crt");
const KEY = fixture("server.key");
const FINGERPRINT = new X509Certificate(CERT).fingerprint256;
const TOKEN_ID = "hera-audit@pve!scan";
const SECRET = "11111111-2222-4333-8444-555555555555";
const AUDITOR = ["Datastore.Audit", "Mapping.Audit", "Pool.Audit", "SDN.Audit", "Sys.Audit", "VM.Audit", "VM.GuestAgent.Audit"];

/** Just enough of the Proxmox API for the add-server flow. */
class FakeProxmox {
  server!: Server;
  port = 0;
  requests: Array<{ path: string; auth: string | undefined }> = [];
  privileges = AUDITOR;

  async start() {
    this.server = createServer({ key: KEY, cert: CERT }, (req, res) => {
      const path = (req.url ?? "").replace(/^\/api2\/json/, "");
      this.requests.push({ path, auth: req.headers.authorization });
      if (req.headers.authorization !== `PVEAPIToken=${TOKEN_ID}=${SECRET}`) {
        res.writeHead(401, "authentication failure").end("{}");
        return;
      }
      const data: Record<string, unknown> = {
        "/version": { version: "9.2.21" },
        "/access/permissions": { "/": Object.fromEntries(this.privileges.map((p) => [p, 1])) },
        "/access/users?full=1": [{ userid: "hera-audit@pve", tokens: [{ tokenid: "scan", privsep: 1 }] }],
        "/cluster/status": [{ type: "node", name: "pve", online: 1, ip: "127.0.0.1" }],
        "/nodes/pve/certificates/info": [{ filename: "pve-root-ca.pem", pem: CA }],
      };
      if (!(path in data)) {
        res.writeHead(404).end("{}");
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: data[path] }));
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", r));
    this.port = (this.server.address() as AddressInfo).port;
  }

  stop() {
    this.server.closeAllConnections();
    return new Promise<void>((r) => this.server.close(() => r()));
  }
}

let pve: FakeProxmox;
beforeEach(async () => {
  pve = new FakeProxmox();
  await pve.start();
});
afterEach(() => pve.stop());

const input = (extra: Partial<Parameters<typeof testConnection>[0]> = {}) => ({ kind: "pve" as const, host: "127.0.0.1", port: pve.port, tokenId: TOKEN_ID, tokenSecret: SECRET, ...extra });

describe("adding a server", () => {
  test("probing reads the certificate and sends nothing", async () => {
    const probe = await probeCertificate("127.0.0.1", pve.port);
    expect(probe.trustedBySystem).toBe(false);
    expect(probe.certificate.fingerprint256).toBe(FINGERPRINT);
    expect(probe.certificate.san).toContain("IP Address:127.0.0.1");
    expect(pve.requests).toEqual([]);
  });

  test("the token isn't sent until the fingerprint is confirmed, and must match", async () => {
    expect(await testConnection(input())).toEqual({ ok: false, error: "Confirm the certificate fingerprint first." });
    expect((await testConnection(input({ fingerprint: "AB:".repeat(31) + "AB" }))).ok).toBe(false);
    expect(pve.requests).toEqual([]);
  });

  test("a confirmed fingerprint leads to trusting the cluster CA read over the pinned connection", async () => {
    const result = await testConnection(input({ fingerprint: FINGERPRINT }));
    expect(result).toMatchObject({ ok: true, kind: "pve", version: "9.2.21", nodes: ["pve"], privsep: 1, suggestedName: "pve", privileges: AUDITOR });
    if (!result.ok) throw new Error(result.error);
    expect(result.tls).toEqual({ mode: "ca", ca: CA, servername: undefined });
    expect(result.tlsSummary).toMatch(/^Trusts its cluster CA/);
  });

  test("a token that can change anything is refused, with the fix", async () => {
    pve.privileges = [...AUDITOR, "VM.PowerMgmt"];
    const result = await testConnection(input({ fingerprint: FINGERPRINT }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toContain("This token isn't read-only. It holds: VM.PowerMgmt.");
    expect(result.error).toContain("pveum acl modify / --tokens 'hera-audit@pve!scan' --roles PVEAuditor");
  });

  test("a wrong secret gets a plain explanation", async () => {
    const result = await testConnection(input({ fingerprint: FINGERPRINT, tokenSecret: "99999999-2222-4333-8444-555555555555" }));
    expect(result).toEqual({ ok: false, error: expect.stringMatching(/^Proxmox rejected the token/) });
  });

  test("a Proxmox Backup Server is recognised from its certificate, instead of failing on the token", () => {
    // The organisation names in each product's default self-signed certificate, as on the dev lab.
    expect(serverKind("Proxmox Backup Server", "Proxmox Backup Server")).toBe("pbs");
    expect(serverKind("Proxmox Virtual Environment", "PVE Cluster Manager CA")).toBe("pve");
    expect(serverKind("", "Let's Encrypt")).toBe("unknown");
  });

  test("nothing listening on the port gets a hint about the Proxmox ports", async () => {
    const port = pve.port;
    await pve.stop();
    await expect(probeCertificate("127.0.0.1", port)).rejects.toThrow(/ECONNREFUSED.*Proxmox VE uses port 8006 and Proxmox Backup Server 8007/);
    await pve.start();
  });
});

describe("adding a Proxmox Backup Server", () => {
  const PBS_TOKEN = "hera-audit@pbs!scan";
  let pbs: Server;
  let port = 0;
  const seen: Array<string | undefined> = [];

  beforeEach(async () => {
    seen.length = 0;
    pbs = createServer({ key: KEY, cert: CERT }, (req, res) => {
      seen.push(req.headers.authorization);
      // PBS separates the token ID and secret with a colon, where Proxmox VE uses "=".
      if (req.headers.authorization !== `PBSAPIToken=${PBS_TOKEN}:${SECRET}`) {
        res.writeHead(401).end("{}");
        return;
      }
      const path = (req.url ?? "").replace(/^\/api2\/json/, "");
      const data: Record<string, unknown> = {
        "/version": { version: "4.2", release: "8" },
        "/access/permissions": { "/": { "Datastore.Audit": true } },
        "/admin/datastore": [{ store: "homelab" }],
      };
      res.writeHead(path in data ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify({ data: data[path] ?? null }));
    });
    await new Promise<void>((r) => pbs.listen(0, "127.0.0.1", r));
    port = (pbs.address() as AddressInfo).port;
  });
  afterEach(() => {
    pbs.closeAllConnections();
    return new Promise<void>((r) => pbs.close(() => r()));
  });

  test("tests the token with the PBS header and keeps the fingerprint pin", async () => {
    const result = await testConnection({ kind: "pbs", host: "127.0.0.1", port, tokenId: PBS_TOKEN, tokenSecret: SECRET, fingerprint: FINGERPRINT });
    expect(result).toMatchObject({ ok: true, kind: "pbs", version: "4.2.8", datastores: ["homelab"], privileges: ["Datastore.Audit"], warnings: [] });
    if (!result.ok) throw new Error(result.error);
    expect(result.tls).toEqual({ mode: "fingerprint", fingerprint: FINGERPRINT.replaceAll(":", "").toLowerCase() });
    expect(seen.every((h) => h?.startsWith("PBSAPIToken="))).toBe(true);
  });
});

describe("the connections API", () => {
  let db: Database;
  let dir: string;
  beforeEach(() => {
    db = openDatabase(":memory:");
    dir = mkdtempSync(join(tmpdir(), "hera-box-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function loggedIn() {
    const box = secretBox(dir, {});
    const app = buildApp({ db, connections: connectionRegistry(db, box, []), secretBox: box, setupCode: "AAAA-BBBB-CCCC", dataDir: dir });
    const res = await app.inject({ method: "POST", url: "/api/setup", headers: { "x-hera": "1" }, payload: { code: "AAAA-BBBB-CCCC", username: "admin", password: "correct horse battery" } });
    const cookie = String(res.headers["set-cookie"]).split(";")[0]!;
    const call = (method: "GET" | "POST" | "DELETE" | "PUT", url: string, payload?: object) =>
      app.inject({ method, url, payload, headers: { cookie, "x-hera": "1" } });
    return { app, box, call };
  }

  test("probe, save, list, rename and remove a server; the secret is encrypted at rest", async () => {
    const { box, call } = await loggedIn();
    const address = `127.0.0.1:${pve.port}`;
    const probe = await call("POST", "/api/connections/probe", { address });
    expect(probe.json().certificate.fingerprint256).toBe(FINGERPRINT);

    const saved = await call("POST", "/api/connections", { address, tokenId: TOKEN_ID, tokenSecret: SECRET, fingerprint: FINGERPRINT });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ ok: true, name: "pve" });

    const raw = db.prepare("SELECT token_secret, tls_mode, ca_pem FROM connections").get() as { token_secret: string; tls_mode: string; ca_pem: string };
    expect(raw.token_secret).toMatch(/^v1:/);
    expect(raw.token_secret).not.toContain(SECRET);
    expect(raw.tls_mode).toBe("ca");
    expect(storedConnections(db, box)[0]?.config).toMatchObject({ tokenSecret: SECRET, host: "127.0.0.1", source: "db" });
    expect(statSync(join(dir, "secret.key")).mode & 0o777).toBe(0o600);

    const list = await call("GET", "/api/connections");
    expect(list.json().connections[0]).toMatchObject({ source: "db", name: "pve", tokenId: TOKEN_ID, tls: { mode: "ca" } });
    expect(list.body).not.toContain(SECRET);

    const duplicate = await call("POST", "/api/connections", { address, tokenId: TOKEN_ID, tokenSecret: SECRET, fingerprint: FINGERPRINT });
    expect(duplicate.statusCode).toBe(409);

    const id = saved.json().id as string;
    expect((await call("PUT", `/api/connections/${id}`, { name: "basement" })).statusCode).toBe(200);
    expect((await call("GET", "/api/connections")).json().connections[0].name).toBe("basement");
    expect((await call("DELETE", `/api/connections/${id}`)).statusCode).toBe(200);
    expect((await call("GET", "/api/connections")).json().connections).toEqual([]);
  });

  test("a cut-off secret is caught before anything is sent", async () => {
    const { call } = await loggedIn();
    const res = await call("POST", "/api/connections/test", { address: `127.0.0.1:${pve.port}`, tokenId: TOKEN_ID, tokenSecret: "11111111-2222-4333-8444-5555", fingerprint: FINGERPRINT });
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toContain("8-4-4-4-4");
    expect(pve.requests).toEqual([]);
  });

  test("a token that can't be decrypted any more is reported, not scanned", () => {
    const box = secretBox(dir, {});
    db.prepare(
      "INSERT INTO connections (id, name, host, port, token_id, token_secret, tls_mode, created_at, updated_at) VALUES ('c-1', 'x', 'h', 8006, ?, 'v1:AAAA', 'system', '', '')",
    ).run(TOKEN_ID);
    expect(connectionRegistry(db, box, [])()[0]?.problem).toMatch(/can't be decrypted/);
  });
});

describe("secretBox", () => {
  test("encrypts with a random IV, and a different key can't decrypt", () => {
    const a = secretBox("/nonexistent", { HERA_SECRET_KEY: "a".repeat(32) });
    const b = secretBox("/nonexistent", { HERA_SECRET_KEY: "b".repeat(32) });
    const sealed = a.encrypt(SECRET);
    expect(sealed).not.toBe(a.encrypt(SECRET));
    expect(a.decrypt(sealed)).toBe(SECRET);
    expect(() => b.decrypt(sealed)).toThrow();
    expect(() => secretBox("/nonexistent", { HERA_SECRET_KEY: "short" })).toThrow(/at least 32/);
  });
});
