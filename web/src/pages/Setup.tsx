import type { SetupDto } from "../../../src/server/dto.ts";
import { useApi } from "../api.ts";
import { Card, CommandBlock, ErrorBox, Loading, PageHeader, Pill } from "../components/ui.tsx";
import { day, relative } from "../format.ts";

const GROUPS: Array<[string, string]> = [
  ["guestAgent", "Guest agent"],
  ["vzdumpTasks", "Backup history"],
  ["lxcInterfaces", "Container IPs"],
  ["certificates", "Certificates"],
  ["backupJobs", "Backup jobs"],
];

export function Setup() {
  const { data, error } = useApi<SetupDto>("/connections");
  if (error) return <ErrorBox message={error} />;
  if (!data) return <Loading />;

  return (
    <>
      <PageHeader
        title="Setup"
        subtitle={`Proxmox connections and what each read-only token can see.${data.lastScanAt ? ` Checked by the scan ${relative(data.lastScanAt)}.` : ""}`}
      />
      <div className="store-grid">
        {data.connections.map((c) => (
          <Card
            key={c.id}
            title={c.name}
            actions={c.status === "ok" ? <Pill tone="ok">connected</Pill> : c.status === "failed" ? <Pill tone="bad">failed</Pill> : <Pill>not scanned yet</Pill>}
          >
            {c.failure ? <ErrorBox message={c.failure} /> : null}
            <dl className="facts">
              <dt>Address</dt>
              <dd className="mono">
                {c.host}:{c.port}
              </dd>
              <dt>Proxmox</dt>
              <dd>
                {c.pveVersion ?? "–"}
                {c.clusterName ? ` · cluster ${c.clusterName}` : c.nodes.length ? ` · standalone node ${c.nodes.join(", ")}` : ""}
              </dd>
              <dt>Token</dt>
              <dd className="mono small">
                {c.tokenId} {c.privsep === 1 ? <Pill tone="ok">privilege separation on</Pill> : c.privsep === 0 ? <Pill tone="warn">privsep off</Pill> : null}
              </dd>
              <dt>Read-only check</dt>
              <dd>
                {c.privileges.length ? (
                  <>
                    <Pill tone="ok">passed</Pill>{" "}
                    <span className="small muted">{c.privileges.join(", ")}</span>
                  </>
                ) : (
                  "–"
                )}
              </dd>
              <dt>TLS</dt>
              <dd className="small">
                {c.tls.mode === "ca" ? (
                  <>
                    Trusts its own cluster CA ({c.tls.caFile}){c.tls.caExpires ? `, valid until ${day(c.tls.caExpires)}` : ""}
                    {c.tls.caFingerprint ? <div className="mono break muted">{c.tls.caFingerprint}</div> : null}
                  </>
                ) : c.tls.mode === "fingerprint" ? (
                  "Pinned certificate fingerprint"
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
          </Card>
        ))}
      </div>

      <Card title="Adding a Proxmox server">
        <p>
          Connections are configured in <code>.env</code> for now; adding them here comes with the Docker release. On the new server or cluster, create a
          read-only token:
        </p>
        <CommandBlock
          where="On the Proxmox node, as root"
          lines={[
            "pveum user add hera-audit@pve",
            "pveum acl modify / --users hera-audit@pve --roles PVEAuditor",
            "pveum user token add hera-audit@pve scan --privsep 1",
            "pveum acl modify / --tokens 'hera-audit@pve!scan' --roles PVEAuditor",
          ]}
        />
        <p className="muted small">
          Then add a <code>PVE{data.connections.length + 1}_*</code> block to <code>.env</code> with its address, token and CA file, and restart HERA-PVE. Data is
          stored in <code className="break">{data.dataDir}</code>.
        </p>
      </Card>
    </>
  );
}
