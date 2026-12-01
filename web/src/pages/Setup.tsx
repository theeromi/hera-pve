import { useState } from "react";
import type { SetupDto } from "../../../src/server/dto.ts";
import { api, useApi } from "../api.ts";
import { AddServer } from "../components/AddServer.tsx";
import { Card, ErrorBox, Loading, PageHeader, Pill } from "../components/ui.tsx";
import { day, relative } from "../format.ts";
import { Link } from "../router.tsx";

const GROUPS: Array<[string, string]> = [
  ["guestAgent", "Guest agent"],
  ["vzdumpTasks", "Backup history"],
  ["lxcInterfaces", "Container IPs"],
  ["certificates", "Certificates"],
  ["backupJobs", "Backup jobs"],
];

export function Setup() {
  const { data, error, reload } = useApi<SetupDto>("/connections");
  const [adding, setAdding] = useState(false);
  const [saved, setSaved] = useState<{ name: string; scanning: boolean }>();
  const [scanState, setScanState] = useState<string>();

  if (error) return <ErrorBox message={error} report />;
  if (!data) return <Loading />;
  const none = data.connections.length === 0;

  const scanNow = async () => {
    try {
      await api("/scans", { method: "POST" });
      setScanState("Scanning… results appear on the Overview in a few seconds.");
    } catch (err) {
      setScanState(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <>
      <PageHeader
        title="Setup"
        subtitle={
          none
            ? "Add the Proxmox servers HERA-PVE should watch. Each one needs a read-only API token."
            : `Proxmox servers and what each read-only token can see.${data.lastScanAt ? ` Checked by the scan ${relative(data.lastScanAt)}.` : ""}`
        }
        actions={
          !none && !adding ? (
            <button type="button" className="btn btn-primary" onClick={() => (setAdding(true), setSaved(undefined))}>
              Add a server
            </button>
          ) : null
        }
      />

      {saved ? (
        <div className="notice">
          {saved.scanning ? (
            <span>
              Added <strong>{saved.name}</strong> and started a scan. Results appear on the <Link to="/">Overview</Link> in a few seconds.
            </span>
          ) : (
            <>
              <span>
                Added <strong>{saved.name}</strong>. A scan is already running; scan again once it finishes to include this server.
              </span>
              <button type="button" className="btn btn-primary btn-small" onClick={scanNow}>
                Scan now
              </button>
            </>
          )}
          {scanState ? <span className="muted small">{scanState}</span> : null}
        </div>
      ) : null}

      {data.envProblems.length ? (
        <div className="warn-box">
          <strong>Problems in .env</strong> (those servers are skipped):
          <ul>
            {data.envProblems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {none || adding ? (
        <Card title={none ? "Add your first Proxmox server" : "Add a Proxmox server"} actions={!none ? <button type="button" className="btn btn-small" onClick={() => setAdding(false)}>Cancel</button> : null}>
          <AddServer
            first={none}
            onSaved={(name, scanning) => {
              setSaved({ name, scanning });
              setAdding(false);
              setScanState(undefined);
              reload();
            }}
          />
        </Card>
      ) : null}

      <div className="store-grid">
        {data.connections.map((c) => (
          <ServerCard key={c.id} c={c} onChange={reload} />
        ))}
      </div>

      <p className="muted small">
        Data is stored in <code className="break">{data.dataDir}</code>. Servers can also be listed as <code>PVEn_*</code> blocks in <code>.env</code> (see{" "}
        <code>.env.example</code>).
      </p>
    </>
  );
}

function ServerCard({ c, onChange }: { c: SetupDto["connections"][number]; onChange: () => void }) {
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(c.name);
  const [error, setError] = useState<string>();

  const rename = async () => {
    try {
      await api(`/connections/${encodeURIComponent(c.id)}`, { method: "PUT", body: { name } });
      setRenaming(false);
      onChange();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };
  const remove = async () => {
    if (!window.confirm(`Remove ${c.name} from HERA-PVE? Its scan history stays until it ages out. The token on the Proxmox side isn't touched.`)) return;
    try {
      await api(`/connections/${encodeURIComponent(c.id)}`, { method: "DELETE" });
      onChange();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Card
      title={
        renaming ? (
          <span className="row">
            <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />
            <button type="button" className="btn btn-small btn-primary" onClick={rename}>
              Save
            </button>
          </span>
        ) : (
          c.name
        )
      }
      actions={
        <span className="row">
          {c.source === "env" ? <Pill>from .env</Pill> : null}
          {c.problem ? <Pill tone="bad">needs attention</Pill> : c.status === "ok" ? <Pill tone="ok">connected</Pill> : c.status === "failed" ? <Pill tone="bad">failed</Pill> : <Pill>not scanned yet</Pill>}
        </span>
      }
    >
      {c.problem ? <ErrorBox message={c.problem} report /> : null}
      {c.failure ? <ErrorBox message={c.failure} report /> : null}
      {error ? <ErrorBox message={error} /> : null}
      <dl className="facts">
        <dt>Address</dt>
        <dd className="mono">
          {c.host}:{c.port}
        </dd>
        {c.kind === "pbs" ? (
          <>
            <dt>Backup Server</dt>
            <dd>
              {c.version ?? "–"}
              {c.datastores.length ? ` · ${c.datastores.length === 1 ? "datastore" : "datastores"} ${c.datastores.join(", ")}` : ""}
            </dd>
          </>
        ) : (
          <>
            <dt>Proxmox</dt>
            <dd>
              {c.version ?? "–"}
              {c.clusterName ? ` · cluster ${c.clusterName}` : c.nodes.length ? ` · standalone node ${c.nodes.join(", ")}` : ""}
            </dd>
          </>
        )}
        <dt>Token</dt>
        <dd className="mono small">
          {c.tokenId} {c.privsep === 1 ? <Pill tone="ok">privilege separation on</Pill> : c.privsep === 0 ? <Pill tone="warn">privsep off</Pill> : null}
        </dd>
        <dt>Read-only check</dt>
        <dd>
          {c.privileges.length ? (
            <>
              <Pill tone="ok">passed</Pill> <span className="small muted">{c.privileges.join(", ")}</span>
            </>
          ) : (
            "–"
          )}
        </dd>
        <dt>TLS</dt>
        <dd className="small">
          {c.tls.mode === "ca" ? (
            <>
              Trusts its own cluster CA{c.tls.caFile ? ` (${c.tls.caFile})` : ""}
              {c.tls.caExpires ? `, valid until ${day(c.tls.caExpires)}` : ""}
              {c.tls.servername ? `, checked as "${c.tls.servername}"` : ""}
              {c.tls.caFingerprint ? <div className="mono break muted">{c.tls.caFingerprint}</div> : null}
            </>
          ) : c.tls.mode === "fingerprint" ? (
            <>
              Pinned certificate fingerprint
              {c.tls.fingerprint ? <div className="mono break muted">{c.tls.fingerprint}</div> : null}
            </>
          ) : (
            "System trust store (ACME or public certificate)"
          )}
        </dd>
      </dl>
      {c.access ? (
        <table className="table">
          <thead>
            <tr>
              <th>What the token can read</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            {GROUPS.map(([key, label]) => {
              const entry = c.access?.[key as keyof typeof c.access];
              return (
                <tr key={key}>
                  <td>{label}</td>
                  <td>
                    <Pill tone={entry?.status === "ok" ? "ok" : entry?.status === "forbidden" || entry?.status === "error" ? "bad" : entry?.status === "partial" ? "warn" : "neutral"}>
                      {entry?.status ?? "–"}
                    </Pill>{" "}
                    <span className="muted small">{entry?.reason}</span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}
      {c.warnings.map((w) => (
        <div key={w} className="warn-box small">
          {w}
        </div>
      ))}
      {c.errors.length ? (
        <details>
          <summary>{c.errors.length} API errors in the last scan</summary>
          <ul className="small mono">
            {c.errors.map((e) => (
              <li key={e.path}>
                {e.status} {e.path}: {e.message}
              </li>
            ))}
          </ul>
        </details>
      ) : null}
      {c.source === "db" ? (
        <div className="row card-foot">
          <button type="button" className="btn btn-small" onClick={() => setRenaming(!renaming)}>
            Rename
          </button>
          <button type="button" className="btn btn-small" onClick={remove}>
            Remove
          </button>
        </div>
      ) : null}
    </Card>
  );
}
