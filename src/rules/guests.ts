import { agentEnabled } from "../collect/scan-connection.ts";
import type { Raw } from "../snapshot.ts";
import { cliFor, formatBytes, formatDate, guestDisks, guestTarget, onHost } from "./lab.ts";
import { makeFinding, type Rule } from "./types.ts";
import { shellArg } from "./shell.ts";

// Patterns for things that shouldn't live in VM notes. Findings name the
// pattern and line number, never the matched text.
const SECRET_PATTERNS: Array<{ label: string; re: RegExp }> = [
  { label: "a password", re: /\b(pass(word|wd)?|pwd|passphrase)\b\s*[:=]\s*\S+/i },
  { label: "an API key, token or secret", re: /\b(api[_-]?key|api[_-]?token|access[_-]?key|token|secret)\b\s*[:=]\s*\S{8,}/i },
  { label: "a private key", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: "an AWS access key", re: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "a GitHub token", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/ },
  { label: "a Slack token", re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/ },
  { label: "an AI provider API key", re: /\bsk-(ant-)?[A-Za-z0-9_-]{20,}/ },
  { label: "a Tailscale auth key", re: /\btskey-[A-Za-z0-9-]{10,}/ },
  { label: "credentials inside a URL", re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s@/]+@/i },
];

export const secretInNotes: Rule = {
  id: "secret-in-notes",
  title: "Possible secret in notes",
  run({ lab }) {
    return lab.connections.flatMap((conn) =>
      conn.guests.flatMap((guest) => {
        const notes = typeof guest.config?.description === "string" ? guest.config.description : "";
        const hits = notes.split("\n").flatMap((line, i) =>
          SECRET_PATTERNS.filter((p) => p.re.test(line)).map((p) => `Line ${i + 1} looks like it contains ${p.label}.`),
        );
        if (hits.length === 0) return [];
        return [
          makeFinding(this, "high", guestTarget(conn, guest), {
            summary: `The notes appear to contain ${hits.length === 1 ? "a secret" : `${hits.length} secrets`}.`,
            why: "Notes are readable by anyone with audit access, and they're copied into every backup of this guest.",
            details: [...new Set(hits)],
            steps: [
              "Move the secret into a password manager.",
              "Rotate it (change the password or revoke the key): older backups still contain the notes.",
              "Then edit the notes: select the guest → Summary → Notes → Edit, and remove it.",
            ],
          }),
        ];
      }),
    );
  },
};

export const guestAgentNotRunning: Rule = {
  id: "guest-agent-not-running",
  title: "Guest agent not running",
  run({ lab }) {
    return lab.connections.flatMap((conn) =>
      lab.guests(conn).flatMap((guest) => {
        if (guest.type !== "qemu" || guest.status !== "running" || !guest.config) return [];
        const off = !agentEnabled(guest.config.agent);
        const silent = !off && guest.agent?.status === "not-responding";
        if (!off && !silent) return [];
        return [
          makeFinding(this, "medium", guestTarget(conn, guest), {
            summary: off ? "The QEMU guest agent is turned off in the VM's options." : "The guest agent is enabled but isn't answering.",
            why: "Without it Proxmox can't see the VM's IP addresses, shut it down cleanly, or freeze its filesystem for consistent backups.",
            details: silent && guest.agent?.reason ? [`Proxmox said: ${guest.agent.reason}`] : [],
            steps: [
              "Install and start the agent inside the VM (Windows: install the VirtIO guest tools).",
              ...(off ? ["Enable it in the VM options, then fully stop and start the VM; a reboot from inside the guest doesn't add the device."] : []),
            ],
            commands: [
              { where: "Inside the VM (Debian or Ubuntu)", lines: ["apt install qemu-guest-agent", "systemctl enable --now qemu-guest-agent"] },
              ...(off
                ? [{ where: onHost(conn, guest.node), lines: [`qm set ${guest.vmid} --agent enabled=1`, `qm shutdown ${guest.vmid} && qm start ${guest.vmid}`] }]
                : []),
            ],
          }),
        ];
      }),
    );
  },
};

export const oldSnapshot: Rule = {
  id: "old-snapshot",
  title: "Old snapshot",
  run({ lab, thresholds, now }) {
    return lab.connections.flatMap((conn) =>
      conn.guests.flatMap((guest) => {
        const old = (guest.snapshots ?? []).filter(
          (s: Raw) => typeof s.snaptime === "number" && now - s.snaptime > thresholds.snapshotMaxAgeDays * 86_400,
        );
        if (old.length === 0) return [];
        const ages = old.map((s) => `"${s.name}" from ${formatDate(Number(s.snaptime))} (${Math.floor((now - Number(s.snaptime)) / 86_400)} days)${s.vmstate ? ", includes RAM state" : ""}`);
        return [
          makeFinding(this, "medium", guestTarget(conn, guest), {
            summary: `${old.length} snapshot${old.length > 1 ? "s are" : " is"} older than ${thresholds.snapshotMaxAgeDays} days.`,
            why: "Snapshots aren't backups: they live on the same disk, keep growing as data changes, and slow the guest down.",
            details: ages,
            steps: ["Delete the ones you no longer need. If you want to keep that state, take a backup instead."],
            commands: [{ where: onHost(conn, guest.node), lines: old.map((s) => `${cliFor(guest)} delsnapshot ${guest.vmid} ${shellArg(String(s.name))}`) }],
          }),
        ];
      }),
    );
  },
};

export const onbootOff: Rule = {
  id: "onboot-off",
  title: "Start at boot off",
  run({ lab }) {
    return lab.connections.flatMap((conn) =>
      lab.guests(conn).flatMap((guest) => {
        if (guest.status !== "running" || !guest.config || guest.config.onboot === 1) return [];
        return [
          makeFinding(this, "low", guestTarget(conn, guest), {
            summary: "Running now, but won't start again after the host reboots.",
            why: "After a power cut or a kernel update, this service stays down until someone notices.",
            commands: [{ where: onHost(conn, guest.node), lines: [`${cliFor(guest)} set ${guest.vmid} --onboot 1`] }],
          }),
        ];
      }),
    );
  },
};

export const stoppedGuestUsingDisk: Rule = {
  id: "stopped-guest-disk",
  title: "Stopped guest using disk",
  run({ lab }) {
    const found = lab.connections.flatMap((conn) =>
      lab.guests(conn).flatMap((guest) => {
        if (guest.status !== "stopped") return [];
        const disks = guestDisks(guest);
        const bytes = disks.reduce((sum, d) => sum + d.bytes, 0) || Number(guest.resource.maxdisk ?? 0);
        if (bytes === 0) return [];
        const last = lab.newestOk(conn, guest);
        return [
          {
            bytes,
            finding: makeFinding(this, "low", guestTarget(conn, guest), {
              summary: `Stopped, but holds ${formatBytes(bytes)} of allocated disk.`,
              why: "Forgotten guests take space from the ones you use, and nobody keeps them patched.",
              details: [
                ...(disks.length ? [`Disks: ${disks.map((d) => `${d.key} ${formatBytes(d.bytes)} on ${d.storage ?? "?"}`).join(", ")}.`] : []),
                last ? `Last backup: ${formatDate(last.taskStart)}.` : `No backup in the last ${lab.historyDays} days.`,
              ],
              steps: [
                "Confirm nobody needs it.",
                "Take one final backup, then remove it. The destroy command is permanent.",
              ],
              commands: [
                {
                  where: onHost(conn, guest.node),
                  lines: [`vzdump ${guest.vmid} --storage ${shellArg(lab.backupStorageHint(conn, guest))}`, `${cliFor(guest)} destroy ${guest.vmid} --purge`],
                },
              ],
            }),
          },
        ];
      }),
    );
    return found.sort((a, b) => b.bytes - a.bytes).map((f) => f.finding);
  },
};

export const undocumentedGuest: Rule = {
  id: "undocumented-guest",
  title: "Undocumented guest",
  run({ lab, documented }) {
    return lab.connections.flatMap((conn) =>
      lab.guests(conn).flatMap((guest) => {
        const notes = typeof guest.config?.description === "string" ? guest.config.description.trim() : "";
        if (!guest.config || notes !== "" || documented.has(`${conn.id}:${guest.vmid}`)) return [];
        return [
          makeFinding(this, "low", guestTarget(conn, guest), {
            summary: "Has no notes saying what it's for.",
            why: "When it breaks at 2 a.m., or someone else has to restore it, nobody knows what it does or who depends on it.",
            steps: ["Add a one-line purpose: select the guest → Summary → Notes → Edit."],
            commands: [{ where: onHost(conn, guest.node), lines: [`${cliFor(guest)} set ${guest.vmid} --description 'What it runs, who uses it'`] }],
          }),
        ];
      }),
    );
  },
};
