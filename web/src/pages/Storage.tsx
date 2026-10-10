import type { StoreDto } from "../../../src/server/dto.ts";
import { useApi } from "../api.ts";
import { Card, Empty, ErrorBox, Loading, PageHeader, Pill, UsageBar } from "../components/ui.tsx";
import { bytes, guestPath, storeTitle } from "../format.ts";
import { Link } from "../router.tsx";

export function Storage() {
  const { data, error } = useApi<{ stores: StoreDto[] }>("/storage");
  if (error) return <ErrorBox message={error} />;
  if (!data) return <Loading />;

  return (
    <>
      <PageHeader
        title="Storage"
        subtitle="Each physical store once. A NAS that several servers mount under different names is shown as one, with every name listed."
      />
      {data.stores.length === 0 ? <Empty>No active storage in the latest scan.</Empty> : null}
      <div className="store-grid">
        {data.stores.map((s) => (
          <Card
            key={s.key}
            title={storeTitle(s)}
            actions={<Pill tone={s.location.kind === "network" ? "info" : "neutral"}>{s.location.kind}</Pill>}
          >
            <div className="store-usage">
              <strong>{s.pct.toFixed(0)}%</strong>
              <span className="muted">
                {bytes(s.usedBytes)} of {bytes(s.totalBytes)} used
              </span>
            </div>
            <UsageBar pct={s.pct} />
            <p className="muted small">{s.location.reason}</p>
            <p className="small">
              {s.names.map((n) => (
                <span key={`${n.connectionName}:${n.storage}`} className="tag">
                  {n.storage} ({n.type}) on {n.connectionName}
                </span>
              ))}
            </p>
            {s.backups ? <p className="small">{s.backups} backups on it in the scanned history.</p> : null}
            {s.largestDisks.length ? (
              <table className="table">
                <thead>
                  <tr>
                    <th>Largest guest disks</th>
                    <th>Size</th>
                  </tr>
                </thead>
                <tbody>
                  {s.largestDisks.map((d) => (
                    <tr key={`${d.connectionId}:${d.vmid}:${d.disk}`}>
                      <td>
                        <Link to={guestPath(d.connectionId, d.vmid)}>{d.label}</Link> <span className="muted">{d.disk} · {d.connectionName}</span>
                      </td>
                      <td>{bytes(d.bytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : null}
          </Card>
        ))}
      </div>
    </>
  );
}
