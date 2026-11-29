# Security policy

HERA-PVE holds tokens for Proxmox servers, so security reports are taken seriously and answered first.

## Reporting a problem

Please report it privately, not in a public issue:

1. Go to the repository's **Security** tab.
2. Click **Report a vulnerability**.
3. Describe what you found, how to reproduce it, and what someone could do with it.

You'll get a reply within a few days. Once it's fixed and released, the advisory is published, with credit to you unless you'd rather stay anonymous.

Don't include real tokens, unredacted scans or anything else from your own lab. A made-up example is enough.

## What counts

Anything that breaks one of HERA-PVE's promises, for example:

- something that makes HERA-PVE change a Proxmox server, or send a token to a server whose certificate wasn't checked;
- a way past the login, or into another session;
- a token, VM note or other scan data leaking out: into logs, the API, a redacted report, a notification or an outbound connection;
- a notification going somewhere the user didn't add, or carrying notes, IP addresses or tokens;
- a guest or a hostile Proxmox server getting text into a command HERA-PVE tells users to run as root;
- the recovery sheet copy writing or deleting anything outside its folder, or deleting a file HERA-PVE didn't write;
- a way to hang or crash HERA-PVE from a server it scans.

Problems in Proxmox itself belong with Proxmox, at [proxmox.com](https://www.proxmox.com/).

## Supported versions

Fixes go into the newest release. Upgrade with `docker compose pull && docker compose up -d`.
