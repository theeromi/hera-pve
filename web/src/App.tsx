import { useEffect, useState } from "react";
import type { SessionDto } from "../../src/server/dto.ts";
import { api, UNAUTHORIZED } from "./api.ts";
import { Layout } from "./components/Layout.tsx";
import { ErrorBox, Loading, VersionProvider } from "./components/ui.tsx";
import { Changes } from "./pages/Changes.tsx";
import { Findings } from "./pages/Findings.tsx";
import { Guest } from "./pages/Guest.tsx";
import { Guests } from "./pages/Guests.tsx";
import { Login } from "./pages/Login.tsx";
import { Overview } from "./pages/Overview.tsx";
import { RecoveryPrint } from "./pages/RecoveryPrint.tsx";
import { RecoveryPrintAll } from "./pages/RecoveryPrintAll.tsx";
import { ReportPrint } from "./pages/ReportPrint.tsx";
import { Settings } from "./pages/Settings.tsx";
import { Setup } from "./pages/Setup.tsx";
import { Storage } from "./pages/Storage.tsx";
import { match, usePath } from "./router.tsx";

export function App() {
  const [session, setSession] = useState<SessionDto>();
  const [error, setError] = useState<string>();
  const path = usePath();

  const refresh = () =>
    api<SessionDto>("/session")
      .then(setSession)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));

  useEffect(() => {
    void refresh();
    const onUnauthorized = () => void refresh();
    window.addEventListener(UNAUTHORIZED, onUnauthorized);
    return () => window.removeEventListener(UNAUTHORIZED, onUnauthorized);
  }, []);

  if (error) return <ErrorBox message={`Can't reach HERA-PVE: ${error}`} report />;
  if (!session) return <Loading />;
  if (!session.user) return <Login firstRun={session.needsSetup} onDone={setSession} />;

  const onLogout = () => setSession({ user: null, needsSetup: false, version: null });
  return (
    <VersionProvider value={session.version}>
      <SignedIn username={session.user.username} version={session.version} path={path} onLogout={onLogout} />
    </VersionProvider>
  );
}

function SignedIn({ username, version, path, onLogout }: { username: string; version: string | null; path: string; onLogout: () => void }) {
  const print = match("/guests/:conn/:vmid/recovery", path);
  if (print) return <RecoveryPrint conn={print.conn!} vmid={print.vmid!} />;
  if (path === "/recovery") return <RecoveryPrintAll />;
  if (path === "/report") return <ReportPrint />;

  return (
    <Layout username={username} version={version} onLogout={onLogout}>
      <Page path={path} />
    </Layout>
  );
}

function Page({ path }: { path: string }) {
  let params: Record<string, string> | null;
  if (path === "/") return <Overview />;
  if (path === "/guests") return <Guests />;
  if ((params = match("/guests/:conn/:vmid", path))) return <Guest key={path} conn={params.conn!} vmid={params.vmid!} />;
  if (path === "/findings") return <Findings />;
  if (path === "/changes") return <Changes />;
  if ((params = match("/changes/:id", path))) return <Changes key={path} id={params.id!} />;
  if (path === "/storage") return <Storage />;
  if (path === "/settings") return <Settings />;
  if (path === "/setup") return <Setup />;
  return <ErrorBox message="There's no page here." />;
}
