import { useEffect, useState } from "react";
import type { NodeUpdates, OverviewDto } from "../../../src/server/dto.ts";
import { api, useApi } from "../api.ts";
import { FindingCard } from "../components/FindingCard.tsx";
import { Card, Empty, ErrorBox, Loading, PageHeader, Pill, SeverityChip, UsageBar } from "../components/ui.tsx";
import { bytes, plural, relative, SEVERITIES, storeTitle } from "../format.ts";
import { Link } from "../router.tsx";

export function Overview() {
  const [scanError, setScanError] = useState<string>();
  // Set from the click until the server's answer arrives, so a second click can't start a second scan.
  const [starting, setStarting] = useState(false);
  // Poll while the server says a scan is running, however it started: this button, Setup, or the schedule.
  const [watching, setWatching] = useState(false);
  const { data, error, reload } = useApi<OverviewDto>("/overview", watching ? 3000 : undefined);
  useEffect(() => {
    if (!data) return;
    setWatching(data.scanning);
    setStarting(false);
  }, [data]);

  if (error) return <ErrorBox message={error} report />;
  if (!data) return <Loading />;

  const scanNow = async () => {
    setScanError(undefined);
    setStarting(true);
    try {
      await api("/scans", { method: "POST" });
      // The server marks the scan as running before it answers, so this reload sees it and starts the polling.
      reload();
    } catch (err) {
      setStarting(false);
      setScanError(err instanceof Error ? err.message : String(err));
    }
  };
  const busy = starting || data.scanning;

  const guests = data.counts.vms + data.counts.containers;
  if (!data.scan && data.counts.servers === 0) {
    return (
      <>
        <PageHeader title="Welcome to HERA-PVE" subtitle="It watches your Proxmox servers with a read-only token and tells you what to fix." />
        <Card title="Add your first Proxmox server">
          <p>It takes a couple of minutes: create a read-only token on the server, paste it in, confirm the certificate, and you're done. The first scan runs right after.</p>
          <Link to="/setup" className="btn btn-primary">
            Add a server
          </Link>
        </Card>
      </>
    );
  }
  return (
    <>
      <PageHeader
        title="Overview"
        subtitle={
          data.scan
            ? `Last scan ${relative(data.scan.startedAt)}${data.nextScanAt ? ` · next ${relative(data.nextScanAt)}` : ""}`
            : "No scans yet."
        }
        actions={
          <button type="button" className="btn btn-primary" onClick={scanNow} disabled={busy}>
            {busy ? "Scanning…" : "Scan now"}
          </button>
        }
      />
      {scanError ? <ErrorBox message={scanError} report /> : null}

      <div className="tiles">
        <Link to="/setup" className="tile">
          <span className="tile-value">{data.counts.servers}</span>
          <span className="tile-label">
            {data.counts.servers === 1 ? "server" : "servers"}
            {data.counts.backupServers ? ` · ${plural(data.counts.backupServers, "backup server")}` : ""}
          </span>
        </Link>
        <Link to="/guests" className="tile">
          <span className="tile-value">{guests}</span>
          <span className="tile-label">
            guests · {data.counts.vms} VMs, {data.counts.containers} CTs
          </span>
        </Link>
        {SEVERITIES.map((s) => (
          <Link key={s} to={`/findings?severity=${s}`} className={`tile tile-${s}`}>
            <span className="tile-value">{data.findings[s]}</span>
            <span className="tile-label">{s}</span>
          </Link>
        ))}
      </div>
      {data.muted ? <p className="muted small">{plural(data.muted, "muted finding")} not counted.</p> : null}

      <div className="grid-2">
        <Card title="Needs attention" actions={<Link to="/findings">All findings</Link>}>
          {data.topFindings.length ? data.topFindings.map((f) => <FindingCard key={f.key} finding={f} onChange={reload} />) : <Empty>No critical or high findings. Nice.</Empty>}
        </Card>

        <div className="stack">
          <Card title="Servers">
            <table className="table">
              <thead>
                <tr>
                  <th>Server</th>
                  <th>Proxmox</th>
                  <th>Backed up ≤ 7 days</th>
                  <th>Findings</th>
                </tr>
              </thead>
              <tbody>
                {data.servers.map((s) => (
                  <tr key={s.id}>
                    <td>
                      <strong>{s.name}</strong>
                      <div className="muted small">{s.host}</div>
                    </td>
                    <td>
                      {s.status === "failed" ? <Pill tone="bad">not scanned</Pill> : s.pveVersion}
                      <UpdatesLine updates={s.updates} cluster={s.nodes.length > 1} />
                    </td>
                    <td>
                      {s.guests ? (
                        <>
                          {s.backedUpRecently} of {s.guests}
                          <UsageBar pct={(s.backedUpRecently / s.guests) * 100} coverage />
                        </>
                      ) : (
                        "–"
                      )}
                    </td>
                    <td className="chips">
                      {SEVERITIES.filter((sev) => s.findings[sev]).map((sev) => (
                        <SeverityChip key={sev} severity={sev} count={s.findings[sev]} />
                      ))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>

          {data.backupServers.length ? (
            <Card title="Backup servers" actions={<Link to="/storage">Details</Link>}>
              {data.backupServers.map((b) => (
                <div key={b.id} className="backup-server">
                  <div className="store-line-head">
                    <span>
                      <strong>{b.name}</strong> <span className="muted small">{b.host}</span>
                    </span>
                    <span className="chips">
                      {b.status === "failed" ? <Pill tone="bad">not scanned</Pill> : <span className="muted small">PBS {b.version}</span>}
                      {SEVERITIES.filter((sev) => b.findings[sev]).map((sev) => (
                        <SeverityChip key={sev} severity={sev} count={b.findings[sev]} />
                      ))}
                    </span>
                  </div>
                  {b.failure ? <p className="small text-bad">{b.failure.split("\n")[0]}</p> : null}
                  {b.datastores.length ? (
                    <table className="table">
                      <thead>
                        <tr>
                          <th>Datastore</th>
                          <th>Backups</th>
                          <th>Used</th>
                        </tr>
                      </thead>
                      <tbody>
                        {b.datastores.map((d) => (
                          <tr key={d.name}>
                            <td>
                              <strong>{d.name}</strong>
                              {d.copyOf ? <div className="muted small">copy of {d.copyOf}</div> : null}
                            </td>
                            <td>
                              {d.backups} stored
                              <div className="muted small">
                                {d.verified} verified
                                {d.failed ? (
                                  <>
                                    {" "}
                                    <Pill tone="bad">{d.failed} failed</Pill>
                                  </>
                                ) : null}
                              </div>
                            </td>
                            <td>
                              {d.totalBytes && d.usedBytes !== null ? (
                                <>
                                  {((d.usedBytes / d.totalBytes) * 100).toFixed(0)}% of {bytes(d.totalBytes)}
                                  <UsageBar pct={(d.usedBytes / d.totalBytes) * 100} />
                                </>
                              ) : (
                                "–"
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : null}
                </div>
              ))}
            </Card>
          ) : null}

          <Card title="Storage" actions={<Link to="/storage">All storage</Link>}>
            {data.stores.map((s) => (
              <div key={s.key} className="store-line">
                <div className="store-line-head">
                  <span>{storeTitle(s)}</span>
                  <span className="muted">
                    {s.pct.toFixed(0)}% of {bytes(s.totalBytes)}
                  </span>
                </div>
                <UsageBar pct={s.pct} />
              </div>
            ))}
          </Card>

          <Card title="Since the previous scan" actions={<Link to="/changes">Changes</Link>}>
            {data.changes ? <p>{data.changes.headline}</p> : <Empty>Only one scan so far.</Empty>}
          </Card>
        </div>
      </div>
    </>
  );
}

/** Per node: a reboot it owes, and Proxmox packages waiting. Debian's packages aren't visible to the token. */
function UpdatesLine({ updates, cluster }: { updates: NodeUpdates[]; cluster: boolean }) {
  if (!updates.length) return null;
  return (
    <div className="chips updates-line">
      {updates.map((u) => {
        const who = cluster ? `${u.node}: ` : "";
        if (!u.rebootFor && !u.pending) {
          return (
            <span key={u.node} className="muted small">
              {who}Proxmox packages current
            </span>
          );
        }
        return (
          <Link key={u.node} to="/findings" className="chips">
            {u.rebootFor ? <Pill tone="warn">{who}reboot needed</Pill> : null}
            {u.pending ? <Pill tone="info">{who}{plural(u.pending, "update")}</Pill> : null}
          </Link>
        );
      })}
    </div>
  );
}
