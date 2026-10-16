import https from "node:https";
import type { ConnectionConfig } from "../config.ts";
import { createLimiter } from "./limit.ts";
import { createAgent } from "./tls.ts";

// Read-only by construction: this module exposes get() and nothing else.

export class ProxmoxError extends Error {
  readonly path: string;
  /** HTTP status, or 0 when the request never got a response. */
  readonly status: number;
  constructor(path: string, status: number, message: string) {
    super(message);
    this.name = "ProxmoxError";
    this.path = path;
    this.status = status;
  }
}

export interface ProxmoxClient {
  get<T = unknown>(path: string): Promise<T>;
  close(): void;
}

export interface ClientOptions {
  /** Requests in flight at once for this connection. */
  concurrency?: number;
  timeoutMs?: number;
}

export function createClient(conn: ConnectionConfig, options: ClientOptions = {}): ProxmoxClient {
  const concurrency = options.concurrency ?? 2;
  const timeoutMs = options.timeoutMs ?? 15_000;
  const agent = createAgent(conn.host, conn.tls, concurrency);
  const limit = createLimiter(concurrency);
  // Proxmox VE separates the token ID and secret with "=", Proxmox Backup Server with ":".
  const authorization =
    conn.kind === "pbs" ? `PBSAPIToken=${conn.tokenId}:${conn.tokenSecret}` : `PVEAPIToken=${conn.tokenId}=${conn.tokenSecret}`;

  function request<T>(path: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const req = https.request(
        {
          host: conn.host,
          port: conn.port,
          path: `/api2/json${path}`,
          method: "GET",
          agent,
          headers: { Authorization: authorization, Accept: "application/json" },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("error", (err) => reject(new ProxmoxError(path, 0, err.message)));
          res.on("end", () => {
            const status = res.statusCode ?? 0;
            if (status < 200 || status > 299) {
              reject(new ProxmoxError(path, status, res.statusMessage || `HTTP ${status}`));
              return;
            }
            try {
              resolve((JSON.parse(Buffer.concat(chunks).toString("utf8")) as { data: T }).data);
            } catch {
              reject(new ProxmoxError(path, status, "response was not valid JSON"));
            }
          });
        },
      );
      req.setTimeout(timeoutMs, () => req.destroy(new Error(`timed out after ${timeoutMs / 1000}s`)));
      // Node's socket and TLS errors carry no request headers, so the message is safe to keep.
      req.on("error", (err: NodeJS.ErrnoException) =>
        reject(new ProxmoxError(path, 0, err.code && !err.message.includes(err.code) ? `${err.message} (${err.code})` : err.message)),
      );
      req.end();
    });
  }

  return {
    get: <T>(path: string) => limit(() => request<T>(path)),
    close: () => agent.destroy(),
  };
}
