import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, test } from "vitest";
import { openDatabase, type Database } from "../src/db/database.ts";
import { Notifier } from "../src/notify/notifier.ts";
import type { SendOptions } from "../src/notify/send.ts";
import { secretBox } from "../src/secrets.ts";
import { buildApp } from "../src/server/app.ts";
import type { NotificationsDto, SettingsDto } from "../src/server/dto.ts";
import { storeSnapshot } from "../src/service.ts";
import type { Snapshot } from "../src/snapshot.ts";

const FIXTURE = JSON.parse(readFileSync(new URL("./fixtures/lab.scrubbed.json", import.meta.url), "utf8")) as Snapshot;
const CODE = "AAAA-BBBB-CCCC";
const box = secretBox("/nonexistent", { HERA_SECRET_KEY: "c".repeat(64) });

let db: Database;
let app: ReturnType<typeof buildApp>;
let sent: Array<{ url: string; body: unknown; options: SendOptions }>;
let cookie: string;

beforeEach(async () => {
  db = openDatabase(":memory:");
  storeSnapshot(db, FIXTURE, "import");
  sent = [];
  const notifier = new Notifier(db, box, {
    log: () => {},
    send: async (url, body, options) => {
      sent.push({ url: url.href, body, options });
      return { ok: true, status: 200, attempts: 1 };
    },
  });
  app = buildApp({ db, connections: () => [], secretBox: box, notifier, setupCode: CODE, dataDir: "/data" });
  const res = await call("POST", "/api/setup", { code: CODE, username: "admin", password: "correct horse battery" });
  cookie = String(res.headers["set-cookie"]).split(";")[0]!;
});

function call(method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown, headers: Record<string, string> = {}) {
  return app.inject({
    method,
    url,
    ...(payload !== undefined ? { payload: payload as object } : {}),
    headers: { ...(method === "GET" ? {} : { "x-hera": "1" }), ...(cookie ? { cookie } : {}), ...headers },
  });
}

const webhook = { kind: "webhook", name: "n8n", url: "http://n8n.lan:5678/webhook/3f2a9c1e-secret", token: "Bearer hidden-value", events: ["finding-new"], details: false };

describe("the notifications API", () => {
  test("needs a login, and X-Hera for every change", async () => {
    expect((await call("GET", "/api/notifications", undefined, { cookie: "" })).statusCode).toBe(401);
    expect((await call("POST", "/api/notifications/targets", webhook, { cookie: "" })).statusCode).toBe(401);
    const noHeader = await app.inject({ method: "POST", url: "/api/notifications/targets", payload: webhook, headers: { cookie } });
    expect(noHeader.statusCode).toBe(403);
    // Spelling the path differently doesn't get past the guard either.
    expect((await app.inject({ method: "GET", url: "/%61pi/notifications" })).statusCode).toBe(401);
  });

  test("nothing is set up by default", async () => {
    expect((await call("GET", "/api/notifications")).json()).toEqual({ heraUrl: "", targets: [] });
  });

  test("adding a target returns only its masked address, never the URL path or token", async () => {
    const res = await call("POST", "/api/notifications/targets", webhook);
    expect(res.statusCode).toBe(200);
    const list = (await call("GET", "/api/notifications")).json<NotificationsDto>();
    expect(list.targets).toEqual([
      expect.objectContaining({ kind: "webhook", name: "n8n", address: "http://n8n.lan:5678/…", hasToken: true, enabled: true, events: ["finding-new"], warnings: [expect.stringMatching(/plain http/)] }),
    ]);
    for (const body of [res.body, JSON.stringify(list)]) {
      expect(body).not.toContain("3f2a9c1e");
      expect(body).not.toContain("hidden-value");
    }
  });

  test("bad addresses are refused with a reason", async () => {
    for (const [patch, message] of [
      [{ url: "ftp://x.lan/a" }, /Only http/],
      [{ url: "http://hooks.example.com/a" }, /Use https/],
      [{ kind: "discord", url: "https://discord.com/x", token: undefined }, /Discord webhook URL/],
      [{ kind: "ntfy", url: "https://ntfy.sh", topic: "no spaces allowed" }, /topic/],
    ] as const) {
      const res = await call("POST", "/api/notifications/targets", { ...webhook, ...patch });
      expect(res.statusCode, JSON.stringify(patch)).toBe(400);
      expect(res.json<{ error: string }>().error).toMatch(message);
    }
    expect((await call("POST", "/api/notifications/targets", { ...webhook, events: ["everything"] })).statusCode).toBe(400);
  });

  test("events, details and on/off can be changed; the address can't", async () => {
    await call("POST", "/api/notifications/targets", webhook);
    const [t] = (await call("GET", "/api/notifications")).json<NotificationsDto>().targets;
    const res = await call("PUT", `/api/notifications/targets/${t!.id}`, { name: "n8n", events: ["resolved", "finding-new"], details: true, enabled: false });
    expect(res.json<NotificationsDto>().targets[0]).toMatchObject({ events: ["finding-new", "resolved"], details: true, enabled: false });
    // Unknown fields are dropped (Fastify's removeAdditional), so a URL sent here changes nothing.
    await call("PUT", `/api/notifications/targets/${t!.id}`, { name: "n8n", events: [], details: true, enabled: true, url: "https://elsewhere.example/x" });
    await call("POST", `/api/notifications/targets/${t!.id}/test`);
    expect(sent.map((x) => x.url)).toEqual([webhook.url]);
    expect((await call("PUT", "/api/notifications/targets/n-missing", { name: "x", events: [], details: false, enabled: true })).statusCode).toBe(404);
  });

  test("Send test goes to that target, and is rate-limited", async () => {
    await call("POST", "/api/notifications/targets", webhook);
    const [t] = (await call("GET", "/api/notifications")).json<NotificationsDto>().targets;
    const first = await call("POST", `/api/notifications/targets/${t!.id}/test`);
    expect(first.json()).toMatchObject({ ok: true, error: null, targets: [expect.objectContaining({ lastSentAt: expect.any(String) })] });
    expect(sent[0]).toMatchObject({ url: webhook.url, body: { kind: "test", title: "HERA-PVE test notification" }, options: { headers: { authorization: webhook.token } } });
    for (let i = 0; i < 4; i++) expect((await call("POST", `/api/notifications/targets/${t!.id}/test`)).statusCode).toBe(200);
    const limited = await call("POST", `/api/notifications/targets/${t!.id}/test`);
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBeDefined();
    expect(sent).toHaveLength(5);
    expect((await call("POST", "/api/notifications/targets/n-missing/test")).statusCode).toBe(404);
  });

  test("targets can be deleted", async () => {
    await call("POST", "/api/notifications/targets", webhook);
    const [t] = (await call("GET", "/api/notifications")).json<NotificationsDto>().targets;
    expect((await call("DELETE", `/api/notifications/targets/${t!.id}`)).json<NotificationsDto>().targets).toEqual([]);
    expect((await call("DELETE", `/api/notifications/targets/${t!.id}`)).statusCode).toBe(404);
  });

  test("the HERA-PVE address is checked, and doesn't disturb the other settings", async () => {
    expect((await call("PUT", "/api/notifications/address", { heraUrl: "javascript:alert(1)" })).statusCode).toBe(400);
    expect((await call("PUT", "/api/notifications/address", { heraUrl: "http://hera.lan:8080/?x=1" })).statusCode).toBe(400);
    expect((await call("PUT", "/api/notifications/address", { heraUrl: " http://hera.lan:8080/ " })).json<NotificationsDto>().heraUrl).toBe("http://hera.lan:8080");
    const settings = (await call("GET", "/api/settings")).json<SettingsDto>();
    expect(settings.settings).not.toHaveProperty("heraUrl");
    // The Settings form sends back exactly what it got.
    expect((await call("PUT", "/api/settings", settings.settings)).statusCode).toBe(200);
    expect((await call("PUT", "/api/notifications/address", { heraUrl: "" })).json<NotificationsDto>().heraUrl).toBe("");
  });
});
