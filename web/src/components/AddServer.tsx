import { useState, type FormEvent } from "react";
import { api } from "../api.ts";
import { CommandBlock, ErrorBox, Pill } from "./ui.tsx";

interface Probe {
  trustedBySystem: boolean;
  proxmoxDefault: boolean;
  certificate: { subject: string; issuer: string; fingerprint256: string; validTo: string; san: string[] };
}

interface Tested {
  ok: true;
  tlsSummary: string;
  pveVersion: string;
  clusterName: string | null;
  nodes: string[];
  privileges: string[];
  privsep: number | null;
  warnings: string[];
  suggestedName: string;
}

const TOKEN_COMMANDS = [
  "pveum user add hera-audit@pve",
  "pveum acl modify / --users hera-audit@pve --roles PVEAuditor",
  "pveum user token add hera-audit@pve scan --privsep 1",
  "pveum acl modify / --tokens 'hera-audit@pve!scan' --roles PVEAuditor",
];

/** Add a Proxmox server: create a token, check the certificate, test, save. The token is only sent after step 2. */
export function AddServer({ onSaved, first }: { onSaved: (name: string, scanning: boolean) => void; first: boolean }) {
  const [address, setAddress] = useState("");
  const [tokenId, setTokenId] = useState("hera-audit@pve!scan");
  const [tokenSecret, setTokenSecret] = useState("");
  const [probe, setProbe] = useState<Probe>();
  const [confirmed, setConfirmed] = useState(false);
  const [tested, setTested] = useState<Tested>();
  const [name, setName] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();

  const run = async <T,>(label: string, work: () => Promise<T>): Promise<T | undefined> => {
    setBusy(label);
    setError(undefined);
    try {
      return await work();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return undefined;
    } finally {
      setBusy(undefined);
    }
  };

  const reset = () => {
    setProbe(undefined);
    setConfirmed(false);
    setTested(undefined);
  };

  const checkCertificate = async (e: FormEvent) => {
    e.preventDefault();
    reset();
    const result = await run("Reading the certificate…", () => api<Probe>("/connections/probe", { method: "POST", body: { address } }));
    if (result) {
      setProbe(result);
      setConfirmed(result.trustedBySystem);
    }
  };

  const body = () => ({ address, tokenId, tokenSecret, fingerprint: probe?.trustedBySystem ? undefined : probe?.certificate.fingerprint256 });

  const test = async () => {
    const result = await run("Testing the token…", () => api<Tested>("/connections/test", { method: "POST", body: body() }));
    if (result) {
      setTested(result);
      setName(result.suggestedName);
    }
  };

  const save = async () => {
    const result = await run("Saving…", () => api<{ name: string; scanning: boolean }>("/connections", { method: "POST", body: { ...body(), name } }));
    if (result) {
      setAddress("");
      setTokenSecret("");
      reset();
      onSaved(result.name, result.scanning);
    }
  };

  return (
    <div className="wizard">
      <h3>1. Create a read-only token on the Proxmox server</h3>
      <p className="muted small">
        Once per standalone server or cluster. It can read everything HERA-PVE needs and change nothing. Copy the <code>value</code> it prints at the end; Proxmox
        shows it only once.
      </p>
      <CommandBlock where="In the Proxmox node's shell, as root" lines={TOKEN_COMMANDS} />

      <h3>2. Where is it?</h3>
      <form className="form" onSubmit={checkCertificate}>
        <label>
          Address
          <input value={address} onChange={(e) => (setAddress(e.target.value), reset())} placeholder="e.g. 10.0.0.5 or pve.lan (port 8006 unless you add one)" required />
        </label>
        <label>
          Token ID
          <input value={tokenId} onChange={(e) => (setTokenId(e.target.value), setTested(undefined))} required />
        </label>
        <label>
          Token secret
          <input
            type="password"
            autoComplete="off"
            value={tokenSecret}
            onChange={(e) => (setTokenSecret(e.target.value), setTested(undefined))}
            placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
            required
          />
          <small className="muted">Stored encrypted. It's never shown again or sent anywhere except this server.</small>
        </label>
        {!probe ? (
          <div className="row">
            <button type="submit" className="btn btn-primary" disabled={Boolean(busy)}>
              Check its certificate
            </button>
          </div>
        ) : null}
      </form>

      {probe ? (
        <>
          <h3>3. Is this really your server?</h3>
          {probe.trustedBySystem ? (
            <p>
              <Pill tone="ok">trusted</Pill> Its certificate is publicly trusted ({probe.certificate.issuer}), so there's nothing to compare.
            </p>
          ) : (
            <>
              <p className="small">
                HERA-PVE hasn't sent your token yet. Compare this fingerprint with the one in the Proxmox web UI: select the node, then <strong>System → Certificates</strong>,
                and look at <code>pveproxy-ssl.pem</code> if it's listed, otherwise <code>pve-ssl.pem</code>.
              </p>
              <div className="fingerprint mono">{probe.certificate.fingerprint256}</div>
              <p className="muted small">
                Issued to {probe.certificate.subject || "?"} by {probe.certificate.issuer}, valid until {new Date(probe.certificate.validTo).toLocaleDateString()}.
                {probe.proxmoxDefault ? " This is Proxmox's own certificate, as on a fresh install." : ""}
              </p>
              <label className="check">
                <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} /> The fingerprints match
              </label>
            </>
          )}
          <div className="row">
            <button type="button" className="btn btn-primary" onClick={test} disabled={!confirmed || Boolean(busy)}>
              Test the token
            </button>
            <button type="button" className="btn" onClick={reset}>
              Start over
            </button>
          </div>
        </>
      ) : null}

      {tested ? (
        <>
          <h3>4. Looks good</h3>
          <ul className="plain small">
            <li>
              <Pill tone="ok">read-only</Pill> The token holds only {tested.privileges.length} audit privileges.
            </li>
            <li>
              Proxmox {tested.pveVersion}, {tested.clusterName ? `cluster ${tested.clusterName} (${tested.nodes.join(", ")})` : `standalone node ${tested.nodes.join(", ")}`}.
            </li>
            <li>{tested.tlsSummary}</li>
            {tested.privsep === 1 ? <li>Privilege separation is on.</li> : null}
          </ul>
          {tested.warnings.map((w) => (
            <div key={w} className="warn-box small">
              {w}
            </div>
          ))}
          <div className="form">
            <label>
              Name it
              <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
            </label>
            <div className="row">
              <button type="button" className="btn btn-primary" onClick={save} disabled={Boolean(busy) || !name.trim()}>
                {first ? "Save and continue" : "Save server"}
              </button>
            </div>
          </div>
        </>
      ) : null}

      {busy ? <p className="muted">{busy}</p> : null}
      {error ? <ErrorBox message={error} /> : null}
    </div>
  );
}
