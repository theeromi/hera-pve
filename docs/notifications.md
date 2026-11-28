# Notifications

HERA-PVE can tell you when something goes wrong, so a failed backup doesn't wait until you next open the web UI. Notifications are off until you add a target under **Settings → Notifications**.

## Channels

| Channel | What you enter | What it sends |
|---|---|---|
| **Webhook** | A URL, and optionally an `Authorization` header value | A JSON `POST`, described below. Works with n8n, Home Assistant, Node-RED or your own script. |
| **ntfy** | A server (`https://ntfy.sh` or your own), a topic, and optionally an access token | A push notification with a title, priority, tags and a link. |
| **Discord** | A channel webhook URL | A message with one embed per item, colored by severity. |

Each target has its own events, its own details switch, an on/off switch, a **Send test** button and a record of its last send and last error.

## Events

| Event | When it's sent |
|---|---|
| New critical or high finding | Once, by the scan that first finds it. A finding that gets worse (high to critical, say) counts too. |
| A backup failed | "Last backup failed" starts firing for a guest, or a backup run failed before any guest started. |
| A server couldn't be scanned | It can't be reached, its token was rejected or isn't read-only, or it needs attention in Setup. Sent once, not on every scan while it stays down. |
| Fixed (optional) | A critical or high finding is gone, or a server scans again. |
| Weekly summary (optional) | Open findings by severity, and how many servers couldn't be scanned. Sent with the first scan after 08:00 on Monday (in the `TZ` you set), once a week. |

New targets start with the first three. A few rules keep the noise down:

- Findings are compared with the scan before, so each is sent once. The first scan only sets the baseline.
- **Muted findings never notify.**
- When a server comes back after failing, it's compared with the last scan that reached it: what it already had isn't sent again, and what happened while it was down is.
- Imported scans (`pnpm import-json`) never notify.
- A server that "needs attention" can't be scanned because its stored token can't be decrypted, which happens when the encryption key changes. Targets are encrypted with the same key, so after a key change, add them again too.
- If a target can't be reached, or fails its one retry, that notification is dropped; the error shows on the target's card.
- Everything one scan has to say goes to a target in one message.

## What a notification contains

By default, only:

- the severity, the finding's title (such as "No recent backup"), the guest, node or storage it's about, and the server's name;
- for a server that couldn't be scanned, a short fixed reason such as "Token rejected" or "Can't be reached";
- a link back to HERA-PVE, if you set **HERA-PVE address** in Settings → Notifications. Without it, notifications have no link.

**Include details** adds each finding's one line on why it matters.

Never sent, with or without details: VM notes, IP addresses, MAC addresses, e-mail addresses, tokens, certificates, a finding's details or its fix commands, or the scan's own error messages (they name hosts and ports). A finding about an IP address (Duplicate IP) is sent without the address. As a last guard, every text field passes through the same address redaction the shareable reports use.

## Safeguards

- **Off by default.** Nothing is sent until you add a target.
- **Encrypted at rest.** A target's URL, ntfy topic and token are encrypted the same way as Proxmox tokens (AES-256-GCM, see `HERA_SECRET_KEY`). The web UI only ever shows a masked address, such as `https://discord.com/…`.
- **https, verified.** Certificates are always checked. Plain `http` is allowed only for addresses on your own network (private IPs, `localhost`, one-word names, `.lan`, `.local`, `.home.arpa`, `.internal` and similar), and the target's card warns about it.
- **No redirects** are followed. A target that answers with one gets an error telling you to use the final address.
- **Bounded.** Each send has a 10 second limit and is retried at most once (after a network error, a timeout, a 429 or a 5xx). Response bodies are never read.
- **Never in the way of a scan.** Notifications go out after the scan is saved. A slow or broken target can't delay a scan or make it fail, and one failing target doesn't affect the others.

HERA-PVE makes no outbound connections except to your Proxmox servers and the notification targets you add.

## The webhook JSON

Every notification is one `POST` with `Content-Type: application/json` and `User-Agent: HERA-PVE`. If you entered an Authorization header, it's sent as is. Any `2xx` answer counts as delivered.

```json
{
  "schema": "hera-pve.notification.v1",
  "source": "HERA-PVE",
  "kind": "scan",
  "sentAt": "2026-11-28T12:00:05.000Z",
  "title": "1 server not scanned, 2 new findings",
  "text": "Couldn't scan server-b: can't be reached\nHigh: No recent backup (VM 902 \"web\" on server-a)\nHigh: Not in any backup job (VM 200 \"db\" on server-c)",
  "link": "http://hera.lan:8080/changes/42",
  "scan": { "id": 42, "startedAt": "2026-11-28T12:00:00.000Z", "status": "partial" },
  "items": [
    {
      "id": "3633843db0001604",
      "event": "server-failed",
      "about": "server",
      "severity": null,
      "was": null,
      "title": "Can't be reached",
      "server": "server-b",
      "target": null,
      "why": null,
      "link": "http://hera.lan:8080/setup"
    },
    {
      "id": "e2da5d9ae420736d",
      "event": "finding-new",
      "about": "finding",
      "severity": "high",
      "was": null,
      "title": "No recent backup",
      "server": "server-a",
      "target": "VM 902 \"web\"",
      "why": null,
      "link": "http://hera.lan:8080/guests/pve1/902"
    }
  ],
  "digest": null
}
```

| Field | |
|---|---|
| `schema` | Always `hera-pve.notification.v1` for this layout. A change that breaks it gets a new name. |
| `kind` | `scan`, `digest` (the weekly summary) or `test` (the Send test button). |
| `title`, `text` | Ready-made text, the same as ntfy and Discord show. Use these if you only want to forward a message. |
| `link` | The HERA-PVE page for the whole notification, or `null` without a HERA-PVE address. |
| `scan` | The scan that caused it; `null` for a test. `status` is `ok`, `partial` (some servers failed) or `failed`. |
| `items[].id` | Stable for the same finding or server, so you can match a `resolved` item to the `finding-new` one before it. |
| `items[].event` | `finding-new`, `backup-failed`, `server-failed` or `resolved`. |
| `items[].about` | `finding` or `server`. |
| `items[].severity` | `critical`, `high`, `medium` or `low` for a finding; `null` for a server. |
| `items[].was` | For a finding that got worse, its severity at the scan before; otherwise `null`. |
| `items[].title` | The finding's title, or for a server what went wrong ("Token rejected", "Can't be reached", "Token isn't read-only", "Needs attention in Setup", "Timed out", "Scan failed", "Scanning again"). |
| `items[].server` | The server's name in HERA-PVE. |
| `items[].target` | The guest, node or storage, such as `VM 902 "web"`; `null` for a server or an IP address. |
| `items[].why` | The why-it-matters line with details on; otherwise `null`. |
| `items[].link` | The page about this item, or `null`. |
| `digest` | For `kind: "digest"`: `{ "findings": { "critical": 0, "high": 3, "medium": 6, "low": 14 }, "muted": 1, "servers": 4, "failing": 0 }`. Otherwise `null`. |

Fields are always present; they're `null` when they don't apply.

### n8n

Add a **Webhook** node with HTTP method `POST`, and use its production URL as the target. To protect it, set the node's authentication to *Header Auth* with the name `Authorization` and a value such as `Bearer <a long random string>`, and enter that same value in HERA-PVE's Authorization header field. In later nodes, `{{ $json.body.title }}` is the summary and `{{ $json.body.items }}` the list.

### Home Assistant

Create an automation with a **Webhook** trigger, allowing `POST`, and use `http://<home assistant>:8123/api/webhook/<webhook id>` as the target. The webhook id works like a password, so make it long and random. In the automation, `trigger.json.title` is the summary, and you can branch on `trigger.json.items[0].severity`.

## ntfy

HERA-PVE publishes as JSON to the server's root, with:

- `title`: one item's line, or a count such as "2 new findings, 1 failed backup";
- `message`: one line per item (up to 15, then "And N more"), with the why line under each when details are on;
- `priority`: 5 when something is critical, 4 for high or a server that can't be scanned, 3 for medium, 2 for fixes and the weekly summary;
- `tags`: an emoji tag (`rotating_light`, `warning`, `electric_plug`, `white_check_mark`, `bar_chart`) and `hera-pve`;
- `click`, and an *Open HERA-PVE* button, when the HERA-PVE address is set.

On ntfy.sh, anyone who knows a topic can read it. Use a long random topic, or reserve one and add an access token. A self-hosted ntfy on your LAN works over plain http, with a warning.

## Discord

In the channel, open **Edit Channel → Integrations → Webhooks**, create a webhook, and copy its URL. Each item becomes an embed colored by severity and linked to its HERA-PVE page; more than 10 items end with an "And N more" embed. Names are escaped so they can't add formatting, and the message can't mention anyone.
