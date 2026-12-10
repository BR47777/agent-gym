"""Encrypted credential vault (B-3.1).

Provider API keys are encrypted at rest and are **never** handed back to a browser
or an agent prompt — only the server-side credential proxy may read a value. The
vault stores `name -> token`, where `token` is an authenticated ciphertext; `list`
returns names only.

Encryption is a keyset built from HMAC-SHA256 (standard library only, no native
build step):

    enc_key = sha256(master + "|enc")      mac_key = sha256(master + "|mac")
    keystream block i = HMAC_SHA256(enc_key, nonce || uint32_be(i))
    token = "bzv1:" + b64(nonce) + ":" + b64(ciphertext) + ":" + b64(tag)
    tag   = HMAC_SHA256(mac_key, nonce || ciphertext)

Passing an explicit `nonce` makes `encrypt` deterministic, so the two runtimes can
be pinned to a byte-identical golden fixture.

The Node twin is `agentui-node/src/vault.ts` — keep behaviour in sync.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import tempfile
from pathlib import Path

DEFAULT_FILE = "vault.json"
SCHEME = "bzv1"


class VaultError(ValueError):
    """Missing master key, wrong key, or a malformed token."""


def _b64e(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _b64d(text: str) -> bytes:
    try:
        return base64.b64decode(text.encode("ascii"), validate=True)
    except Exception as exc:  # noqa: BLE001 - normalise to one error type
        raise VaultError("malformed token") from exc


def _derive(master: str) -> tuple[bytes, bytes]:
    """Split the master secret into independent encryption and MAC keys."""
    enc = hashlib.sha256(f"{master}|enc".encode("utf-8")).digest()
    mac = hashlib.sha256(f"{master}|mac".encode("utf-8")).digest()
    return enc, mac


def _keystream(enc_key: bytes, nonce: bytes, length: int) -> bytes:
    """HMAC-SHA256 counter-mode keystream (block i = HMAC(enc, nonce || u32(i)))."""
    out = bytearray()
    counter = 0
    while len(out) < length:
        block = hmac.new(enc_key, nonce + counter.to_bytes(4, "big"), hashlib.sha256).digest()
        out.extend(block)
        counter += 1
    return bytes(out[:length])


def _tag(mac_key: bytes, nonce: bytes, ciphertext: bytes) -> bytes:
    return hmac.new(mac_key, nonce + ciphertext, hashlib.sha256).digest()


def encrypt(value: str, *, master: str, nonce: bytes | None = None) -> str:
    """Encrypt one secret to an authenticated token string."""
    if not master:
        raise VaultError("BAZAI_VAULT_KEY is required")
    enc_key, mac_key = _derive(master)
    nonce = os.urandom(12) if nonce is None else nonce
    if len(nonce) != 12:
        raise VaultError("nonce must be 12 bytes")
    plaintext = value.encode("utf-8")
    ciphertext = bytes(p ^ k for p, k in zip(plaintext, _keystream(enc_key, nonce, len(plaintext))))
    return f"{SCHEME}:{_b64e(nonce)}:{_b64e(ciphertext)}:{_b64e(_tag(mac_key, nonce, ciphertext))}"


def decrypt(token: str, *, master: str) -> str:
    """Decrypt a token produced by :func:`encrypt`; a wrong key or tamper raises."""
    if not master:
        raise VaultError("BAZAI_VAULT_KEY is required")
    parts = str(token).split(":")
    if len(parts) != 4 or parts[0] != SCHEME:
        raise VaultError("malformed token")
    nonce, ciphertext, tag = _b64d(parts[1]), _b64d(parts[2]), _b64d(parts[3])
    enc_key, mac_key = _derive(master)
    if not hmac.compare_digest(tag, _tag(mac_key, nonce, ciphertext)):
        raise VaultError("wrong key or tampered token")
    plaintext = bytes(c ^ k for c, k in zip(ciphertext, _keystream(enc_key, nonce, len(ciphertext))))
    return plaintext.decode("utf-8")


class Vault:
    """A `name -> encrypted token` store; values never leave the server."""

    def __init__(self, path: str | Path | None = None, master: str | None = None) -> None:
        self.master = master if master is not None else os.environ.get("BAZAI_VAULT_KEY", "")
        if not self.master:
            raise VaultError("BAZAI_VAULT_KEY is required")
        self.path = Path(path or os.environ.get("BAZAI_VAULT_FILE", DEFAULT_FILE))
        self._entries: dict[str, str] = self._load()

    def _load(self) -> dict[str, str]:
        if not self.path.exists():
            return {}
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            return {}
        entries = raw.get("entries") if isinstance(raw, dict) else None
        return dict(entries) if isinstance(entries, dict) else {}

    def _save(self) -> None:
        payload = json.dumps({"schema": 1, "entries": self._entries}, sort_keys=True,
                             separators=(",", ":"), ensure_ascii=False)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=str(self.path.parent), prefix=".vault-", suffix=".tmp")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(payload)
                fh.flush()
                os.fsync(fh.fileno())
            os.replace(tmp, self.path)
        finally:
            if os.path.exists(tmp):
                os.unlink(tmp)

    def put(self, name: str, value: str) -> dict:
        """Encrypt `value` and (re)store it under `name`."""
        name = str(name or "").strip()
        if not name:
            raise VaultError("name is required")
        self._entries[name] = encrypt(str(value), master=self.master)
        self._save()
        return {"name": name}

    def get(self, name: str) -> str | None:
        """Internal only — used by the credential proxy; never returned by the API."""
        token = self._entries.get(str(name))
        return decrypt(token, master=self.master) if token else None

    def has(self, name: str) -> bool:
        return str(name) in self._entries

    def list(self) -> list[str]:
        """The credential names only — never the values."""
        return sorted(self._entries)

    def delete(self, name: str) -> dict:
        existed = self._entries.pop(str(name), None) is not None
        if existed:
            self._save()
        return {"deleted": existed}
