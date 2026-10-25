import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:https";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, test } from "vitest";
import { storable, withDeadline } from "../src/collect/scan-connection.ts";
import type { ConnectionConfig } from "../src/config.ts";
import { createClient } from "../src/proxmox/client.ts";

// A hostile or broken server mustn't hold a scan open forever or fill memory.
const fixture = (name: string) => readFileSync(new URL(`./fixtures/tls/${name}`, import.meta.url), "utf8");
const CERT = fixture("server.crt");
const FINGERPRINT = new X509Certificate(CERT).fingerprint256.replaceAll(":", "").toLowerCase();

let server: Server | undefined;
afterEach(() => {
  server?.closeAllConnections();
  return new Promise<void>((r) => (server ? server.close(() => r()) : r()));
});

async function serve(handler: Parameters<typeof createServer>[1]): Promise<ConnectionConfig> {
  server = createServer({ key: fixture("server.key"), cert: CERT }, handler);
  await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return { id: "t", host: "127.0.0.1", port, tokenId: "a@pve!b", tokenSecret: "00000000-0000-4000-8000-000000000000", tls: { mode: "fingerprint", fingerprint: FINGERPRINT } };
}

describe("talking to a hostile server", () => {
  test("a server that trickles one byte at a time still hits the deadline", async () => {
    const conn = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      const timer = setInterval(() => res.write(" "), 50); // never silent long enough for the idle timeout
      res.on("close", () => clearInterval(timer));
    });
    const client = createClient(conn, { timeoutMs: 1000, deadlineMs: 400 });
    const started = Date.now();
    await expect(client.get("/version")).rejects.toThrow(/took longer than 0.4s/);
    expect(Date.now() - started).toBeLessThan(1500);
    client.close();
  });

  test("an oversized body is cut off instead of filling memory", async () => {
    const conn = await serve((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(`{"data":"${"x".repeat(64 * 1024)}"}`);
    });
    const client = createClient(conn, { maxBytes: 16 * 1024 });
    await expect(client.get("/version")).rejects.toThrow(/larger than/);
    client.close();
  });

  test("a whole scan has a deadline, and results that can't be stored fail only that server", async () => {
    await expect(withDeadline(new Promise(() => {}), 50)).rejects.toThrow(/took longer than/);
    let deep: Record<string, unknown> = {};
    const root = deep;
    for (let i = 0; i < 200_000; i++) deep = deep.next = {};
    const result = storable({ status: "ok", config: root } as { status: string; failure?: string; config?: unknown }, () => ({ status: "ok" }));
    expect(result).toMatchObject({ status: "failed", failure: expect.stringMatching(/couldn't be stored/) });
  });
});
