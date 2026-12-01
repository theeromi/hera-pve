import type { StoreDto } from "../../../src/server/dto.ts";
import { useApi } from "../api.ts";
import { Card, Empty, ErrorBox, Loading, PageHeader, Pill, UsageBar } from "../components/ui.tsx";
import { bytes, day, guestPath, storeTitle } from "../format.ts";
import { Link } from "../router.tsx";

export function Storage() {
  const { data, error } = useApi<{ stores: StoreDto[] }>("/storage");
  if (error) return <ErrorBox message={error} report />;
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
            {s.datastores.map((d) => (
              <dl key={`${d.server}:${d.name}`} className="facts small">
                <dt>Backup Server</dt>
                <dd>
                  {d.server}, datastore {d.name}
                </dd>
                <dt>Backups</dt>
                <dd>
                  {d.backups} stored, {d.verified} verified
                  {d.failed ? (
                    <>
                      {" "}
                      <Pill tone="bad">{d.failed} failed verification</Pill>
                    </>
                  ) : null}
                </dd>
                <dt>Verification</dt>
                <dd>
                  {d.verifyJobs ? `${d.verifyJobs} verify job${d.verifyJobs === 1 ? "" : "s"}` : d.verifyNew ? "verifies new backups on arrival" : <Pill tone="warn">no verify job</Pill>}
                </dd>
                <dt>Cleanup</dt>
                <dd>
                  {d.gc.schedule ? `garbage collection ${d.gc.schedule}` : <Pill tone="warn">no garbage collection schedule</Pill>}
                  {d.gc.lastRun ? `, last ran ${day(d.gc.lastRun)}${d.gc.lastState && d.gc.lastState !== "OK" ? ` (${d.gc.lastState})` : ""}` : ""}
                  {d.pruneJobs
                    ? `; ${d.pruneJobs} prune job${d.pruneJobs === 1 ? "" : "s"}`
                    : d.syncedFrom?.mirrorsDeletes
                      ? `; pruned by its sync from ${d.syncedFrom.source}, which removes what's gone there`
                      : "; no prune job"}
                </dd>
                {d.syncedFrom ? (
                  <>
                    <dt>Copy of</dt>
                    <dd>{d.syncedFrom.source}, kept up to date by a sync job</dd>
                  </>
                ) : null}
                {d.estimatedFull ? (
                  <>
                    <dt>Fills up</dt>
                    <dd>around {day(d.estimatedFull)}, at the current rate</dd>
                  </>
                ) : null}
              </dl>
            ))}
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
