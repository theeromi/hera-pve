import { formatChangesText } from "../changes/format.ts";
import { listScans } from "../db/scans.ts";
import { changesFor } from "../service.ts";
import { openDb } from "./common.ts";

// `pnpm changes [scanId]`: what changed between a scan (default: the newest) and the one before it.

const db = openDb();
const arg = process.argv[2];
const id = arg ? Number(arg) : listScans(db, 1)[0]?.id;
if (id === undefined || !Number.isInteger(id)) {
  console.error(arg ? `"${arg}" isn't a scan id. Run \`pnpm scans\` to list them.` : "No scans yet. Run `pnpm scan` first.");
  process.exit(1);
}
const changes = changesFor(db, id);
db.close();
console.log(changes ? `Scan #${id}. ${formatChangesText(changes)}` : `Scan #${id} is the first one, so there's nothing to compare with.`);
