# HERA-PVE

**Know your Proxmox lab can survive a bad day.** HERA-PVE connects to Proxmox VE with a read-only token, finds what's wrong (missing backups, backups that live on the machine they protect, a backup server that isn't backed up itself, storage filling up, secrets sitting in VM notes), tells you exactly how to fix each one, and keeps a recovery sheet for every VM and container with the real restore command filled in.

It runs as one small container on your own network. It can't change anything in your lab: the token is read-only, and HERA-PVE refuses any token that isn't.

![The Overview: servers, open findings by severity, storage and what changed since the last scan](docs/screenshots/overview.png)

## What you get

- **Findings with fixes.** 19 checks, each with why it matters and copy-paste commands:
  - **Backups:** no recent backup, not in any backup job (including guests only in *disabled* jobs, which Proxmox's own check misses), backups only on local disk, last backup failed, and a backup server running on a host it backs up.
  - **Storage and snapshots:** storage nearly full (one NAS counted once, however many names it has), snapshots older than 30 days.
  - **Configuration:** passwords or API keys in VM notes, guest agent not running, start at boot off, stopped guests holding disk, guests with no stated purpose.
  - **Proxmox itself:** node and cluster CA certificates expiring, duplicate IPs across servers, Proxmox versions with known security holes.
  - **Updates:** a node still running an old kernel after an upgrade, Proxmox updates waiting, old kernels piling up (with the exact command to remove them safely), and package sources that quietly block updates, like the enterprise repository without a subscription, or Debian's security repository turned off.
- **Recovery sheets.** For each guest: what it is, its disks and network, its newest backup, the exact `qmrestore` / `pct restore` command, how to restore it on a different host if the original is gone, and what to check afterwards. Print one or all of them, save them as a PDF or one Markdown file, or have HERA-PVE copy every sheet to a NAS share after each scan, so they're still there when this machine isn't. See [Keep the recovery sheets somewhere else](#keep-the-recovery-sheets-somewhere-else).
- **Changes.** Every scan is compared with the one before: guests added, resized, migrated or removed, Proxmox upgrades and reboots, backup jobs edited, and findings opened or resolved.
- **A clear inventory** of every VM and container across all your servers: IPs, OS, size, and when each was last backed up.
- **Several servers**, whether standalone or clustered, scanned in parallel every 6 hours.
- **Notifications (optional).** A new critical or high finding, a failed backup or a server that can't be scanned can reach you through a webhook (n8n, Home Assistant), ntfy or Discord, once, as it happens. They carry a short summary and a link back, never notes, IPs or tokens. See [docs/notifications.md](docs/notifications.md).
- **Proxmox Backup Server, too (optional).** Connect your PBS and HERA-PVE checks that each guest's backups are still there and passed verification. It also flags guests from different servers that share a backup group, and datastores with no verify job or no garbage collection. Recovery sheets then skip a backup that's been deleted or is damaged.

**Every finding says why it matters and how to fix it:**

![Findings grouped by severity, one opened to show why it matters and the command that fixes it](docs/screenshots/findings.png)

**Every guest gets a recovery sheet with the real restore commands:**

![A recovery sheet with the guest's disks, network, newest backup and the restore commands filled in](docs/screenshots/recovery-sheet.png)

The screenshots use a scrubbed scan, so the names and addresses in them are made up.

## Install (Docker)

You need a Linux machine, VM or LXC with Docker and Docker Compose that can reach your Proxmox servers on port 8006. HERA-PVE uses about 150 MB of RAM.

In a Proxmox **LXC**, turn on *Options → Features → nesting* (and *keyctl* for an unprivileged container) so Docker can run inside it.

1. **Get HERA-PVE and start it.** Make an empty folder, save [`docker-compose.yml`](docker-compose.yml) in it, and set `TZ` in that file to your time zone, so scans run at 00:00, 06:00, 12:00 and 18:00 your time. Then:
   ```bash
   docker compose up -d
   ```
   This downloads the image from `ghcr.io/theeromi/hera-pve`, built for both x86 (amd64) and ARM (arm64) machines.

2. **Find the one-time setup code.**
   ```bash
   docker compose logs hera-pve
   ```

3. **Open `http://<that-machine>:8080`**, enter the setup code, and create your admin account.

4. **Create a read-only token** on each Proxmox server or cluster, in the node's shell as root:
   ```bash
   pveum user add hera-audit@pve
   pveum acl modify / --users hera-audit@pve --roles PVEAuditor
   pveum user token add hera-audit@pve scan --privsep 1
   pveum acl modify / --tokens 'hera-audit@pve!scan' --roles PVEAuditor
   ```
   Copy the `value` from the third command. Proxmox shows it only once.

5. **In HERA-PVE, go to Setup → Add a server:**
   1. Enter the address and token.
   2. Compare the certificate fingerprint with the one shown in Proxmox (node → *System → Certificates*).
   3. Test, then save.

   The first scan starts straight away.

6. **Optional: add your Proxmox Backup Server** the same way. Choose *Backup Server* in Setup → Add a server, then on the PBS, as root:
   ```bash
   proxmox-backup-manager user create hera-audit@pbs
   proxmox-backup-manager acl update / DatastoreAudit --auth-id hera-audit@pbs
   proxmox-backup-manager user generate-token hera-audit@pbs scan
   proxmox-backup-manager acl update / DatastoreAudit --auth-id 'hera-audit@pbs!scan'
   ```
   The fingerprint to compare is on the PBS dashboard under *Show Fingerprint*.

### Upgrading

```bash
docker compose pull && docker compose up -d
```

Your data stays in the `hera-data` volume. `:latest` is the newest release; pin a version such as `:0.7.0` in `docker-compose.yml` to upgrade only when you choose.

### Forgot your login?

On the machine running HERA-PVE:

```bash
docker exec hera-pve node src/cli/reset-login.ts
```

It prints your username and a new temporary password, and logs out every session. Log in with them, then set your own password under Settings → Account. Your servers, scan history and notes aren't touched.

### Keep the recovery sheets somewhere else

If the machine running HERA-PVE goes down with the rest of your lab, the recovery sheets on it go too. Keep a copy somewhere else:

- **Print them all.** Guests → *All recovery sheets* puts every guest's sheet on its own page. Print it, or save it as a PDF.
- **Download them all.** *Download all (.md)*, on the Guests page or under Settings → Export, is one Markdown file with every sheet.
- **Copy them after every scan.** HERA-PVE can write each guest's sheet as a Markdown file to a folder on another machine, such as a NAS share, after each scan.

To set up the copy:

1. Mount the share on the Docker host, for example at `/mnt/nas` with an NFS or SMB entry in `/etc/fstab`. Make a folder of its own in it, with an empty `.hera-pve-recovery` file, that user 1000 can write to, since that's the user HERA-PVE runs as in the container:
   ```bash
   mkdir /mnt/nas/hera-recovery
   touch /mnt/nas/hera-recovery/.hera-pve-recovery
   chown -R 1000:1000 /mnt/nas/hera-recovery
   ```
   For an SMB share, mount it with `uid=1000,gid=1000` instead of changing the owner.

   The `.hera-pve-recovery` file marks the folder on the share. If the share isn't mounted when the container starts, Docker makes an empty folder in its place on this machine's disk. That folder has no `.hera-pve-recovery` file, so HERA-PVE won't write to it.
2. The container's filesystem is read-only, so the folder has to be mounted into it. In `docker-compose.yml`, uncomment the `/recovery` line under `volumes` and point it at your folder:
   ```yaml
       volumes:
         - hera-data:/data
         - /mnt/nas/hera-recovery:/recovery
   ```
   Then run `docker compose up -d`.
3. In HERA-PVE, go to Settings → *Copy recovery sheets after each scan* and turn it on. It writes the sheets straight away and shows whether that worked.

How the copy behaves:

- There's one file per guest, named after its server, ID and name, such as `server-a-101-web.md`. Each file is written under a temporary name and then renamed, so a half-written sheet never replaces a good one.
- When a server can't be reached, its sheets stay as they were, and so does the sheet of a guest whose node is offline. That's when you need them.
- When a guest is gone, HERA-PVE deletes the file it wrote for it, and nothing else in the folder. Sheets of a server you remove from HERA-PVE are kept; delete them yourself when you no longer need them.
- HERA-PVE never creates the folder, and only writes to one that has a `.hera-pve-recovery` file. If the share isn't mounted, the copy fails and Settings says why, rather than filling this machine's disk instead.
- A failed copy never stops a scan or holds up notifications. Settings shows the last error.
- The sheets hold IP and MAC addresses and the purpose and owner you wrote in HERA-PVE, so keep the folder private. They never hold Proxmox notes or tokens.

Outside Docker, set `HERA_RECOVERY_DIR` to the folder instead.

### Back up HERA-PVE itself

Back up the `hera-data` volume. It holds the database (scan history, notes, settings) and `secret.key`, which decrypts the stored tokens. To keep that key out of the volume, set `HERA_SECRET_KEY` instead; generate one with `openssl rand -hex 32`.

Treat copies of the volume as private:
- The scan history keeps each scan's full inventory, **including VM notes**, for as long as Settings keeps scans. Any password written in a note is in there too, which is what the "Possible secret in notes" finding warns about.
- Tokens are encrypted, but `secret.key` sits right next to them, so a copy of the whole volume can decrypt them. A copy of just the database can't.

## Read-only by design

- **Read-only tokens only.** The token gets Proxmox's built-in `PVEAuditor` role. At every scan, HERA-PVE reads the token's own permissions and refuses to continue if it holds anything beyond `*.Audit`.
- **No way to send a change.** The code that talks to Proxmox can only send `GET` requests, and a test fails the build if `POST`, `PUT`, `PATCH` or `DELETE` ever appears in it.
- **Nothing runs inside your guests.** There's no SSH and no agent; guest IPs and OS details come from Proxmox's own API.
- **Certificates are checked, never ignored.**
  - When you add a server, HERA-PVE reads its certificate without sending anything, and you confirm the fingerprint.
  - It then switches to trusting that server's own cluster CA, so Proxmox's automatic certificate renewals don't break the connection.
  - The token is never sent to a server that fails these checks.
- **Tokens are stored encrypted** (AES-256-GCM) and never shown again.
- **The web UI is locked down:**
  - one admin account, with an Argon2id password hash;
  - session cookies that are HttpOnly and SameSite=Strict, and rate-limited logins;
  - a one-time setup code for creating the first account, and a strict Content Security Policy.
- **It writes only to its own data folder**, plus the recovery sheet folder if you turn that copy on.
- **It phones nobody.** It makes no outbound connections except to your Proxmox servers and the notification targets you add, and has no telemetry.
- **Notifications are opt-in, and say little.** Nothing is sent until you add a target. Each one gets a summary (severity, finding, guest and server), never notes, IP addresses or tokens. Target URLs and tokens are stored encrypted, certificates are always checked, plain http is allowed only on your own network, and a slow target can never hold up a scan.
- **Shareable reports.** Settings → Export has a redacted report with IPs, MACs, domains and notes replaced.

HERA-PVE is meant for your LAN. For remote access, use Tailscale or a VPN.

**Behind a reverse proxy** (Caddy, Cloudflare Tunnel):
- Put an access gate such as Cloudflare Access in front.
- Set `HERA_TRUST_PROXY=1`, so login limits count each visitor rather than the proxy. Without it, ten bad guesses from anyone lock everyone out for 15 minutes.
- Add the proxy's name to `HERA_HOSTNAMES`, for example `hera.example.com`.
- Publish the port to the proxy only: `127.0.0.1:8080:8080` in `docker-compose.yml`. Anyone who can reach port 8080 directly can claim any address in `X-Forwarded-For`, unless `HERA_TRUST_PROXY` names the proxy's own IP.

**It only answers to names a public website can't take over:** IP addresses, `localhost`, one-word names like `hera`, LAN names ending in `.local`, `.lan`, `.home.arpa` or `.internal`, and anything in `HERA_HOSTNAMES`. That stops a malicious page you visit from reaching it through DNS rebinding.

### What a read-only token can and can't see

- **Backups come from Proxmox's backup task logs.** Proxmox doesn't let a read-only token list backup files, so HERA-PVE reads the last 60 days of task logs instead. They show which guest was backed up, when, to which storage, and the exact archive or PBS snapshot.
- **Backup Server tokens get `DatastoreAudit`, not `Audit`.** PBS's `Audit` role includes `Sys.Audit`, which can read the server's system report, and that report contains the stored passwords of any remote it syncs with. HERA-PVE doesn't need it, and warns if a token has it.
- **Updates** come from Proxmox's own package list, which shows each Proxmox package's installed and available version. The full update list, Debian's packages included, needs `Sys.Modify`, which can change the node, so HERA-PVE doesn't ask for it. It says so on every updates finding: run the full upgrade, not just the packages it lists.
- **Guest IPs and OS** need Proxmox VE 9. On Proxmox VE 8, reading them needs a permission that also allows running commands inside guests, so HERA-PVE doesn't ask for it. It uses container interfaces and static IPs instead.

## Configuration

| Variable | Default | |
|---|---|---|
| `TZ` | UTC | Time zone for the scan schedule |
| `HERA_PORT` | `8080` | Port for the web UI |
| `HERA_HOST` | `0.0.0.0` | Address to listen on |
| `HERA_DATA_DIR` | `/data` in Docker, `./data` otherwise | Database, key file |
| `HERA_SECRET_KEY` | (key file in the data folder) | Encrypts stored tokens. Use a random value (`openssl rand -hex 32`), not a passphrase |
| `HERA_TRUST_PROXY` | off | `1` for one reverse proxy in front, or the proxy's IP or CIDR (comma-separated) to trust only it |
| `HERA_HOSTNAMES` | (none) | Extra names it answers to, comma-separated; `*.example.com` covers subdomains |
| `HERA_RECOVERY_DIR` | `/recovery` in Docker, none otherwise | Folder for the copy of every recovery sheet after each scan. Turn the copy on in Settings |

The scan interval, history length, finding thresholds, notifications and the recovery sheet copy are set in the UI under Settings.

## Development

Requires Node 24 and pnpm.

```bash
pnpm install
pnpm build          # the web UI
pnpm start          # scheduler + web UI on :8080
pnpm test
pnpm typecheck
```

There are also command-line tools: `pnpm scan`, `pnpm report [--redact]`, `pnpm changes` and `pnpm scans`. Servers can be configured in `.env` instead of the UI; see `.env.example`.

To run your own build in Docker, uncomment `build: .` in `docker-compose.yml` and run `docker compose up -d --build`.

## Contributing

Bug reports, ideas and pull requests are welcome. Found a bug? **Report a problem**, at the bottom of every page in HERA-PVE, opens the bug report form with your version filled in. Questions and ideas go in [Discussions](https://github.com/theeromi/hera-pve/discussions). [CONTRIBUTING.md](CONTRIBUTING.md) covers how to run it locally, the rules every change has to keep (read-only, no outbound connections beyond the ones you set up, no real lab data in the repo), and how to share a report without exposing your lab.

Found a security problem? Please report it privately, as described in [SECURITY.md](SECURITY.md), not in a public issue.

## License

HERA-PVE is free software under the [GNU Affero General Public License v3.0 or later](LICENSE). You can use, change and share it. If you share a changed version, or run one for other people over a network, you have to make its source available under the same license.

Copyright 2026 Romain Tomlinson ([codewithromi.com](https://codewithromi.com)).

HERA-PVE is an independent project. It isn't affiliated with or endorsed by Proxmox Server Solutions GmbH. Proxmox is a registered trademark of Proxmox Server Solutions GmbH.
