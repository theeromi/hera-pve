import { useState } from "react";
import type { FindingDto } from "../../../src/server/dto.ts";
import { api } from "../api.ts";
import { day, guestPath } from "../format.ts";
import { Link } from "../router.tsx";
import { CommandBlock, SeverityChip } from "./ui.tsx";

export function FindingCard({ finding, onChange, showTarget = true, open: startOpen = false }: { finding: FindingDto; onChange: () => void; showTarget?: boolean; open?: boolean }) {
  const [open, setOpen] = useState(startOpen);
  const [busy, setBusy] = useState(false);
  const f = finding;
  const target =
    f.target.kind === "guest" ? (
      <Link to={guestPath(f.target.connectionId, f.target.id)}>{f.target.label}</Link>
    ) : (
      <span>{f.target.label}</span>
    );

  const act = async (body: { kind: "mute" | "ack"; days: number | null } | null) => {
    setBusy(true);
    try {
      if (body) await api("/acks", { method: "PUT", body: { key: f.key, note: "", ...body } });
      else await api(`/acks?key=${encodeURIComponent(f.key)}`, { method: "DELETE" });
      onChange();
    } finally {
      setBusy(false);
    }
  };

  return (
    <article className={`finding ${f.muted ? "finding-muted" : ""}`}>
      <button type="button" className="finding-head" onClick={() => setOpen(!open)} aria-expanded={open}>
        <SeverityChip severity={f.severity} />
        <span className="finding-title">
          <strong>{f.ruleTitle}</strong>
          {showTarget ? (
            <span className="muted">
              {" "}
              · {f.target.connectionName} · {f.target.label}
            </span>
          ) : null}
        </span>
        {f.ack ? <span className="pill pill-neutral">{f.ack.kind === "mute" ? (f.ack.until ? `muted until ${day(f.ack.until)}` : "muted") : "acknowledged"}</span> : null}
        <span className="chevron">{open ? "▾" : "▸"}</span>
      </button>
      <p className="finding-summary">{f.summary}</p>
      {open ? (
        <div className="finding-body">
          <p>
            <em>Why it matters:</em> {f.why}
          </p>
          {showTarget ? <p className="muted">Target: {target}</p> : null}
          {f.details.length ? (
            <ul>
              {f.details.map((d) => (
                <li key={d}>{d}</li>
              ))}
            </ul>
          ) : null}
          {f.fix.steps.length || f.fix.commands.length ? <h4>Fix</h4> : null}
          {f.fix.steps.length ? (
            <ol>
              {f.fix.steps.map((s) => (
                <li key={s}>{s}</li>
              ))}
            </ol>
          ) : null}
          {f.fix.commands.map((c) => (
            <CommandBlock key={c.where + c.lines.join()} where={c.where} lines={c.lines} />
          ))}
          <div className="finding-actions">
            {f.ack ? (
              <button type="button" className="btn" disabled={busy} onClick={() => act(null)}>
                {f.ack.kind === "mute" ? "Unmute" : "Remove acknowledgement"}
              </button>
            ) : (
              <>
                <button type="button" className="btn" disabled={busy} onClick={() => act({ kind: "ack", days: null })} title="Keep it listed, marked as seen">
                  Acknowledge
                </button>
                <button type="button" className="btn" disabled={busy} onClick={() => act({ kind: "mute", days: 30 })} title="Hide it from counts for 30 days">
                  Mute 30 days
                </button>
                <button type="button" className="btn" disabled={busy} onClick={() => act({ kind: "mute", days: null })} title="Hide it until you unmute it">
                  Mute
                </button>
              </>
            )}
          </div>
        </div>
      ) : null}
    </article>
  );
}
