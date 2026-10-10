import { listScans } from "../db/scans.ts";
import { SEVERITIES } from "../rules/types.ts";
import { openDb, stamp } from "./common.ts";

// `pnpm scans`: the saved scan history, newest first.

const db = openDb();
const scans = listScans(db, Number(process.argv[2] ?? 20));
db.close();
if (scans.length === 0) {
  console.log("No scans yet. Run `pnpm scan` first.");
} else {
  for (const s of scans) {
    const guests = s.summary.connections.reduce((n, c) => n + c.guests, 0);
    const findings = SEVERITIES.map((sev) => `${s.summary.findings[sev]}${sev[0]}`).join(" ");
    console.log(`#${String(s.id).padEnd(4)} ${stamp(s.startedAt)}  ${s.trigger.padEnd(8)} ${s.status.padEnd(7)} ${guests} guests  findings ${findings}`);
  }
}
