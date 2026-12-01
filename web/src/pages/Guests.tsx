import { useMemo, useState } from "react";
import type { GuestRow } from "../../../src/server/dto.ts";
import { useApi } from "../api.ts";
import { ErrorBox, Loading, PageHeader, SeverityChip, StatusPill } from "../components/ui.tsx";
import { bytes, day, guestPath, SEVERITIES } from "../format.ts";
import { Link, navigate } from "../router.tsx";

type SortKey = "name" | "vmid" | "server" | "status" | "memory" | "disk" | "backup" | "findings";

export function Guests() {
  const { data, error } = useApi<{ guests: GuestRow[] }>("/guests");
  const [query, setQuery] = useState("");
  const [server, setServer] = useState("");
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: "findings", desc: true });

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = (data?.guests ?? []).filter(
      (g) =>
        (!server || g.connectionName === server) &&
        (!q || [g.name, String(g.vmid), g.os, g.purpose, ...g.ips, ...g.tags].some((v) => v.toLowerCase().includes(q))),
    );
    const value = (g: GuestRow): string | number => {
      switch (sort.key) {
        case "name": return g.name.toLowerCase();
        case "vmid": return g.vmid;
        case "server": return `${g.connectionName}/${g.node}`;
        case "status": return g.status;
        case "memory": return g.memBytes;
        case "disk": return g.diskBytes;
        case "backup": return g.lastBackup?.at ?? 0;
        case "findings": return g.findings.worst ? (4 - SEVERITIES.indexOf(g.findings.worst)) * 100 + g.findings.count : 0;
      }
    };
    return [...list].sort((a, b) => {
      const [x, y] = [value(a), value(b)];
      return (x < y ? -1 : x > y ? 1 : 0) * (sort.desc ? -1 : 1);
    });
  }, [data, query, server, sort]);

  if (error) return <ErrorBox message={error} report />;
  if (!data) return <Loading />;
  const servers = [...new Set(data.guests.map((g) => g.connectionName))];

  const header = (key: SortKey, label: string) => (
    <th>
      <button type="button" className="sort" onClick={() => setSort({ key, desc: sort.key === key ? !sort.desc : key !== "name" })}>
        {label} {sort.key === key ? (sort.desc ? "↓" : "↑") : ""}
      </button>
    </th>
  );

  return (
    <>
      <PageHeader
        title="Guests"
        subtitle={`${rows.length} of ${data.guests.length} VMs and containers`}
        actions={
          data.guests.length ? (
            <>
              <Link to="/recovery" className="btn">
                All recovery sheets
              </Link>
              <a className="btn" href="/api/recovery.md">
                Download all (.md)
              </a>
            </>
          ) : null
        }
      />
      <div className="toolbar">
        <input className="search" placeholder="Search name, ID, IP, OS, purpose, tag…" value={query} onChange={(e) => setQuery(e.target.value)} />
        <select value={server} onChange={(e) => setServer(e.target.value)}>
          <option value="">All servers</option>
          {servers.map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
      </div>
      <div className="table-wrap">
        <table className="table table-clickable">
          <thead>
            <tr>
              {header("name", "Name")}
              {header("vmid", "ID")}
              {header("server", "Server / node")}
              {header("status", "Status")}
              <th>IP</th>
              <th>OS</th>
              <th>CPU</th>
              {header("memory", "RAM")}
              {header("disk", "Disk")}
              {header("backup", "Last backup")}
              {header("findings", "Findings")}
            </tr>
          </thead>
          <tbody>
            {rows.map((g) => (
              <tr key={`${g.connectionId}:${g.vmid}`} onClick={() => navigate(guestPath(g.connectionId, g.vmid))}>
                <td>
                  <strong>{g.name || "(unnamed)"}</strong>
                  {g.purpose ? <div className="muted small">{g.purpose}</div> : null}
                </td>
                <td className="mono">
                  {g.type === "qemu" ? "VM" : "CT"} {g.vmid}
                  {g.template ? " · template" : ""}
                </td>
                <td>
                  {g.connectionName}
                  <span className="muted"> / {g.node}</span>
                </td>
                <td>
                  <StatusPill status={g.status} />
                </td>
                <td className="mono small">{g.ips.slice(0, 2).join(", ") || "–"}</td>
                <td className="small">{g.os}</td>
                <td className="nowrap">{g.vcpu}</td>
                <td className="nowrap">{bytes(g.memBytes)}</td>
                <td className="nowrap">{bytes(g.diskBytes)}</td>
                <td className="small nowrap">{g.lastBackup ? day(g.lastBackup.at) : <span className="text-bad">none found</span>}</td>
                <td>{g.findings.worst ? <SeverityChip severity={g.findings.worst} count={g.findings.count} /> : <span className="muted">–</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
