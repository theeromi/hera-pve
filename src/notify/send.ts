import http from "node:http";
import https from "node:https";
import { PRODUCT_NAME } from "../product.ts";

// Sends one notification. A target can't hold HERA-PVE up or redirect it elsewhere:
// one deadline covers the whole request, redirects aren't followed, response bodies
// aren't read, and certificates are always verified. A failure is retried once.

export interface SendOptions {
  headers?: Record<string, string>;
  /** The whole request, from connecting to the response headers. */
  timeoutMs?: number;
  retryDelayMs?: number;
  /** Values that must never appear in an error message (URL paths, topics, tokens). */
  secrets?: string[];
}

export interface SendResult {
  ok: boolean;
  status?: number;
  error?: string;
  attempts: number;
}

interface Attempt {
  ok: boolean;
  status?: number;
  error?: string;
  retry: boolean;
}

export async function postJson(url: URL, body: unknown, options: SendOptions = {}): Promise<SendResult> {
  const payload = Buffer.from(JSON.stringify(body));
  const timeoutMs = options.timeoutMs ?? 10_000;
  let attempt = await once(url, payload, options.headers ?? {}, timeoutMs);
  let attempts = 1;
  if (!attempt.ok && attempt.retry) {
    await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? 3_000));
    attempt = await once(url, payload, options.headers ?? {}, timeoutMs);
    attempts = 2;
  }
  const error = attempt.error === undefined ? undefined : hide(attempt.error, url, options.secrets ?? []);
  return { ok: attempt.ok, ...(attempt.status ? { status: attempt.status } : {}), ...(error ? { error } : {}), attempts };
}

function once(url: URL, payload: Buffer, headers: Record<string, string>, timeoutMs: number): Promise<Attempt> {
  return new Promise((resolve) => {
    let settled = false;
    let deadline: NodeJS.Timeout | undefined;
    const finish = (result: Attempt) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      resolve(result);
    };
    const transport = url.protocol === "https:" ? https : http;
    let req: http.ClientRequest;
    try {
      req = transport.request(url, {
        method: "POST",
        // A fresh connection each time: nothing is kept open to a target between scans.
        agent: false,
        // Node verifies certificates by default; this says so where it matters.
        ...(url.protocol === "https:" ? { rejectUnauthorized: true } : {}),
        headers: {
          ...headers,
          "content-type": "application/json",
          "content-length": String(payload.length),
          "user-agent": PRODUCT_NAME,
          accept: "*/*",
        },
      });
    } catch (err) {
      finish({ ok: false, error: messageOf(err), retry: false });
      return;
    }
    deadline = setTimeout(() => {
      req.destroy();
      finish({ ok: false, error: `No answer within ${Math.round(timeoutMs / 1000)} s.`, retry: true });
    }, timeoutMs);
    req.on("response", (res) => {
      const status = res.statusCode ?? 0;
      // The body is never read: whatever the target says, only the status counts.
      res.destroy();
      req.destroy();
      if (status >= 200 && status < 300) finish({ ok: true, status, retry: false });
      else finish({ ok: false, status, error: describeStatus(status), retry: status === 429 || status >= 500 });
    });
    req.on("error", (err: NodeJS.ErrnoException) => {
      const code = err.code && !err.message.includes(err.code) ? ` (${err.code})` : "";
      finish({ ok: false, error: `${err.message}${code}`, retry: !isCertificateError(err) });
    });
    req.end(payload);
  });
}

function describeStatus(status: number): string {
  if (status >= 300 && status < 400) return `The target answered with a redirect (HTTP ${status}), which HERA-PVE doesn't follow. Use the address it redirects to.`;
  if (status === 401 || status === 403) return `The target refused the notification (HTTP ${status}). Check its token or access settings.`;
  if (status === 404) return "The target answered 404 Not Found. Check the address.";
  if (status === 429) return "The target is rate-limiting HERA-PVE (HTTP 429).";
  return `The target answered HTTP ${status}.`;
}

function isCertificateError(err: NodeJS.ErrnoException): boolean {
  return /CERT|SELF_SIGNED|ERR_TLS|UNABLE_TO|HOSTNAME|ALTNAME/i.test(`${err.code ?? ""} ${err.message}`);
}

/** Error text never carries the parts of an address that work as a password. */
function hide(message: string, url: URL, secrets: string[]): string {
  let out = message.replaceAll(url.href, `${url.origin}/…`);
  const parts = [url.pathname.length > 1 ? url.pathname : "", url.search, ...secrets].filter((s) => s.length >= 4);
  for (const part of parts.sort((a, b) => b.length - a.length)) out = out.replaceAll(part, "…");
  return out.slice(0, 300);
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
