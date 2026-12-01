# Contributing to HERA-PVE

Thanks for helping. HERA-PVE holds a token for other people's Proxmox servers, so a few rules matter more here than in most projects. Please read them before you start.

## Ground rules

Every change has to keep these true. Pull requests that break one won't be merged, however useful the feature.

1. **Read-only, always.** The code that talks to Proxmox (`src/proxmox/`) can only send `GET` requests, and a test fails if `POST`, `PUT`, `PATCH` or `DELETE` appears there. Never call an endpoint that changes something or starts a task.
2. **No extra permissions.** HERA-PVE asks for Proxmox's audit roles only: `PVEAuditor` on Proxmox VE, `DatastoreAudit` on Proxmox Backup Server. If a check needs more than that, it doesn't get built. Say which privilege an endpoint needs in your pull request, and how you checked.
3. **No outbound connections** except to the servers and the notification targets the user added. No telemetry, update checks, fonts or scripts from a CDN. Notifications (`src/notify/`) carry a summary only: never notes, IP addresses, MAC addresses or tokens.
4. **No real lab data in the repo.** Scans contain IP addresses, MAC addresses, host names and VM notes. Test data must be scrubbed first: `pnpm scrub <scan id or snapshot file>` writes a scrubbed fixture. Read it before you commit it.
5. **Tokens never leak.** They're never logged, printed, returned by the API, or written to snapshots or error messages.
6. **Commands users paste as root are quoted.** Every value that goes into one passes through `shellArg()` in `src/rules/shell.ts`. `test/shell.test.ts` plants shell syntax in names to check this.
7. **Certificates are always verified**, and the token is never sent before the server's certificate has been checked.

## Running it locally

You need Node 24 (see `.nvmrc`) and pnpm, which Node's `corepack` provides.

```bash
corepack enable
pnpm install
pnpm build        # the web UI, into dist/web
pnpm start        # scheduler and web UI on http://localhost:8080
pnpm test
pnpm typecheck
```

`pnpm start` prints a one-time setup code for creating the first account.

TypeScript runs directly through Node's type stripping, with no build step for the server. That means erasable syntax only: no `enum`, `namespace` or constructor parameter properties, and relative imports end in `.ts`.

**No Proxmox server?** You can still work on most of it. The tests run on scrubbed scans in `test/fixtures/`, and you can load one into a throwaway data folder to click around the web UI:

```bash
HERA_DATA_DIR=./data/demo pnpm import-json test/fixtures/lab-updates.scrubbed.json
HERA_DATA_DIR=./data/demo pnpm start
```

With no servers added, HERA-PVE doesn't scan, so the imported scan stays on screen. The `data/` folder is ignored by git.

`pnpm dev:web` runs the web UI with hot reload, against a `pnpm start` that's already running.

## Where things live

| Folder | What's in it |
|---|---|
| `src/proxmox/` | The GET-only API client and certificate checks |
| `src/collect/` | What a scan reads from Proxmox VE and Proxmox Backup Server |
| `src/rules/` | The checks. `lab.ts` has the shared helpers: addresses, backups, jobs, where storage lives |
| `src/recovery/` | Recovery sheets, all of them at once, and the copy to a folder after each scan |
| `src/changes/` | Comparing two scans |
| `src/server/` | The web server, login and the API |
| `src/notify/` | Notifications: which events fire, what each channel sends, and the sender |
| `web/` | The React web UI |
| `test/` | Tests, and scrubbed scans in `test/fixtures/` |

## Adding a check

1. Write the rule in `src/rules/` and add it to `RULES` in `src/rules/index.ts`.
2. Use `ctx.now`, the scan's time, never the clock. That keeps results the same for old scans and test fixtures.
3. Give each finding a severity, a summary about that one target, one line on why it matters, and an exact fix. Commands go through `shellArg()`.
4. Skip templates where a finding wouldn't make sense for them.
5. Add tests in `test/`, using a fixture. If the rule doesn't fire on any fixture, build the case it needs from one in the test.

If a check needs data the scan doesn't collect yet, add it in `src/collect/`, still with the audit role only (rule 2).

## Reporting a bug

Use the bug report form. **Report a problem**, at the bottom of every page in HERA-PVE and under its errors, opens it with your version filled in, and nothing else. The most useful things to include:

- the HERA-PVE version (at the bottom of every page), and your Proxmox VE or Backup Server version;
- what you expected and what happened;
- for a wrong or missing finding, a redacted report: Settings → Export → **Download redacted report**. It replaces IPs, MACs, domains and notes, but read it before you post it.

Never paste a token, a `.env` file or an unredacted scan into an issue.

Questions, ideas and setups you'd like to share go in [Discussions](https://github.com/theeromi/hera-pve/discussions) rather than issues.

## Pull requests

- Keep each one to one change, and explain why it's needed.
- `pnpm typecheck` and `pnpm test` must pass. CI runs both, then builds the image and starts it.
- New behaviour comes with tests.
- For web UI changes, check light and dark themes, and both a phone (375px) and a wide screen. Nothing should spill past the edge of its card.
- Write user-facing text plainly, and keep it short.

By opening a pull request, you agree that your contribution is licensed under the project's license, the [GNU AGPL v3.0 or later](LICENSE).

## Releases

Maintainers set the same version in `package.json` and `PRODUCT_VERSION` in `src/product.ts`, then push a `vX.Y.Z` tag. That publishes the image as `:X.Y.Z`, `:X.Y` and `:latest`. The workflow refuses a tag that doesn't match the version in the code.
