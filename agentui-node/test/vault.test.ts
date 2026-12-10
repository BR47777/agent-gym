/**
 * Tests for the Node encrypted credential vault (`src/vault.ts`, B-3.1).
 *
 * Mirrors the Python suite in `agentui/tests/test_vault.py`, asserted against the
 * shared golden fixture `tests/fixtures/vault_golden.json`.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";

import { DEFAULT_FILE, SCHEME, Vault, VaultError, decrypt, encrypt } from "../src/vault.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GOLDEN = JSON.parse(
  readFileSync(path.resolve(__dirname, "..", "..", "tests", "fixtures", "vault_golden.json"), "utf-8"),
);

function tmpDir(): string {
  return mkdtempSync(path.join(tmpdir(), "agym-vault-"));
}

function makeVault(dir: string): Vault {
  return new Vault({ path: path.join(dir, "vault.json"), master: GOLDEN.master });
}

// --------------------------------------------------------------------------- //
// Deterministic cipher (golden fixture)                                        //
// --------------------------------------------------------------------------- //
test("vault: scheme matches the golden fixture", () => {
  assert.equal(SCHEME, GOLDEN.scheme);
  assert.equal(DEFAULT_FILE, "vault.json");
});

test("vault: encrypt is deterministic and matches the golden fixture", () => {
  for (const c of GOLDEN.cases) {
    const nonce = Buffer.from(c.nonce_hex, "hex");
    const token = encrypt(c.plaintext, { master: GOLDEN.master, nonce });
    assert.equal(token, c.token);
    assert.equal(decrypt(token, GOLDEN.master), c.plaintext);
  }
});

test("vault: ciphertext hides the plaintext", () => {
  assert.ok(!GOLDEN.cases[0].token.includes(GOLDEN.cases[0].plaintext));
});

test("vault: a wrong master key fails", () => {
  assert.throws(() => decrypt(GOLDEN.cases[0].token, GOLDEN.wrong_master), VaultError);
});

test("vault: a tampered token fails", () => {
  const parts = GOLDEN.cases[0].token.split(":");
  parts[2] = parts[2].slice(0, -2) + "AA";
  assert.throws(() => decrypt(parts.join(":"), GOLDEN.master), VaultError);
});

test("vault: a malformed token fails", () => {
  assert.throws(() => decrypt("not-a-token", GOLDEN.master), VaultError);
  assert.throws(() => decrypt("bzv2:a:b:c", GOLDEN.master), VaultError);
});

test("vault: a missing master key is rejected", () => {
  assert.throws(() => encrypt("x", { master: "" }), VaultError);
  assert.throws(() => decrypt(GOLDEN.cases[0].token, ""), VaultError);
});

test("vault: a bad nonce length is rejected", () => {
  assert.throws(() => encrypt("x", { master: GOLDEN.master, nonce: Buffer.from("short") }), VaultError);
});

// --------------------------------------------------------------------------- //
// Vault store                                                                   //
// --------------------------------------------------------------------------- //
test("vault: requires a master key", () => {
  const saved = process.env.BAZAI_VAULT_KEY;
  delete process.env.BAZAI_VAULT_KEY;
  try {
    assert.throws(() => new Vault({ path: path.join(tmpDir(), "vault.json") }), VaultError);
  } finally {
    if (saved !== undefined) process.env.BAZAI_VAULT_KEY = saved;
  }
});

test("vault: put / list / delete", () => {
  const v = makeVault(tmpDir());
  assert.deepEqual(v.list(), []);
  v.put("OPENAI_API_KEY", "sk-secret-1");
  v.put("NEBIUS_API_KEY", "nb-secret-2");
  assert.deepEqual(v.list(), ["NEBIUS_API_KEY", "OPENAI_API_KEY"]);
  assert.equal(v.has("OPENAI_API_KEY"), true);
  assert.equal(v.has("MISSING"), false);
  assert.deepEqual(v.delete("OPENAI_API_KEY"), { deleted: true });
  assert.deepEqual(v.list(), ["NEBIUS_API_KEY"]);
  assert.deepEqual(v.delete("OPENAI_API_KEY"), { deleted: false });
});

test("vault: get round-trips and is not listed", () => {
  const v = makeVault(tmpDir());
  v.put("OPENAI_API_KEY", "sk-secret-1");
  assert.equal(v.get("OPENAI_API_KEY"), "sk-secret-1");
  assert.equal(v.get("MISSING"), null);
  assert.deepEqual(v.list(), ["OPENAI_API_KEY"]);
});

test("vault: a blank name is rejected", () => {
  assert.throws(() => makeVault(tmpDir()).put("   ", "x"), VaultError);
});

test("vault: values are encrypted on disk", () => {
  const dir = tmpDir();
  makeVault(dir).put("OPENAI_API_KEY", "sk-secret-1");
  const raw = readFileSync(path.join(dir, "vault.json"), "utf-8");
  assert.ok(!raw.includes("sk-secret-1"));
  assert.ok(raw.includes("OPENAI_API_KEY"));
});

test("vault: persists across instances", () => {
  const dir = tmpDir();
  makeVault(dir).put("OPENAI_API_KEY", "sk-secret-1");
  const reopened = makeVault(dir);
  assert.equal(reopened.get("OPENAI_API_KEY"), "sk-secret-1");
  assert.deepEqual(reopened.list(), ["OPENAI_API_KEY"]);
});

test("vault: re-put overwrites", () => {
  const v = makeVault(tmpDir());
  v.put("OPENAI_API_KEY", "sk-old");
  v.put("OPENAI_API_KEY", "sk-new");
  assert.equal(v.get("OPENAI_API_KEY"), "sk-new");
  assert.deepEqual(v.list(), ["OPENAI_API_KEY"]);
});
