import { ConfigError, loadConnections, type ConnectionConfig } from "./config.ts";
import { storedConnections } from "./db/connections.ts";
import type { Database } from "./db/database.ts";
import type { SecretBox } from "./secrets.ts";

// Every server HERA-PVE knows: PVEn_* blocks from .env (read once at startup),
// plus servers added in the Setup screen (read fresh each time).

export interface KnownConnection {
  config: ConnectionConfig;
  /** Why it can't be scanned, e.g. its stored token can't be decrypted. */
  problem?: string;
}

export function envConnections(env: Record<string, string | undefined>, baseDir: string): { connections: ConnectionConfig[]; problems: string[] } {
  try {
    return { connections: loadConnections(env, baseDir), problems: [] };
  } catch (err) {
    if (err instanceof ConfigError) return { connections: [], problems: err.problems };
    throw err;
  }
}

export function connectionRegistry(db: Database, box: SecretBox, fromEnv: ConnectionConfig[]): () => KnownConnection[] {
  return () => [...fromEnv.map((config) => ({ config })), ...storedConnections(db, box)];
}

/** The ones a scan can use. */
export function scannable(known: KnownConnection[]): ConnectionConfig[] {
  return known.filter((k) => !k.problem).map((k) => k.config);
}
