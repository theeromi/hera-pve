import { useEffect, useState, type FormEvent } from "react";
import { DEFAULT_EVENTS, NOTIFY_EVENTS, TARGET_KINDS, type NotifyEvent, type TargetKind } from "../../../src/notify/catalog.ts";
import type { NotificationsDto, NotificationTargetDto } from "../../../src/server/dto.ts";
import { api, useApi } from "../api.ts";
import { relative } from "../format.ts";
import { Card, Empty, ErrorBox, Loading, Pill } from "./ui.tsx";

const KIND_LABEL = Object.fromEntries(TARGET_KINDS.map((k) => [k.kind, k.label])) as Record<TargetKind, string>;

/** Settings → Notifications: HERA-PVE's own address for links, and the targets. */
export function NotificationsCard() {
  const loaded = useApi<NotificationsDto>("/notifications");
  const [view, setView] = useState<NotificationsDto>();
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    if (loaded.data) setView(loaded.data);
  }, [loaded.data]);

  if (loaded.error) return <ErrorBox message={loaded.error} report />;
  if (!view) return <Loading />;

  return (
    <Card
      title="Notifications"
      actions={
        adding ? null : (
          <button type="button" className="btn btn-small" onClick={() => setAdding(true)}>
            Add a target
          </button>
        )
      }
    >
      <p className="muted small">
        Off until you add a target. After a scan, each target gets a short summary of what's new: the severity, the finding, the guest and its server, and a link back
        here. Notes, IP addresses, MAC addresses and tokens are never sent.
      </p>
      <AddressForm heraUrl={view.heraUrl} onSaved={setView} />
      {adding ? (
        <AddTarget
          onCancel={() => setAdding(false)}
          onSaved={(next) => {
            setView(next);
            setAdding(false);
          }}
        />
      ) : null}
      {view.targets.length === 0 && !adding ? <Empty>No targets yet, so nothing is sent.</Empty> : null}
      <div className="target-list">
        {view.targets.map((t) => (
          <TargetCard key={t.id} t={t} onChange={setView} />
        ))}
      </div>
    </Card>
  );
}

function AddressForm({ heraUrl, onSaved }: { heraUrl: string; onSaved: (v: NotificationsDto) => void }) {
  const [value, setValue] = useState(heraUrl);
  const [status, setStatus] = useState<string>();
  const here = window.location.origin;

  const save = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const next = await api<NotificationsDto>("/notifications/address", { method: "PUT", body: { heraUrl: value } });
      setValue(next.heraUrl);
      onSaved(next);
      setStatus(next.heraUrl ? "Saved. Notifications link to it." : "Cleared. Notifications carry no link.");
    } catch (err) {
      setStatus(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <form className="form" onSubmit={save}>
      <label>
        HERA-PVE address
        <span className="address-row">
          <input value={value} onChange={(e) => (setValue(e.target.value), setStatus(undefined))} placeholder="e.g. http://hera.lan:8080" maxLength={500} />
          {value !== here ? (
            <button type="button" className="btn" onClick={() => (setValue(here), setStatus(undefined))}>
              Use this page's address
            </button>
          ) : null}
          <button type="submit" className="btn">
            Save
          </button>
        </span>
        <small className="muted">For the links in notifications. Leave it empty and they have no link.</small>
      </label>
      {status ? <p className="muted small form-status">{status}</p> : null}
    </form>
  );
}

const FIELDS: Record<TargetKind, { url: string; urlPlaceholder: string; token?: string; tokenPlaceholder?: string; tokenHint?: string }> = {
  webhook: {
    url: "Webhook URL",
    urlPlaceholder: "e.g. http://n8n.lan:5678/webhook/…",
    token: "Authorization header (optional)",
    tokenPlaceholder: "e.g. Bearer …",
    tokenHint: "Sent as the Authorization header, for n8n's Header Auth or a reverse proxy.",
  },
  ntfy: {
    url: "Server",
    urlPlaceholder: "https://ntfy.sh",
    token: "Access token (optional)",
    tokenPlaceholder: "tk_…",
    tokenHint: "For a reserved topic or a server that requires login.",
  },
  discord: { url: "Webhook URL", urlPlaceholder: "https://discord.com/api/webhooks/…" },
};

function AddTarget({ onCancel, onSaved }: { onCancel: () => void; onSaved: (v: NotificationsDto) => void }) {
  const [kind, setKind] = useState<TargetKind>("webhook");
  const [name, setName] = useState(KIND_LABEL.webhook);
  const [url, setUrl] = useState("");
  const [topic, setTopic] = useState("");
  const [token, setToken] = useState("");
  const [events, setEvents] = useState<NotifyEvent[]>(DEFAULT_EVENTS);
  const [details, setDetails] = useState(false);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const fields = FIELDS[kind];

  const choose = (next: TargetKind) => {
    // Keep a name the user typed; swap only the suggested default.
    if (name === KIND_LABEL[kind]) setName(KIND_LABEL[next]);
    setKind(next);
    setUrl(next === "ntfy" ? "https://ntfy.sh" : "");
    setToken("");
    setError(undefined);
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const body = { kind, name: name.trim() || KIND_LABEL[kind], url, events, details, ...(kind === "ntfy" ? { topic } : {}), ...(token.trim() ? { token } : {}) };
      onSaved(await api<NotificationsDto>("/notifications/targets", { method: "POST", body }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="form add-target" onSubmit={save}>
      <h3>Add a target</h3>
      <div className="segmented" role="radiogroup" aria-label="Kind of target">
        {TARGET_KINDS.map((k) => (
          <button key={k.kind} type="button" role="radio" aria-checked={kind === k.kind} className={kind === k.kind ? "on" : ""} onClick={() => choose(k.kind)}>
            {k.label}
          </button>
        ))}
      </div>
      <p className="muted small">
        {kind === "webhook"
          ? "HERA-PVE POSTs JSON to this URL, for n8n, Home Assistant or your own script. The fields are described in docs/notifications.md."
          : kind === "ntfy"
            ? "Push notifications to your phone through ntfy.sh or your own ntfy server."
            : "Messages in a Discord channel. Create the webhook under the channel's Edit Channel → Integrations → Webhooks."}
      </p>
      <label>
        Name
        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={80} required />
      </label>
      <label>
        {fields.url}
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder={fields.urlPlaceholder} autoComplete="off" spellCheck={false} required />
        <small className="muted">Stored encrypted, and never shown in full again.</small>
      </label>
      {kind === "ntfy" ? (
        <label>
          Topic
          <input value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="e.g. hera-7f3k2q9x" maxLength={64} autoComplete="off" spellCheck={false} required />
        </label>
      ) : null}
      {fields.token ? (
        <label>
          {fields.token}
          <input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder={fields.tokenPlaceholder} autoComplete="off" maxLength={1024} />
          <small className="muted">{fields.tokenHint}</small>
        </label>
      ) : null}
      <EventChecks events={events} onChange={setEvents} />
      <DetailsCheck details={details} onChange={setDetails} />
      <div className="row">
        <button type="submit" className="btn btn-primary" disabled={busy}>
          Save target
        </button>
        <button type="button" className="btn" onClick={onCancel}>
          Cancel
        </button>
      </div>
      {error ? <ErrorBox message={error} /> : null}
    </form>
  );
}

function EventChecks({ events, onChange, disabled }: { events: NotifyEvent[]; onChange: (next: NotifyEvent[]) => void; disabled?: boolean }) {
  return (
    <fieldset className="checks" disabled={disabled}>
      <legend>Send when</legend>
      {NOTIFY_EVENTS.map((e) => (
        <label key={e.id} className="check">
          <input
            type="checkbox"
            checked={events.includes(e.id)}
            onChange={(ev) => onChange(ev.target.checked ? [...events, e.id] : events.filter((x) => x !== e.id))}
          />
          <span>
            {e.label}
            <small className="muted"> {e.hint}</small>
          </span>
        </label>
      ))}
    </fieldset>
  );
}

function DetailsCheck({ details, onChange, disabled }: { details: boolean; onChange: (next: boolean) => void; disabled?: boolean }) {
  return (
    <label className="check">
      <input type="checkbox" checked={details} onChange={(e) => onChange(e.target.checked)} disabled={disabled} />
      <span>
        Include details
        <small className="muted"> Adds each finding's one line on why it matters. Still no notes, addresses or tokens.</small>
      </span>
    </label>
  );
}

function TargetCard({ t, onChange }: { t: NotificationTargetDto; onChange: (v: NotificationsDto) => void }) {
  const [status, setStatus] = useState<{ ok: boolean; text: string }>();
  const [busy, setBusy] = useState(false);

  const update = async (patch: Partial<Pick<NotificationTargetDto, "events" | "details" | "enabled">>) => {
    setStatus(undefined);
    try {
      const body = { name: t.name, events: t.events, details: t.details, enabled: t.enabled, ...patch };
      onChange(await api<NotificationsDto>(`/notifications/targets/${encodeURIComponent(t.id)}`, { method: "PUT", body }));
    } catch (err) {
      setStatus({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  };

  const test = async () => {
    setBusy(true);
    setStatus({ ok: true, text: "Sending…" });
    try {
      const result = await api<NotificationsDto & { ok: boolean; error: string | null }>(`/notifications/targets/${encodeURIComponent(t.id)}/test`, { method: "POST" });
      onChange(result);
      setStatus(result.ok ? { ok: true, text: "Sent. Check that it arrived." } : { ok: false, text: result.error ?? "It didn't go through." });
    } catch (err) {
      setStatus({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!window.confirm(`Delete the notification target "${t.name}"? Nothing more is sent to it.`)) return;
    try {
      onChange(await api<NotificationsDto>(`/notifications/targets/${encodeURIComponent(t.id)}`, { method: "DELETE" }));
    } catch (err) {
      setStatus({ ok: false, text: err instanceof Error ? err.message : String(err) });
    }
  };

  const errorIsLatest = Boolean(t.lastErrorAt && (!t.lastSentAt || t.lastErrorAt > t.lastSentAt));

  return (
    <section className={`target ${t.enabled ? "" : "target-off"}`}>
      <div className="target-head">
        <strong>{t.name}</strong>
        <Pill tone="info">{KIND_LABEL[t.kind]}</Pill>
        <label className="check">
          <input type="checkbox" checked={t.enabled} onChange={(e) => void update({ enabled: e.target.checked })} /> On
        </label>
      </div>
      <p className="target-address mono small">
        {t.address}
        {t.hasToken ? <span className="muted"> · token stored</span> : null}
      </p>
      {t.problem ? <ErrorBox message={t.problem} /> : null}
      {t.warnings.map((w) => (
        <div key={w} className="warn-box small">
          {w}
        </div>
      ))}
      <EventChecks events={t.events} onChange={(events) => void update({ events })} />
      <DetailsCheck details={t.details} onChange={(details) => void update({ details })} />
      <p className="small target-status">
        {t.lastSentAt ? `Last sent ${relative(t.lastSentAt)}.` : "Nothing sent yet."}
        {t.lastError && t.lastErrorAt ? (
          <span className={errorIsLatest ? "text-bad" : "muted"}>
            {" "}
            Last error {relative(t.lastErrorAt)}: {t.lastError}
          </span>
        ) : null}
      </p>
      <div className="row">
        <button type="button" className="btn btn-small" onClick={test} disabled={busy || Boolean(t.problem)}>
          Send test
        </button>
        <button type="button" className="btn btn-small" onClick={remove}>
          Delete
        </button>
        {status ? <span className={`small ${status.ok ? "muted" : "text-bad"}`}>{status.text}</span> : null}
      </div>
    </section>
  );
}
