import { useState, type ReactNode } from "react";
import { api } from "../api.ts";
import { Link, usePath } from "../router.tsx";
import { Credit } from "./ui.tsx";

const NAV = [
  { to: "/", label: "Overview" },
  { to: "/guests", label: "Guests" },
  { to: "/findings", label: "Findings" },
  { to: "/changes", label: "Changes" },
  { to: "/storage", label: "Storage" },
  { to: "/settings", label: "Settings" },
  { to: "/setup", label: "Setup" },
];

export function Layout({
  username,
  version,
  onLogout,
  children,
}: {
  username: string;
  version: string | null;
  onLogout: () => void;
  children: ReactNode;
}) {
  const path = usePath();
  const [menu, setMenu] = useState(false);
  const active = (to: string) => (to === "/" ? path === "/" : path === to || path.startsWith(`${to}/`));

  return (
    <div className="shell">
      <aside className={`sidebar ${menu ? "sidebar-open" : ""}`}>
        <div className="brand">
          <img src="/favicon.svg" alt="" width={26} height={26} />
          <span>HERA-PVE</span>
          <button type="button" className="menu-toggle" onClick={() => setMenu(!menu)} aria-label="Menu">
            ☰
          </button>
        </div>
        <nav onClick={() => setMenu(false)}>
          {NAV.map((n) => (
            <Link key={n.to} to={n.to} className={active(n.to) ? "nav-active" : undefined}>
              {n.label}
            </Link>
          ))}
        </nav>
        <div className="sidebar-foot">
          <span className="muted">{username}</span>
          <button
            type="button"
            className="link-button"
            onClick={async () => {
              await api("/logout", { method: "POST" });
              onLogout();
            }}
          >
            Log out
          </button>
        </div>
      </aside>
      <main className="content">
        <div className="page">{children}</div>
        <footer className="app-foot">
          <Credit version={version} />
        </footer>
      </main>
    </div>
  );
}
