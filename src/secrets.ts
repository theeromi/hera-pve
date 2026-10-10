import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Token secrets entered in the UI are stored encrypted (AES-256-GCM). The key
// comes from HERA_SECRET_KEY, or else a random key file in the data folder.
//
// With the key file, a copy of the database alone doesn't reveal tokens; a copy
// of the whole data folder does. Set HERA_SECRET_KEY (kept outside the data
// folder) to separate them.

const VERSION = "v1";

export interface SecretBox {
  encrypt(plain: string): string;
  decrypt(sealed: string): string;
  /** Where the key came from, for the startup log. */
  source: "env" | "file";
}

export function secretBox(dataDir: string, env: Record<string, string | undefined> = process.env): SecretBox {
  const fromEnv = env.HERA_SECRET_KEY?.trim();
  let key: Buffer;
  let source: SecretBox["source"];
  if (fromEnv) {
    if (fromEnv.length < 32) throw new Error("HERA_SECRET_KEY must be at least 32 characters. Generate one with: openssl rand -hex 32");
    key = createHash("sha256").update(fromEnv).digest();
    source = "env";
  } else {
    const file = join(dataDir, "secret.key");
    if (!existsSync(file)) writeFileSync(file, randomBytes(32).toString("base64"), { mode: 0o600, flag: "wx" });
    key = Buffer.from(readFileSync(file, "utf8").trim(), "base64");
    if (key.length !== 32) throw new Error(`${file} doesn't hold a 32-byte key. Delete it only if no servers have been added yet.`);
    source = "file";
  }

  return {
    source,
    encrypt(plain) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
      return `${VERSION}:${Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64")}`;
    },
    decrypt(sealed) {
      const [version, data] = sealed.split(":");
      if (version !== VERSION || !data) throw new Error("Unknown secret format.");
      const raw = Buffer.from(data, "base64");
      const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
      decipher.setAuthTag(raw.subarray(12, 28));
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
    },
  };
}
