"""Tests for the encrypted credential vault (`agentui/vault.py`, B-3.1).

The Node twin (`agentui-node/test/vault.test.ts`) asserts the same acceptance
criteria against the shared golden fixture `tests/fixtures/vault_golden.json`.
"""
import json
import sys
from pathlib import Path

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import pytest  # noqa: E402
import vault as vault_mod  # noqa: E402
from vault import Vault, VaultError, decrypt, encrypt  # noqa: E402

GOLDEN_PATH = Path(__file__).resolve().parents[2] / "tests" / "fixtures" / "vault_golden.json"
with open(GOLDEN_PATH, "r", encoding="utf-8") as fh:
    GOLDEN = json.load(fh)


# --------------------------------------------------------------------------- #
# Deterministic cipher (golden fixture)                                        #
# --------------------------------------------------------------------------- #
def test_scheme_matches_golden():
    assert vault_mod.SCHEME == GOLDEN["scheme"]
    assert vault_mod.DEFAULT_FILE == "vault.json"


def test_encrypt_is_deterministic_and_matches_golden():
    for case in GOLDEN["cases"]:
        token = encrypt(case["plaintext"], master=GOLDEN["master"], nonce=bytes.fromhex(case["nonce_hex"]))
        assert token == case["token"]
        assert decrypt(token, master=GOLDEN["master"]) == case["plaintext"]


def test_ciphertext_hides_the_plaintext():
    case = GOLDEN["cases"][0]
    assert case["plaintext"] not in case["token"]


def test_wrong_master_fails():
    case = GOLDEN["cases"][0]
    with pytest.raises(VaultError):
        decrypt(case["token"], master=GOLDEN["wrong_master"])


def test_tampered_token_fails():
    case = GOLDEN["cases"][0]
    parts = case["token"].split(":")
    parts[2] = parts[2][:-2] + "AA"
    with pytest.raises(VaultError):
        decrypt(":".join(parts), master=GOLDEN["master"])


def test_malformed_token_fails():
    with pytest.raises(VaultError):
        decrypt("not-a-token", master=GOLDEN["master"])
    with pytest.raises(VaultError):
        decrypt("bzv2:a:b:c", master=GOLDEN["master"])


def test_missing_master_is_rejected():
    with pytest.raises(VaultError):
        encrypt("x", master="")
    with pytest.raises(VaultError):
        decrypt(GOLDEN["cases"][0]["token"], master="")


def test_bad_nonce_length_is_rejected():
    with pytest.raises(VaultError):
        encrypt("x", master=GOLDEN["master"], nonce=b"short")


# --------------------------------------------------------------------------- #
# Vault store                                                                   #
# --------------------------------------------------------------------------- #
def _vault(tmp_path):
    return Vault(path=tmp_path / "vault.json", master=GOLDEN["master"])


def test_requires_a_master_key(tmp_path, monkeypatch):
    monkeypatch.delenv("BAZAI_VAULT_KEY", raising=False)
    with pytest.raises(VaultError):
        Vault(path=tmp_path / "vault.json")


def test_put_list_delete(tmp_path):
    v = _vault(tmp_path)
    assert v.list() == []
    v.put("OPENAI_API_KEY", "sk-secret-1")
    v.put("NEBIUS_API_KEY", "nb-secret-2")
    assert v.list() == ["NEBIUS_API_KEY", "OPENAI_API_KEY"]  # sorted names only
    assert v.has("OPENAI_API_KEY") is True
    assert v.has("MISSING") is False
    out = v.delete("OPENAI_API_KEY")
    assert out == {"deleted": True}
    assert v.list() == ["NEBIUS_API_KEY"]
    assert v.delete("OPENAI_API_KEY") == {"deleted": False}


def test_get_roundtrips_and_is_not_listed(tmp_path):
    v = _vault(tmp_path)
    v.put("OPENAI_API_KEY", "sk-secret-1")
    assert v.get("OPENAI_API_KEY") == "sk-secret-1"
    assert v.get("MISSING") is None
    assert v.list() == ["OPENAI_API_KEY"]  # names only


def test_blank_name_is_rejected(tmp_path):
    v = _vault(tmp_path)
    with pytest.raises(VaultError):
        v.put("   ", "x")


def test_values_are_encrypted_on_disk(tmp_path):
    v = _vault(tmp_path)
    v.put("OPENAI_API_KEY", "sk-secret-1")
    raw = (tmp_path / "vault.json").read_text(encoding="utf-8")
    assert "sk-secret-1" not in raw
    assert "OPENAI_API_KEY" in raw


def test_persists_across_instances(tmp_path):
    _vault(tmp_path).put("OPENAI_API_KEY", "sk-secret-1")
    reopened = _vault(tmp_path)
    assert reopened.get("OPENAI_API_KEY") == "sk-secret-1"
    assert reopened.list() == ["OPENAI_API_KEY"]


def test_reput_overwrites(tmp_path):
    v = _vault(tmp_path)
    v.put("OPENAI_API_KEY", "sk-old")
    v.put("OPENAI_API_KEY", "sk-new")
    assert v.get("OPENAI_API_KEY") == "sk-new"
    assert v.list() == ["OPENAI_API_KEY"]
