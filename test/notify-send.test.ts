import { readFileSync } from "node:fs";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import tls from "node:tls";
import { afterEach, describe, expect, test } from "vitest";
import { postJson } from "../src/notify/send.ts";

// A local receiver stands in for every target: it records each request and answers
// however the test says.

interface Received {
  path: string;
  headers: IncomingMessage["headers"];
  body: string;
}

interface Receiver {
  url: (path?: string) => URL;
  requests: Received[];
  close: () => Promise<void>;
}

const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(open.splice(0).map((close) => close()));
});

async function receiver(answer: (req: IncomingMessage, res: ServerResponse, n: number) => void): Promise<Receiver> {
  const requests: Received[] = [];
  const sockets = new Set<Socket>();
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      requests.push({ path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks).toString("utf8") });
      answer(req, res, requests.length);
    });
  });
  server.on("connection", (s) => (sockets.add(s), s.on("close", () => sockets.delete(s))));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const close = () =>
    new Promise<void>((resolve) => {
      for (const s of sockets) s.destroy();
      server.close(() => resolve());
    });
  open.push(close);
  return { url: (path = "/hook") => new URL(`http://127.0.0.1:${port}${path}`), requests, close };
}

const fast = { timeoutMs: 300, retryDelayMs: 20 };

describe("sending a notification", () => {
  test("POSTs the JSON with its headers, and a 2xx is a success", async () => {
    const r = await receiver((_req, res) => res.writeHead(204).end());
    const result = await postJson(r.url(), { hello: "world" }, { ...fast, headers: { authorization: "Bearer abc" } });
    expect(result).toEqual({ ok: true, status: 204, attempts: 1 });
    expect(r.requests).toHaveLength(1);
    expect(JSON.parse(r.requests[0]!.body)).toEqual({ hello: "world" });
    expect(r.requests[0]!.headers).toMatchObject({ "content-type": "application/json", authorization: "Bearer abc", "user-agent": "HERA-PVE" });
  });

  test("redirects aren't followed, or retried", async () => {
    const r = await receiver((req, res) => (req.url === "/hook" ? res.writeHead(302, { location: "/elsewhere" }).end() : res.writeHead(200).end()));
    const result = await postJson(r.url(), {}, fast);
    expect(result).toMatchObject({ ok: false, status: 302, attempts: 1 });
    expect(result.error).toMatch(/redirect/);
    expect(r.requests.map((q) => q.path)).toEqual(["/hook"]);
  });

  test("a target that never answers times out, and is tried exactly once more", async () => {
    const r = await receiver(() => {
      // never answers
    });
    const started = Date.now();
    const result = await postJson(r.url(), {}, fast);
    expect(result).toMatchObject({ ok: false, attempts: 2 });
    expect(result.error).toMatch(/No answer within/);
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(r.requests).toHaveLength(2);
  });

  test("a server error is retried once, and a second success counts", async () => {
    const r = await receiver((_req, res, n) => res.writeHead(n === 1 ? 503 : 200).end());
    expect(await postJson(r.url(), {}, fast)).toEqual({ ok: true, status: 200, attempts: 2 });
  });

  test("at most one retry", async () => {
    const r = await receiver((_req, res) => res.writeHead(500).end());
    const result = await postJson(r.url(), {}, fast);
    expect(result).toMatchObject({ ok: false, status: 500, attempts: 2 });
    expect(r.requests).toHaveLength(2);
  });

  test("a refused token isn't retried", async () => {
    const r = await receiver((_req, res) => res.writeHead(401).end());
    expect(await postJson(r.url(), {}, fast)).toMatchObject({ ok: false, status: 401, attempts: 1 });
  });

  test("the response body is never read: an endless one doesn't hold the send open", async () => {
    const r = await receiver((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      const timer = setInterval(() => res.write("x".repeat(64 * 1024)), 5);
      res.on("close", () => clearInterval(timer));
    });
    const started = Date.now();
    expect(await postJson(r.url(), {}, { ...fast, timeoutMs: 5_000 })).toEqual({ ok: true, status: 200, attempts: 1 });
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  test("nothing listening: an error, not a throw, and the path never shows in it", async () => {
    const r = await receiver((_req, res) => res.end());
    const url = r.url("/api/webhooks/123/very-secret-token");
    await r.close();
    const result = await postJson(url, {}, { ...fast, secrets: ["very-secret-token"] });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/ECONNREFUSED/);
    expect(result.error).not.toContain("very-secret-token");
  });

  test("certificates are verified: an untrusted one fails before any byte of the notification is sent", async () => {
    const fixture = (name: string) => readFileSync(new URL(`./fixtures/tls/${name}`, import.meta.url), "utf8");
    const received: Buffer[] = [];
    const server = tls.createServer({ key: fixture("server.key"), cert: fixture("server.crt") }, (socket) => socket.on("data", (c: Buffer) => received.push(c)));
    server.on("tlsClientError", () => {});
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    open.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    const port = (server.address() as AddressInfo).port;
    const result = await postJson(new URL(`https://localhost:${port}/hook`), { secret: "payload" }, { ...fast, headers: { authorization: "Bearer never-sent" } });
    expect(result).toMatchObject({ ok: false, attempts: 1 });
    expect(result.error).toMatch(/certificate|issuer/i);
    expect(Buffer.concat(received).toString("utf8")).not.toMatch(/payload|never-sent/);
  });
});
