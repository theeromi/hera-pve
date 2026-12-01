import { useMemo, useState } from "react";
import type { FindingDto, Severity } from "../../../src/server/dto.ts";
import { useApi } from "../api.ts";
import { FindingCard } from "../components/FindingCard.tsx";
import { Empty, ErrorBox, Loading, PageHeader, SeverityChip } from "../components/ui.tsx";
import { relative, SEVERITIES } from "../format.ts";

export function Findings() {
  const { data, error, reload } = useApi<{ scan: string | null; findings: FindingDto[] }>("/findings");
  const initial = new URLSearchParams(location.search).get("severity") as Severity | null;
  const [severities, setSeverities] = useState<Set<Severity>>(new Set(initial && SEVERITIES.includes(initial) ? [initial] : SEVERITIES));
  const [server, setServer] = useState("");
  const [showMuted, setShowMuted] = useState(false);

  const visible = useMemo(
    () => (data?.findings ?? []).filter((f) => severities.has(f.severity) && (!server || f.target.connectionName === server) && (showMuted || !f.muted)),
    [data, severities, server, showMuted],
  );

  if (error) return <ErrorBox message={error} report />;
  if (!data) return <Loading />;
  const servers = [...new Set(data.findings.map((f) => f.target.connectionName))];
  const muted = data.findings.filter((f) => f.muted).length;
  const toggle = (s: Severity) => {
    const next = new Set(severities);
    if (next.has(s) && next.size > 1) next.delete(s);
    else next.add(s);
    setSeverities(next);
  };

  return (
    <>
      <PageHeader title="Findings" subtitle={data.scan ? `From the scan ${relative(data.scan)}. Click one to see why it matters and how to fix it.` : "No scans yet."} />
      <div className="toolbar">
        {SEVERITIES.map((s) => (
          <button key={s} type="button" className={`filter ${severities.has(s) ? "filter-on" : ""}`} onClick={() => toggle(s)}>
            <SeverityChip severity={s} count={data.findings.filter((f) => f.severity === s && (showMuted || !f.muted)).length} />
          </button>
        ))}
        <select value={server} onChange={(e) => setServer(e.target.value)}>
          <option value="">All servers</option>
          {servers.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <label className="check">
          <input type="checkbox" checked={showMuted} onChange={(e) => setShowMuted(e.target.checked)} /> Show muted ({muted})
        </label>
      </div>
      {visible.length === 0 ? <Empty>No findings match.</Empty> : null}
      {SEVERITIES.filter((s) => visible.some((f) => f.severity === s)).map((s) => (
        <section key={s} className="finding-group">
          <h2 className={`group-title sev-text-${s}`}>
            {s[0]!.toUpperCase() + s.slice(1)} ({visible.filter((f) => f.severity === s).length})
          </h2>
          {visible
            .filter((f) => f.severity === s)
            .map((f) => (
              <FindingCard key={f.key} finding={f} onChange={reload} />
            ))}
        </section>
      ))}
    </>
  );
}
