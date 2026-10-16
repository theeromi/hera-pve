import { randomBytes } from "node:crypto";
import type { ConnectionConfig, TlsTrust } from "../config.ts";
import type { SecretBox } from "../secrets.ts";
import type { Database } from "./database.ts";

// Servers added through the Setup screen. The token secret is encrypted at rest
// and decrypted only when a scan needs it.

interface Row {
  id: string;
  kind: "pve" | "pbs";
  name: string;
  host: string;
  port: number;
  token_id: string;
  token_secret: string;
  tls_mode: TlsTrust["mode"];
  ca_pem: string | null;
  tls_servername: string | null;
  fingerprint: string | null;
}

export interface StoredConnection {
  config: ConnectionConfig;
  /** Set when the secret can't be decrypted (the key changed); the token must be re-entered. */
  problem?: string;
}

export function storedConnections(db: Database, box: SecretBox): StoredConnection[] {
  const rows = db.prepare("SELECT * FROM connections ORDER BY created_at").all() as unknown as Row[];
  return rows.map((r) => {
    let tokenSecret = "";
    let problem: string | undefined;
    try {
      tokenSecret = box.decrypt(r.token_secret);
    } catch {
      problem = "The token secret can't be decrypted (the encryption key changed). Enter the token secret again.";
    }
    return { config: toConfig(r, tokenSecret), problem };
  });
}

export function saveConnection(db: Database, box: SecretBox, conn: Omit<ConnectionConfig, "id" | "source"> & { id?: string }): ConnectionConfig {
  const id = conn.id ?? `c-${randomBytes(4).toString("hex")}`;
  const now = new Date().toISOString();
  const tls = conn.tls;
  db.prepare(
    `INSERT INTO connections (id, kind, name, host, port, token_id, token_secret, tls_mode, ca_pem, tls_servername, fingerprint, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (id) DO UPDATE SET kind = excluded.kind, name = excluded.name, host = excluded.host, port = excluded.port, token_id = excluded.token_id,
       token_secret = excluded.token_secret, tls_mode = excluded.tls_mode, ca_pem = excluded.ca_pem,
       tls_servername = excluded.tls_servername, fingerprint = excluded.fingerprint, updated_at = excluded.updated_at`,
  ).run(
    id,
    conn.kind ?? "pve",
    conn.name ?? conn.host,
    conn.host,
    conn.port,
    conn.tokenId,
    box.encrypt(conn.tokenSecret),
    tls.mode,
    tls.mode === "ca" ? tls.ca : null,
    tls.mode !== "fingerprint" ? (tls.servername ?? null) : null,
    tls.mode === "fingerprint" ? tls.fingerprint : null,
    now,
    now,
  );
  return { ...conn, id, source: "db" };
}

export function renameConnection(db: Database, id: string, name: string): boolean {
  return Number(db.prepare("UPDATE connections SET name = ?, updated_at = ? WHERE id = ?").run(name, new Date().toISOString(), id).changes) > 0;
}

export function deleteConnection(db: Database, id: string): boolean {
  return Number(db.prepare("DELETE FROM connections WHERE id = ?").run(id).changes) > 0;
}

function toConfig(r: Row, tokenSecret: string): ConnectionConfig {
  const tls: TlsTrust =
    r.tls_mode === "ca"
      ? { mode: "ca", ca: r.ca_pem ?? "", servername: r.tls_servername ?? undefined }
      : r.tls_mode === "fingerprint"
        ? { mode: "fingerprint", fingerprint: r.fingerprint ?? "" }
        : { mode: "system", servername: r.tls_servername ?? undefined };
  return { id: r.id, ...(r.kind === "pbs" ? { kind: r.kind } : {}), name: r.name, host: r.host, port: r.port, tokenId: r.token_id, tokenSecret, tls, source: "db" };
}
