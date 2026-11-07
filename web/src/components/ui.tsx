import { useState, type ReactNode } from "react";
import { PRODUCT_AUTHOR, PRODUCT_AUTHOR_URL, PRODUCT_NAME } from "../../../src/product.ts";
import type { Severity } from "../../../src/server/dto.ts";

/** "HERA-PVE 0.4.0 · by @codewithromi". The version is left out when it isn't known (signed out). */
export function Credit({ version }: { version?: string | null }) {
  return (
    <p className="credit no-print">
      {PRODUCT_NAME}
      {version ? ` ${version}` : ""} · by{" "}
      {/* noreferrer: the site never learns the address HERA-PVE runs at. */}
      <a href={PRODUCT_AUTHOR_URL} target="_blank" rel="noopener noreferrer">
        {PRODUCT_AUTHOR}
      </a>
    </p>
  );
}

export function SeverityChip({ severity, count }: { severity: Severity; count?: number }) {
  return (
    <span className={`chip sev-${severity}`}>
      {count !== undefined ? <b>{count}</b> : null} {severity}
    </span>
  );
}

export function Pill({ tone = "neutral", children }: { tone?: "ok" | "warn" | "bad" | "neutral" | "info"; children: ReactNode }) {
  return <span className={`pill pill-${tone}`}>{children}</span>;
}

export function StatusPill({ status }: { status: string }) {
  const tone = status === "running" || status === "ok" ? "ok" : status === "stopped" ? "neutral" : status === "failed" ? "bad" : "warn";
  return <Pill tone={tone}>{status}</Pill>;
}

/** A bar for disk usage (full is bad), or with `coverage` for things like backup coverage (full is good). */
export function UsageBar({ pct, label, coverage = false }: { pct: number; label?: string; coverage?: boolean }) {
  const tone = coverage ? (pct >= 100 ? "ok" : pct >= 50 ? "warn" : "bad") : pct >= 95 ? "bad" : pct >= 85 ? "warn" : "ok";
  return (
    <div className="usage" title={label ?? `${pct.toFixed(0)}%`}>
      <div className={`usage-fill usage-${tone}`} style={{ width: `${Math.min(100, Math.max(1, pct))}%` }} />
    </div>
  );
}

/** Copies text, falling back to execCommand where the Clipboard API is blocked (plain http on a LAN address). */
export async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fall through
  }
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.opacity = "0";
  document.body.appendChild(area);
  area.select();
  const ok = document.execCommand("copy");
  area.remove();
  return ok;
}

export function CopyButton({ text, label = "Copy" }: { text: string; label?: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  return (
    <button
      type="button"
      className="btn btn-small"
      onClick={async () => {
        setState((await copyText(text)) ? "done" : "failed");
        setTimeout(() => setState("idle"), 1600);
      }}
    >
      {state === "done" ? "Copied" : state === "failed" ? "Select and copy" : label}
    </button>
  );
}

export function CommandBlock({ where, lines }: { where: string; lines: string[] }) {
  const text = lines.join("\n");
  return (
    <div className="command">
      <div className="command-head">
        <span>{where}</span>
        <CopyButton text={text} />
      </div>
      <pre>
        <code>{text}</code>
      </pre>
    </div>
  );
}

export function Card({ title, actions, children, className }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <section className={`card ${className ?? ""}`}>
      {title || actions ? (
        <header className="card-head">
          {title ? <h2>{title}</h2> : <span />}
          {actions}
        </header>
      ) : null}
      {children}
    </section>
  );
}

export function PageHeader({ title, subtitle, actions }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="page-head">
      <div>
        <h1>{title}</h1>
        {subtitle ? <p className="muted">{subtitle}</p> : null}
      </div>
      {actions ? <div className="page-actions">{actions}</div> : null}
    </header>
  );
}

export function Loading() {
  return <p className="muted loading">Loading…</p>;
}

export function ErrorBox({ message }: { message: string }) {
  return <div className="error-box">{message}</div>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}
