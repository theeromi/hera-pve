import { useEffect, useState } from "react";
import type { OverviewDto } from "../../../src/server/dto.ts";
import { api, useApi } from "../api.ts";
import { FindingCard } from "../components/FindingCard.tsx";
import { Card, Empty, ErrorBox, Loading, PageHeader, Pill, SeverityChip, UsageBar } from "../components/ui.tsx";
import { bytes, plural, relative, SEVERITIES, storeTitle } from "../format.ts";
import { Link } from "../router.tsx";

export function Overview() {
  const [scanError, setScanError] = useState<string>();
  const [polling, setPolling] = useState(false);
  const { data, error, reload } = useApi<OverviewDto>("/overview", polling ? 3000 : undefined);
  useEffect(() => {
    if (polling && data && !data.scanning) setPolling(false);
  }, [polling, data]);

  if (error) return <ErrorBox message={error} />;
  if (!data) return <Loading />;

  const scanNow = async () => {
    setScanError(undefined);
    try {
      await api("/scans", { method: "POST" });
      setPolling(true);
      reload();
    } catch (err) {
      setScanError(err instanceof Error ? err.message : String(err));
    }
  };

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
          <button type="button" className="btn btn-primary" onClick={scanNow} disabled={data.scanning}>
            {data.scanning ? "Scanning…" : "Scan now"}
          </button>
        }
      />
      {scanError ? <ErrorBox message={scanError} /> : null}

      <div className="tiles">
        <Link to="/setup" className="tile">
          <span className="tile-value">{data.counts.servers}</span>
          <span className="tile-label">{data.counts.servers === 1 ? "server" : "servers"}</span>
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
                    <td>{s.status === "failed" ? <Pill tone="bad">not scanned</Pill> : s.pveVersion}</td>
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
