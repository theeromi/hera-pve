## What this changes, and why

<!-- One change per pull request. Link the issue if there is one. -->

## How you tested it

<!-- Which Proxmox version, and whether you tried it on a real lab or only on the test fixtures. -->

## Checklist

- [ ] `pnpm typecheck` and `pnpm test` pass.
- [ ] New behaviour has tests.
- [ ] It's still read-only: no new permissions, nothing but `GET` requests to Proxmox, no outbound connections.
- [ ] No real lab data: any new fixture went through `pnpm scrub`.
- [ ] For web UI changes: checked light and dark themes, and phone and desktop widths.
