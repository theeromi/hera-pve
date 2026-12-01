import { useEffect, useState, type FormEvent } from "react";
import type { GuestDetailDto } from "../../../src/server/dto.ts";
import { api, useApi } from "../api.ts";
import { FindingCard } from "../components/FindingCard.tsx";
import { RecoverySheetView } from "../components/RecoverySheetView.tsx";
import { Card, Empty, ErrorBox, Loading, PageHeader, Pill, StatusPill } from "../components/ui.tsx";
import { bytes, dateTime, day, guestPath, shortDateTime } from "../format.ts";
import { Link } from "../router.tsx";

export function Guest({ conn, vmid }: { conn: string; vmid: string }) {
  const { data, error, reload } = useApi<GuestDetailDto>(`/guests/${encodeURIComponent(conn)}/${vmid}`);
  if (error) return <ErrorBox message={error} report />;
  if (!data) return <Loading />;
  const g = data.row;
  // The Verified column appears only when HERA-PVE scans the backup server these backups went to.
  const checked = data.backups.some((b) => b.verification !== null);

  return (
    <>
      <p className="breadcrumb">
        <Link to="/guests">Guests</Link> / {g.name}
      </p>
      <PageHeader
        title={
          <>
            {g.name} <span className="muted">{g.type === "qemu" ? "VM" : "CT"} {g.vmid}</span>
          </>
        }
        subtitle={
          <>
            <StatusPill status={g.status} /> {g.connectionName} / {g.node} · {g.os}
            {g.tags.map((t) => (
              <span key={t} className="tag">
                {t}
              </span>
            ))}
          </>
        }
      />

      <div className="grid-2">
        <div className="stack">
          <NotesCard data={data} conn={conn} vmid={vmid} onSaved={reload} />

          <Card title="Hardware and network">
            <dl className="facts">
              <dt>CPU</dt>
              <dd>{g.vcpu} vCPU</dd>
              <dt>RAM</dt>
              <dd>{bytes(g.memBytes)}</dd>
              <dt>Disks</dt>
              <dd>
                {data.recovery.disks.map((d) => (
                  <div key={d.key}>
                    {d.key}: {bytes(d.bytes)} on {d.storage ?? "?"}
                  </div>
                ))}
              </dd>
              {data.recovery.network.map((n) => (
                <div key={n.key} className="dl-row">
                  <dt>{n.key}</dt>
                  <dd className="mono small">
                    {[n.bridge, n.vlan ? `VLAN ${n.vlan}` : "", n.mac, n.ips.join(", ")].filter(Boolean).join(" · ")}
                  </dd>
                </div>
              ))}
              <dt>Start at boot</dt>
              <dd>{data.onboot ? "on" : <Pill tone="warn">off</Pill>}</dd>
              {data.agent ? (
                <>
                  <dt>Guest agent</dt>
                  <dd>{data.agent.enabled ? (data.agent.status === "ok" ? "running" : data.agent.status ?? "enabled") : <Pill tone="warn">off</Pill>}</dd>
                </>
              ) : null}
            </dl>
          </Card>

          <Card title="Backups">
            <p className="small wrap-anywhere">
              {data.backupJobs.enabled.length ? (
                <>In backup job {data.backupJobs.enabled.join(", ")}.</>
              ) : (
                <span className="text-bad">
                  Not in any enabled backup job{data.backupJobs.disabled.length ? ` (only disabled: ${data.backupJobs.disabled.join(", ")})` : ""}.
                </span>
              )}
            </p>
            {data.backups.length ? (
              <table className="table">
                <thead>
                  <tr>
                    <th>When</th>
                    <th>Result</th>
                    <th>Storage</th>
                    <th>Size</th>
                    {checked ? <th>Verified</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {data.backups.slice(0, 12).map((b) => (
                    <tr key={`${b.at}:${b.archive}`}>
                      <td className="small nowrap">{shortDateTime(b.at)}</td>
                      <td title={b.onServer === false ? "No longer on the backup server, usually removed by its retention (prune) settings." : b.error}>
                        {b.status !== "ok" ? (
                          <Pill tone="bad">{b.status}</Pill>
                        ) : b.onServer === false ? (
                          // Retention removing old backups is normal; the "Newest backup is gone" rule flags the case that isn't.
                          <Pill>pruned</Pill>
                        ) : (
                          <Pill tone="ok">ok</Pill>
                        )}
                      </td>
                      <td>{b.storage ?? "dumpdir"}</td>
                      <td className="small nowrap">{b.size ?? (b.target === "pbs" ? "PBS" : "–")}</td>
                      {checked ? (
                        <td>
                          {b.verification === "ok" ? (
                            <Pill tone="ok">verified</Pill>
                          ) : b.verification === "failed" ? (
                            <Pill tone="bad">failed</Pill>
                          ) : b.verification === "none" ? (
                            <span className="muted small">not yet</span>
                          ) : (
                            <span className="muted">–</span>
                          )}
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : (
              <Empty>No backups in the scanned history.</Empty>
            )}
          </Card>

          <Card title="Snapshots">
            {data.snapshots.length ? (
              <ul className="plain">
                {data.snapshots.map((s) => (
                  <li key={s.name}>
                    <strong>{s.name}</strong> <span className="muted">{s.at ? day(s.at) : ""}</span>
                    {s.vmstate ? <Pill>with RAM</Pill> : null}
                  </li>
                ))}
              </ul>
            ) : (
              <Empty>No snapshots.</Empty>
            )}
          </Card>
        </div>

        <div className="stack">
          <Card title={`Findings (${data.findings.length})`}>
            {data.findings.length ? data.findings.map((f) => <FindingCard key={f.key} finding={f} onChange={reload} showTarget={false} />) : <Empty>Nothing to fix here.</Empty>}
          </Card>

          <Card
            title="Recovery sheet"
            className="card-recovery"
            actions={
              <div className="row">
                <Link to={`${guestPath(conn, vmid)}/recovery`} className="btn btn-small">
                  Print view
                </Link>
                <a className="btn btn-small" href={`/api/guests/${encodeURIComponent(conn)}/${vmid}/recovery.md`}>
                  Download .md
                </a>
              </div>
            }
          >
            <RecoverySheetView sheet={data.recovery} />
          </Card>
        </div>
      </div>
    </>
  );
}

function NotesCard({ data, conn, vmid, onSaved }: { data: GuestDetailDto; conn: string; vmid: string; onSaved: () => void }) {
  const [purpose, setPurpose] = useState(data.purpose);
  const [owner, setOwner] = useState(data.owner);
  const [state, setState] = useState<"idle" | "saving" | "saved" | string>("idle");
  useEffect(() => {
    setPurpose(data.purpose);
    setOwner(data.owner);
  }, [data.purpose, data.owner]);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setState("saving");
    try {
      await api(`/guests/${encodeURIComponent(conn)}/${vmid}/notes`, { method: "PUT", body: { purpose, owner } });
      setState("saved");
      onSaved();
    } catch (err) {
      setState(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <Card title="Purpose and owner">
      <form className="form" onSubmit={save}>
        <label>
          What it runs
          <input value={purpose} onChange={(e) => setPurpose(e.target.value)} placeholder="e.g. Jellyfin media server for the family" maxLength={500} />
        </label>
        <label>
          Who owns it
          <input value={owner} onChange={(e) => setOwner(e.target.value)} placeholder="e.g. Romain" maxLength={200} />
        </label>
        <div className="row">
          <button type="submit" className="btn btn-primary" disabled={state === "saving"}>
            Save
          </button>
          {state === "saved" ? <span className="muted">Saved.</span> : state !== "idle" && state !== "saving" ? <span className="text-bad">{state}</span> : null}
        </div>
        <p className="muted small">
          Kept in HERA-PVE across scans{data.notesInProxmox ? "; this guest also has notes in Proxmox" : ""}. It appears on the recovery sheet.
        </p>
      </form>
    </Card>
  );
}
