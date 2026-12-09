import https from "node:https";
import { isIP } from "node:net";
import type { Duplex } from "node:stream";
import tls from "node:tls";
import type { TlsTrust } from "../config.ts";

const CONNECT_TIMEOUT_MS = 10_000;

/**
 * An https.Agent that hands a socket to the HTTP client only after the TLS
 * handshake has passed verification. Until then the client holds the request,
 * so no request bytes (including the Authorization header) can reach a server
 * that fails the check.
 */
class VerifiedAgent extends https.Agent {
  readonly #connectOptions: tls.ConnectionOptions;
  readonly #verify: (socket: tls.TLSSocket) => Error | undefined;

  constructor(
    connectOptions: tls.ConnectionOptions,
    verify: (socket: tls.TLSSocket) => Error | undefined,
    maxSockets: number,
  ) {
    super({ keepAlive: true, maxSockets });
    this.#connectOptions = connectOptions;
    this.#verify = verify;
  }

  override createConnection(
    options: https.RequestOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): undefined {
    const socket = tls.connect({
      ...this.#connectOptions,
      host: options.host ?? undefined,
      port: Number(options.port),
    });
    let settled = false;
    const settle = (err: Error | null) => {
      if (settled) return;
      settled = true;
      socket.setTimeout(0);
      socket.off("error", settle);
      if (err) socket.destroy();
      callback?.(err, socket);
    };
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => settle(new Error(`TLS connect timed out after ${CONNECT_TIMEOUT_MS / 1000}s`)));
    socket.once("error", settle);
    socket.once("secureConnect", () => settle(this.#verify(socket) ?? null));
    return undefined;
  }
}

export function createAgent(host: string, trust: TlsTrust, maxSockets: number): https.Agent {
  // SNI must be a hostname, never an IP address.
  const sni = (name: string | undefined) => (name && isIP(name) === 0 ? name : undefined);
  const identity = (servername: string | undefined) =>
    servername ? { checkServerIdentity: (_host: string, cert: tls.PeerCertificate) => tls.checkServerIdentity(servername, cert) } : {};

  switch (trust.mode) {
    case "system":
      return new VerifiedAgent(
        { servername: sni(trust.servername ?? host), ...identity(trust.servername) },
        () => undefined,
        maxSockets,
      );
    case "ca":
      // An empty `ca` would quietly mean the system's trust store, so it fails closed instead.
      if (!trust.ca.includes("-----BEGIN CERTIFICATE-----")) throw new Error("The pinned CA certificate isn't a PEM certificate.");
      // `ca` replaces the default trust store: only this connection's CA is trusted.
      return new VerifiedAgent(
        { ca: trust.ca, servername: sni(trust.servername ?? host), ...identity(trust.servername) },
        () => undefined,
        maxSockets,
      );
    case "fingerprint":
      // An empty or malformed pin must never match a server that presents no certificate.
      if (!/^[0-9a-f]{64}$/.test(trust.fingerprint)) throw new Error("The pinned certificate fingerprint isn't a SHA-256 fingerprint.");
      // The chain is self-signed, so Node's chain check is replaced by the pin below.
      return new VerifiedAgent(
        { rejectUnauthorized: false, servername: sni(host) },
        (socket) => {
          const presented = fingerprintOf(socket.getPeerCertificate());
          return presented === trust.fingerprint
            ? undefined
            : new Error(`certificate fingerprint mismatch: server presented ${formatFingerprint(presented)}`);
        },
        maxSockets,
      );
  }
}

export function fingerprintOf(cert: tls.PeerCertificate): string {
  return (cert.fingerprint256 ?? "").replaceAll(":", "").toLowerCase();
}

function formatFingerprint(hex: string): string {
  return hex.toUpperCase().match(/.{2}/g)?.join(":") ?? "(none)";
}
