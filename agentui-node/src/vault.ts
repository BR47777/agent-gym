/**
 * Encrypted credential vault (B-3.1) — Node twin of `agentui/vault.py`.
 * Keep behaviour in sync.
 *
 * Provider API keys are encrypted at rest and are **never** handed back to a
 * browser or an agent prompt — only the server-side credential proxy may read a
 * value. The vault stores `name -> token`, where `token` is an authenticated
 * ciphertext; `list` returns names only.
 *
 * Encryption is a keyset built from HMAC-SHA256 (node:crypto only):
 *
 *   enc_key = sha256(master + "|enc")      mac_key = sha256(master + "|mac")
 *   keystream block i = HMAC_SHA256(enc_key, nonce || uint32_be(i))
 *   token = "bzv1:" + b64(nonce) + ":" + b64(ciphertext) + ":" + b64(tag)
 *   tag   = HMAC_SHA256(mac_key, nonce || ciphertext)
 *
 * Passing an explicit `nonce` makes `encrypt` deterministic, so the two runtimes
 * can be pinned to a byte-identical golden fixture.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DEFAULT_FILE = "vault.json";
export const SCHEME = "bzv1";

/** Missing master key, wrong key, or a malformed token. */
export class VaultError extends Error {}

function derive(master: string): { enc: Buffer; mac: Buffer } {
  const enc = crypto.createHash("sha256").update(`${master}|enc`, "utf-8").digest();
  const mac = crypto.createHash("sha256").update(`${master}|mac`, "utf-8").digest();
  return { enc, mac };
}

/** HMAC-SHA256 counter-mode keystream (block i = HMAC(enc, nonce || u32(i))). */
function keystream(encKey: Buffer, nonce: Buffer, length: number): Buffer {
  const blocks: Buffer[] = [];
  let counter = 0;
  let total = 0;
  while (total < length) {
    const ctr = Buffer.alloc(4);
    ctr.writeUInt32BE(counter >>> 0, 0);
    const block = crypto.createHmac("sha256", encKey).update(Buffer.concat([nonce, ctr])).digest();
    blocks.push(block);
    total += block.length;
    counter += 1;
  }
  return Buffer.concat(blocks).subarray(0, length);
}

function tag(macKey: Buffer, nonce: Buffer, ciphertext: Buffer): Buffer {
  return crypto.createHmac("sha256", macKey).update(Buffer.concat([nonce, ciphertext])).digest();
}

/** Encrypt one secret to an authenticated token string. */
export function encrypt(value: string, opts: { master: string; nonce?: Buffer }): string {
  if (!opts.master) throw new VaultError("BAZAI_VAULT_KEY is required");
  const { enc, mac } = derive(opts.master);
  const nonce = opts.nonce ?? crypto.randomBytes(12);
  if (nonce.length !== 12) throw new VaultError("nonce must be 12 bytes");
  const plaintext = Buffer.from(value, "utf-8");
  const ks = keystream(enc, nonce, plaintext.length);
  const ciphertext = Buffer.alloc(plaintext.length);
  for (let i = 0; i < plaintext.length; i++) ciphertext[i] = plaintext[i] ^ ks[i];
  const t = tag(mac, nonce, ciphertext);
  return `${SCHEME}:${nonce.toString("base64")}:${ciphertext.toString("base64")}:${t.toString("base64")}`;
}

/** Decrypt a token produced by {@link encrypt}; a wrong key or tamper raises. */
export function decrypt(token: string, master: string): string {
  if (!master) throw new VaultError("BAZAI_VAULT_KEY is required");
  const parts = String(token).split(":");
  if (parts.length !== 4 || parts[0] !== SCHEME) throw new VaultError("malformed token");
  const nonce = Buffer.from(parts[1], "base64");
  const ciphertext = Buffer.from(parts[2], "base64");
  const givenTag = Buffer.from(parts[3], "base64");
  const { enc, mac } = derive(master);
  const expected = tag(mac, nonce, ciphertext);
  if (givenTag.length !== expected.length || !crypto.timingSafeEqual(givenTag, expected)) {
    throw new VaultError("wrong key or tampered token");
  }
  const ks = keystream(enc, nonce, ciphertext.length);
  const plaintext = Buffer.alloc(ciphertext.length);
  for (let i = 0; i < ciphertext.length; i++) plaintext[i] = ciphertext[i] ^ ks[i];
  return plaintext.toString("utf-8");
}

/** A `name -> encrypted token` store; values never leave the server. */
export class Vault {
  master: string;
  filePath: string;
  private entries: Record<string, string>;

  constructor(opts: { path?: string; master?: string } = {}) {
    this.master = opts.master ?? process.env.BAZAI_VAULT_KEY ?? "";
    if (!this.master) throw new VaultError("BAZAI_VAULT_KEY is required");
    this.filePath = String(opts.path || process.env.BAZAI_VAULT_FILE || DEFAULT_FILE);
    this.entries = this.load();
  }

  private load(): Record<string, string> {
    if (!fs.existsSync(this.filePath)) return {};
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, "utf-8"));
      const entries = raw && typeof raw === "object" ? raw.entries : null;
      return entries && typeof entries === "object" ? { ...entries } : {};
    } catch {
      return {};
    }
  }

  private save(): void {
    const payload = JSON.stringify({ schema: 1, entries: this.entries });
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `.vault-${crypto.randomBytes(6).toString("hex")}.tmp`);
    const fd = fs.openSync(tmp, "w");
    try {
      fs.writeSync(fd, payload);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.filePath);
  }

  /** Encrypt `value` and (re)store it under `name`. */
  put(name: string, value: string): { name: string } {
    const key = String(name ?? "").trim();
    if (!key) throw new VaultError("name is required");
    this.entries[key] = encrypt(String(value), { master: this.master });
    this.save();
    return { name: key };
  }

  /** Internal only — used by the credential proxy; never returned by the API. */
  get(name: string): string | null {
    const token = this.entries[String(name)];
    return token ? decrypt(token, this.master) : null;
  }

  has(name: string): boolean {
    return String(name) in this.entries;
  }

  /** The credential names only — never the values. */
  list(): string[] {
    return Object.keys(this.entries).sort();
  }

  delete(name: string): { deleted: boolean } {
    const key = String(name);
    const existed = key in this.entries;
    delete this.entries[key];
    if (existed) this.save();
    return { deleted: existed };
  }
}
