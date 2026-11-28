import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

// One SQLite file holds everything HERA-PVE remembers. Each scan is stored as
// its full snapshot (gzipped) plus the findings it produced, so new rules can
// run against old scans and any two scans can be compared.

const MIGRATIONS: string[] = [
  `
  CREATE TABLE scans (
    id          INTEGER PRIMARY KEY,
    started_at  TEXT NOT NULL,
    finished_at TEXT NOT NULL,
    status      TEXT NOT NULL CHECK (status IN ('ok', 'partial', 'failed')),
    trigger     TEXT NOT NULL CHECK (trigger IN ('manual', 'schedule', 'import')),
    summary     TEXT NOT NULL,
    snapshot    BLOB NOT NULL
  );
  CREATE INDEX scans_started_at ON scans (started_at);

  CREATE TABLE findings (
    scan_id       INTEGER NOT NULL REFERENCES scans (id) ON DELETE CASCADE,
    key           TEXT NOT NULL,
    rule_id       TEXT NOT NULL,
    severity      TEXT NOT NULL,
    connection_id TEXT NOT NULL,
    finding       TEXT NOT NULL,
    PRIMARY KEY (scan_id, key)
  );
  CREATE INDEX findings_key ON findings (key);

  CREATE TABLE guest_notes (
    connection_id TEXT NOT NULL,
    vmid          INTEGER NOT NULL,
    purpose       TEXT NOT NULL DEFAULT '',
    owner         TEXT NOT NULL DEFAULT '',
    updated_at    TEXT NOT NULL,
    PRIMARY KEY (connection_id, vmid)
  );

  CREATE TABLE finding_acks (
    key        TEXT PRIMARY KEY,
    kind       TEXT NOT NULL CHECK (kind IN ('mute', 'ack')),
    until      TEXT,
    note       TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
  );

  CREATE TABLE settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
  `
  CREATE TABLE users (
    id            INTEGER PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE,
    password_hash TEXT NOT NULL,
    created_at    TEXT NOT NULL
  );

  -- Only a hash of each session token is stored, so a copied database can't log anyone in.
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users (id) ON DELETE CASCADE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  `,
  `
  -- Servers added in the UI. Servers configured in .env aren't stored here.
  CREATE TABLE connections (
    id             TEXT PRIMARY KEY,
    name           TEXT NOT NULL,
    host           TEXT NOT NULL,
    port           INTEGER NOT NULL,
    token_id       TEXT NOT NULL,
    token_secret   TEXT NOT NULL, -- encrypted, see src/secrets.ts
    tls_mode       TEXT NOT NULL CHECK (tls_mode IN ('system', 'ca', 'fingerprint')),
    ca_pem         TEXT,
    tls_servername TEXT,
    fingerprint    TEXT,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL
  );
  `,
  `
  -- Proxmox Backup Servers are added the same way.
  ALTER TABLE connections ADD COLUMN kind TEXT NOT NULL DEFAULT 'pve' CHECK (kind IN ('pve', 'pbs'));
  `,
  `
  -- Where notifications go. Everything that addresses a target (its URL, ntfy topic and
  -- any token) is encrypted together in secret, like server tokens (see src/secrets.ts).
  CREATE TABLE notification_targets (
    id             TEXT PRIMARY KEY,
    kind           TEXT NOT NULL CHECK (kind IN ('webhook', 'ntfy', 'discord')),
    name           TEXT NOT NULL,
    secret         TEXT NOT NULL,
    events         TEXT NOT NULL, -- JSON array of event ids
    details        INTEGER NOT NULL DEFAULT 0,
    enabled        INTEGER NOT NULL DEFAULT 1,
    created_at     TEXT NOT NULL,
    updated_at     TEXT NOT NULL,
    last_sent_at   TEXT,
    last_error     TEXT,
    last_error_at  TEXT,
    last_digest_at TEXT
  );

  -- What the notifier remembers between scans, such as which servers were failing, so each is sent once.
  CREATE TABLE notification_state (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  `,
];

export type Database = DatabaseSync;

/** The data folder: HERA_DATA_DIR, or ./data next to the project. */
export function dataDir(cwd = process.cwd()): string {
  return resolve(cwd, process.env.HERA_DATA_DIR ?? "data");
}

export function openDatabase(path: string): Database {
  const onDisk = path !== ":memory:";
  if (onDisk) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    // Scans hold VM notes and lab layout: owner-only from the moment the file exists, not
    // after SQLite has created it with the umask. Its -wal and -shm files copy this mode.
    closeSync(openSync(path, "a", 0o600));
    chmodSync(path, 0o600);
  }
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  migrate(db);
  return db;
}

function migrate(db: Database): void {
  const current = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
  for (let version = current; version < MIGRATIONS.length; version++) {
    db.exec("BEGIN");
    try {
      db.exec(MIGRATIONS[version]!);
      db.exec(`PRAGMA user_version = ${version + 1}`);
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  }
}

export function transaction<T>(db: Database, work: () => T): T {
  db.exec("BEGIN");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}
