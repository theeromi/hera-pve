import type { GuestDetailDto } from "../../../src/server/dto.ts";
import { useApi } from "../api.ts";
import { RecoverySheetView } from "../components/RecoverySheetView.tsx";
import { ErrorBox, Loading } from "../components/ui.tsx";
import { guestPath } from "../format.ts";
import { Link } from "../router.tsx";

/** The recovery sheet on its own page, laid out for paper. */
export function RecoveryPrint({ conn, vmid }: { conn: string; vmid: string }) {
  const { data, error } = useApi<GuestDetailDto>(`/guests/${encodeURIComponent(conn)}/${vmid}`);
  if (error) return <ErrorBox message={error} report />;
  if (!data) return <Loading />;
  return (
    <div className="print-page">
      <div className="print-toolbar no-print">
        <Link to={guestPath(conn, vmid)}>← Back to {data.row.name}</Link>
        <button type="button" className="btn btn-primary" onClick={() => window.print()}>
          Print or save as PDF
        </button>
      </div>
      <h1>Recovery sheet: {data.recovery.title}</h1>
      <p className="muted">Keep a copy somewhere that isn't this lab: printed, or in a password manager.</p>
      <RecoverySheetView sheet={data.recovery} />
    </div>
  );
}
