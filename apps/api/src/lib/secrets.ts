import { createCipheriv, createDecipheriv, createHmac, hkdfSync, randomBytes } from "node:crypto";

/** JSON with object keys sorted at every level, so a value hashes the same after a jsonb round trip. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v !== null && typeof v === "object")
    return `{${Object.entries(v)
      .filter(([, value]) => value !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, value]) => `${JSON.stringify(k)}:${canonical(value)}`)
      .join(",")}}`;
  return JSON.stringify(v ?? null);
}

/** Encrypts tool credentials (AES-256-GCM) and hashes call arguments (HMAC), with separate keys derived from SECRET_KEY. */
export class SecretBox {
  private readonly encryptionKey: Buffer;
  private readonly hashKey: Buffer;

  constructor(secretKey: string) {
    const derive = (use: string) => Buffer.from(hkdfSync("sha256", Buffer.from(secretKey, "base64"), "", `agent-permit/${use}`, 32));
    this.encryptionKey = derive("credentials");
    this.hashKey = derive("args");
  }

  /** `context` ties the ciphertext to its row: copied to another tool or workspace, it no longer decrypts. */
  encrypt(plain: string, context: string): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", this.encryptionKey, iv).setAAD(Buffer.from(context));
    const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64");
  }

  decrypt(sealed: string, context: string): string {
    const raw = Buffer.from(sealed, "base64");
    const decipher = createDecipheriv("aes-256-gcm", this.encryptionKey, raw.subarray(0, 12), { authTagLength: 16 })
      .setAAD(Buffer.from(context))
      .setAuthTag(raw.subarray(12, 28));
    return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
  }

  /** Keyed, so a short argument (a salary, a phone number) cannot be guessed back from the audit log. */
  hashArgs(args: unknown): string {
    return createHmac("sha256", this.hashKey).update(canonical(args)).digest("hex");
  }
}
