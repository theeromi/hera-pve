import { isIP } from "node:net";
import type { Raw, Snapshot } from "./snapshot.ts";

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
  "pve", "pbs", "proxmox", "local", "lvm", "lvmthin", "thin", "zfs", "btrfs", "backup", "backups", "storage", "store", "data",
  "dump", "homelab", "nas", "ssd", "hdd", "nvme", "disk", "drive", "usb", "media", "render", "stack", "share",
  "lan", "home", "arpa", "internal", "localdomain", "com", "net", "org", "node", "server", "cluster", "datastore",
  "public", "private", "shared", "export", "exports", "volume", "volumes", "pool", "tank", "mnt", "var", "lib",
]);

const PEM = /-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g;
// The lookarounds stop a pattern matching inside a longer colon-hex run (a MAC inside a fingerprint).
const FINGERPRINT = /(?<![0-9A-Fa-f:])[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){15,}(?![0-9A-Fa-f:])/g;
const MAC = /(?<![0-9A-Fa-f:])[0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}(?![0-9A-Fa-f:])/g;
/** Values already in the ranges fakes come from pass through, so scrubbing is idempotent. */
const ALREADY_FAKE_NAME = /^(server-[a-z]|node-\d+|store-\d+|datastore-\d+|guest-\d+|job-\d+|x\d+|cluster-\S+|example\d+\.internal|(?:pbs|mirror)-\d+\.example\.internal)$/i;
/** Names only a local network resolves: a package mirror called this is someone's own machine. */
const LAN_NAME = /(?:^[^.]+|\.(?:lan|local|localdomain|home|home\.arpa|internal|intranet|corp|private))$/i;
const ALREADY_FAKE = /^(02:00:00:00:|aa:aa:aa:aa:|00000000-0000-4000-8000-|10\.77\.|100\.100\.|203\.0\.|fe80::[0-9a-f]{1,4}$|fd00:db8::|2001:db8::|user\d+@example\.invalid$)/i;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
// A trailing "." (end of a sentence, or reverse DNS) doesn't stop a match; another digit group does.
const IPV4 = /(?<!\d|\d\.)(?:\d{1,3}\.){3}\d{1,3}(?!\d|\.\d)/g;
/** Auth ids (user@realm, user@realm!token) and e-mail addresses. */
const AT_NAME = /(?<![\w.@%+-])([A-Za-z0-9._%+-]+)@([A-Za-z0-9.-]+)(?:!([A-Za-z0-9._-]+))?(?![\w@-])/g;
/** Network interface names that embed a MAC: enxbc2411aabbcc. */
const MAC_IFACE = /\benx([0-9a-f]{12})\b/gi;
const IPV6 = /(?<![0-9A-Za-z:])(?:[0-9A-Fa-f]{0,4}:){2,7}[0-9A-Fa-f]{0,4}(?![0-9A-Za-z:])/g;

/**
 * For text that leaves HERA-PVE in a message, such as a notification: addresses,
 * certificates, fingerprints and e-mail addresses become placeholders. Unlike scrubbing,
 * nothing has to stay comparable, so nothing is replaced with a lookalike.
 */
export function redactText(text: string): string {
  return text
    .replace(PEM, "[certificate]")
    .replace(FINGERPRINT, "[fingerprint]")
    .replace(MAC_IFACE, "[interface]")
    .replace(MAC, "[MAC]")
    .replace(AT_NAME, (m: string, _user: string, domain: string) => (domain.includes(".") ? "[e-mail]" : m))
    .replace(IPV4, (m) => (isIP(m) === 4 ? "[IP]" : m))
    .replace(IPV6, (m) => (isIP(m) === 6 ? "[IP]" : m));
}

export function scrubSnapshot(input: Snapshot, level: ScrubLevel): ScrubResult {
  const { snapshots, leaks } = scrubSnapshots([input], level);
  return { snapshot: snapshots[0]!, leaks };
}

/**
 * Scrubs several snapshots with one shared mapping, so they can still be
 * compared: the same IP or name gets the same fake in every one of them.
 */
export function scrubSnapshots<A extends unknown[] = []>(
  inputs: Snapshot[],
  level: ScrubLevel,
  /** Anything else made from these snapshots (findings, changes), scrubbed with the same mapping. */
  also: [...A] = [] as unknown as [...A],
): { snapshots: Snapshot[]; also: A; leaks: string[] } {
  const scrubber = new Scrubber(level);
  for (const input of inputs) scrubber.learn(input);
  const snapshots = inputs.map((input) => {
    const clone = structuredClone(input);
    scrubber.backupNotes(clone);
    // Raw task logs are free text from hosts and guests, and nothing downstream reads them.
    for (const conn of clone.connections) for (const task of conn.vzdumpTasks) task.log = [];
    return scrubber.walk(clone) as Snapshot;
  });
  const extras = also.map((value) => scrubber.walk(structuredClone(value))) as A;
  const serialized = [...snapshots, ...extras].map((value) => JSON.stringify(value) ?? "");
  return { snapshots, also: extras, leaks: [...new Set(serialized.flatMap((text) => scrubber.findLeaks(text)))] };
}

class Scrubber {
  readonly #level: ScrubLevel;
  readonly #maps = {
    ip: new Map<string, string>(),
    mac: new Map<string, string>(),
    uuid: new Map<string, string>(),
    fp: new Map<string, string>(),
    /** Proxmox VE's PBS user and each backup group's owner must keep matching each other. */
    auth: new Map<string, string>(),
  };
  /** Guest names as Proxmox VE records them; a backup note that is one of these isn't free text. */
  readonly #guestNames = new Set<string>();
  /** Exact values replaced only in name-like fields (a guest called "pbs" mustn't rewrite storage type "pbs"). */
  readonly #names = new Map<string, string>();
  /** Identifiers replaced wherever they appear as a whole token. */
  readonly #tokens = new Map<string, string>();
  readonly #originals = new Set<string>();
  /** Every object key in the snapshot: Proxmox vocabulary, never identifying. */
  readonly #keys = new Set<string>();
  readonly #counters = { server: 0, node: 0, store: 0, datastore: 0, guest: 0, job: 0 };

  constructor(level: ScrubLevel) {
    this.#level = level;
  }

  learn(snapshot: Snapshot): void {
    const fixture = this.#level === "fixture";
    collectKeys(snapshot, this.#keys);
    for (const conn of snapshot.connections) {
      for (const g of conn.guests) this.#guestNames.add(g.name);
      for (const b of conn.backups) if (b.guestName) this.#guestNames.add(b.guestName);
    }
    const domains = new Set<string>();
    // A name under a one-word suffix (pve1.lan, nas.home, box.dev) is replaced whole. The
    // suffix on its own is an everyday word ("LAN", /dev/sda) that would be rewritten everywhere.
    const wholeNames = new Set<string>();
    const learnName = (raw: string) => {
      const name = raw.toLowerCase().replace(/\.$/, "");
      // "IP Address:10.77.0.1" in a certificate is an address, not a name under "77.0.1".
      if (!name.includes(".") || isIP(name) || /[\s:/]/.test(name)) return;
      const parent = name.slice(name.indexOf(".") + 1);
      if (parent.includes(".")) domains.add(parent);
      else wholeNames.add(name);
    };
    for (const conn of snapshot.connections) {
      for (const node of conn.nodes) {
        for (const cert of node.certificates ?? []) {
          for (const san of Array.isArray(cert.san) ? cert.san : []) learnName(String(san).replace(/^DNS:/, ""));
        }
      }
    }
    // Host names in storage and connection settings name machines too (a NAS, the PBS).
    const hosts = [
      ...snapshot.connections.flatMap((c) => [c.host, ...(c.storage.config ?? []).map((st) => st.server)]),
      ...(snapshot.backupServers ?? []).map((b) => b.host),
    ];
    for (const host of hosts) if (typeof host === "string") learnName(host);
    [...domains].forEach((d, i) => this.#token(d, `example${i + 1}.internal`));
    // The first label stays readable, as it does under a longer domain.
    [...wholeNames].forEach((n, i) => this.#token(n, `${n.slice(0, n.indexOf("."))}.example${domains.size + i + 1}.internal`));
    for (const domain of domains) for (const word of domain.split(".")) this.#word(word);
    // Package mirrors on the LAN (apt-cacher, a local mirror). Public ones stay readable.
    let mirrors = 0;
    for (const host of repositoryHosts(snapshot)) {
      if (!isIP(host) && host !== "localhost" && LAN_NAME.test(host)) this.#token(host, `mirror-${++mirrors}.example.internal`);
    }
    if (!fixture) return;

    for (const conn of [...snapshot.connections, ...(snapshot.backupServers ?? [])]) {
      // A server called "pbs" keeps its name: replacing the word would also rewrite storage type "pbs".
      if (!this.#tokens.has(conn.name.toLowerCase()) && !ALREADY_FAKE_NAME.test(conn.name) && !GENERIC_WORDS.has(conn.name.toLowerCase())) {
        this.#token(conn.name, `server-${String.fromCharCode(97 + this.#counters.server++)}`);
      }
    }
    for (const server of snapshot.backupServers ?? []) {
      for (const d of server.datastores) {
        const parts = [d.name, ...(d.namespaces ?? []).flatMap((ns) => ns.split("/"))];
        for (const part of parts) if (part && !this.#tokens.has(part.toLowerCase())) this.#token(part, `datastore-${++this.#counters.datastore}`);
        if (typeof d.config?.path === "string") for (const segment of d.config.path.split("/")) this.#word(segment);
      }
      // Job ids are names someone chose ("omv-copy").
      for (const job of Object.values(server.jobs).flat()) {
        if (typeof job?.id === "string" && !/^job-\d+$/.test(job.id)) this.#token(job.id, `job-${++this.#counters.job}`);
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

  /**
   * Backup notes on a backup server are usually the guest name (Proxmox VE's default
   * notes template), but they're free text. Anything else is treated like VM notes.
   */
  backupNotes(snapshot: Snapshot): void {
    const note = (text: unknown) => (typeof text !== "string" || !text.trim() || this.#guestNames.has(text) ? text : "[scrubbed notes]");
    for (const server of snapshot.backupServers ?? []) {
      for (const d of server.datastores) {
        if (d.config && "comment" in d.config) d.config.comment = note(d.config.comment);
        for (const snap of d.snapshots ?? []) if ("comment" in snap) snap.comment = note(snap.comment);
      }
      for (const job of Object.values(server.jobs).flat()) if (job && "comment" in job) job.comment = note(job.comment);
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
    if (["sshkeys", "cipassword"].includes(key)) return value ? "[scrubbed]" : value;
    if (key === "username" || key === "owner") return this.#authId(value);
    if (fixture && key === "ciuser") return "user";
    if (fixture && key === "tags") return "";
    if (fixture && ["name", "hostname", "guestName", "comment"].includes(key) && this.#names.has(value)) return this.#names.get(value)!;
    // Comments are free text (backup job comments, PBS notes) unless they're just a guest's name.
    if (key === "comment" && value.trim() && !this.#guestNames.has(value)) return "[scrubbed notes]";

    let out = value.replace(PEM, "[scrubbed certificate]");
    // Proxmox writes the same fingerprint in either case; one fake keeps them matching.
    out = out.replace(FINGERPRINT, (m) => ALREADY_FAKE.test(m) ? m : this.#fake(this.#maps.fp, m.toLowerCase(), (n) => `${"AA:".repeat(30)}${hex2(n >> 8)}:${hex2(n)}`));
    out = out.replace(MAC_IFACE, (m, hex: string) => {
      const mac = hex.toLowerCase().match(/../g)!.join(":");
      return ALREADY_FAKE.test(mac) ? m : `enx${this.#fake(this.#maps.mac, mac, (n) => `02:00:00:00:${hex2(n >> 8)}:${hex2(n)}`).replaceAll(":", "")}`;
    });
    out = out.replace(AT_NAME, (m) => this.#atName(m));
    out = out.replace(MAC, (m) => ALREADY_FAKE.test(m) ? m : this.#fake(this.#maps.mac, m.toLowerCase(), (n) => `02:00:00:00:${hex2(n >> 8)}:${hex2(n)}`));
    if (fixture) out = out.replace(UUID, (m) => this.#fake(this.#maps.uuid, m.toLowerCase(), (n) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, "0")}`));
    out = out.replace(IPV4, (m) => (isIP(m) === 4 ? this.#fake(this.#maps.ip, m, () => fakeV4(m, this.#maps.ip.size + 1)) : m));
    out = out.replace(IPV6, (m) => (isIP(m) === 6 && m !== "::1" && m !== "::" ? this.#fake(this.#maps.ip, m.toLowerCase(), (n) => fakeV6(m, n)) : m));
    for (const [original, replacement] of [...this.#tokens].sort((a, b) => b[0].length - a[0].length)) {
      out = replaceToken(out, original, replacement);
    }
    return out;
  }

  /**
   * User and token names often name the host ("root@pam!pve-server1"). The token part
   * and any user other than root@pam become fakes; a token keeps its user, because a
   * PBS backup group owned by a user also accepts that user's tokens.
   */
  /** An auth id keeps its realm and token shape; an e-mail address becomes userN@example.invalid. */
  #atName(text: string): string {
    const realm = text.slice(text.indexOf("@") + 1).split("!")[0]!;
    if (/^(pam|pve|pbs)$/i.test(realm) || !realm.includes(".")) return this.#authId(text);
    return ALREADY_FAKE.test(text) ? text : this.#fake(this.#maps.auth, text.toLowerCase(), (n) => `user${n}@example.invalid`);
  }

  #authId(value: string): string {
    if (!value || value.startsWith("[scrubbed")) return value;
    const [user = "", token] = value.split("!");
    // The realm stays (pam, pve, pbs...): it says which product and login the user belongs to.
    const realm = user.includes("@") ? user.slice(user.indexOf("@") + 1) : "pve";
    const fakeUser = user === "root@pam" || /^user\d+@[A-Za-z0-9.-]+$/.test(user) ? user : this.#fake(this.#maps.auth, user, (n) => `user${n}@${realm}`);
    if (token === undefined) return fakeUser;
    const fakeToken = /^token\d+$/.test(token) ? token : this.#fake(this.#maps.auth, value, (n) => `token${n}`);
    return `${fakeUser}!${fakeToken}`;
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
    // PBS task ids escape names the systemd way: "homelab-omv" appears as "homelab\x2domv".
    const escaped = systemdEscape(original);
    if (escaped !== original) {
      this.#tokens.set(escaped.toLowerCase(), systemdEscape(replacement));
      this.#originals.add(escaped);
    }
  }

  /** A distinctive part of an identifier, like a hardware model, replaced on its own too. */
  #word(word: string): void {
    const w = word.toLowerCase();
    if (w.length >= 4 && /[a-z]/.test(w) && !/^example\d+$/.test(w) && !GENERIC_WORDS.has(w) && !this.#keys.has(w) && !this.#tokens.has(w)) {
      this.#token(w, `x${this.#tokens.size + 1}`);
    }
  }
}

function repositoryHosts(snapshot: Snapshot): string[] {
  const hosts = new Set<string>();
  for (const conn of snapshot.connections) {
    for (const node of conn.nodes) {
      for (const file of (node.repositories?.files as Raw[] | undefined) ?? []) {
        for (const repo of (file.repositories as Raw[] | undefined) ?? []) {
          for (const uri of Array.isArray(repo.URIs) ? repo.URIs : []) {
            try {
              const host = new URL(String(uri)).hostname.replace(/^\[|\]$/g, "");
              if (host) hosts.add(host.toLowerCase());
            } catch {
              // Not a URL apt fetches over the network (cdrom:, file:).
            }
          }
        }
      }
    }
  }
  return [...hosts];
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

// A whole token starts after a non-alphanumeric or after a systemd escape (\x3a), as in "store\x3ahomelab".
const TOKEN_START = String.raw`(?<=^|[^A-Za-z0-9]|\\x[0-9A-Fa-f]{2})`;

function replaceToken(text: string, original: string, replacement: string): string {
  const escaped = original.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`${TOKEN_START}${escaped}(?![A-Za-z0-9])`, "gi"), replacement);
}

function systemdEscape(text: string): string {
  return text.replace(/-/g, "\\x2d").replace(/:/g, "\\x3a");
}

function containsToken(haystack: string, needle: string): boolean {
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`${TOKEN_START}${escaped}(?![a-z0-9])`).test(haystack);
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
