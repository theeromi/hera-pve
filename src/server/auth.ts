import { argon2, createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Database } from "../db/database.ts";

// One admin account, Argon2id password hashes, opaque session tokens.

const argon2Async = promisify(argon2);
// OWASP's recommended Argon2id settings: 19 MiB, 2 passes, 1 lane.
const PARAMS = { memory: 19_456, passes: 2, parallelism: 1, tagLength: 32 };
export const SESSION_DAYS = 7;
export const MIN_PASSWORD_LENGTH = 12;

export async function hashPassword(password: string): Promise<string> {
  const nonce = randomBytes(16);
  const hash = await argon2Async("argon2id", { message: password, nonce, ...PARAMS });
  return `argon2id$m=${PARAMS.memory},t=${PARAMS.passes},p=${PARAMS.parallelism}$${nonce.toString("base64url")}$${hash.toString("base64url")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algorithm, params, salt, expected] = stored.split("$");
  const opts = Object.fromEntries((params ?? "").split(",").map((p) => p.split("=") as [string, string]));
  if (algorithm !== "argon2id" || !salt || !expected) return false;
  const want = Buffer.from(expected, "base64url");
  const got = await argon2Async("argon2id", {
    message: password,
    nonce: Buffer.from(salt, "base64url"),
    memory: Number(opts.m),
    passes: Number(opts.t),
    parallelism: Number(opts.p),
    tagLength: want.length,
  });
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Verifies against this when the username doesn't exist, so timing doesn't reveal which usernames do. */
let dummyHash: Promise<string> | undefined;

export interface User {
  id: number;
  username: string;
}

export function userCount(db: Database): number {
  return (db.prepare("SELECT count(*) AS n FROM users").get() as { n: number }).n;
}

export async function createUser(db: Database, username: string, password: string): Promise<User> {
  const hash = await hashPassword(password);
  const { lastInsertRowid } = db
    .prepare("INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)")
    .run(username, hash, new Date().toISOString());
  return { id: Number(lastInsertRowid), username };
}

export async function checkLogin(db: Database, username: string, password: string): Promise<User | undefined> {
  const row = db.prepare("SELECT id, username, password_hash FROM users WHERE username = ?").get(username) as
    | { id: number; username: string; password_hash: string }
    | undefined;
  if (!row) {
    dummyHash ??= hashPassword(randomBytes(16).toString("hex"));
    await verifyPassword(password, await dummyHash);
    return undefined;
  }
  return (await verifyPassword(password, row.password_hash)) ? { id: row.id, username: row.username } : undefined;
}

export async function changePassword(db: Database, userId: number, password: string): Promise<void> {
  db.prepare("UPDATE users SET password_hash = ? WHERE id = ?").run(await hashPassword(password), userId);
  // Every other session ends; the caller issues a fresh one.
  db.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
}

/**
 * For a forgotten login: gives the admin account a new random password and logs out
 * every session. Undefined when no account exists yet (first-run setup still applies).
 */
export async function resetLogin(db: Database): Promise<{ username: string; password: string } | undefined> {
  const user = db.prepare("SELECT id, username FROM users ORDER BY id LIMIT 1").get() as User | undefined;
  if (!user) return undefined;
  const password = temporaryPassword();
  await changePassword(db, user.id, password);
  return { username: user.username, password };
}

/** Easy to type from a terminal: 4 groups of 5, without look-alikes (0/o, 1/l/i). About 99 bits. */
function temporaryPassword(): string {
  const alphabet = "abcdefghjkmnpqrstuvwxyz23456789";
  const group = () => Array.from({ length: 5 }, () => alphabet[randomInt(alphabet.length)]).join("");
  return [group(), group(), group(), group()].join("-");
}

export function passwordProblem(password: unknown): string | undefined {
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH) return `Use at least ${MIN_PASSWORD_LENGTH} characters.`;
  if (password.length > 1024) return "That password is too long.";
  return undefined;
}

export function createSession(db: Database, userId: number, now = new Date()): string {
  const token = randomBytes(32).toString("base64url");
  const expires = new Date(now.getTime() + SESSION_DAYS * 86_400_000);
  db.prepare("DELETE FROM sessions WHERE expires_at < ?").run(now.toISOString());
  db.prepare("INSERT INTO sessions (token_hash, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)").run(
    sha256(token),
    userId,
    now.toISOString(),
    expires.toISOString(),
  );
  return token;
}

export function sessionUser(db: Database, token: string | undefined, now = new Date()): User | undefined {
  if (!token) return undefined;
  const row = db
    .prepare("SELECT u.id, u.username FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.expires_at > ?")
    .get(sha256(token), now.toISOString()) as { id: number; username: string } | undefined;
  return row ? { id: row.id, username: row.username } : undefined;
}

export function endSession(db: Database, token: string | undefined): void {
  if (token) db.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
}

/** The one-time code that must accompany first-run account creation; printed to the console. */
export function newSetupCode(): string {
  const raw = randomBytes(6).toString("hex").toUpperCase();
  return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
}

export function sameCode(a: string, b: string): boolean {
  const [x, y] = [Buffer.from(a.trim().toUpperCase()), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Failed logins per client address: `max` in `windowMs`, then locked out until the oldest expires. */
export class LoginLimiter {
  readonly #failures = new Map<string, number[]>();
  readonly #max: number;
  readonly #windowMs: number;

  constructor(max = 10, windowMs = 15 * 60_000) {
    this.#max = max;
    this.#windowMs = windowMs;
  }

  /** Seconds until another attempt is allowed, or 0. */
  retryAfter(key: string, now = Date.now()): number {
    const recent = (this.#failures.get(key) ?? []).filter((t) => now - t < this.#windowMs);
    this.#failures.set(key, recent);
    return recent.length >= this.#max ? Math.ceil((recent[0]! + this.#windowMs - now) / 1000) : 0;
  }

  fail(key: string, now = Date.now()): void {
    this.#failures.set(key, [...(this.#failures.get(key) ?? []), now]);
  }

  reset(key: string): void {
    this.#failures.delete(key);
  }
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
