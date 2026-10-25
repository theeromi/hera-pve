import type { ConnectionConfig } from "../config.ts";
import { createClient, ProxmoxError, type ProxmoxClient } from "../proxmox/client.ts";
import type { BackupServerSnapshot, DatastoreSnapshot, Raw, ScanError } from "../snapshot.ts";
import { checkPbsPrivileges, pbsTokenProblem, pbsTokenWarnings } from "./preflight-pbs.ts";
import { storable, withDeadline } from "./scan-connection.ts";

// One Proxmox Backup Server: its datastores, every backup in them with its
// verification state, garbage collection, and the verify, prune and sync jobs.
//
// Never call /nodes/{node}/report: it needs only Sys.Audit, and it includes
// remote.cfg, with the stored credentials of every remote this PBS syncs with.
// /nodes/{node}/certificates/info needs Sys.Modify, so an audit token can't read it.

export interface PbsScanOptions {
  now: Date;
  /** Longest the scan may take before it's stopped and marked failed. */
  deadlineMs?: number;
}

/** PBS accepts "localhost" for its own node in API paths. */
const NODE = "localhost";
/** Namespaces nest at most 7 deep. */
const MAX_NS_DEPTH = 7;
/** More namespaces than any lab has; a hostile server could list millions. */
const MAX_NAMESPACES = 200;
const SCAN_DEADLINE_MS = 10 * 60_000;

export async function scanBackupServer(conn: ConnectionConfig, options: PbsScanOptions): Promise<BackupServerSnapshot> {
  let client: ProxmoxClient;
  try {
    client = createClient(conn);
  } catch (err) {
    return { ...emptyPbsSnapshot(conn), status: "failed", failure: messageOf(err) };
  }
  try {
    const run = withDeadline(new BackupServerScan(conn, client, options).run(), options.deadlineMs ?? SCAN_DEADLINE_MS);
    return storable(await run, () => emptyPbsSnapshot(conn));
  } catch (err) {
    // A bug in one server's scan must not lose the others.
    return { ...emptyPbsSnapshot(conn), status: "failed", failure: `Internal error while scanning: ${messageOf(err)}` };
  } finally {
    client.close();
  }
}

class BackupServerScan {
  readonly #conn: ConnectionConfig;
  readonly #client: ProxmoxClient;
  readonly #options: PbsScanOptions;
  readonly #errors: ScanError[] = [];

  constructor(conn: ConnectionConfig, client: ProxmoxClient, options: PbsScanOptions) {
    this.#conn = conn;
    this.#client = client;
    this.#options = options;
  }

  async run(): Promise<BackupServerSnapshot> {
    const conn = this.#conn;
    const snap = emptyPbsSnapshot(conn);
    snap.errors = this.#errors;
    const fail = (failure: string): BackupServerSnapshot => ({ ...snap, status: "failed", failure });

    // Preflight: reachable, token accepted, token read-only. Any doubt stops this server.
    let version: { version: string; release?: string };
    try {
      version = await this.#client.get("/version");
    } catch (err) {
      return fail(this.#describeVersionFailure(err));
    }
    snap.version = version.release ? `${version.version}.${version.release}` : version.version;

    let permissions: Record<string, Record<string, unknown>>;
    try {
      permissions = await this.#client.get("/access/permissions");
    } catch (err) {
      return fail(`Couldn't read the token's permissions (${messageOf(err)}), so it can't be confirmed read-only. Scan refused.`);
    }
    const { privileges, extra } = checkPbsPrivileges(permissions);
    snap.token.privileges = privileges;
    const problem = pbsTokenProblem(conn.tokenId, privileges, extra);
    if (problem) return fail(problem);
    snap.warnings.push(...pbsTokenWarnings(conn.tokenId, privileges));

    // Everything below needs only Datastore.Audit. Node status needs Sys.Audit, so it's read only when the token has it.
    const sysAudit = privileges.includes("Sys.Audit");
    const [configs, usage, verify, prune, sync, nodeStatus] = await Promise.all([
      this.#attempt<Raw[]>("/config/datastore"),
      this.#attempt<Raw[]>("/status/datastore-usage"),
      this.#attempt<Raw[]>("/admin/verify"),
      this.#attempt<Raw[]>("/admin/prune"),
      // Pull jobs only, unless asked; remote jobs are listed only with Remote.Audit.
      this.#attempt<Raw[]>("/admin/sync?sync-direction=all"),
      sysAudit ? this.#attempt<Raw>(`/nodes/${NODE}/status`) : Promise.resolve(null),
    ]);
    snap.nodeStatus = nodeStatus;
    snap.jobs = { verify, prune, sync };
    snap.fingerprint = certificateFingerprint(conn, nodeStatus);

    const names = [...new Set([...(configs ?? []).map((c) => String(c.name)), ...(usage ?? []).map((u) => String(u.store))])].sort();
    snap.datastores = await Promise.all(
      names.map((name) =>
        this.#scanDatastore(
          name,
          configs?.find((c) => c.name === name) ?? null,
          usage?.find((u) => u.store === name) ?? null,
        ),
      ),
    );
    return snap;
  }

  async #scanDatastore(name: string, config: Raw | null, usage: Raw | null): Promise<DatastoreSnapshot> {
    const store = `/admin/datastore/${encodeURIComponent(name)}`;
    const [gc, nsList] = await Promise.all([
      this.#attempt<Raw>(`${store}/gc`),
      this.#attempt<Raw[]>(`${store}/namespace?max-depth=${MAX_NS_DEPTH}`),
    ]);
    const namespaces = nsList ? [...new Set(["", ...nsList.map((n) => String(n.ns ?? ""))])].sort().slice(0, MAX_NAMESPACES) : null;
    let snapshots: DatastoreSnapshot["snapshots"] = null;
    for (const ns of namespaces ?? [""]) {
      const list = await this.#attempt<Raw[]>(`${store}/snapshots${ns ? `?ns=${encodeURIComponent(ns)}` : ""}`);
      if (!list) continue;
      // The per-file list is the bulk of the response and nothing reads it.
      snapshots = [...(snapshots ?? []), ...list.map(({ files: _files, ...rest }) => ({ ...rest, ns }))];
    }
    return { name, config, usage, gc, namespaces, snapshots };
  }

  /** GET that never throws: failures land in errors. */
  async #attempt<T>(path: string): Promise<T | null> {
    try {
      return await this.#client.get<T>(path);
    } catch (err) {
      this.#errors.push(err instanceof ProxmoxError ? { path, status: err.status, message: err.message } : { path, status: 0, message: messageOf(err) });
      return null;
    }
  }

  #describeVersionFailure(err: unknown): string {
    const block = this.#conn.id.toUpperCase();
    const where = `${this.#conn.host}:${this.#conn.port}`;
    if (err instanceof ProxmoxError && err.status === 401) {
      return `The Proxmox Backup Server rejected the token (401 ${err.message}). Check ${block}_TOKEN_ID and ${block}_TOKEN_SECRET; the secret is shown only once, when the token is created.`;
    }
    if (err instanceof ProxmoxError && err.status === 0) {
      const tlsHint = /certificate|self[- ]signed|altname|hostname|fingerprint/i.test(err.message)
        ? ` Check ${block}_FINGERPRINT matches the one on the PBS dashboard (Show Fingerprint).`
        : "";
      return `Couldn't connect to ${where}: ${err.message}.${tlsHint}`;
    }
    return `GET /version on ${where} failed: ${messageOf(err)}`;
  }
}

/** The fingerprint Proxmox VE pins for this server: the one HERA-PVE pinned too, else what node status reports. */
function certificateFingerprint(conn: ConnectionConfig, nodeStatus: Raw | null): string | null {
  if (conn.tls.mode === "fingerprint") return conn.tls.fingerprint.toUpperCase().match(/../g)!.join(":");
  const reported = (nodeStatus?.info as Raw | undefined)?.fingerprint;
  return typeof reported === "string" ? reported.toUpperCase() : null;
}

export function emptyPbsSnapshot(conn: ConnectionConfig): BackupServerSnapshot {
  return {
    id: conn.id,
    name: conn.name ?? conn.host,
    host: conn.host,
    port: conn.port,
    tlsMode: conn.tls.mode,
    status: "ok",
    version: null,
    fingerprint: null,
    token: { id: conn.tokenId, privileges: [] },
    warnings: [],
    nodeStatus: null,
    datastores: [],
    jobs: { verify: null, prune: null, sync: null },
    errors: [],
  };
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
