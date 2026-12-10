"""Tests for the Music Studio engine (`agentui/music_engine.py`).

Covers the deterministic song planner, take evaluation, the provider payload
builder and the generation job queue. The pure `plan` / `evaluate` /
`provider_payload` functions are asserted against the shared golden fixture in
`test_parity.py`, so this module focuses on behaviour.
"""
import sys
from pathlib import Path

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import music_engine as me  # noqa: E402


# --------------------------------------------------------------------------- #
# Planning                                                                     #
# --------------------------------------------------------------------------- #
def test_plan_detects_genre_from_prompt():
    plan = me.plan("a cinematic epic trailer score")
    assert plan["genre"] == "cinematic"
    assert plan["musical_key"] == "G minor"
    assert plan["bpm"] == 96
    assert "cinematic" in plan["style_tags"]


def test_plan_style_overrides_prompt_keywords():
    assert me.plan("a chill song", style="jazz")["genre"] == "jazz"


def test_plan_style_accepts_a_label():
    assert me.plan("anything", style="Bollywood")["genre"] == "bollywood"


def test_plan_language_falls_back_to_english():
    assert me.plan("x", language="te")["language"] == "te"
    assert me.plan("x", language="fr")["language"] == "en"


def test_plan_clamps_duration():
    assert me.plan("x", duration_s=5)["duration_s"] == 30.0
    assert me.plan("x", duration_s=9999)["duration_s"] == 300.0
    assert me.plan("x")["duration_s"] == 120.0


def test_plan_seed_is_stable_and_prompt_specific():
    assert me.plan("same")["seed"] == me.plan("same")["seed"]
    assert me.plan("a")["seed"] != me.plan("b")["seed"]


def test_plan_section_timeline_is_contiguous():
    plan = me.plan("a pop song", duration_s=120)
    sections = plan["sections"]
    assert [s["label"] for s in sections] == ["intro", "verse 1", "chorus 1", "verse 2", "chorus 2"]
    assert sections[0]["start_s"] == 0.0
    assert sections[-1]["end_s"] == 120.0
    for left, right in zip(sections, sections[1:]):
        assert left["end_s"] == right["start_s"]


def test_plan_lyrics_scaffold():
    plan = me.plan("a pop song about love")
    assert [item["section"] for item in plan["lyrics"]] == \
        ["intro", "verse 1", "chorus 1", "verse 2", "chorus 2"]
    assert plan["lyrics"][0]["lines"] == ["[instrumental]"]
    assert plan["lyrics_text"].startswith("[intro]")
    assert "[chorus 1]" in plan["lyrics_text"]


# --------------------------------------------------------------------------- #
# Evaluation                                                                   #
# --------------------------------------------------------------------------- #
def test_evaluate_healthy_take_passes():
    result = me.evaluate({"dimensions": {
        "prompt_adherence": 0.9, "structure": 0.9, "mix_quality": 0.9,
        "intelligibility": 0.9, "novelty": 0.9}})
    assert result["passed"] is True
    assert result["score"] == 0.9


def test_evaluate_flags_lowest_dimension():
    result = me.evaluate({"dimensions": {
        "prompt_adherence": 0.9, "structure": 0.9, "mix_quality": 0.9,
        "intelligibility": 0.9, "novelty": 0.3}})
    assert result["passed"] is False
    assert result["diagnosis"]["dimension"] == "novelty"
    assert result["diagnosis"]["label"] == "Novelty"


def test_evaluate_empty_defaults_to_zero():
    result = me.evaluate({})
    assert result["score"] == 0.0
    assert result["passed"] is False


def test_evaluate_clamps_out_of_range():
    result = me.evaluate({"dimensions": {"prompt_adherence": 1.4, "novelty": -1}})
    assert result["dimensions"]["prompt_adherence"] == 1.0
    assert result["dimensions"]["novelty"] == 0.0


# --------------------------------------------------------------------------- #
# Provider payloads                                                            #
# --------------------------------------------------------------------------- #
def test_provider_payload_defaults_to_runpod():
    payload = me.provider_payload(me.plan("a pop song"))
    assert payload["provider"] == "runpod_yue2"
    assert payload["input"]["language"] == "en"
    assert "output_format" not in payload["input"]


def test_provider_payload_replicate_adds_mp3():
    payload = me.provider_payload(me.plan("a pop song"), "replicate_yue")
    assert payload["provider"] == "replicate_yue"
    assert payload["input"]["output_format"] == "mp3"


# --------------------------------------------------------------------------- #
# Generation queue                                                             #
# --------------------------------------------------------------------------- #
def test_create_job_requires_a_prompt(tmp_path):
    assert me.create_job({"prompt": "  "}, str(tmp_path / "music.json"))["ok"] is False


def test_create_job_plans_and_queues(tmp_path):
    path = str(tmp_path / "music.json")
    result = me.create_job({"prompt": "a lo-fi chill beat", "language": "en"}, path)
    assert result["ok"] is True
    job = result["job"]
    assert job["stage"] == "queued"
    assert job["plan"]["genre"] == "lo_fi"
    assert job["payload"]["provider"] == "runpod_yue2"
    assert me.load_jobs(path) == [job]


def test_advance_one_stage_at_a_time(tmp_path):
    path = str(tmp_path / "music.json")
    job = me.create_job({"prompt": "a pop song"}, path)["job"]
    assert me.advance(job["id"], {"to": "mixing"}, path)["ok"] is False
    assert me.advance(job["id"], None, path)["job"]["stage"] == "generating"
    assert me.advance(job["id"], {}, path)["job"]["stage"] == "mixing"
    ready = me.advance(job["id"], {"audio_url": "https://x/a.mp3"}, path)
    assert ready["job"]["stage"] == "ready"
    assert ready["job"]["audio_url"] == "https://x/a.mp3"
    assert me.advance(job["id"], {}, path)["ok"] is False


def test_advance_unknown_job(tmp_path):
    assert me.advance("nope", {}, str(tmp_path / "music.json"))["ok"] is False


def test_create_job_trims_to_max(tmp_path, monkeypatch):
    monkeypatch.setattr(me, "MAX_JOBS", 3)
    path = str(tmp_path / "music.json")
    for _ in range(5):
        me.create_job({"prompt": "a pop song"}, path)
    assert len(me.load_jobs(path)) == 3


def test_meta_shape():
    info = me.meta()
    assert [g["key"] for g in info["genres"]][:2] == ["pop", "rock"]
    assert [p["key"] for p in info["providers"]] == ["runpod_yue2", "replicate_yue"]
    assert info["stages"] == me.STAGES
    assert info["thresholds"]["score_low"] == 0.7
