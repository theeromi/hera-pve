import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo, Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import tls from "node:tls";
import { afterEach, describe, expect, test } from "vitest";
import type { ConnectionConfig, TlsTrust } from "../src/config.ts";
import { createClient, type ProxmoxClient } from "../src/proxmox/client.ts";

// Test-only certificates: a CA, a server cert it signed for localhost/127.0.0.1,
// and an unrelated CA. See test/fixtures/tls/README.md.
const fixture = (name: string) => readFileSync(new URL(`./fixtures/tls/${name}`, import.meta.url), "utf8");
const CA = fixture("ca.crt");
const OTHER_CA = fixture("other-ca.crt");
const SERVER_CERT = fixture("server.crt");
const SERVER_KEY = fixture("server.key");
const SERVER_FINGERPRINT = new X509Certificate(SERVER_CERT).fingerprint256.replaceAll(":", "").toLowerCase();

const SECRET = "00000000-0000-4000-8000-000000000000";
const TOKEN_HEADER = `PVEAPIToken=hera-audit@pve!scan=${SECRET}`;

interface FakeProxmox {
  port: number;
  /** Every decrypted byte the server received, across all connections. */
  received(): string;
  close(): Promise<void>;
}

/** A TLS server that records what it receives and answers like GET /version. */
async function fakeProxmox(): Promise<FakeProxmox> {
  const chunks: Buffer[] = [];
  const sockets = new Set<Socket>();
  const body = JSON.stringify({ data: { version: "9.2.21" } });
  const server = tls.createServer({ key: SERVER_KEY, cert: SERVER_CERT }, (socket) => {
    sockets.add(socket);
    let request = Buffer.alloc(0);
    let answered = false;
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      request = Buffer.concat([request, chunk]);
      if (!answered && request.includes("\r\n\r\n")) {
        answered = true;
        socket.end(
          `HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
        );
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("tlsClientError", () => {});
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    received: () => Buffer.concat(chunks).toString("utf8"),
    close: () =>
      new Promise<void>((resolve) => {
        for (const socket of sockets) socket.destroy();
        server.close(() => resolve());
      }),
  };
}

const connection = (port: number, trust: TlsTrust): ConnectionConfig => ({
  id: "pve1",
  host: "127.0.0.1",
  port,
  tokenId: "hera-audit@pve!scan",
  tokenSecret: SECRET,
  tls: trust,
});

let server: FakeProxmox;
let client: ProxmoxClient | undefined;

async function setup(trust: TlsTrust) {
  server = await fakeProxmox();
  client = createClient(connection(server.port, trust));
  return client;
}

async function expectRefusedWithoutToken(c: ProxmoxClient, message?: RegExp) {
  await expect(c.get("/version")).rejects.toThrow(message ?? /./);
  await delay(100); // give any stray bytes time to arrive
  expect(server.received()).not.toContain("PVEAPIToken");
  expect(server.received()).toBe("");
}

afterEach(async () => {
  client?.close();
  client = undefined;
  await server?.close();
});

describe("CA trust", () => {
  test("accepts a server signed by the configured CA, and sends the token to it", async () => {
    const c = await setup({ mode: "ca", caFile: "ca.crt", ca: CA });
    await expect(c.get("/version")).resolves.toEqual({ version: "9.2.21" });
    expect(server.received()).toContain(TOKEN_HEADER); // proves the server would see a leaked token
  });

  test("a server signed by a different CA never receives the token", async () => {
    await expectRefusedWithoutToken(await setup({ mode: "ca", caFile: "other-ca.crt", ca: OTHER_CA }));
  });

  test("checks the hostname against PVEn_TLS_SERVERNAME when set", async () => {
    const ok = await setup({ mode: "ca", caFile: "ca.crt", ca: CA, servername: "localhost" });
    await expect(ok.get("/version")).resolves.toEqual({ version: "9.2.21" });
  });

  test("a certificate that doesn't match the expected name never receives the token", async () => {
    await expectRefusedWithoutToken(await setup({ mode: "ca", caFile: "ca.crt", ca: CA, servername: "pve.example" }));
  });
});

describe("fingerprint pin", () => {
  test("accepts the pinned certificate", async () => {
    const c = await setup({ mode: "fingerprint", fingerprint: SERVER_FINGERPRINT });
    await expect(c.get("/version")).resolves.toEqual({ version: "9.2.21" });
  });

  test("a server with a different certificate never receives the token", async () => {
    const c = await setup({ mode: "fingerprint", fingerprint: "ab".repeat(32) });
    await expectRefusedWithoutToken(c, /fingerprint mismatch/);
  });
});

describe("system trust store", () => {
  test("a private CA isn't trusted, and nothing is sent", async () => {
    await expectRefusedWithoutToken(await setup({ mode: "system" }));
  });
});
