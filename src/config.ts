import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { resolve } from "node:path";

export type TlsTrust =
  | { mode: "system"; servername?: string }
  | { mode: "ca"; /** Set when the CA came from a file named in .env. */ caFile?: string; ca: string; servername?: string }
  | { mode: "fingerprint"; fingerprint: string };

/** Proxmox VE (a standalone node or a cluster), or a Proxmox Backup Server. */
export type ServerKind = "pve" | "pbs";

export interface ConnectionConfig {
  /** Stable id from the block number: "pve1", "pve2", ..., "pbs1", ... */
  id: string;
  /** Unset means Proxmox VE. */
  kind?: ServerKind;
  /** Label from PVEn_NAME / PBSn_NAME; when empty the scan falls back to the node or cluster name. */
  name?: string;
  host: string;
  port: number;
  tokenId: string;
  tokenSecret: string;
  tls: TlsTrust;
  /** "env" for PVEn_* blocks in .env, "db" for servers added in the Setup screen. */
  source?: "env" | "db";
}

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(problems: string[]) {
    super(problems.join("\n"));
    this.name = "ConfigError";
    this.problems = problems;
  }
}

export const DEFAULT_PORTS: Record<ServerKind, number> = { pve: 8006, pbs: 8007 };
export const TOKEN_ID = /^[^@!\s]+@[^@!\s]+![A-Za-z][A-Za-z0-9._-]*$/;
export const TOKEN_SECRET = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Reads numbered connection blocks (PVE1_*, PVE2_*, ... and PBS1_*, ...) and stops at
 * the first number whose HOST is empty or missing. Relative CA paths resolve against baseDir.
 */
export function loadConnections(env: Record<string, string | undefined>, baseDir: string): ConnectionConfig[] {
  const problems: string[] = [];
  const connections: ConnectionConfig[] = [];
  const value = (key: string) => (env[key] ?? "").trim();

  for (const kind of ["pve", "pbs"] as const) {
    const prefix = kind.toUpperCase();
    let n = 1;
    for (; value(`${prefix}${n}_HOST`) !== ""; n++) {
      const block = `${prefix}${n}`;
      const blockProblems: string[] = [];

      const target = parseHost(value(`${block}_HOST`), DEFAULT_PORTS[kind]);
      if (!target) blockProblems.push(`${block}_HOST must be a host or host:port, got "${value(`${block}_HOST`)}"`);

      const tokenId = value(`${block}_TOKEN_ID`);
      if (!TOKEN_ID.test(tokenId)) {
        // Never echoed: a common slip is pasting "id=secret" here, which would print the secret.
        blockProblems.push(
          `${block}_TOKEN_ID must look like user@realm!tokenname${tokenId.includes("=") ? `; it contains "=", so put only the part before it here, and the secret in ${block}_TOKEN_SECRET` : ""}.`,
        );
      }

      const tokenSecret = value(`${block}_TOKEN_SECRET`);
      if (tokenSecret === "") {
        blockProblems.push(`${block}_TOKEN_SECRET is empty`);
      } else if (!TOKEN_SECRET.test(tokenSecret)) {
        // Describe the shape only; never echo secret characters.
        const groups = tokenSecret.split("-").map((g) => g.length).join("-");
        blockProblems.push(
          `${block}_TOKEN_SECRET doesn't look like a Proxmox token secret: expected 8-4-4-4-12 hex groups, got ${groups}. It may have been cut off when pasting.`,
        );
      }

      const tls = parseTrust(block, value, baseDir, blockProblems);

      if (blockProblems.length > 0 || !target || !tls) {
        problems.push(...blockProblems);
        continue;
      }
      connections.push({
        id: `${kind}${n}`,
        ...(kind === "pbs" ? { kind } : {}),
        name: value(`${block}_NAME`) || undefined,
        host: target.host,
        port: target.port,
        tokenId,
        tokenSecret,
        tls,
        source: "env",
      });
    }

    const stranded = Object.keys(env)
      .map((key) => new RegExp(`^${prefix}(\\d+)_HOST$`).exec(key)?.[1])
      .filter((num): num is string => num !== undefined && Number(num) > n && value(`${prefix}${num}_HOST`) !== "")
      .sort((a, b) => Number(a) - Number(b));
    if (stranded.length > 0) {
      problems.push(
        `${prefix}${stranded[0]}_HOST is set but ${prefix}${n}_HOST is empty. Connection numbers must be consecutive; scanning stops at the first empty one.`,
      );
    }
  }

  if (!connections.some((c) => !c.kind) && !problems.some((p) => p.startsWith("PVE")) && value("PVE_HOST") !== "") {
    problems.push("Found PVE_HOST without a number. Rename the PVE_* keys to PVE1_* (see .env.example).");
  }

  if (problems.length > 0) throw new ConfigError(problems);
  return connections;
}

/** "pve.lan", "pve.lan:8443", "192.0.2.5", "[fd00::5]:8006" → host and port (default 8006, or 8007 for PBS). */
export function parseHost(raw: string, defaultPort = DEFAULT_PORTS.pve): { host: string; port: number } | undefined {
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(raw);
  if (bracketed?.[1]) return withPort(bracketed[1], bracketed[2], defaultPort);
  if (isIP(raw) === 6) return { host: raw, port: defaultPort };
  const parts = raw.split(":");
  if (parts.length > 2 || !parts[0]) return undefined;
  return withPort(parts[0], parts[1], defaultPort);
}

function withPort(host: string, port: string | undefined, defaultPort: number): { host: string; port: number } | undefined {
  if (port === undefined) return { host, port: defaultPort };
  const parsed = Number(port);
  return Number.isInteger(parsed) && parsed > 0 && parsed < 65536 ? { host, port: parsed } : undefined;
}

function parseTrust(
  block: string,
  value: (key: string) => string,
  baseDir: string,
  problems: string[],
): TlsTrust | undefined {
  const caFile = value(`${block}_CA_FILE`);
  const fingerprint = value(`${block}_FINGERPRINT`);
  const servername = value(`${block}_TLS_SERVERNAME`) || undefined;

  if (caFile && fingerprint) {
    problems.push(`${block}: set either ${block}_CA_FILE or ${block}_FINGERPRINT, not both`);
    return undefined;
  }
  if (fingerprint) {
    const normalized = fingerprint.replace(/[:\s]/g, "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(normalized)) {
      problems.push(`${block}_FINGERPRINT must be a SHA-256 fingerprint (64 hex digits, colons optional)`);
      return undefined;
    }
    return { mode: "fingerprint", fingerprint: normalized };
  }
  if (caFile) {
    const path = resolve(baseDir, caFile);
    let ca: string;
    try {
      ca = readFileSync(path, "utf8");
    } catch {
      problems.push(`${block}_CA_FILE: can't read ${path}`);
      return undefined;
    }
    if (!ca.includes("-----BEGIN CERTIFICATE-----")) {
      problems.push(`${block}_CA_FILE: ${path} isn't a PEM certificate`);
      return undefined;
    }
    return { mode: "ca", caFile: path, ca, servername };
  }
  return { mode: "system", servername };
}

/** Problems with a token ID and secret, described without echoing the secret. */
export function tokenProblems(tokenId: string, tokenSecret: string): string[] {
  const problems: string[] = [];
  if (!TOKEN_ID.test(tokenId)) problems.push(`The token ID must look like user@realm!tokenname, for example hera-audit@pve!scan.`);
  if (!TOKEN_SECRET.test(tokenSecret)) {
    const groups = tokenSecret.split("-").map((g) => g.length).join("-");
    problems.push(`The token secret should be 8-4-4-4-12 hex characters; this one is ${groups || "empty"}. It may have been cut off when pasting.`);
  }
  return problems;
}
