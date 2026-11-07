import { useState, type FormEvent } from "react";
import type { SessionDto } from "../../../src/server/dto.ts";
import { api } from "../api.ts";
import { CommandBlock, Credit, ErrorBox } from "../components/ui.tsx";

export function Login({ firstRun, onDone }: { firstRun: boolean; onDone: (s: SessionDto) => void }) {
  const [code, setCode] = useState("");
  const [username, setUsername] = useState(firstRun ? "admin" : "");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (firstRun && password !== confirm) return setError("The two passwords don't match.");
    setBusy(true);
    setError(undefined);
    try {
      onDone(await api<SessionDto>(firstRun ? "/setup" : "/login", { method: "POST", body: firstRun ? { code, username, password } : { username, password } }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="login">
      <form className="card login-card" onSubmit={submit}>
        <div className="brand brand-large">
          <img src="/favicon.svg" alt="" width={34} height={34} />
          <span>HERA-PVE</span>
        </div>
        {firstRun ? (
          <>
            <h1>Create the admin account</h1>
            <p className="muted">
              Enter the setup code printed in the terminal where HERA-PVE is running. It proves you're the person who started it.
            </p>
            <label>
              Setup code
              <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="XXXX-XXXX-XXXX" autoComplete="off" required autoFocus />
            </label>
          </>
        ) : (
          <h1>Log in</h1>
        )}
        <label>
          Username
          <input value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" required autoFocus={!firstRun} />
        </label>
        <label>
          Password
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete={firstRun ? "new-password" : "current-password"} required minLength={firstRun ? 12 : undefined} />
        </label>
        {firstRun ? (
          <label>
            Password again
            <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} autoComplete="new-password" required />
            <small className="muted">At least 12 characters. A short passphrase works well.</small>
          </label>
        ) : null}
        {error ? <ErrorBox message={error} /> : null}
        <button type="submit" className="btn btn-primary" disabled={busy}>
          {busy ? "…" : firstRun ? "Create account" : "Log in"}
        </button>
        {firstRun ? null : (
          <details className="small muted">
            <summary>Forgot your login?</summary>
            <p>Run this where HERA-PVE is installed. It shows your username and sets a temporary password.</p>
            <CommandBlock where="On the machine running HERA-PVE" lines={["docker exec hera-pve node src/cli/reset-login.ts"]} />
          </details>
        )}
      </form>
      <Credit />
    </div>
  );
}
