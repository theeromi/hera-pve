import type { ConnectionConfig } from "../config.ts";
import { createClient, ProxmoxError, type ProxmoxClient } from "../proxmox/client.ts";
import type {
  AgentData,
  ConnectionSnapshot,
  GuestSnapshot,
  InterfacesData,
  NodeSnapshot,
  Raw,
  ScanError,
  VzdumpTask,
} from "../snapshot.ts";
import { AccessTracker, type AccessGroup, type Outcome } from "./access.ts";
import { checkPrivileges, parseVersion, readOnlyFixHelp, versionWarnings } from "./preflight.ts";
import { parseVzdumpLog } from "./vzdump-log.ts";

export interface ScanOptions {
  /** How far back to read vzdump task history. */
  taskDays: number;
  now: Date;
  /** Longest one server's scan may take before it's stopped and marked failed. */
  deadlineMs?: number;
}

const SCAN_DEADLINE_MS = 10 * 60_000;

/** Rejects once `ms` pass; the caller closes the client, which ends any requests still open. */
export function withDeadline<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the scan took longer than ${Math.round(ms / 60_000)} minutes, so it was stopped`)), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * One server's results must be saveable on their own: data nested too deep to serialise
 * would otherwise fail the save of every server's scan, not just this one.
 */
export function storable<T extends { status: string; failure?: string }>(snapshot: T, empty: () => T): T {
  try {
    JSON.stringify(snapshot);
    return snapshot;
  } catch (err) {
    return { ...empty(), status: "failed", failure: `The server's responses couldn't be stored (${messageOf(err)}).` };
  }
}

const TASK_PAGE = 500;
const LOG_PAGE = 1000;
// Limits a hostile or broken server can't push past: a server that always returns full
// pages would otherwise be read forever. The dev lab reads 1 task page and 1 log page each.
const MAX_TASK_PAGES = 20;
const MAX_LOG_PAGES = 20;

export async function scanConnection(conn: ConnectionConfig, options: ScanOptions): Promise<ConnectionSnapshot> {
  let client: ProxmoxClient;
  try {
    client = createClient(conn);
  } catch (err) {
    return { ...emptySnapshot(conn), status: "failed", failure: messageOf(err) };
  }
  try {
    return storable(await withDeadline(new ConnectionScan(conn, client, options).run(), options.deadlineMs ?? SCAN_DEADLINE_MS), () => emptySnapshot(conn));
  } catch (err) {
    // A bug in one connection's scan must not lose the others.
    return {
      ...emptySnapshot(conn),
      status: "failed",
      failure: `Internal error while scanning: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    client.close();
  }
}

class ConnectionScan {
  readonly #conn: ConnectionConfig;
  readonly #client: ProxmoxClient;
  readonly #options: ScanOptions;
  readonly #access = new AccessTracker();
  readonly #errors: ScanError[] = [];
  readonly #warnings: string[] = [];
  #major = 0;

  constructor(conn: ConnectionConfig, client: ProxmoxClient, options: ScanOptions) {
    this.#conn = conn;
    this.#client = client;
    this.#options = options;
  }

  async run(): Promise<ConnectionSnapshot> {
    const conn = this.#conn;
    const snap = emptySnapshot(conn);
    snap.errors = this.#errors;
    snap.warnings = this.#warnings;
    const fail = (failure: string): ConnectionSnapshot => ({ ...snap, status: "failed", failure });

    // Preflight: reachable, token accepted, token read-only. Any doubt stops this connection.
    let version: { version: string };
    try {
      version = await this.#client.get<{ version: string }>("/version");
    } catch (err) {
      return fail(this.#describeVersionFailure(err));
    }
    snap.pveVersion = version.version;
    this.#major = parseVersion(version.version)?.major ?? 0;

    let permissions: Record<string, Record<string, number>>;
    try {
      permissions = await this.#client.get("/access/permissions");
    } catch (err) {
      return fail(`Couldn't read the token's permissions (${messageOf(err)}), so it can't be confirmed read-only. Scan refused.`);
    }
    const { privileges, extra } = checkPrivileges(permissions, this.#major);
    snap.token.privileges = privileges;
    if (extra.length > 0) {
      return fail(`Token ${conn.tokenId} is not read-only. It holds: ${extra.join(", ")}.\n${readOnlyFixHelp(conn.tokenId)}`);
    }
    this.#warnings.push(...versionWarnings(version.version));
    snap.token.privsep = await this.#privsep();

    // Inventory.
    const [clusterStatus, resources, storageConfig, backupJobs, notBackedUp] = await Promise.all([
      this.#attempt<Raw[]>("/cluster/status"),
      this.#attempt<Raw[]>("/cluster/resources"),
      this.#attempt<Raw[]>("/storage"),
      this.#attempt<Raw[]>("/cluster/backup", "backupJobs"),
      this.#attempt<Raw[]>("/cluster/backup-info/not-backed-up", "backupJobs"),
    ]);
    if (!resources) return fail("Couldn't read /cluster/resources, so there is no inventory to scan. See errors.");

    snap.clusterName = (clusterStatus?.find((e) => e.type === "cluster")?.name as string | undefined) ?? null;
    snap.storage.config = storageConfig;
    snap.backupJobs = backupJobs;
    snap.notBackedUp = notBackedUp;

    const nodeList = listNodes(clusterStatus, resources);
    snap.name = conn.name ?? snap.clusterName ?? (nodeList.length === 1 ? nodeList[0]!.name : conn.id);
    const online = new Set(nodeList.filter((n) => n.online).map((n) => n.name));

    const guestResources = resources.filter((r) => {
      if (r.type !== "qemu" && r.type !== "lxc") return false;
      if (Number.isInteger(Number(r.vmid)) && Number(r.vmid) > 0) return true;
      this.#errors.push({ path: "/cluster/resources", status: 0, message: `Skipped a ${String(r.type)} guest whose VMID isn't a positive whole number.` });
      return false;
    });
    const [nodes, guests, tasks] = await Promise.all([
      Promise.all(nodeList.map((n) => this.#scanNode(n.name, n.ip, n.online, snap))),
      Promise.all(guestResources.map((r) => this.#scanGuest(r, online))),
      Promise.all([...online].map((n) => this.#scanVzdumpTasks(n))).then((perNode) => perNode.flat()),
    ]);
    snap.nodes = nodes;
    snap.guests = guests.sort((a, b) => a.vmid - b.vmid);
    snap.vzdumpTasks = tasks.sort((a, b) => b.starttime - a.starttime);
    snap.backups = snap.vzdumpTasks.flatMap((task) =>
      task.log
        ? parseVzdumpLog(task.log, task).map((backup) => ({ ...backup, connectionId: conn.id }))
        : [],
    );

    if (this.#major < 9) {
      this.#access.note(
        "guestAgent",
        "unsupported",
        "Proxmox VE 8 needs VM.Monitor for guest-agent data, which also allows running commands in guests. Not requested; IPs come from container interfaces and static config.",
      );
    } else if (!guests.some((g) => g.agent?.status !== "skipped" && g.agent !== undefined)) {
      this.#access.note("guestAgent", "skipped", "no running VMs with the guest agent enabled");
    }
    if (!guests.some((g) => g.interfaces && g.interfaces.status !== "skipped")) {
      this.#access.note("lxcInterfaces", "skipped", "no running containers");
    }
    snap.access = this.#access.summary();
    return snap;
  }

  /** GET that never throws: failures land in errors and, when given, the access summary. */
  async #attempt<T>(path: string, group?: AccessGroup): Promise<T | null> {
    try {
      const data = await this.#client.get<T>(path);
      if (group) this.#access.record(group, "ok");
      return data;
    } catch (err) {
      const error = toScanError(path, err);
      this.#errors.push(error);
      if (group) this.#access.record(group, outcomeOf(error.status));
      return null;
    }
  }

  async #privsep(): Promise<number | null> {
    const [userId, tokenName] = this.#conn.tokenId.split("!");
    const users = await this.#attempt<Raw[]>("/access/users?full=1");
    const user = users?.find((u) => u.userid === userId);
    const token = (user?.tokens as Raw[] | undefined)?.find((t) => t.tokenid === tokenName);
    const privsep = typeof token?.privsep === "number" ? token.privsep : null;
    if (privsep === 0) {
      this.#warnings.push(
        "The token has privilege separation off (privsep 0), so it inherits anything later granted to its user. Recreate it with --privsep 1 (see .env.example).",
      );
    } else if (privsep === null) {
      this.#warnings.push("Couldn't confirm the token's privilege separation setting.");
    }
    return privsep;
  }

  async #scanNode(name: string, ip: string | null, isOnline: boolean, snap: ConnectionSnapshot): Promise<NodeSnapshot> {
    if (!isOnline) {
      snap.storage.byNode.push({ node: name, entries: null });
      return { name, ip, online: false, status: null, certificates: null };
    }
    const base = `/nodes/${encodeURIComponent(name)}`;
    const [status, certificates, storage] = await Promise.all([
      this.#attempt<Raw>(`${base}/status`),
      this.#attempt<Raw[]>(`${base}/certificates/info`, "certificates"),
      this.#attempt<Raw[]>(`${base}/storage`),
    ]);
    snap.storage.byNode.push({ node: name, entries: storage });
    // Sys.Audit reads these three. /apt/update (the full update list) needs Sys.Modify, so it's never called.
    const [packages, repositories, subscription] = await Promise.all([
      this.#attempt<Raw[]>(`${base}/apt/versions`, "updates"),
      this.#attempt<Raw>(`${base}/apt/repositories`, "updates"),
      this.#attempt<Raw>(`${base}/subscription`, "updates"),
    ]);
    return {
      name,
      ip,
      online: true,
      status,
      certificates,
      packages: packages ? trimPackages(packages) : null,
      repositories: repositories ? trimRepositories(repositories) : null,
      subscription: typeof subscription?.status === "string" ? subscription.status.toLowerCase() : null,
    };
  }

  async #scanGuest(resource: Raw, online: Set<string>): Promise<GuestSnapshot> {
    const type = resource.type as "qemu" | "lxc";
    const vmid = Number(resource.vmid);
    const node = String(resource.node);
    const guest: GuestSnapshot = {
      connectionId: this.#conn.id,
      vmid,
      type,
      node,
      name: String(resource.name ?? ""),
      status: String(resource.status ?? "unknown"),
      template: resource.template === 1,
      resource,
      config: null,
      snapshots: null,
    };
    if (!online.has(node)) {
      const skipped = { status: "skipped" as const, reason: `node ${node} is offline` };
      if (type === "qemu") guest.agent = skipped;
      else guest.interfaces = skipped;
      return guest;
    }

    const base = `/nodes/${encodeURIComponent(node)}/${type}/${vmid}`;
    const [config, snapshots] = await Promise.all([
      this.#attempt<Raw>(`${base}/config`),
      this.#attempt<Raw[]>(`${base}/snapshot`),
    ]);
    guest.config = config;
    guest.snapshots = snapshots?.filter((s) => s.name !== "current") ?? null;

    if (type === "qemu") guest.agent = await this.#agentData(guest, base);
    else guest.interfaces = await this.#lxcInterfaces(guest, base);
    return guest;
  }

  async #agentData(guest: GuestSnapshot, base: string): Promise<AgentData> {
    if (this.#major < 9) return { status: "skipped", reason: "guest-agent data needs Proxmox VE 9 with a read-only token" };
    if (guest.template) return { status: "skipped", reason: "template" };
    if (guest.status !== "running") return { status: "skipped", reason: "VM is not running" };
    if (!guest.config) return { status: "skipped", reason: "VM config unavailable" };
    if (!agentEnabled(guest.config.agent)) return { status: "skipped", reason: "guest agent is disabled in the VM config" };

    const data: AgentData = { status: "ok" };
    for (const [command, key] of [
      ["network-get-interfaces", "networkInterfaces"],
      ["get-osinfo", "osInfo"],
    ] as const) {
      const path = `${base}/agent/${command}`;
      try {
        const response = await this.#client.get<{ result?: unknown }>(path);
        this.#access.record("guestAgent", "ok");
        data[key] = response?.result ?? null;
      } catch (err) {
        const error = toScanError(path, err);
        if (error.status === 500 && /not running|got timeout/i.test(error.message)) {
          // The permission check passed; the agent inside the guest just isn't answering.
          this.#access.record("guestAgent", "ok");
          return { status: "not-responding", reason: error.message };
        }
        this.#access.record("guestAgent", outcomeOf(error.status));
        if (error.status === 403) return { status: "forbidden", reason: error.message };
        this.#errors.push(error);
        return { ...data, status: "error", reason: error.message };
      }
    }
    return data;
  }

  async #lxcInterfaces(guest: GuestSnapshot, base: string): Promise<InterfacesData> {
    if (guest.template) return { status: "skipped", reason: "template" };
    if (guest.status !== "running") return { status: "skipped", reason: "container is not running" };
    const path = `${base}/interfaces`;
    try {
      const data = await this.#client.get<Raw[]>(path);
      this.#access.record("lxcInterfaces", "ok");
      return { status: "ok", data };
    } catch (err) {
      const error = toScanError(path, err);
      const outcome = outcomeOf(error.status);
      this.#access.record("lxcInterfaces", outcome);
      if (outcome === "unsupported") {
        this.#access.note("lxcInterfaces", "unsupported", "container interfaces need Proxmox VE 8.1 or later");
        return { status: "unsupported", reason: error.message };
      }
      if (outcome === "forbidden") return { status: "forbidden", reason: error.message };
      this.#errors.push(error);
      return { status: "error", reason: error.message };
    }
  }

  async #scanVzdumpTasks(node: string): Promise<VzdumpTask[]> {
    const since = Math.floor(this.#options.now.getTime() / 1000) - this.#options.taskDays * 86_400;
    const base = `/nodes/${encodeURIComponent(node)}/tasks`;
    const listed: Raw[] = [];
    for (let start = 0; start < MAX_TASK_PAGES * TASK_PAGE; start += TASK_PAGE) {
      const page = await this.#attempt<Raw[]>(
        `${base}?typefilter=vzdump&source=archive&since=${since}&start=${start}&limit=${TASK_PAGE}`,
        "vzdumpTasks",
      );
      if (!page) break;
      listed.push(...page);
      if (page.length < TASK_PAGE) break;
    }

    const tasks = listed.filter((t) => Number(t.starttime) >= since);
    return Promise.all(
      tasks.map(async (t): Promise<VzdumpTask> => {
        const upid = String(t.upid);
        return {
          node,
          upid,
          starttime: Number(t.starttime),
          endtime: typeof t.endtime === "number" ? t.endtime : null,
          status: typeof t.status === "string" ? t.status : null,
          id: String(t.id ?? ""),
          user: String(t.user ?? ""),
          log: await this.#readTaskLog(`${base}/${encodeURIComponent(upid)}/log`),
        };
      }),
    );
  }

  async #readTaskLog(path: string): Promise<string[] | null> {
    const lines: string[] = [];
    for (let start = 0; start < MAX_LOG_PAGES * LOG_PAGE; start += LOG_PAGE) {
      const page = await this.#attempt<Array<{ n: number; t: string }>>(`${path}?start=${start}&limit=${LOG_PAGE}`, "vzdumpTasks");
      if (!page) return lines.length > 0 ? lines : null;
      if (start > 0 && page.length === 1 && page[0]?.t === "no content") return lines;
      lines.push(...page.map((entry) => entry.t));
      if (page.length < LOG_PAGE) return lines;
    }
    return lines;
  }

  #describeVersionFailure(err: unknown): string {
    const block = this.#conn.id.toUpperCase();
    const where = `${this.#conn.host}:${this.#conn.port}`;
    if (err instanceof ProxmoxError && err.status === 401) {
      return `Proxmox rejected the token (401 ${err.message}). Check ${block}_TOKEN_ID and ${block}_TOKEN_SECRET; the secret is shown only once, when the token is created.`;
    }
    if (err instanceof ProxmoxError && err.status === 0) {
      const tlsHint = /certificate|self[- ]signed|altname|hostname|fingerprint/i.test(err.message)
        ? ` Check ${block}_CA_FILE is this server's /etc/pve/pve-root-ca.pem, or set ${block}_TLS_SERVERNAME if you connect by an address that isn't in its certificate.`
        : "";
      return `Couldn't connect to ${where}: ${err.message}.${tlsHint}`;
    }
    return `GET /version on ${where} failed: ${messageOf(err)}`;
  }
}

function emptySnapshot(conn: ConnectionConfig): ConnectionSnapshot {
  return {
    id: conn.id,
    name: conn.name ?? conn.id,
    host: conn.host,
    port: conn.port,
    tlsMode: conn.tls.mode,
    status: "ok",
    pveVersion: null,
    clusterName: null,
    token: { id: conn.tokenId, privsep: null, privileges: [] },
    access: null,
    warnings: [],
    nodes: [],
    guests: [],
    storage: { config: null, byNode: [] },
    backups: [],
    backupJobs: null,
    notBackedUp: null,
    vzdumpTasks: [],
    errors: [],
  };
}

function listNodes(clusterStatus: Raw[] | null, resources: Raw[]): Array<{ name: string; ip: string | null; online: boolean }> {
  const fromStatus = (clusterStatus ?? []).filter((e) => e.type === "node");
  if (fromStatus.length > 0) {
    return fromStatus.map((e) => ({ name: String(e.name), ip: typeof e.ip === "string" ? e.ip : null, online: e.online === 1 }));
  }
  return resources
    .filter((r) => r.type === "node")
    .map((r) => ({ name: String(r.node), ip: null, online: r.status === "online" }));
}

const PACKAGE_FIELDS = ["Package", "OldVersion", "Version", "CurrentState", "Origin", "RunningKernel", "ManagerVersion"];

/** Keeps what the rules read; drops each package's description text. */
export function trimPackages(list: Raw[]): Raw[] {
  return list.slice(0, 2000).map((p) => Object.fromEntries(PACKAGE_FIELDS.filter((k) => k in p).map((k) => [k, p[k]])));
}

/**
 * A repository URI can carry a login (https://user:password@host/...), and its comments are
 * free text. Both are dropped before anything is stored.
 */
export function trimRepositories(raw: Raw): Raw {
  const files = Array.isArray(raw.files) ? (raw.files as Raw[]) : [];
  return {
    "standard-repos": Array.isArray(raw["standard-repos"]) ? raw["standard-repos"] : [],
    // Parse errors quote the line they failed on, login included.
    errors: Array.isArray(raw.errors) ? (raw.errors as Raw[]).slice(0, 200).map(withoutLogins) : [],
    infos: Array.isArray(raw.infos) ? (raw.infos as Raw[]).slice(0, 500).map(withoutLogins) : [],
    files: files.slice(0, 200).map((file) => ({
      path: file.path,
      "file-type": file["file-type"],
      repositories: (Array.isArray(file.repositories) ? (file.repositories as Raw[]) : []).slice(0, 200).map((repo) => {
        const { Comment: _comment, ...rest } = repo;
        return { ...rest, URIs: Array.isArray(repo.URIs) ? repo.URIs.map((uri) => withoutLogin(String(uri))) : [] };
      }),
    })),
  };
}

export function withoutLogin(uri: string): string {
  return uri.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/i, "$1");
}

function withoutLogins(entry: Raw): Raw {
  return Object.fromEntries(
    Object.entries(entry).map(([k, v]) => [k, typeof v === "string" ? v.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/?#@]*@/gi, "$1") : v]),
  );
}

/** The VM config's `agent` property: "1", "0", or "enabled=1,fstrim_cloned_disks=1" and similar. */
export function agentEnabled(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  const parts = String(value).split(",");
  const flag = parts.find((p) => !p.includes("=")) ?? parts.find((p) => p.startsWith("enabled="))?.slice("enabled=".length);
  return flag !== undefined && ["1", "yes", "on", "true"].includes(flag.toLowerCase());
}

function toScanError(path: string, err: unknown): ScanError {
  if (err instanceof ProxmoxError) return { path, status: err.status, message: err.message };
  return { path, status: 0, message: messageOf(err) };
}

function outcomeOf(status: number): Outcome {
  if (status === 403) return "forbidden";
  if (status === 404 || status === 501) return "unsupported";
  return "error";
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
