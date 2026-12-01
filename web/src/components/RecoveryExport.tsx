import { useEffect, useRef, useState } from "react";
import type { RecoveryExportDto } from "../../../src/server/dto.ts";
import { api, useApi } from "../api.ts";
import { dateTime } from "../format.ts";
import { Card, ErrorBox, Loading } from "./ui.tsx";

/** Settings: copy every recovery sheet to a mounted folder after each scan. */
export function RecoveryExportCard() {
  const loaded = useApi<RecoveryExportDto>("/recovery-export");
  const [view, setView] = useState<RecoveryExportDto>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // A poll that answers while a change is on its way would undo the change on screen.
  const changing = useRef(false);

  useEffect(() => {
    if (loaded.data && !changing.current) setView(loaded.data);
  }, [loaded.data]);

  // While a copy is still going (a slow share), look again every few seconds, even if one look fails.
  const running = view?.running ?? false;
  const { reload } = loaded;
  useEffect(() => {
    if (!running) return;
    const id = setInterval(reload, 3_000);
    return () => clearInterval(id);
  }, [running, reload]);

  if (loaded.error && !view) return <ErrorBox message={loaded.error} report />;
  if (!view) return <Loading />;

  const send = async (path: string, init: { method: string; body?: unknown }) => {
    setBusy(true);
    changing.current = true;
    setError(undefined);
    try {
      setView(await api<RecoveryExportDto>(path, init));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      changing.current = false;
      setBusy(false);
    }
  };
  const last = view.last;

  return (
    <Card title="Copy recovery sheets after each scan">
      <p className="muted small">
        If the machine running HERA-PVE goes down, its recovery sheets go with it. This writes every guest's sheet as a Markdown file to a folder on another machine, such
        as a NAS share, after every scan.
      </p>
      {view.problem ? <p className="small text-bad wrap-anywhere">{view.problem}</p> : null}
      {!view.dir ? (
        <p className="small">
          To use it, set <code>HERA_RECOVERY_DIR</code> to that folder and restart HERA-PVE. The README shows how to mount a share for it in Docker.
        </p>
      ) : (
        <>
          <label className="check">
            <input
              type="checkbox"
              checked={view.enabled}
              disabled={busy}
              onChange={(e) => void send("/recovery-export", { method: "PUT", body: { enabled: e.target.checked } })}
            />
            <span>
              Write a copy to <code className="break">{view.dir}</code> after every scan
            </span>
          </label>
          {view.running || busy ? (
            <p className="small muted">Writing…</p>
          ) : last ? (
            last.ok ? (
              <p className="small">
                Last copy {dateTime(last.at)}: {count(last.written, "sheet")} written
                {last.kept ? `, ${count(last.kept, "earlier sheet")} kept for guests this scan couldn't read` : ""}
                {last.removed ? `, ${count(last.removed, "file")} removed for guests that are gone` : ""}.
              </p>
            ) : (
              <p className="small text-bad wrap-anywhere">
                {last.error} <span className="muted">({dateTime(last.at)})</span>
              </p>
            )
          ) : view.enabled ? (
            <p className="small muted">Nothing written yet.</p>
          ) : null}
          {error ? <p className="small text-bad wrap-anywhere">{error}</p> : null}
          {view.enabled ? (
            <div className="row">
              <button type="button" className="btn btn-small" disabled={busy || view.running} onClick={() => void send("/recovery-export/run", { method: "POST" })}>
                Write now
              </button>
            </div>
          ) : null}
          <p className="muted small">
            One file per guest, named after its server, ID and name. When a guest is gone, HERA-PVE removes the file it wrote for it. When a server can't be reached, its
            sheets stay as they were. The folder needs an empty <code>.hera-pve-recovery</code> file, made once on the share, so nothing is written to a share that
            isn't mounted.
          </p>
        </>
      )}
    </Card>
  );
}

function count(n: number, one: string): string {
  return `${n} ${n === 1 ? one : `${one}s`}`;
}
