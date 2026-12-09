import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize, resolve, sep } from "node:path";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { hostAllowed, type trustProxySetting } from "./network.ts";
import { DEFAULT_PORTS, parseHost, tokenProblems, type ServerKind } from "../config.ts";
import type { KnownConnection } from "../connections.ts";
import { deleteConnection, renameConnection, saveConnection } from "../db/connections.ts";
import type { SecretBox } from "../secrets.ts";
import { probeCertificate, testConnection } from "./connect.ts";
import type { Database } from "../db/database.ts";
import { deleteFindingAck, documentedGuests, guestNotes, saveFindingAck, saveGuestNote } from "../db/notes.ts";
import { createTarget, deleteTarget, getHeraUrl, getTarget, listTargets, setHeraUrl, updateTarget } from "../db/notifications.ts";
import { replaceFindings } from "../db/scans.ts";
import { EVENT_IDS, TARGET_KINDS, type NotifyEvent, type TargetKind } from "../notify/catalog.ts";
import type { Notifier } from "../notify/notifier.ts";
import { parseHeraUrl, parseTarget, targetView } from "../notify/targets.ts";
import { getSettings, setSetting, type Settings } from "../db/settings.ts";
import { allRecoverySheets, recoveryBundleMarkdown } from "../recovery/bundle.ts";
import type { RecoveryExporter } from "../recovery/export.ts";
import { buildRecoverySheet, recoveryMarkdown } from "../recovery/sheet.ts";
import { buildReport } from "../report/build.ts";
import { runRules } from "../rules/index.ts";
import type { Scheduler } from "../scheduler.ts";
import {
  changePassword,
  checkLogin,
  createSession,
  createUser,
  endSession,
  LoginLimiter,
  passwordProblem,
  sameCode,
  sessionUser,
  SESSION_DAYS,
  userCount,
  type User,
} from "./auth.ts";
import { PRODUCT_VERSION } from "../product.ts";
import type { NotificationsDto, RecoveryExportDto, RecoverySheetsDto, SessionDto, SettingsDto } from "./dto.ts";
import { changesView, currentFindings, guestDetail, guestRows, LatestScan, overview, recoverySheets, scansList, setupView, stores } from "./views.ts";

export interface AppOptions {
  db: Database;
  /** Every known server, read fresh on each call. */
  connections: () => KnownConnection[];
  /** Encrypts token secrets for servers added in the Setup screen. */
  secretBox?: SecretBox;
  envProblems?: string[];
  scheduler?: Scheduler;
  /** Sends notifications; needed for "Send test". */
  notifier?: Notifier;
  /** Copies recovery sheets to HERA_RECOVERY_DIR after each scan. */
  exporter?: RecoveryExporter;
  /** Built web UI (dist/web). */
  staticDir?: string;
  /** Required to create the first account; printed to the console at startup. */
  setupCode?: string;
  dataDir: string;
  /** Trust X-Forwarded-* from a reverse proxy (Caddy, Cloudflare Tunnel). */
  /** From HERA_TRUST_PROXY: false, a hop count, or the proxy's addresses (see network.ts). */
  trustProxy?: ReturnType<typeof trustProxySetting>;
  /** Extra names the server answers to (HERA_HOSTNAMES), beyond IPs and LAN-only names. */
  allowedHosts?: string[];
}

const COOKIE = "hera_session";
const PUBLIC_API = new Set(["/api/session", "/api/setup", "/api/login"]);

/**
 * Every registered route is an API route and needs a session (unless public) and,
 * for changes, X-Hera. Only unmatched requests (the web UI's files) skip that.
 */
function isApiRoute(request: FastifyRequest): boolean {
  return request.routeOptions.url !== undefined;
}
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
};

declare module "fastify" {
  interface FastifyRequest {
    user?: User;
  }
}

export function buildApp(options: AppOptions): FastifyInstance {
  const { db, connections, scheduler } = options;
  const app = Fastify({ logger: false, trustProxy: options.trustProxy ?? false, bodyLimit: 64 * 1024 });
  const latest = new LatestScan(db);
  const limiter = new LoginLimiter();
  // "Send test" reaches out to another server, so it can't be used to hammer one.
  const testLimiter = new LoginLimiter(5, 60_000);
  let setupCode = options.setupCode;

  app.addHook("onSend", async (request, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("Referrer-Policy", "no-referrer");
    reply.header("X-Frame-Options", "DENY");
    reply.header(
      "Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    );
    if (isApiRoute(request)) reply.header("Cache-Control", "no-store");
    return payload;
  });

  // DNS rebinding: a page that points its own name at this server is refused before anything else.
  app.addHook("onRequest", async (request, reply) => {
    if (hostAllowed(request.headers.host, options.allowedHosts)) return;
    return reply
      .code(421)
      .type("text/plain; charset=utf-8")
      .send(`HERA-PVE doesn't answer to the name "${String(request.headers.host).slice(0, 100)}". If that's how you reach it (through a reverse proxy, say), add it to HERA_HOSTNAMES.`);
  });

  // Decided by the route that matched, never by how the URL is spelled: the router
  // decodes "/%61pi/overview" to /api/overview, and a check on request.url would miss it.
  app.addHook("onRequest", async (request, reply) => {
    if (!isApiRoute(request)) return;
    // Cross-site requests can't add custom headers without a CORS preflight, which
    // this server never allows. Together with SameSite=Strict, that blocks CSRF.
    if (request.method !== "GET" && request.method !== "HEAD" && request.headers["x-hera"] !== "1") {
      return reply.code(403).send({ error: "Missing X-Hera header." });
    }
    request.user = sessionUser(db, readCookie(request, COOKIE));
    if (!request.user && !PUBLIC_API.has(request.routeOptions.url!)) return reply.code(401).send({ error: "Log in first." });
  });

  app.setErrorHandler((err: Error & { statusCode?: number; validation?: unknown }, _request, reply) => {
    const status = err.statusCode && err.statusCode < 500 ? err.statusCode : 500;
    if (status === 500) console.error(err);
    reply.code(status).send({ error: status === 500 ? "Something went wrong on the server." : err.message });
  });

  // --- Session ---------------------------------------------------------------

  app.get("/api/session", async (request): Promise<SessionDto> => ({
    user: request.user ? { username: request.user.username } : null,
    needsSetup: userCount(db) === 0,
    // Only signed-in users see which version runs, so the login page doesn't advertise it.
    version: request.user ? PRODUCT_VERSION : null,
  }));

  app.post<{ Body: { code: string; username: string; password: string } }>(
    "/api/setup",
    { schema: { body: credentialsSchema({ code: { type: "string", maxLength: 64 } }, ["code"]) } },
    async (request, reply) => {
      if (userCount(db) > 0 || !setupCode) return reply.code(409).send({ error: "HERA-PVE is already set up. Log in instead." });
      const problem = passwordProblem(request.body.password);
      if (problem) return reply.code(400).send({ error: problem });
      const wait = limiter.attempt(request.ip);
      if (wait) return tooMany(reply, wait);
      if (!sameCode(request.body.code, setupCode)) {
        return reply.code(403).send({ error: "That setup code doesn't match the one shown where HERA-PVE is running." });
      }
      // Used up before anything is awaited, so a second request can't use it too.
      setupCode = undefined;
      const user = await createUser(db, request.body.username.trim(), request.body.password);
      if (!user) return reply.code(409).send({ error: "HERA-PVE is already set up. Log in instead." });
      limiter.reset(request.ip);
      startSession(reply, request, user);
      return { user: { username: user.username }, needsSetup: false, version: PRODUCT_VERSION } satisfies SessionDto;
    },
  );

  app.post<{ Body: { username: string; password: string } }>(
    "/api/login",
    { schema: { body: credentialsSchema() } },
    async (request, reply) => {
      const wait = limiter.attempt(request.ip);
      if (wait) return tooMany(reply, wait);
      const user = await checkLogin(db, request.body.username.trim(), request.body.password);
      if (!user) return reply.code(401).send({ error: "Wrong username or password." });
      limiter.reset(request.ip);
      startSession(reply, request, user);
      return { user: { username: user.username }, needsSetup: false, version: PRODUCT_VERSION } satisfies SessionDto;
    },
  );

  app.post("/api/logout", async (request, reply) => {
    endSession(db, readCookie(request, COOKIE));
    const secure = request.protocol === "https" ? "; Secure" : "";
    reply.header("Set-Cookie", `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure}`);
    return { ok: true };
  });

  app.post<{ Body: { current: string; next: string } }>(
    "/api/account/password",
    {
      schema: {
        body: {
          type: "object",
          required: ["current", "next"],
          additionalProperties: false,
          properties: { current: { type: "string", maxLength: 1024 }, next: { type: "string", maxLength: 1024 } },
        },
      },
    },
    async (request, reply) => {
      const user = request.user!;
      const wait = limiter.attempt(request.ip);
      if (wait) return tooMany(reply, wait);
      if (!(await checkLogin(db, user.username, request.body.current))) return reply.code(403).send({ error: "Your current password is wrong." });
      limiter.reset(request.ip);
      const problem = passwordProblem(request.body.next);
      if (problem) return reply.code(400).send({ error: problem });
      await changePassword(db, user.id, request.body.next);
      startSession(reply, request, user);
      return { ok: true };
    },
  );

  // --- Lab views --------------------------------------------------------------

  app.get("/api/overview", async () =>
    overview(db, latest.get(), { nextScanAt: scheduler?.nextRunAt() ?? null, scanning: scheduler?.running ?? false }),
  );

  app.get("/api/guests", async () => {
    const l = latest.get();
    return { guests: l ? guestRows(db, l) : [] };
  });

  app.get<{ Params: { conn: string; vmid: string } }>("/api/guests/:conn/:vmid", async (request, reply) => {
    const l = latest.get();
    const detail = l && guestDetail(db, l, request.params.conn, Number(request.params.vmid));
    return detail ?? reply.code(404).send({ error: "No such guest in the latest scan." });
  });

  app.put<{ Params: { conn: string; vmid: string }; Body: { purpose: string; owner: string } }>(
    "/api/guests/:conn/:vmid/notes",
    {
      schema: {
        body: {
          type: "object",
          required: ["purpose", "owner"],
          additionalProperties: false,
          properties: { purpose: { type: "string", maxLength: 500 }, owner: { type: "string", maxLength: 200 } },
        },
      },
    },
    async (request, reply) => {
      const l = latest.get();
      const vmid = Number(request.params.vmid);
      const exists = l?.lab.connections.find((c) => c.id === request.params.conn)?.guests.some((g) => g.vmid === vmid);
      if (!exists) return reply.code(404).send({ error: "No such guest in the latest scan." });
      return saveGuestNote(db, request.params.conn, vmid, request.body.purpose.trim(), request.body.owner.trim());
    },
  );

  app.get<{ Params: { conn: string; vmid: string } }>("/api/guests/:conn/:vmid/recovery.md", async (request, reply) => {
    const l = latest.get();
    const conn = l?.lab.connections.find((c) => c.id === request.params.conn);
    const guest = conn?.guests.find((g) => g.vmid === Number(request.params.vmid));
    if (!l || !conn || !guest) return reply.code(404).send({ error: "No such guest in the latest scan." });
    const detail = guestDetail(db, l, conn.id, guest.vmid)!;
    const sheet = buildRecoverySheet(l.lab, conn, guest, { purpose: detail.purpose, owner: detail.owner, updatedAt: "" });
    return download(reply, `recovery-${conn.name}-${guest.vmid}.md`, recoveryMarkdown(sheet));
  });

  // Every guest's sheet at once: for the print view, and as one Markdown file.
  app.get("/api/recovery", async (): Promise<RecoverySheetsDto> => recoverySheets(db, latest.get()));

  app.get("/api/recovery.md", async (_request, reply) => {
    const l = latest.get();
    if (!l) return reply.code(404).send({ error: "No scans yet." });
    const markdown = recoveryBundleMarkdown(l.lab, allRecoverySheets(l.lab, guestNotes(db)));
    return download(reply, `hera-pve-recovery-sheets-${l.record.startedAt.slice(0, 10)}.md`, markdown);
  });

  const exportView = (): RecoveryExportDto =>
    options.exporter?.view() ?? { dir: null, problem: "Copying recovery sheets isn't available in this process.", enabled: false, running: false, last: null };
  // Answers once the copy is done, or after a few seconds with it still running (the page asks again).
  const exportNow = async () => {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([options.exporter!.runNow(), new Promise((r) => (timer = setTimeout(r, 10_000)))]);
    clearTimeout(timer);
  };

  app.get("/api/recovery-export", async () => exportView());

  app.put<{ Body: { enabled: boolean } }>(
    "/api/recovery-export",
    { schema: { body: { type: "object", required: ["enabled"], additionalProperties: false, properties: { enabled: { type: "boolean" } } } } },
    async (request, reply) => {
      const exporter = options.exporter;
      if (!exporter?.dir) return reply.code(409).send({ error: "Set HERA_RECOVERY_DIR to a mounted folder first, then restart HERA-PVE." });
      exporter.setEnabled(request.body.enabled);
      // Turning it on writes straight away, so a folder that can't be written shows up now, not after the next scan.
      if (request.body.enabled) await exportNow();
      return exportView();
    },
  );

  app.post("/api/recovery-export/run", async (_request, reply) => {
    if (!options.exporter?.enabled) return reply.code(409).send({ error: "Turn the copy on first." });
    await exportNow();
    return exportView();
  });

  app.get("/api/findings", async () => {
    const l = latest.get();
    return { scan: l?.record.startedAt ?? null, findings: l ? currentFindings(db, l) : [] };
  });

  app.put<{ Body: { key: string; kind: "mute" | "ack"; days: number | null; note: string } }>(
    "/api/acks",
    {
      schema: {
        body: {
          type: "object",
          required: ["key", "kind", "days", "note"],
          additionalProperties: false,
          properties: {
            key: { type: "string", minLength: 1, maxLength: 300 },
            kind: { type: "string", enum: ["mute", "ack"] },
            days: { type: ["integer", "null"], minimum: 1, maximum: 3650 },
            note: { type: "string", maxLength: 500 },
          },
        },
      },
    },
    async (request) => {
      const { key, kind, days, note } = request.body;
      const until = days === null ? null : new Date(Date.now() + days * 86_400_000).toISOString();
      return saveFindingAck(db, key, kind, until, note.trim());
    },
  );

  app.delete<{ Querystring: { key: string } }>("/api/acks", async (request) => {
    deleteFindingAck(db, String(request.query.key ?? ""));
    return { ok: true };
  });

  app.get("/api/storage", async () => {
    const l = latest.get();
    return { stores: l ? stores(l.lab) : [] };
  });

  app.get("/api/scans", async () => scansList(db));

  app.get<{ Params: { id: string } }>("/api/changes/:id", async (request, reply) => {
    const id = request.params.id === "latest" ? latest.get()?.record.id : Number(request.params.id);
    const view = id !== undefined && Number.isInteger(id) ? changesView(db, id) : undefined;
    return view ?? reply.code(404).send({ error: "No such scan." });
  });

  app.post("/api/scans", async (_request, reply) => {
    if (!scheduler) return reply.code(503).send({ error: "Scanning isn't available in this process." });
    if (!scheduler.runNow()) return reply.code(409).send({ error: "A scan is already running." });
    return reply.code(202).send({ started: true });
  });

  app.get("/api/connections", async () => setupView(connections(), latest.get(), options.dataDir, options.envProblems));

  const addressSchema = { type: "string", minLength: 1, maxLength: 255, pattern: "^[A-Za-z0-9.:\\[\\]-]+$" };
  const kindSchema = { type: "string", enum: ["pve", "pbs"] };
  const parseAddress = (address: string, kind: ServerKind = "pve") => parseHost(address.trim(), DEFAULT_PORTS[kind]);

  app.post<{ Body: { address: string; kind?: ServerKind } }>(
    "/api/connections/probe",
    { schema: { body: { type: "object", required: ["address"], additionalProperties: false, properties: { address: addressSchema, kind: kindSchema } } } },
    async (request, reply) => {
      const target = parseAddress(request.body.address, request.body.kind);
      if (!target) return reply.code(400).send({ error: "Use a host name or IP, optionally with :port." });
      try {
        return await probeCertificate(target.host, target.port);
      } catch (err) {
        return reply.code(502).send({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  );

  const connectionBody = {
    type: "object",
    required: ["address", "tokenId", "tokenSecret"],
    additionalProperties: false,
    properties: {
      kind: kindSchema,
      name: { type: "string", maxLength: 80 },
      address: addressSchema,
      tokenId: { type: "string", minLength: 1, maxLength: 200 },
      tokenSecret: { type: "string", minLength: 1, maxLength: 200 },
      fingerprint: { type: "string", maxLength: 200 },
    },
  };
  type ConnectionBody = { kind?: ServerKind; name?: string; address: string; tokenId: string; tokenSecret: string; fingerprint?: string };

  async function runTest(body: ConnectionBody) {
    const kind = body.kind ?? "pve";
    const target = parseAddress(body.address, kind);
    if (!target) return { status: 400, result: { ok: false as const, error: "Use a host name or IP, optionally with :port." } };
    const problems = tokenProblems(body.tokenId.trim(), body.tokenSecret.trim());
    if (problems.length) return { status: 400, result: { ok: false as const, error: problems.join(" ") } };
    const result = await testConnection({ kind, ...target, tokenId: body.tokenId.trim(), tokenSecret: body.tokenSecret.trim(), fingerprint: body.fingerprint });
    return { status: result.ok ? 200 : 422, result, target };
  }

  app.post<{ Body: ConnectionBody }>("/api/connections/test", { schema: { body: connectionBody } }, async (request, reply) => {
    const { status, result } = await runTest(request.body);
    if (!result.ok) return reply.code(status).send(result);
    const { tls: _trust, ...rest } = result;
    return rest;
  });

  app.post<{ Body: ConnectionBody }>("/api/connections", { schema: { body: connectionBody } }, async (request, reply) => {
    if (!options.secretBox) return reply.code(503).send({ error: "Adding servers isn't available in this process." });
    // Tested again here, server-side: the trust that gets saved never comes from the browser.
    const { status, result, target } = await runTest(request.body);
    if (!result.ok || !target) return reply.code(status).send(result);
    const duplicate = connections().find((k) => k.config.host === target.host && k.config.port === target.port);
    if (duplicate) return reply.code(409).send({ ok: false, error: `${target.host}:${target.port} is already added as "${duplicate.config.name ?? duplicate.config.id}".` });
    const saved = saveConnection(db, options.secretBox, {
      ...(result.kind === "pbs" ? { kind: result.kind } : {}),
      name: request.body.name?.trim() || result.suggestedName,
      host: target.host,
      port: target.port,
      tokenId: request.body.tokenId.trim(),
      tokenSecret: request.body.tokenSecret.trim(),
      tls: result.tls,
    });
    // Scan straight away, so a new server shows up in minutes, not at the next scheduled slot.
    const scanning = scheduler?.runNow() ?? false;
    return { ok: true, id: saved.id, name: saved.name, scanning };
  });

  app.put<{ Params: { id: string }; Body: { name: string } }>(
    "/api/connections/:id",
    { schema: { body: { type: "object", required: ["name"], additionalProperties: false, properties: { name: { type: "string", minLength: 1, maxLength: 80 } } } } },
    async (request, reply) =>
      renameConnection(db, request.params.id, request.body.name.trim()) ? { ok: true } : reply.code(404).send({ error: "Only servers added here can be renamed; .env servers use PVEn_NAME." }),
  );

  app.delete<{ Params: { id: string } }>("/api/connections/:id", async (request, reply) =>
    deleteConnection(db, request.params.id) ? { ok: true } : reply.code(404).send({ error: "Only servers added here can be removed; edit .env for the others." }),
  );

  app.get("/api/settings", async (request): Promise<SettingsDto> => ({ settings: getSettings(db), username: request.user!.username }));

  app.put<{ Body: Settings }>("/api/settings", { schema: { body: settingsSchema } }, async (request, reply) => {
    const next = request.body;
    if (next.thresholds.storageCriticalPct <= next.thresholds.storageHighPct) {
      return reply.code(400).send({ error: "The critical storage threshold must be higher than the high one." });
    }
    const before = getSettings(db);
    for (const key of ["scanIntervalMinutes", "retentionDays", "backupHistoryDays", "thresholds"] as const) setSetting(db, key, next[key]);
    if (scheduler && next.scanIntervalMinutes !== before.scanIntervalMinutes) scheduler.intervalMinutes = next.scanIntervalMinutes;
    // New thresholds apply to the latest scan straight away rather than at the next scan.
    const l = latest.get();
    if (l && JSON.stringify(next.thresholds) !== JSON.stringify(before.thresholds)) {
      const findings = runRules(l.snapshot, next.thresholds, documentedGuests(db));
      replaceFindings(db, l.record.id, findings);
      l.findings = findings;
    }
    return { settings: getSettings(db), username: request.user!.username } satisfies SettingsDto;
  });

  // --- Notifications ------------------------------------------------------------

  const box = options.secretBox;
  const notificationsView = (): NotificationsDto => ({ heraUrl: getHeraUrl(db), targets: box ? listTargets(db, box).map(targetView) : [] });
  const noBox = (reply: FastifyReply) => reply.code(503).send({ error: "Notifications aren't available in this process." });
  const eventsSchema = { type: "array", items: { type: "string", enum: EVENT_IDS }, uniqueItems: true, maxItems: EVENT_IDS.length };
  const targetName = { type: "string", minLength: 1, maxLength: 80 };

  app.get("/api/notifications", async (): Promise<NotificationsDto> => notificationsView());

  app.put<{ Body: { heraUrl: string } }>(
    "/api/notifications/address",
    { schema: { body: { type: "object", required: ["heraUrl"], additionalProperties: false, properties: { heraUrl: { type: "string", maxLength: 500 } } } } },
    async (request, reply) => {
      const parsed = parseHeraUrl(request.body.heraUrl);
      if ("error" in parsed) return reply.code(400).send({ error: parsed.error });
      setHeraUrl(db, parsed.url);
      return notificationsView();
    },
  );

  app.post<{ Body: { kind: TargetKind; name: string; url: string; topic?: string; token?: string; events: NotifyEvent[]; details: boolean } }>(
    "/api/notifications/targets",
    {
      schema: {
        body: {
          type: "object",
          required: ["kind", "name", "url", "events", "details"],
          additionalProperties: false,
          properties: {
            kind: { type: "string", enum: ["webhook", "ntfy", "discord"] },
            name: targetName,
            url: { type: "string", maxLength: 2048 },
            topic: { type: "string", maxLength: 64 },
            token: { type: "string", maxLength: 1024 },
            events: eventsSchema,
            details: { type: "boolean" },
          },
        },
      },
    },
    async (request, reply) => {
      if (!box) return noBox(reply);
      const { kind, name, url, topic, token, events, details } = request.body;
      const parsed = parseTarget({ kind, url, topic, token });
      if ("error" in parsed) return reply.code(400).send({ error: parsed.error });
      const label = TARGET_KINDS.find((k) => k.kind === kind)!.label;
      const target = createTarget(db, box, { kind, name: name.trim() || label, secret: parsed.secret, events, details });
      return { target: targetView(target), ...notificationsView() };
    },
  );

  app.put<{ Params: { id: string }; Body: { name: string; events: NotifyEvent[]; details: boolean; enabled: boolean } }>(
    "/api/notifications/targets/:id",
    {
      schema: {
        body: {
          type: "object",
          required: ["name", "events", "details", "enabled"],
          additionalProperties: false,
          properties: { name: targetName, events: eventsSchema, details: { type: "boolean" }, enabled: { type: "boolean" } },
        },
      },
    },
    async (request, reply) => {
      const { name, events, details, enabled } = request.body;
      const current = box ? getTarget(db, box, request.params.id) : undefined;
      if (!updateTarget(db, request.params.id, { name: name.trim() || current?.name || "Target", events, details, enabled })) return reply.code(404).send({ error: "No such notification target." });
      return notificationsView();
    },
  );

  app.delete<{ Params: { id: string } }>("/api/notifications/targets/:id", async (request, reply) =>
    deleteTarget(db, request.params.id) ? notificationsView() : reply.code(404).send({ error: "No such notification target." }),
  );

  app.post<{ Params: { id: string } }>("/api/notifications/targets/:id/test", async (request, reply) => {
    if (!box || !options.notifier) return noBox(reply);
    if (!getTarget(db, box, request.params.id)) return reply.code(404).send({ error: "No such notification target." });
    const wait = testLimiter.attempt(request.ip);
    if (wait) {
      reply.header("Retry-After", String(wait));
      return reply.code(429).send({ error: `That's a lot of tests. Try again in ${wait} seconds.` });
    }
    const result = await options.notifier.sendTest(request.params.id);
    return { ok: result?.ok ?? false, error: result?.error ?? null, ...notificationsView() };
  });

  app.get<{ Querystring: { redact?: string } }>("/api/report.md", async (request, reply) => {
    const l = latest.get();
    if (!l) return reply.code(404).send({ error: "No scans yet." });
    const redact = request.query.redact === "1";
    const { markdown } = buildReport(db, l.snapshot, { scanId: l.record.id, redact });
    return download(reply, `hera-pve-report-${l.record.startedAt.slice(0, 10)}${redact ? "-redacted" : ""}.md`, markdown);
  });

  app.all("/api/*", async (_request, reply) => reply.code(404).send({ error: "Not found." }));

  // --- The web UI -------------------------------------------------------------

  const root = options.staticDir;
  app.setNotFoundHandler(async (request, reply) => {
    if (request.method !== "GET" && request.method !== "HEAD") return reply.code(404).send({ error: "Not found." });
    if (!root || !existsSync(join(root, "index.html"))) {
      return reply.type("text/plain; charset=utf-8").send("The web UI hasn't been built yet. Run `pnpm build`, then restart.");
    }
    let urlPath: string;
    try {
      urlPath = decodeURIComponent(request.url.split("?")[0]!);
    } catch {
      return reply.code(400).send("Bad URL.");
    }
    const path = normalize(join(root, urlPath));
    const inside = path.startsWith(resolve(root) + sep);
    const file = inside && extname(path) && existsSync(path) ? path : join(root, "index.html");
    if (file !== join(root, "index.html") && file.includes(`${sep}assets${sep}`)) reply.header("Cache-Control", "public, max-age=31536000, immutable");
    return reply.type(MIME[extname(file)] ?? "application/octet-stream").send(readFileSync(file));
  });

  function startSession(reply: FastifyReply, request: FastifyRequest, user: User): void {
    const token = createSession(db, user.id);
    const secure = request.protocol === "https" ? "; Secure" : "";
    reply.header("Set-Cookie", `${COOKIE}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_DAYS * 86_400}${secure}`);
  }

  return app;
}

function readCookie(request: FastifyRequest, name: string): string | undefined {
  for (const part of (request.headers.cookie ?? "").split(";")) {
    const [key, ...value] = part.trim().split("=");
    if (key === name) return value.join("=");
  }
  return undefined;
}

function tooMany(reply: FastifyReply, seconds: number) {
  reply.header("Retry-After", String(seconds));
  return reply.code(429).send({ error: `Too many attempts. Try again in ${Math.ceil(seconds / 60)} minute(s).` });
}

function download(reply: FastifyReply, filename: string, body: string) {
  reply.header("Content-Disposition", `attachment; filename="${filename.replace(/[^\w.-]/g, "_")}"`);
  return reply.type("text/markdown; charset=utf-8").send(body);
}

function credentialsSchema(extra: Record<string, object> = {}, extraRequired: string[] = []) {
  return {
    type: "object",
    required: ["username", "password", ...extraRequired],
    additionalProperties: false,
    properties: {
      username: { type: "string", minLength: 1, maxLength: 64, pattern: "^[A-Za-z0-9._@-]+$" },
      password: { type: "string", maxLength: 1024 },
      ...extra,
    },
  };
}

const int = (minimum: number, maximum: number) => ({ type: "integer", minimum, maximum });
const settingsSchema = {
  type: "object",
  required: ["scanIntervalMinutes", "retentionDays", "backupHistoryDays", "thresholds"],
  additionalProperties: false,
  properties: {
    scanIntervalMinutes: int(15, 10_080),
    retentionDays: int(7, 3650),
    backupHistoryDays: int(7, 365),
    thresholds: {
      type: "object",
      required: ["backupMaxAgeDays", "storageHighPct", "storageCriticalPct", "snapshotMaxAgeDays", "certWarnDays", "caWarnDays", "kernelKeepCount"],
      additionalProperties: false,
      properties: {
        backupMaxAgeDays: int(1, 365),
        storageHighPct: int(50, 99),
        storageCriticalPct: int(51, 100),
        snapshotMaxAgeDays: int(1, 3650),
        certWarnDays: int(1, 365),
        caWarnDays: int(1, 3650),
        kernelKeepCount: int(1, 20),
      },
    },
  },
};
