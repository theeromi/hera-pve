import { PRODUCT_NAME } from "../product.ts";
import { resetLogin } from "../server/auth.ts";
import { openDb } from "./common.ts";

// Forgot the login? Shows the username and sets a new temporary password.
// In Docker: docker exec hera-pve node src/cli/reset-login.ts

const db = openDb();
const reset = await resetLogin(db);
db.close();

if (!reset) {
  console.log(`${PRODUCT_NAME} has no account yet. Open the web UI and create one with the setup code it printed at startup (docker compose logs hera-pve).`);
} else {
  console.log(
    [
      `${PRODUCT_NAME} login reset.`,
      "",
      `  Username: ${reset.username}`,
      `  Password: ${reset.password}`,
      "",
      "Log in with these, then set your own password under Settings → Account.",
      "Every existing session was logged out. If the login page says there were too many attempts, wait 15 minutes or restart HERA-PVE.",
    ].join("\n"),
  );
}
