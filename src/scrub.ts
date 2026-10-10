import { isIP } from "node:net";
import type { Snapshot } from "./snapshot.ts";

// Replaces identifying values in a snapshot with consistent fakes, so relations
// survive (two guests sharing an IP still share the fake one) but the lab doesn't.
//
// "share":   for reports you publish. IPs, MACs, domain names, certificates,
//            fingerprints, keys and notes. Guest and storage names stay readable.
// "fixture": for test data committed to the repo. Everything in "share", plus
//            guest, node, storage, datastore and server names, UUIDs, tags, and
//            raw task logs.

export type ScrubLevel = "share" | "fixture";

export interface ScrubResult {
  snapshot: Snapshot;
  /** Original values still present after scrubbing. Must be empty before anything is saved. */
  leaks: string[];
}

const DEFAULT_STORAGE = new Set(["local", "local-lvm", "local-zfs", "local-btrfs"]);
const GENERIC_WORDS = new Set([
  "pve", "pbs", "local", "lvm", "lvmthin", "thin", "zfs", "btrfs", "backup", "backups", "storage", "store", "data",
  "dump", "homelab", "nas", "ssd", "hdd", "nvme", "disk", "drive", "usb", "media", "render", "stack", "share",
  "lan", "home", "arpa", "internal", "localdomain", "com", "net", "org", "node", "server", "cluster", "datastore",
  "public", "private", "shared", "export", "exports", "volume", "volumes", "pool", "tank", "mnt", "var", "lib",
]);

const PEM = /-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g;
// The lookarounds stop a pattern matching inside a longer colon-hex run (a MAC inside a fingerprint).
const FINGERPRINT = /(?<![0-9A-Fa-f:])[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){15,}(?![0-9A-Fa-f:])/g;
const MAC = /(?<![0-9A-Fa-f:])[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}(?![0-9A-Fa-f:])/g;
/** Values already in the ranges fakes come from pass through, so scrubbing is idempotent. */
const ALREADY_FAKE_NAME = /^(server-[a-z]|node-\d+|store-\d+|datastore-\d+|guest-\d+|x\d+|cluster-\S+|example\d+\.internal|pbs-\d+\.example\.internal)$/i;
const ALREADY_FAKE = /^(02:00:00:00:|aa:aa:aa:aa:|00000000-0000-4000-8000-|10\.77\.|100\.100\.|203\.0\.|fe80::[0-9a-f]{1,4}$|fd00:db8::|2001:db8::)/i;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const IPV4 = /(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.])/g;
const IPV6 = /(?<![0-9A-Za-z:])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![0-9A-Za-z:])/g;

export function scrubSnapshot(input: Snapshot, level: ScrubLevel): ScrubResult {
  const { snapshots, leaks } = scrubSnapshots([input], level);
  return { snapshot: snapshots[0]!, leaks };
}

/**
 * Scrubs several snapshots with one shared mapping, so they can still be
 * compared: the same IP or name gets the same fake in every one of them.
 */
export function scrubSnapshots(inputs: Snapshot[], level: ScrubLevel): { snapshots: Snapshot[]; leaks: string[] } {
  const scrubber = new Scrubber(level);
  for (const input of inputs) scrubber.learn(input);
  const snapshots = inputs.map((input) => {
    const snapshot = scrubber.walk(structuredClone(input)) as Snapshot;
    if (level === "fixture") {
      for (const conn of snapshot.connections) for (const task of conn.vzdumpTasks) task.log = [];
    }
    return snapshot;
  });
  return { snapshots, leaks: [...new Set(snapshots.flatMap((s) => scrubber.findLeaks(JSON.stringify(s))))] };
}

class Scrubber {
  readonly #level: ScrubLevel;
  readonly #maps = { ip: new Map<string, string>(), mac: new Map<string, string>(), uuid: new Map<string, string>(), fp: new Map<string, string>() };
  /** Exact values replaced only in name-like fields (a guest called "pbs" mustn't rewrite storage type "pbs"). */
  readonly #names = new Map<string, string>();
  /** Identifiers replaced wherever they appear as a whole token. */
  readonly #tokens = new Map<string, string>();
  readonly #originals = new Set<string>();
  /** Every object key in the snapshot: Proxmox vocabulary, never identifying. */
  readonly #keys = new Set<string>();
  readonly #counters = { server: 0, node: 0, store: 0, datastore: 0, guest: 0 };

  constructor(level: ScrubLevel) {
    this.#level = level;
  }

  learn(snapshot: Snapshot): void {
    const fixture = this.#level === "fixture";
    collectKeys(snapshot, this.#keys);
    const domains = new Set<string>();
    for (const conn of snapshot.connections) {
      for (const node of conn.nodes) {
        for (const cert of node.certificates ?? []) {
          for (const san of Array.isArray(cert.san) ? cert.san : []) {
            const name = String(san).replace(/^DNS:/, "");
            if (name.includes(".") && !isIP(name)) domains.add(name.slice(name.indexOf(".") + 1).toLowerCase());
          }
        }
      }
    }
    [...domains].forEach((d, i) => this.#token(d, `example${i + 1}.internal`));
    for (const domain of domains) for (const word of domain.split(".")) this.#word(word);
    if (!fixture) return;

    for (const conn of snapshot.connections) {
      if (!this.#tokens.has(conn.name.toLowerCase()) && !ALREADY_FAKE_NAME.test(conn.name)) {
        this.#token(conn.name, `server-${String.fromCharCode(97 + this.#counters.server++)}`);
      }
    }
    for (const conn of snapshot.connections) {
      if (conn.clusterName) this.#token(conn.clusterName, `cluster-${conn.id}`);
      for (const node of conn.nodes) if (node.name !== "pve") this.#token(node.name, `node-${++this.#counters.node}`);
      for (const s of conn.storage.config ?? []) {
        const id = String(s.storage);
        if (!DEFAULT_STORAGE.has(id) && !this.#tokens.has(id.toLowerCase())) this.#token(id, `store-${++this.#counters.store}`);
        for (const key of ["datastore", "namespace"]) {
          if (typeof s[key] === "string" && s[key] && !this.#tokens.has(String(s[key]).toLowerCase())) this.#token(String(s[key]), `datastore-${++this.#counters.datastore}`);
        }
        if (typeof s.server === "string" && !isIP(s.server)) this.#token(s.server, `pbs-${this.#counters.datastore}.example.internal`);
        // Mount paths and exports often name the services stored there.
        for (const key of ["path", "export", "share", "is_mountpoint"]) {
          if (typeof s[key] === "string") for (const segment of String(s[key]).split("/")) this.#word(segment);
        }
      }
      const names = new Set([...conn.guests.map((g) => g.name), ...conn.backups.map((b) => b.guestName ?? "")]);
      for (const name of names) if (name && !ALREADY_FAKE_NAME.test(name) && !this.#names.has(name)) this.#names.set(name, `guest-${String(++this.#counters.guest).padStart(2, "0")}`);
    }
    for (const original of [...this.#tokens.keys()]) for (const word of original.split(/[-_.\s/]+/)) this.#word(word);
    // Guest names also turn up in ISO filenames, snapshot names, paths and job comments.
    for (const name of this.#names.keys()) {
      if (!GENERIC_WORDS.has(name.toLowerCase())) this.#originals.add(name);
      for (const word of name.split(/[-_.\s]+/)) this.#word(word);
    }
  }

  walk(value: unknown, key = ""): unknown {
    if (typeof value === "string") return this.#string(value, key);
    if (Array.isArray(value)) return value.map((v) => this.walk(v, key));
    if (value && typeof value === "object") {
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.walk(v, k)]));
    }
    return value;
  }

  findLeaks(serialized: string): string[] {
    const haystack = serialized.toLowerCase();
    return [...this.#originals].filter(
      (o) => o.length >= 3 && !this.#keys.has(o.toLowerCase()) && containsToken(haystack, o.toLowerCase()),
    );
  }

  #string(value: string, key: string): string {
    const fixture = this.#level === "fixture";
    if (key === "description") return value.trim() ? "[scrubbed notes]" : value;
    if (key === "pem") return "[scrubbed certificate]";
    if (["sshkeys", "cipassword", "username"].includes(key)) return value ? "[scrubbed]" : value;
    if (fixture && key === "ciuser") return "user";
    if (fixture && key === "tags") return "";
    if (fixture && ["name", "hostname", "guestName"].includes(key) && this.#names.has(value)) return this.#names.get(value)!;

    let out = value.replace(PEM, "[scrubbed certificate]");
    out = out.replace(FINGERPRINT, (m) => this.#fake(this.#maps.fp, m, (n) => `${"AA:".repeat(30)}${hex2(n >> 8)}:${hex2(n)}`));
    out = out.replace(MAC, (m) => this.#fake(this.#maps.mac, m.toLowerCase(), (n) => `02:00:00:00:${hex2(n >> 8)}:${hex2(n)}`));
    if (fixture) out = out.replace(UUID, (m) => this.#fake(this.#maps.uuid, m.toLowerCase(), (n) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`));
    out = out.replace(IPV4, (m) => (isIP(m) === 4 ? this.#fake(this.#maps.ip, m, () => fakeV4(m, this.#maps.ip.size + 1)) : m));
    out = out.replace(IPV6, (m) => (isIP(m) === 6 && m !== "::1" && m !== "::" ? this.#fake(this.#maps.ip, m.toLowerCase(), (n) => fakeV6(m, n)) : m));
    for (const [original, replacement] of [...this.#tokens].sort((a, b) => b[0].length - a[0].length)) {
      out = replaceToken(out, original, replacement);
    }
    return out;
  }

  #fake(map: Map<string, string>, original: string, make: (n: number) => string): string {
    if (ALREADY_FAKE.test(original)) return original;
    let fake = map.get(original);
    if (!fake) {
      fake = make(map.size + 1);
      map.set(original, fake);
      if (!/^(127\.|0\.0\.0\.0)/.test(original)) this.#originals.add(original);
    }
    return fake;
  }

  #token(original: string, replacement: string): void {
    if (!original || ALREADY_FAKE_NAME.test(original) || this.#tokens.has(original.toLowerCase())) return;
    this.#tokens.set(original.toLowerCase(), replacement);
    this.#originals.add(original);
  }

  /** A distinctive part of an identifier, like a hardware model, replaced on its own too. */
  #word(word: string): void {
    const w = word.toLowerCase();
    if (w.length >= 4 && /[a-z]/.test(w) && !GENERIC_WORDS.has(w) && !this.#keys.has(w) && !this.#tokens.has(w)) {
      this.#token(w, `x${this.#tokens.size + 1}`);
    }
  }
}

function collectKeys(value: unknown, keys: Set<string>): void {
  if (Array.isArray(value)) for (const v of value) collectKeys(v, keys);
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      keys.add(k.toLowerCase());
      for (const part of k.toLowerCase().split(/[-_]/)) keys.add(part);
      collectKeys(v, keys);
    }
  }
}

function replaceToken(text: string, original: string, replacement: string): string {
  const escaped = original.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, "gi"), replacement);
}

function containsToken(haystack: string, needle: string): boolean {
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(haystack);
}

function fakeV4(ip: string, n: number): string {
  if (ip.startsWith("127.") || ip === "0.0.0.0") return ip;
  const [a, b] = ip.split(".").map(Number) as [number, number];
  const tail = `${(n >> 8) & 255}.${n & 255}`;
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return `10.77.${tail}`;
  if (a === 100 && b >= 64 && b <= 127) return `100.100.${tail}`;
  return `203.0.${(n >> 8) & 255}.${n & 255}`;
}

function fakeV6(ip: string, n: number): string {
  const lower = ip.toLowerCase();
  if (/^fe[89ab]/.test(lower)) return `fe80::${n.toString(16)}`;
  if (/^f[cd]/.test(lower)) return `fd00:db8::${n.toString(16)}`;
  return `2001:db8::${n.toString(16)}`;
}

function hex2(n: number): string {
  return (n & 255).toString(16).padStart(2, "0").toUpperCase();
}
