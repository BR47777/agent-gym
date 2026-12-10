"""Tests for the Voice Intelligence engine (`agentui/voice_engine.py`).

Covers evaluation, the multilingual benchmark, the consent/provenance registry,
two-channel capture and the annotation pipeline. The pure `evaluate` /
`benchmark` / `check` functions are asserted against the shared golden fixture in
`test_parity.py`, so this module focuses on behaviour over the store.
"""
import sys
from pathlib import Path

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import voice_engine as ve  # noqa: E402


def _conversation(language="en"):
    """A balanced four-turn exchange (matching the healthy English case)."""
    return {
        "agent_id": "voice-agent",
        "language": language,
        "turns": [
            {"speaker": "user", "channel": 0, "start_ms": 0, "end_ms": 1200,
             "text": "book a table", "asr_confidence": 0.95},
            {"speaker": "agent", "channel": 1, "start_ms": 1350, "end_ms": 2600,
             "text": "For how many?", "asr_confidence": 0.9},
            {"speaker": "user", "channel": 0, "start_ms": 2750, "end_ms": 3900,
             "text": "Four at eight", "asr_confidence": 0.92},
            {"speaker": "agent", "channel": 1, "start_ms": 4050, "end_ms": 5400,
             "text": "Confirmed", "asr_confidence": 0.93},
        ],
    }


# --------------------------------------------------------------------------- #
# Evaluation                                                                   #
# --------------------------------------------------------------------------- #
def test_evaluate_healthy_conversation():
    result = ve.evaluate(_conversation())
    assert result["agent_id"] == "voice-agent"
    assert result["language"] == "en"
    assert result["passed"] is True
    assert result["score"] == 0.94
    assert result["metrics"]["turns"] == 4
    assert result["metrics"]["interruptions"] == 0
    assert set(result["dimensions"]) == set(ve.DIMENSIONS)
    assert result["diagnosis"]["dimension"] == "latency"


def test_evaluate_flags_latency_bound():
    # Agent takes 2 s to start speaking after the user stops (above the 1.2 s target).
    conv = {
        "agent_id": "slow-agent",
        "language": "en",
        "turns": [
            {"speaker": "user", "channel": 0, "start_ms": 0, "end_ms": 1000,
             "text": "book a table", "asr_confidence": 0.95},
            {"speaker": "agent", "channel": 1, "start_ms": 3000, "end_ms": 4000,
             "text": "For how many?", "asr_confidence": 0.95},
        ],
    }
    result = ve.evaluate(conv)
    assert result["passed"] is False
    assert result["diagnosis"]["dimension"] == "latency"
    assert "average response gap above target" in result["diagnosis"]["evidence"]


def test_evaluate_flags_accent_bound():
    conv = _conversation()
    conv["turns"][0]["asr_confidence"] = 0.42
    conv["turns"][2]["asr_confidence"] = 0.38
    result = ve.evaluate(conv)
    assert result["diagnosis"]["dimension"] == "accent_robustness"
    assert result["metrics"]["accent_robustness"] == 0.4


def test_evaluate_counts_code_switching():
    conv = _conversation(language="te")
    conv["turns"][0]["lang"] = "te"
    conv["turns"][1]["lang"] = "en"
    conv["turns"][2]["lang"] = "te"
    conv["turns"][3]["lang"] = "en"
    result = ve.evaluate(conv)
    assert result["metrics"]["code_switched_turns"] == 2


def test_evaluate_empty_conversation_is_not_a_crash():
    result = ve.evaluate({})
    assert result["metrics"]["turns"] == 0
    assert result["passed"] is False
    assert result["diagnosis"]["dimension"] == "turn_taking"


# --------------------------------------------------------------------------- #
# Benchmark (per-language scoreboard)                                          #
# --------------------------------------------------------------------------- #
def test_benchmark_groups_by_language():
    cases = [_conversation("en"), _conversation("en"), _conversation("te")]
    bench = ve.benchmark(cases)
    assert bench["ok"] is True
    assert bench["runs"] == 3
    by_lang = {r["language"]: r for r in bench["languages"]}
    assert set(by_lang) == {"en", "te"}
    assert by_lang["en"]["runs"] == 2
    assert by_lang["te"]["label"] == "Telugu"
    assert [r["language"] for r in bench["languages"]] == ["te", "en"]  # canonical order


def test_benchmark_empty():
    bench = ve.benchmark([])
    assert bench == {"ok": True, "languages": [], "runs": 0, "avg_score": None, "pass_rate": 0.0}


# --------------------------------------------------------------------------- #
# Consent / provenance registry                                                #
# --------------------------------------------------------------------------- #
def test_consent_grant_check_revoke(tmp_path):
    path = str(tmp_path / "voice.json")
    entry = ve.grant({"subject": "s1", "scopes": ["recording", "transcription", "training"]}, path)
    assert entry["status"] == "active"
    assert entry["prev_hash"] == "genesis"
    assert entry["scopes"] == ["recording", "transcription", "training"]
    assert entry["hash"]

    ok = ve.check([entry["id"]], ["recording", "transcription", "training"], path)
    assert ok["ok"] is True
    assert ok["missing"] == []

    missing = ve.check([entry["id"]], ["recording", "voice_cloning"], path)
    assert missing["ok"] is False
    assert missing["missing"] == ["voice_cloning"]

    revoked = ve.revoke(entry["id"], "withdrawn", path)
    assert revoked["status"] == "revoked"
    after = ve.check([entry["id"]], ["recording"], path)
    assert after["ok"] is False
    assert after["missing"] == ["recording"]


def test_consent_scopes_are_canonical_and_deduped(tmp_path):
    path = str(tmp_path / "voice.json")
    entry = ve.grant({"subject": "s", "scopes": ["training", "recording", "recording", "bogus"]}, path)
    assert entry["scopes"] == ["recording", "training"]


def test_consent_expired_is_excluded(tmp_path):
    path = str(tmp_path / "voice.json")
    entry = ve.grant({"subject": "s", "scopes": ["recording"], "expires_at": "2000-01-01T00:00:00Z"}, path)
    res = ve.check([entry["id"]], ["recording"], path)
    assert res["ok"] is False
    assert res["expired"] == [entry["id"]]


def test_consent_hash_chain(tmp_path):
    path = str(tmp_path / "voice.json")
    first = ve.grant({"subject": "a", "scopes": ["recording"]}, path)
    second = ve.grant({"subject": "b", "scopes": ["recording"]}, path)
    assert second["prev_hash"] == first["hash"]


def test_gate_reason_when_blocked(tmp_path):
    path = str(tmp_path / "voice.json")
    gate = ve.gate([], ["recording", "transcription"], path)
    assert gate["allowed"] is False
    assert gate["reason"] == "missing consent scopes: recording, transcription"


# --------------------------------------------------------------------------- #
# Two-channel capture                                                          #
# --------------------------------------------------------------------------- #
def _grant_pair(path):
    a = ve.grant({"subject": "a", "scopes": ["recording", "transcription"]}, path)
    b = ve.grant({"subject": "b", "scopes": ["recording", "transcription"]}, path)
    return a, b


def test_create_session_requires_two_participants(tmp_path):
    path = str(tmp_path / "voice.json")
    a, _ = _grant_pair(path)
    res = ve.create_session({"participants": [{"name": "a", "channel": 0, "consent_id": a["id"]}]}, path)
    assert res["ok"] is False
    assert "two participants" in res["error"]


def test_create_session_gated_on_consent(tmp_path):
    path = str(tmp_path / "voice.json")
    res = ve.create_session({"participants": [{"name": "a", "consent_id": "nope"}, {"name": "b", "consent_id": "nope"}]}, path)
    assert res["ok"] is False
    assert "recording" in res["error"]


def test_capture_finalize_emits_conversation(tmp_path):
    path = str(tmp_path / "voice.json")
    a, b = _grant_pair(path)
    created = ve.create_session({
        "agent_id": "cap-agent", "language": "te",
        "participants": [{"name": "a", "channel": 0, "consent_id": a["id"]},
                         {"name": "b", "channel": 1, "consent_id": b["id"]}],
    }, path)
    assert created["ok"] is True
    sid = created["session"]["id"]

    ve.add_utterance(sid, {"channel": 0, "speaker": "user", "start_ms": 0, "end_ms": 1200,
                           "text": "hi", "asr_confidence": 0.9}, path)
    ve.add_utterance(sid, {"channel": 1, "speaker": "agent", "start_ms": 1350, "end_ms": 2600,
                           "text": "hello", "asr_confidence": 0.9}, path)
    fin = ve.finalize_session(sid, path)
    assert fin["ok"] is True
    assert fin["session"]["status"] == "captured"
    assert fin["conversation"]["agent_id"] == "cap-agent"
    assert fin["conversation"]["language"] == "te"
    assert len(fin["conversation"]["turns"]) == 2


def test_finalize_requires_two_channels(tmp_path):
    path = str(tmp_path / "voice.json")
    a, b = _grant_pair(path)
    sid = ve.create_session({"participants": [
        {"name": "a", "channel": 0, "consent_id": a["id"]},
        {"name": "b", "channel": 1, "consent_id": b["id"]}]}, path)["session"]["id"]
    ve.add_utterance(sid, {"channel": 0, "speaker": "user", "start_ms": 0, "end_ms": 500}, path)
    res = ve.finalize_session(sid, path)
    assert res["ok"] is False
    assert "two channels" in res["error"]


# --------------------------------------------------------------------------- #
# Annotation pipeline                                                          #
# --------------------------------------------------------------------------- #
def test_annotation_advances_one_step_at_a_time(tmp_path):
    path = str(tmp_path / "voice.json")
    task = ve.create_task({"session_id": "s1", "language": "te"}, path)["task"]
    assert task["stage"] == "queued"

    step = ve.advance(task["id"], {"labels": {"diarization": "2-speaker"}}, path)
    assert step["ok"] is True
    assert step["task"]["stage"] == "transcribed"
    assert step["task"]["labels"] == {"diarization": "2-speaker"}

    skip = ve.advance(task["id"], {"to": "approved"}, path)
    assert skip["ok"] is False
    assert "one step" in skip["error"]


def test_annotation_summary_counts(tmp_path):
    path = str(tmp_path / "voice.json")
    t1 = ve.create_task({"language": "en"}, path)["task"]
    ve.create_task({"language": "en"}, path)
    ve.advance(t1["id"], {}, path)
    summary = ve.annotation_summary(path)
    assert summary["total"] == 2
    assert summary["stages"]["queued"] == 1
    assert summary["stages"]["transcribed"] == 1
    assert summary["stages"]["approved"] == 0


# --------------------------------------------------------------------------- #
# Meta                                                                         #
# --------------------------------------------------------------------------- #
def test_meta_shape():
    info = ve.meta()
    assert [m["key"] for m in info["languages"]] == ve.LANGUAGES
    assert [d["key"] for d in info["dimensions"]] == ve.DIMENSIONS
    assert [s["key"] for s in info["scopes"]] == ve.CONSENT_SCOPES
    assert info["stages"] == ve.STAGES
    assert info["marketplace"] is False
