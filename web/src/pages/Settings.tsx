import { useEffect, useState, type FormEvent } from "react";
import type { Settings as SettingsShape, SettingsDto } from "../../../src/server/dto.ts";
import { api, useApi } from "../api.ts";
import { NotificationsCard } from "../components/Notifications.tsx";
import { RecoveryExportCard } from "../components/RecoveryExport.tsx";
import { Card, ErrorBox, Loading, PageHeader } from "../components/ui.tsx";
import { Link } from "../router.tsx";

const INTERVALS = [60, 120, 180, 360, 720, 1440];
const THRESHOLDS: Array<{ key: keyof SettingsShape["thresholds"]; label: string; unit: string }> = [
  { key: "backupMaxAgeDays", label: "No recent backup after", unit: "days" },
  { key: "snapshotMaxAgeDays", label: "Old snapshot after", unit: "days" },
  { key: "storageHighPct", label: "Storage high at", unit: "%" },
  { key: "storageCriticalPct", label: "Storage critical at", unit: "%" },
  { key: "certWarnDays", label: "Warn before a node certificate expires", unit: "days" },
  { key: "caWarnDays", label: "Warn before the cluster CA expires", unit: "days" },
  { key: "kernelKeepCount", label: "Old kernels: keep the newest", unit: "kernels" },
];

export function Settings() {
  const { data, error } = useApi<SettingsDto>("/settings");
  const [form, setForm] = useState<SettingsShape>();
  const [status, setStatus] = useState<string>();

  useEffect(() => {
    if (data) setForm(data.settings);
  }, [data]);

  if (error) return <ErrorBox message={error} report />;
  if (!data || !form) return <Loading />;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setStatus("Saving…");
    try {
      const saved = await api<SettingsDto>("/settings", { method: "PUT", body: form });
      setForm(saved.settings);
      setStatus("Saved. New thresholds apply to the latest scan right away.");
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err));
    }
  };
  const num = (value: string) => Math.max(0, Math.round(Number(value) || 0));

  return (
    <>
      <PageHeader title="Settings" />
      <div className="grid-2">
        <Card title="Scanning and findings">
          <form className="form" onSubmit={save}>
            <label>
              Scan every
              <select value={form.scanIntervalMinutes} onChange={(e) => setForm({ ...form, scanIntervalMinutes: Number(e.target.value) })}>
                {[...new Set([...INTERVALS, form.scanIntervalMinutes])].sort((a, b) => a - b).map((m) => (
                  <option key={m} value={m}>
                    {m % 60 === 0 ? `${m / 60} hour${m === 60 ? "" : "s"}` : `${m} minutes`}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Keep scan history for (days)
              <input type="number" min={7} max={3650} value={form.retentionDays} onChange={(e) => setForm({ ...form, retentionDays: num(e.target.value) })} />
            </label>
            <label>
              Read backup history going back (days)
              <input type="number" min={7} max={365} value={form.backupHistoryDays} onChange={(e) => setForm({ ...form, backupHistoryDays: num(e.target.value) })} />
            </label>
            <h3>Thresholds</h3>
            {THRESHOLDS.map((t) => (
              <label key={t.key} className="inline">
                <span>{t.label}</span>
                <span className="row">
                  <input
                    type="number"
                    value={form.thresholds[t.key]}
                    onChange={(e) => setForm({ ...form, thresholds: { ...form.thresholds, [t.key]: num(e.target.value) } })}
                  />
                  <span className="muted">{t.unit}</span>
                </span>
              </label>
            ))}
            <div className="row">
              <button type="submit" className="btn btn-primary">
                Save
              </button>
              {status ? <span className="muted">{status}</span> : null}
            </div>
          </form>
        </Card>

        <div className="stack">
          <PasswordCard username={data.username} />
          <Card title="Export">
            <p className="muted small">The full report has your IPs, hostnames and findings. The redacted one replaces IPs, MACs, domains and notes, so it's safe to share.</p>
            <div className="row">
              <a className="btn" href="/api/report.md">
                Download report (.md)
              </a>
              <a className="btn" href="/api/report.md?redact=1">
                Download redacted report
              </a>
            </div>
            <p className="muted small">For a PDF, open the print view and choose Save as PDF.</p>
            <div className="row">
              <Link to="/report" className="btn">
                Print view of the full report
              </Link>
            </div>
            <h3>Recovery sheets</h3>
            <p className="muted small">Every guest's sheet at once: printed one per page, or as one Markdown file. Keep a copy somewhere that isn't this lab.</p>
            <div className="row">
              <Link to="/recovery" className="btn">
                Print all recovery sheets
              </Link>
              <a className="btn" href="/api/recovery.md">
                Download all (.md)
              </a>
            </div>
          </Card>
          <RecoveryExportCard />
        </div>
      </div>
      <div className="settings-section">
        <NotificationsCard />
      </div>
    </>
  );
}

function PasswordCard({ username }: { username: string }) {
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [status, setStatus] = useState<string>();
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      await api("/account/password", { method: "POST", body: { current, next } });
      setStatus("Password changed. Other sessions were logged out.");
      setCurrent("");
      setNext("");
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err));
    }
  };
  return (
    <Card title={`Account: ${username}`}>
      <form className="form" onSubmit={submit}>
        <input type="text" autoComplete="username" value={username} readOnly hidden />
        <label>
          Current password
          <input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} required />
        </label>
        <label>
          New password
          <input type="password" autoComplete="new-password" minLength={12} value={next} onChange={(e) => setNext(e.target.value)} required />
        </label>
        <div className="row">
          <button type="submit" className="btn">
            Change password
          </button>
          {status ? <span className="muted small">{status}</span> : null}
        </div>
      </form>
    </Card>
  );
}
