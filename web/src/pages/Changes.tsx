import type { ChangesDto, ScansDto } from "../../../src/server/dto.ts";
import { useApi } from "../api.ts";
import { Card, Empty, ErrorBox, Loading, PageHeader, Pill, SeverityChip } from "../components/ui.tsx";
import { dateTime, relative } from "../format.ts";
import { Link } from "../router.tsx";

const MARK: Record<string, { sign: string; tone: "ok" | "warn" | "bad" | "neutral" | "info" }> = {
  connection: { sign: "!", tone: "bad" },
  "finding-opened": { sign: "+", tone: "bad" },
  "finding-severity": { sign: "~", tone: "warn" },
  "finding-resolved": { sign: "✓", tone: "ok" },
  "guest-added": { sign: "+", tone: "info" },
  "guest-removed": { sign: "−", tone: "warn" },
  guest: { sign: "~", tone: "neutral" },
  node: { sign: "~", tone: "neutral" },
  storage: { sign: "~", tone: "neutral" },
  "backup-job": { sign: "~", tone: "neutral" },
};

export function Changes({ id }: { id?: string }) {
  const scans = useApi<ScansDto>("/scans");
  const selected = id ?? "latest";
  const view = useApi<ChangesDto>(`/changes/${selected}`);

  if (scans.error) return <ErrorBox message={scans.error} report />;
  if (!scans.data) return <Loading />;
  if (scans.data.scans.length === 0) return <Empty>No scans yet.</Empty>;

  return (
    <>
      <PageHeader title="Changes" subtitle="What changed between a scan and the one before it." />
      <div className="grid-sidebar">
        <Card title="Scans">
          <ul className="scan-list">
            {scans.data.scans.map((s, i) => {
              const active = view.data?.scan.id === s.id;
              return (
                <li key={s.id}>
                  <Link to={i === 0 ? "/changes" : `/changes/${s.id}`} className={active ? "scan-active" : undefined}>
                    <span>#{s.id} · {relative(s.startedAt)}</span>
                    <span className="muted small">
                      {s.trigger}
                      {s.status !== "ok" ? ` · ${s.status}` : ""}
                    </span>
                  </Link>
                </li>
              );
            })}
          </ul>
        </Card>

        <div>
          {view.error ? <ErrorBox message={view.error} report /> : null}
          {!view.data ? (
            <Loading />
          ) : !view.data.changes ? (
            <Card>
              <Empty>Scan #{view.data.scan.id} is the first one, so there's nothing to compare it with.</Empty>
            </Card>
          ) : (
            <Card
              title={`Scan #${view.data.scan.id}, ${dateTime(view.data.scan.startedAt)}`}
              actions={<span className="muted small">compared with #{view.data.previous?.id ?? "?"}, {view.data.previous ? dateTime(view.data.previous.startedAt) : ""}</span>}
            >
              <p className="headline">{view.data.headline}</p>
              {view.data.changes.changes.length === 0 ? <Empty>Nothing else changed.</Empty> : null}
              {[...new Set(view.data.changes.changes.map((c) => c.connectionName))].map((server) => (
                <section key={server} className="change-group">
                  <h3>{server}</h3>
                  <ul className="changes">
                    {view.data!.changes!.changes
                      .filter((c) => c.connectionName === server)
                      .map((c, i) => {
                        const mark = MARK[c.kind] ?? { sign: "~", tone: "neutral" as const };
                        return (
                          <li key={i}>
                            <Pill tone={mark.tone}>{mark.sign}</Pill>
                            {c.severity ? <SeverityChip severity={c.severity} /> : null}
                            <strong>{c.label}</strong>
                            <span>{c.summary}</span>
                          </li>
                        );
                      })}
                  </ul>
                </section>
              ))}
            </Card>
          )}
        </div>
      </div>
    </>
  );
}
