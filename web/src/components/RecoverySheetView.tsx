import type { RecoverySheet } from "../../../src/server/dto.ts";
import { bytes, dateTime, day } from "../format.ts";
import { CommandBlock, Pill } from "./ui.tsx";

export function RecoverySheetView({ sheet }: { sheet: RecoverySheet }) {
  return (
    <div className="recovery">
      <div className="recovery-facts">
        <dl>
          <dt>Purpose</dt>
          <dd>{sheet.purpose || <span className="muted">not written down yet</span>}</dd>
          <dt>Owner</dt>
          <dd>{sheet.owner || <span className="muted">not written down yet</span>}</dd>
          <dt>Runs on</dt>
          <dd>
            {sheet.location.connectionName} ({sheet.location.host}), node {sheet.location.node}
            {sheet.location.clusterName ? `, cluster ${sheet.location.clusterName}` : ""}
          </dd>
          <dt>{sheet.hardware.kind}</dt>
          <dd>
            {sheet.hardware.vcpu} vCPU, {bytes(sheet.hardware.memoryBytes)} RAM, {sheet.hardware.os}
            {sheet.hardware.bios ? `, ${sheet.hardware.bios.toUpperCase()}` : ""}
          </dd>
          <dt>Disks</dt>
          <dd>{sheet.disks.map((d) => `${d.key} ${bytes(d.bytes)} on ${d.storage ?? "?"}`).join(", ") || "none"}</dd>
          {sheet.network.map((n) => (
            <div key={n.key} className="dl-row">
              <dt>{n.key}</dt>
              <dd className="mono small">{[n.bridge, n.vlan ? `VLAN ${n.vlan}` : "", n.mac ? `MAC ${n.mac}` : "", n.ips.join(", ")].filter(Boolean).join(" · ")}</dd>
            </div>
          ))}
          <dt>Newest backup</dt>
          <dd>
            {sheet.backup ? (
              <>
                {day(sheet.backup.taskStart)} on <strong>{sheet.backup.storage ?? "a dump directory"}</strong> ({sheet.backup.location.kind}){sheet.backup.size ? `, ${sheet.backup.size}` : ""}
                {sheet.backup.verification === "ok" ? (
                  <>
                    {" "}
                    <Pill tone="ok">verified</Pill>
                  </>
                ) : sheet.backup.verification === "none" ? (
                  <>
                    {" "}
                    <Pill>not verified yet</Pill>
                  </>
                ) : null}
                <div className="mono small break">{sheet.backup.volid}</div>
                {sheet.backup.verifiedFallback ? (
                  <p className="small muted">
                    If it won't restore, use the newest verified backup, from {day(sheet.backup.verifiedFallback.taskStart)}:
                    <span className="mono break"> {sheet.backup.verifiedFallback.volid}</span>
                  </p>
                ) : null}
              </>
            ) : (
              <span className="text-bad">none found</span>
            )}
          </dd>
        </dl>
      </div>

      {sheet.warnings.length ? (
        <div className="warn-box">
          <strong>Before you start</strong>
          <ul>
            {sheet.warnings.map((w) => (
              <li key={w}>{w}</li>
            ))}
          </ul>
        </div>
      ) : null}

      <h3>Restore</h3>
      <ol className="steps">
        {sheet.steps.map((s) => (
          <li key={s.title}>
            <strong>{s.title}</strong>
            <CommandBlock where={s.where} lines={s.lines} />
            {s.note ? <p className="muted small">{s.note}</p> : null}
          </li>
        ))}
      </ol>

      <h3>After restoring, check</h3>
      <ul className="checklist">
        {sheet.checks.map((c) => (
          <li key={c}>
            <span className="box" aria-hidden="true" /> {renderCode(c)}
          </li>
        ))}
      </ul>
      <p className="muted small">From the scan on {dateTime(sheet.scannedAt)}.</p>
    </div>
  );
}

/** Renders `backticked` spans as code. */
function renderCode(text: string) {
  return text.split(/(`[^`]+`)/).map((part, i) => (part.startsWith("`") ? <code key={i}>{part.slice(1, -1)}</code> : <span key={i}>{part}</span>));
}
