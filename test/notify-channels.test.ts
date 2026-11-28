import { readFileSync } from "node:fs";
import { describe, expect, test } from "vitest";
import { scanNotices } from "../src/notify/events.ts";
import { buildRequest, discordBody, headline, ntfyRequest, redacted, webhookBody, type Notification } from "../src/notify/message.ts";
import { runRules } from "../src/rules/index.ts";
import type { Snapshot } from "../src/snapshot.ts";

const LAB = JSON.parse(readFileSync(new URL("./fixtures/lab-updates.scrubbed.json", import.meta.url), "utf8")) as Snapshot;
const FINDINGS = runRules(LAB);
const serious = FINDINGS.filter((f) => f.severity === "high");

/** One scan's worth of everything: two new findings, a failed backup, a server down, one fixed. */
function sampleItems() {
  const down = structuredClone(LAB);
  const failedBackup = { ...structuredClone(FINDINGS.find((f) => f.target.kind === "guest" && f.target.connectionId === "pve1")!), ruleId: "last-backup-failed", ruleTitle: "Last backup failed", severity: "medium" as const, key: "last-backup-failed:pve1:guest:100", why: "A failing backup gives no warning until you need to restore." };
  const fixed = serious[2]!;
  const current = [...FINDINGS.filter((f) => f.key !== fixed.key), failedBackup];
  const previous = FINDINGS.filter((f) => f.key !== serious[0]!.key && f.key !== serious[1]!.key);
  return scanNotices({
    snapshot: down,
    findings: current,
    previous: { snapshot: LAB, findings: previous },
    muted: new Set(),
    problems: [{ id: "c-0000abcd", name: "server-d", problem: "The token secret can't be decrypted." }],
    failingBefore: [],
  }).items;
}

const scanNotification = (details: boolean, baseUrl: string | null = "http://hera.lan:8080"): Notification => ({
  kind: "scan",
  sentAt: "2026-11-28T12:00:05.000Z",
  scan: { id: 42, startedAt: "2026-11-28T12:00:00.000Z", status: "ok" },
  items: sampleItems(),
  digest: null,
  baseUrl,
  details,
});

const NTFY = { url: "https://ntfy.example.internal", topic: "hera-7f3k2q9x", token: "tk_0123456789abcdef" };
const DISCORD = { url: "https://discord.com/api/webhooks/123456789012345678/AbCdEf-0123456789_secretpart" };
const WEBHOOK = { url: "http://n8n.lan:5678/webhook/3f2a9c1e-0000-4000-8000-000000000001", token: "Bearer s3cret-header-value" };

describe("what each channel sends", () => {
  test("the sample covers every event", () => {
    expect(sampleItems().map((i) => i.event)).toEqual(["server-failed", "finding-new", "finding-new", "backup-failed", "resolved"]);
  });

  test("generic webhook: the documented JSON", () => {
    expect(webhookBody(redacted(scanNotification(false)))).toMatchSnapshot();
  });

  test("generic webhook with details: adds each item's why line", () => {
    const body = webhookBody(redacted(scanNotification(true)));
    expect(body.items.every((i) => typeof i.why === "string" && i.why.length > 0)).toBe(true);
    expect(body.text).toContain("\n  ");
  });

  test("generic webhook: the Authorization header goes in a header, never the body", () => {
    const req = buildRequest("webhook", WEBHOOK, scanNotification(false));
    expect(req.url.href).toBe(WEBHOOK.url);
    expect(req.headers).toEqual({ authorization: WEBHOOK.token });
    expect(JSON.stringify(req.body)).not.toContain("s3cret");
  });

  test("ntfy: title, priority, tags and a click link, published as JSON to the server's root", () => {
    const req = ntfyRequest(NTFY, redacted(scanNotification(false)));
    expect(req.url.href).toBe("https://ntfy.example.internal/");
    expect(req.headers).toEqual({ authorization: `Bearer ${NTFY.token}` });
    expect(req.body).toMatchSnapshot();
  });

  test("ntfy: a single critical finding is urgent; only fixes are quiet", () => {
    const one = scanNotification(false);
    const critical = { ...one, items: [{ ...one.items[1]!, severity: "critical" as const }] };
    expect(ntfyRequest(NTFY, critical).body).toMatchObject({ priority: 5, tags: ["rotating_light", "hera-pve"], click: expect.stringMatching(/^http:\/\/hera\.lan:8080\/guests\//) });
    const fixes = { ...one, items: one.items.filter((i) => i.event === "resolved") };
    expect(ntfyRequest(NTFY, fixes).body).toMatchObject({ priority: 2, tags: ["white_check_mark", "hera-pve"] });
  });

  test("Discord: embeds, and nobody can be pinged", () => {
    const body = discordBody(redacted(scanNotification(true)));
    expect(body).toMatchSnapshot();
    expect(body.allowed_mentions).toEqual({ parse: [] });
  });

  test("Discord: at most 10 embeds, the last one saying how many more", () => {
    const n = scanNotification(false);
    const many = { ...n, items: Array.from({ length: 14 }, (_, i) => ({ ...n.items[1]!, id: String(i) })) };
    const body = discordBody(many);
    expect(body.embeds).toHaveLength(10);
    expect(body.embeds.at(-1)!.title).toBe("And 5 more");
  });

  test("Discord: Markdown in names is shown as typed", () => {
    const n = scanNotification(false);
    const item = { ...n.items[1]!, server: "**lab** [x](http://evil.example)", target: "VM 1 \"`a`\"" };
    const body = discordBody({ ...n, items: [item, item] });
    expect(body.embeds[0]!.description).toBe('VM 1 "\\`a\\`" on \\*\\*lab\\*\\* \\[x\\](http://evil.example)');
  });

  test("without a HERA-PVE address, nothing links anywhere", () => {
    const n = scanNotification(false, null);
    const all = JSON.stringify([webhookBody(n), ntfyRequest(NTFY, n).body, discordBody(n)]);
    expect(all).not.toMatch(/https?:\/\/hera/);
    expect(webhookBody(n).link).toBeNull();
    expect(ntfyRequest(NTFY, n).body).not.toHaveProperty("click");
  });

  test("headlines count what happened", () => {
    expect(headline(scanNotification(false))).toBe("1 server not scanned, 2 new findings, 1 failed backup, 1 fixed");
    const n = scanNotification(false);
    expect(headline({ ...n, items: [n.items[0]!] })).toBe("Couldn't scan server-d: needs attention in Setup");
    expect(headline({ ...n, kind: "test", items: [] })).toBe("HERA-PVE test notification");
  });
});

describe("what never leaves HERA-PVE", () => {
  // Plant notes, addresses and secrets everywhere the rules could pick them up.
  const lab = structuredClone(LAB);
  const NOTE = "root password is hunter2, admin@example.com";
  for (const g of lab.connections.flatMap((c) => c.guests)) if (g.config) g.config.description = NOTE;
  const ips = [...new Set(JSON.stringify(LAB).match(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g) ?? [])].filter((ip) => !ip.startsWith("0.") && ip !== "127.0.0.1");
  const macs = [...new Set(JSON.stringify(LAB).match(/\b[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}\b/g) ?? [])];

  test("no notes, IPs, MACs or e-mail addresses, even with details on and hostile text in findings", () => {
    expect(ips.length).toBeGreaterThan(3);
    const findings = runRules(lab).map((f, i) =>
      i === 0 ? { ...f, severity: "high" as const, why: `Reach it at ${ips[0]} or ${macs[0] ?? "02:00:00:00:00:01"}; mail ops@example.com. ${NOTE}`.replace(NOTE, "") } : f,
    );
    const { items } = scanNotices({ snapshot: lab, findings, previous: { snapshot: lab, findings: [] }, muted: new Set(), problems: [], failingBefore: [] });
    // Plant an address in a name too: the last guard catches it.
    items[0]!.target = `VM 100 "host-${ips[1]}"`;
    const n: Notification = { kind: "scan", sentAt: "2026-11-28T12:00:05.000Z", scan: { id: 1, startedAt: "2026-11-28T12:00:00.000Z", status: "ok" }, items, digest: null, baseUrl: "https://hera.example.internal", details: true };
    const sent = [buildRequest("webhook", WEBHOOK, n), buildRequest("ntfy", NTFY, n), buildRequest("discord", DISCORD, n)].map((r) => JSON.stringify(r.body)).join("\n");
    expect(items.length).toBeGreaterThan(5);
    for (const ip of ips) expect(sent, ip).not.toContain(ip);
    for (const mac of macs) expect(sent.toLowerCase(), mac).not.toContain(mac.toLowerCase());
    expect(sent).not.toContain("hunter2");
    expect(sent).not.toContain("@example.com");
    expect(sent).toContain("[IP]");
    // The secret parts of each target's address stay out of every body.
    for (const secret of ["s3cret", "tk_0123456789abcdef", "secretpart", "3f2a9c1e"]) expect(sent).not.toContain(secret);
  });

  test("details off: no why lines at all", () => {
    const n = scanNotification(false);
    const sent = JSON.stringify([webhookBody(redacted(n)), ntfyRequest(NTFY, redacted(n)).body, discordBody(redacted(n))]);
    for (const item of n.items) if (item.why) expect(sent).not.toContain(item.why);
  });
});
