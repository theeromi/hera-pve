import { isIP } from "node:net";
import tls from "node:tls";
import type { ConnectionConfig, ServerKind, TlsTrust } from "../config.ts";
import { checkPbsPrivileges, pbsTokenProblem, pbsTokenWarnings } from "../collect/preflight-pbs.ts";
import { checkPrivileges, parseVersion, readOnlyFixHelp, versionWarnings } from "../collect/preflight.ts";
import { createClient, ProxmoxError, type ProxmoxClient } from "../proxmox/client.ts";
import type { Raw } from "../snapshot.ts";

// Adding a server from the UI, without ever sending the token to a server
// that hasn't been verified:
//   1. probe: read the certificate. Nothing is sent.
//   2. the user compares its fingerprint with the one in the Proxmox UI.
//   3. test: connect pinned to that fingerprint, check the token is read-only,
//      and read the cluster CA over the pinned connection.
//   4. switch to trusting that CA, which survives Proxmox's automatic renewals.
// A Proxmox Backup Server has no cluster CA: its self-signed certificate is valid
// for 1,000 years, so the fingerprint pin stays (Proxmox VE pins it the same way).

export interface CertificateSummary {
  subject: string;
  issuer: string;
  fingerprint256: string;
  validTo: string;
  san: string[];
}

export interface ProbeResult {
  /** Which product the certificate says this is; "unknown" for ACME and custom certificates. */
  kind: ServerKind | "unknown";
  /** The certificate is valid in the system trust store (ACME or public CA): no pin needed. */
  trustedBySystem: boolean;
  /** Issued by a Proxmox cluster CA, the default for a fresh install. */
  proxmoxDefault: boolean;
  certificate: CertificateSummary;
}

/** Which Proxmox product a certificate belongs to, from the organisation names Proxmox puts in its own certificates. */
export function serverKind(subjectO: string, issuerO: string): "pve" | "pbs" | "unknown" {
  if ([subjectO, issuerO].includes("Proxmox Backup Server")) return "pbs";
  if (subjectO === "Proxmox Virtual Environment" || issuerO === "PVE Cluster Manager CA") return "pve";
  return "unknown"; // an ACME or custom certificate says nothing about the product
}

export async function probeCertificate(host: string, port: number, timeoutMs = 8000): Promise<ProbeResult> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername: isIP(host) ? undefined : host, rejectUnauthorized: false });
    // The idle timeout below resets on every byte, so a server trickling its handshake would
    // never trip it. This one ends the probe after timeoutMs whatever the server does.
    const deadline = setTimeout(() => fail(new Error(`no certificate after ${timeoutMs / 1000}s`)), timeoutMs);
    socket.once("close", () => clearTimeout(deadline));
    const fail = (err: NodeJS.ErrnoException) => {
      clearTimeout(deadline);
      socket.destroy();
      const hint =
        err.code === "ECONNREFUSED"
          ? " Nothing is listening on that port. Proxmox VE uses port 8006 and Proxmox Backup Server 8007."
          : "";
      reject(new Error(`Couldn't reach ${host}:${port}: ${err.message}.${hint}`));
    };
    socket.setTimeout(timeoutMs, () => fail(new Error(`no answer after ${timeoutMs / 1000}s`)));
    socket.once("error", fail);
    socket.once("secureConnect", () => {
      // Everything here reads a certificate the server chose, so a malformed one must
      // reject the probe, not throw inside the event handler and take the process down.
      try {
        const cert = socket.getPeerCertificate();
        const trustedBySystem = socket.authorized;
        // Nothing was written: the connection only ever read the certificate.
        socket.destroy();
        const validTo = Date.parse(cert.valid_to);
        resolve({
          kind: serverKind(String(cert.subject?.O ?? ""), String(cert.issuer?.O ?? "")),
          trustedBySystem,
          proxmoxDefault: /PVE Cluster Manager CA/.test(String(cert.issuer?.O ?? "")),
          certificate: {
            subject: String(cert.subject?.CN ?? ""),
            issuer: [cert.issuer?.CN, cert.issuer?.O].filter(Boolean).join(", "),
            fingerprint256: cert.fingerprint256 ?? "",
            validTo: Number.isNaN(validTo) ? "" : new Date(validTo).toISOString(),
            san: (cert.subjectaltname ?? "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 50),
          },
        });
      } catch (err) {
        fail(err instanceof Error ? err : new Error(String(err)));
      }
    });
  });
}

export interface TestInput {
  kind: ServerKind;
  host: string;
  port: number;
  tokenId: string;
  tokenSecret: string;
  /** The fingerprint the user confirmed; required unless the certificate is publicly trusted. */
  fingerprint?: string;
}

export type TestResult =
  | { ok: false; error: string }
  | {
      ok: true;
      kind: ServerKind;
      tls: TlsTrust;
      tlsSummary: string;
      version: string;
      clusterName: string | null;
      nodes: string[];
      /** Backup Server datastores the token can see. */
      datastores: string[];
      privileges: string[];
      privsep: number | null;
      warnings: string[];
      suggestedName: string;
    };

export async function testConnection(input: TestInput): Promise<TestResult> {
  let probe: ProbeResult;
  try {
    probe = await probeCertificate(input.host, input.port);
  } catch (err) {
    return { ok: false, error: message(err) };
  }

  let trust: TlsTrust;
  if (probe.trustedBySystem) {
    trust = { mode: "system" };
  } else {
    if (!input.fingerprint) return { ok: false, error: "Confirm the certificate fingerprint first." };
    if (!/^[0-9a-f]{64}$/.test(normalize(input.fingerprint)) || normalize(input.fingerprint) !== normalize(probe.certificate.fingerprint256)) {
      return { ok: false, error: "The server's certificate changed since you confirmed it. Check the fingerprint again." };
    }
    trust = { mode: "fingerprint", fingerprint: normalize(input.fingerprint) };
  }

  if (probe.kind !== "unknown" && probe.kind !== input.kind) {
    return { ok: false, error: probe.kind === "pbs" ? "This is a Proxmox Backup Server. Choose Backup Server above." : "This is a Proxmox VE server. Choose Proxmox VE above." };
  }
  const config = (t: TlsTrust): ConnectionConfig => ({
    id: "test",
    ...(input.kind === "pbs" ? { kind: "pbs" as const } : {}),
    host: input.host,
    port: input.port,
    tokenId: input.tokenId,
    tokenSecret: input.tokenSecret,
    tls: t,
  });
  if (input.kind === "pbs") return testBackupServer(createClient(config(trust), { timeoutMs: 10_000 }), trust, probe, input);

  const client = createClient(config(trust), { timeoutMs: 10_000 });
  try {
    let version: { version: string };
    try {
      version = await client.get<{ version: string }>("/version");
    } catch (err) {
      if (err instanceof ProxmoxError && err.status === 401) {
        return { ok: false, error: "Proxmox rejected the token. Check the token ID and secret; the secret is shown only once, when the token is created." };
      }
      return { ok: false, error: `Couldn't talk to the Proxmox API: ${message(err)}` };
    }
    const major = parseVersion(version.version)?.major ?? 0;
    const permissions = await client.get<Record<string, Record<string, number>>>("/access/permissions");
    const { privileges, extra } = checkPrivileges(permissions, major);
    if (extra.length) {
      return { ok: false, error: `This token isn't read-only. It holds: ${extra.join(", ")}.\n\n${readOnlyFixHelp(input.tokenId)}` };
    }

    const privsep = await tokenPrivsep(client, input.tokenId);
    const status = (await client.get<Raw[]>("/cluster/status").catch(() => [])) ?? [];
    const clusterName = (status.find((e) => e.type === "cluster")?.name as string | undefined) ?? null;
    const nodes = status.filter((e) => e.type === "node").map((e) => String(e.name));

    let tlsSummary = "Its certificate is publicly trusted (ACME or a public CA).";
    if (trust.mode === "fingerprint") {
      const upgraded = await trustClusterCa(client, nodes[0], probe, config);
      if (upgraded) {
        trust = upgraded;
        tlsSummary = `Trusts its cluster CA, which survives Proxmox's automatic certificate renewals${upgraded.mode === "ca" && upgraded.servername ? ` (checked as "${upgraded.servername}")` : ""}.`;
      } else {
        tlsSummary = "Pinned to the certificate fingerprint. When Proxmox renews the certificate (about every 2 years), confirm the new one here.";
      }
    }

    const warnings = [...versionWarnings(version.version)];
    if (privsep === 0) warnings.push("The token has privilege separation off. Recreate it with --privsep 1 so it can't inherit permissions later given to its user.");
    return {
      ok: true,
      kind: "pve",
      tls: trust,
      tlsSummary,
      version: version.version,
      clusterName,
      nodes,
      datastores: [],
      privileges,
      privsep,
      warnings,
      suggestedName: clusterName ?? (nodes.length === 1 ? nodes[0]! : input.host),
    };
  } catch (err) {
    return { ok: false, error: `The connection worked, but a check failed: ${message(err)}` };
  } finally {
    client.close();
  }
}

async function testBackupServer(client: ProxmoxClient, trust: TlsTrust, probe: ProbeResult, input: TestInput): Promise<TestResult> {
  try {
    let version: { version: string; release?: string };
    try {
      version = await client.get("/version");
    } catch (err) {
      if (err instanceof ProxmoxError && err.status === 401) {
        return { ok: false, error: "The Proxmox Backup Server rejected the token. Check the token ID and secret; the secret is shown only once, when the token is created." };
      }
      return { ok: false, error: `Couldn't talk to the Proxmox Backup Server API: ${message(err)}` };
    }
    const permissions = await client.get<Record<string, Record<string, unknown>>>("/access/permissions");
    const { privileges, extra } = checkPbsPrivileges(permissions);
    const problem = pbsTokenProblem(input.tokenId, privileges, extra);
    if (problem) return { ok: false, error: problem };
    const datastores = (await client.get<Raw[]>("/admin/datastore").catch(() => [])).map((d) => String(d.store)).sort();
    const warnings = [
      ...pbsTokenWarnings(input.tokenId, privileges),
      ...(datastores.length === 0 ? ["The token can't see any datastores. Give the user and the token the DatastoreAudit role on /."] : []),
    ];
    return {
      ok: true,
      kind: "pbs",
      tls: trust,
      tlsSummary:
        trust.mode === "fingerprint"
          ? "Pinned to its certificate fingerprint. Proxmox Backup Server's own certificate is valid for 1,000 years, so this only changes if you replace the certificate."
          : "Its certificate is publicly trusted (ACME or a public CA).",
      version: version.release ? `${version.version}.${version.release}` : version.version,
      clusterName: null,
      nodes: [],
      datastores,
      privileges,
      privsep: null,
      warnings,
      suggestedName: probe.certificate.subject.split(".")[0] || input.host,
    };
  } catch (err) {
    return { ok: false, error: `The connection worked, but a check failed: ${message(err)}` };
  } finally {
    client.close();
  }
}

/** Reads pve-root-ca.pem over the pinned connection and checks the server validates against it. */
async function trustClusterCa(
  pinned: ProxmoxClient,
  node: string | undefined,
  probe: ProbeResult,
  config: (t: TlsTrust) => ConnectionConfig,
): Promise<TlsTrust | undefined> {
  if (!node) return undefined;
  const certs = await pinned.get<Raw[]>(`/nodes/${encodeURIComponent(node)}/certificates/info`).catch(() => []);
  const ca = certs.find((c) => c.filename === "pve-root-ca.pem")?.pem;
  // Anything but a certificate keeps the fingerprint pin (an empty CA would mean the system's trust store).
  if (typeof ca !== "string" || !ca.includes("-----BEGIN CERTIFICATE-----")) return undefined;

  // Connecting by an address the certificate doesn't list needs a name it does list.
  // At most 5: each is a 10 s attempt, and a crafted certificate could list hundreds.
  const names = probe.certificate.san.filter((s) => s.startsWith("DNS:")).map((s) => s.slice(4)).filter((n) => n !== "localhost").slice(0, 5);
  for (const servername of [undefined, ...names]) {
    const candidate: TlsTrust = { mode: "ca", ca, servername };
    const client = createClient(config(candidate), { timeoutMs: 10_000 });
    try {
      await client.get("/version");
      return candidate;
    } catch {
      // try the next name
    } finally {
      client.close();
    }
  }
  return undefined;
}

async function tokenPrivsep(client: ProxmoxClient, tokenId: string): Promise<number | null> {
  const [user, token] = tokenId.split("!");
  const users = await client.get<Raw[]>("/access/users?full=1").catch(() => []);
  const entry = (users.find((u) => u.userid === user)?.tokens as Raw[] | undefined)?.find((t) => t.tokenid === token);
  return typeof entry?.privsep === "number" ? entry.privsep : null;
}

function normalize(fingerprint: string): string {
  return fingerprint.replace(/[:\s]/g, "").toLowerCase();
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
