import net from "node:net";
import { describe, expect, test } from "vitest";
import { checkUrl, isLanHost } from "../src/notify/url.ts";
import { createAgent } from "../src/proxmox/tls.ts";
import { probeCertificate } from "../src/server/connect.ts";

describe("cluster CA trust", () => {
  test("a CA trust with no certificate is refused, not quietly turned into the system's trust store", () => {
    // tls.connect({ ca: "" }) falls back to the system store, which a stored CA must never mean.
    for (const ca of ["", "not a certificate"]) expect(() => createAgent("pve.lan", { mode: "ca", ca }, 2)).toThrow(/PEM/);
  });
});

describe("certificate probe", () => {
  test("ends at its deadline even when the server trickles its handshake", async () => {
    const server = net.createServer((socket) => {
      // A TLS record header promising 16 KB of handshake, then one byte every 50 ms:
      // each byte resets an idle timeout, so only a wall-clock deadline ends this.
      socket.write(Buffer.from([0x16, 0x03, 0x03, 0x40, 0x00]));
      const drip = setInterval(() => socket.write(Buffer.from([0x00])), 50);
      const stop = () => clearInterval(drip);
      socket.on("close", stop);
      socket.on("error", stop);
    });
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const { port } = server.address() as net.AddressInfo;
    try {
      const started = Date.now();
      await expect(probeCertificate("127.0.0.1", port, 400)).rejects.toThrow(/no certificate after 0\.4s/);
      expect(Date.now() - started).toBeLessThan(2000);
    } finally {
      server.close();
    }
  });
});

describe("notification addresses", () => {
  test("link-local and unspecified addresses are refused, whatever the scheme", () => {
    for (const url of ["http://169.254.169.254/latest/meta-data", "https://169.254.169.254/", "http://0.0.0.0:8080/hook", "https://[fe80::1]/hook", "http://[::]/hook"]) {
      expect("error" in checkUrl(url), url).toBe(true);
    }
    expect(isLanHost("169.254.10.1")).toBe(false);
    expect(isLanHost("fe80::1")).toBe(false);
  });

  test("ordinary targets still work", () => {
    for (const url of ["http://192.168.1.10:5678/webhook/x", "http://n8n.lan/webhook/x", "https://ntfy.sh/topic", "http://[fd00::5]/hook"]) {
      expect("error" in checkUrl(url), url).toBe(false);
    }
  });
});
