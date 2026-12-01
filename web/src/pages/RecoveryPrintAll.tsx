import type { RecoverySheetsDto } from "../../../src/server/dto.ts";
import { useApi } from "../api.ts";
import { RecoverySheetView } from "../components/RecoverySheetView.tsx";
import { Empty, ErrorBox, Loading } from "../components/ui.tsx";
import { dateTime } from "../format.ts";
import { Link } from "../router.tsx";

/** Every guest's recovery sheet, each starting on a new printed page. */
export function RecoveryPrintAll() {
  const { data, error } = useApi<RecoverySheetsDto>("/recovery");
  if (error) return <ErrorBox message={error} report />;
  if (!data) return <Loading />;
  const servers = new Set(data.sheets.map((s) => s.connectionId)).size;

  return (
    <div className="print-page">
      <div className="print-toolbar no-print">
        <Link to="/guests">← Back to Guests</Link>
        <div className="row">
          {data.sheets.length ? (
            <a className="btn" href="/api/recovery.md">
              Download all (.md)
            </a>
          ) : null}
          <button type="button" className="btn btn-primary" onClick={() => window.print()} disabled={!data.sheets.length}>
            Print or save as PDF
          </button>
        </div>
      </div>
      <h1>Recovery sheets</h1>
      <p className="muted">
        {data.scannedAt
          ? `${count(data.sheets.length, "guest")} on ${count(servers, "server")}, from the scan on ${dateTime(data.scannedAt)}.`
          : "No scan yet."}
        {data.templates ? ` ${count(data.templates, "template is", "templates are")} left out.` : ""} Each sheet starts on a new page. Keep a copy somewhere that isn't
        this lab: printed, or on another machine.
      </p>
      {data.unreached.length ? (
        <div className="warn-box">
          <strong>Not in this scan</strong>
          <ul>
            {data.unreached.map((name) => (
              <li key={name}>{name} wasn't reached, so its guests have no sheet here.</li>
            ))}
          </ul>
        </div>
      ) : null}
      {data.sheets.length === 0 ? (
        <Empty>No guests to print yet.</Empty>
      ) : (
        <ol className="print-contents">
          {data.sheets.map((s) => (
            <li key={`${s.connectionId}:${s.vmid}`}>{s.sheet.title}</li>
          ))}
        </ol>
      )}
      {data.sheets.map((s) => (
        <section key={`${s.connectionId}:${s.vmid}`} className="print-sheet">
          <h2>Recovery sheet: {s.sheet.title}</h2>
          <RecoverySheetView sheet={s.sheet} />
        </section>
      ))}
    </div>
  );
}

function count(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
