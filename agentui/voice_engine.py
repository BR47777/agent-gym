"""BAZAI VOICE INTELLIGENCE — a small, dependency-free pilot engine for
multilingual conversational voice agents (Python runtime).

It does four things, matching the Voice Intelligence roadmap (the licensed
dataset marketplace is intentionally out of scope until demand is proven):

  1. Evaluation  — score a two-speaker conversation on the dimensions the
                   article calls out: interruptions, turn-taking, response
                   latency, accent robustness and conversational quality.
  2. Benchmark   — aggregate evaluations into a per-language scoreboard
                   (Telugu / Hindi / Urdu / English), counting code-switching.
  3. Consent     — a provenance registry. Every recording must carry explicit,
                   documented scopes (recording, transcription, training,
                   commercial licensing, voice cloning, retention) before it can
                   be captured or used. Permission to record is NOT permission
                   to sell or clone.
  4. Capture + annotation — two-channel capture sessions and a review pipeline
                   (queued → transcribed → diarized → labeled → reviewed →
                   approved).

Pure functions operate on plain dicts so the Python and Node runtimes can be
verified against the same golden fixtures (`tests/fixtures/voice_golden.json`).
"""
import hashlib
import json
import math
import os
import time
from typing import Any, Dict, List, Optional

VOICE_FILE = os.environ.get("AGENT_GYM_VOICE_FILE", "voice.json")
MAX_SESSIONS = 200

LANGUAGES = ["te", "hi", "ur", "en"]
LANGUAGES_META = [
    {"key": "te", "label": "Telugu", "script": "Telugu"},
    {"key": "hi", "label": "Hindi", "script": "Devanagari"},
    {"key": "ur", "label": "Urdu", "script": "Arabic (RTL)"},
    {"key": "en", "label": "English", "script": "Latin"},
]

DIMENSIONS = ["interruption", "turn_taking", "latency", "accent_robustness", "conversational_quality"]
DIMENSIONS_META = [
    {"key": "interruption", "label": "Interruption control",
     "what_goes_wrong": "Talkers overlap; the agent does not yield on barge-in.",
     "provides": "Barge-in policy, overlap detection, VAD tuning."},
    {"key": "turn_taking", "label": "Turn-taking",
     "what_goes_wrong": "One side dominates; turns are unbalanced.",
     "provides": "Turn-length balancing, acknowledgements, turn caps."},
    {"key": "latency", "label": "Response latency",
     "what_goes_wrong": "The agent is slow to start speaking.",
     "provides": "Faster first token, early streaming, pre-warmed context."},
    {"key": "accent_robustness", "label": "Accent robustness",
     "what_goes_wrong": "ASR confidence drops on the target accent.",
     "provides": "Accent fine-tuning, multilingual acoustic layer, re-ask."},
    {"key": "conversational_quality", "label": "Conversational quality",
     "what_goes_wrong": "The conversation feels unnatural overall.",
     "provides": "Prompt tuning, rubric pass, benchmark replay."},
]

CONSENT_SCOPES = ["recording", "transcription", "training", "commercial_licensing", "voice_cloning", "retention"]
CONSENT_SCOPES_META = [
    {"key": "recording", "label": "Record & store the audio", "required": True},
    {"key": "transcription", "label": "Transcribe the speech", "required": True},
    {"key": "training", "label": "Use in AI model training", "required": False},
    {"key": "commercial_licensing", "label": "Commercially license / redistribute", "required": False},
    {"key": "voice_cloning", "label": "Voice cloning (separate opt-in)", "required": False},
    {"key": "retention", "label": "Retention window agreed", "required": False},
]

# The dataset marketplace is deferred; these are the stages it would consume.
STAGES = ["queued", "transcribed", "diarized", "labeled", "reviewed", "approved"]

THRESHOLDS = {
    "latency_high_ms": 1200.0,
    "interruption_rate_high": 0.25,
    "turn_balance_low": 0.60,
    "accent_robustness_low": 0.70,
    "quality_low": 0.70,
    "score_low": 0.70,
}

DIM_HEADLINE = {
    "interruption": "Interruptions dominate: talkers overlap instead of the agent yielding on barge-in.",
    "turn_taking": "Turn-taking is unbalanced: one side dominates the conversation.",
    "latency": "Response latency is the weak point: the agent is slow to start speaking.",
    "accent_robustness": "Accent robustness is low: speech recognition confidence drops on the target accent.",
    "conversational_quality": "Conversational quality is the weakest dimension overall.",
}

DIM_ACTIONS = {
    "interruption": ["Add a barge-in policy: stop, yield, then re-queue the agent turn.",
                     "Detect overlap before the agent finishes and shorten the reply.",
                     "Tune VAD end-of-turn thresholds for fast talkers."],
    "turn_taking": ["Rebalance turn length; avoid agent monologues.",
                    "Insert acknowledgements so the user keeps the floor.",
                    "Cap the agent's turn duration."],
    "latency": ["Trim agent think-time before the first token.",
                "Stream partial speech earlier so the reply starts sooner.",
                "Pre-warm the retrieval/cache used at turn start."],
    "accent_robustness": ["Fine-tune ASR on the target accent(s).",
                          "Add a Telugu/Hindi/Urdu acoustic layer.",
                          "Re-ask when ASR confidence is below the threshold."],
    "conversational_quality": ["Tighten the system prompt for natural acknowledgements.",
                               "Add an evaluation-rubric pass before replying.",
                               "Replay failing conversations against the benchmark."],
}

DIM_EVIDENCE = {
    "interruption": "interruption rate above target",
    "turn_taking": "talk-time imbalanced",
    "latency": "average response gap above target",
    "accent_robustness": "ASR confidence below target",
    "conversational_quality": "composite quality below target",
}


# --------------------------------------------------------------------------- #
# Small numeric helpers (kept identical to the Node mirror)                    #
# --------------------------------------------------------------------------- #
def _r3(v: float) -> float:
    """Round half-up to 3 decimals (matches JS Math.round(v*1000)/1000)."""
    return math.floor(float(v) * 1000 + 0.5) / 1000


def _r1(v: float) -> float:
    """Round half-up to 1 decimal (matches JS Math.round(v*10)/10)."""
    return math.floor(float(v) * 10 + 0.5) / 10


def _clamp01(v: float) -> float:
    if v < 0.0:
        return 0.0
    if v > 1.0:
        return 1.0
    return float(v)


def _num(v: Any, default: float = 0.0) -> float:
    try:
        return float(v)
    except (TypeError, ValueError):
        return default


def _avg(values: List[float]) -> float:
    return sum(values) / len(values) if values else 0.0


def _ts() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())


def _hash(prev: str, payload: str) -> str:
    return hashlib.sha256(("%s|%s" % (prev, payload)).encode("utf-8")).hexdigest()[:16]


def _scopes(values: Any) -> List[str]:
    """Keep only known scopes, de-duplicated, in canonical order."""
    seen = set(str(s) for s in (values or []))
    return [s for s in CONSENT_SCOPES if s in seen]


def _lang_label(key: str) -> str:
    for m in LANGUAGES_META:
        if m["key"] == key:
            return m["label"]
    return str(key).upper()


# --------------------------------------------------------------------------- #
# 1. Evaluation                                                                #
# --------------------------------------------------------------------------- #
def _turns(conversation: Dict[str, Any]) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for t in (conversation.get("turns") or []):
        out.append({
            "speaker": t.get("speaker") or "user",
            "channel": t.get("channel"),
            "start_ms": _num(t.get("start_ms")),
            "end_ms": _num(t.get("end_ms")),
            "text": t.get("text") or "",
            "lang": t.get("lang"),
            "asr_confidence": t.get("asr_confidence"),
        })
    out.sort(key=lambda t: t["start_ms"])
    return out


def evaluate(conversation: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Score one conversation across the five voice-agent dimensions."""
    conversation = conversation or {}
    agent_id = conversation.get("agent_id") or "voice-agent"
    language = conversation.get("language") or "en"
    turns = _turns(conversation)
    n = len(turns)
    th = THRESHOLDS

    interruptions = 0
    gaps: List[float] = []
    talk: Dict[str, float] = {}
    for i, t in enumerate(turns):
        talk[t["speaker"]] = talk.get(t["speaker"], 0.0) + max(0.0, t["end_ms"] - t["start_ms"])
        if i == 0:
            continue
        prev = turns[i - 1]
        if t["speaker"] != prev["speaker"]:
            if t["start_ms"] < prev["end_ms"]:
                interruptions += 1
                gaps.append(0.0)
            else:
                gaps.append(t["start_ms"] - prev["end_ms"])

    pairs = max(1, n - 1)
    interruption_rate = interruptions / pairs
    avg_gap = _avg(gaps)
    max_gap = max(gaps) if gaps else 0.0

    user_ms = talk.get("user", 0.0)
    agent_ms = talk.get("agent", 0.0)
    total_talk = user_ms + agent_ms
    balance = (1.0 - abs(user_ms - agent_ms) / total_talk) if total_talk > 0 else 0.0

    confs = [t["asr_confidence"] for t in turns
             if t["speaker"] == "user" and t.get("asr_confidence") is not None]
    accent = _avg([_num(c) for c in confs]) if confs else 0.9

    code_switched = sum(1 for t in turns if t.get("lang") and t["lang"] != language)

    latency_score = _clamp01(1.0 - avg_gap / th["latency_high_ms"])
    interruption_score = _clamp01(1.0 - interruption_rate)
    turn_score = _clamp01(balance)
    accent_score = _clamp01(accent)
    quality = _r3(0.3 * latency_score + 0.3 * interruption_score + 0.2 * turn_score + 0.2 * accent_score)

    dims = {
        "interruption": _r3(interruption_score),
        "turn_taking": _r3(turn_score),
        "latency": _r3(latency_score),
        "accent_robustness": _r3(accent_score),
        "conversational_quality": quality,
    }
    score = _r3(sum(dims.values()) / len(dims))

    passed = (interruption_rate <= th["interruption_rate_high"]
              and balance >= th["turn_balance_low"]
              and avg_gap <= th["latency_high_ms"]
              and accent >= th["accent_robustness_low"]
              and quality >= th["quality_low"])

    worst = min(DIMENSIONS, key=lambda d: (dims[d], DIMENSIONS.index(d)))
    failing = {
        "interruption": interruption_rate > th["interruption_rate_high"],
        "turn_taking": balance < th["turn_balance_low"],
        "latency": avg_gap > th["latency_high_ms"],
        "accent_robustness": accent < th["accent_robustness_low"],
        "conversational_quality": quality < th["quality_low"],
    }[worst]
    evidence: List[str] = []
    if failing:
        evidence.append(DIM_EVIDENCE[worst])
    evidence.append("weakest of five dimensions")

    metrics = {
        "turns": n,
        "interruptions": interruptions,
        "interruption_rate": _r3(interruption_rate),
        "avg_response_ms": _r1(avg_gap),
        "max_response_ms": _r1(max_gap),
        "turn_balance": _r3(balance),
        "accent_robustness": _r3(accent),
        "user_talk_ms": _r1(user_ms),
        "agent_talk_ms": _r1(agent_ms),
        "duration_ms": _r1(turns[-1]["end_ms"] - turns[0]["start_ms"]) if n else 0.0,
        "code_switched_turns": code_switched,
    }
    return {
        "agent_id": agent_id,
        "language": language,
        "score": score,
        "passed": passed,
        "dimensions": dims,
        "metrics": metrics,
        "diagnosis": {
            "dimension": worst,
            "label": next((m["label"] for m in DIMENSIONS_META if m["key"] == worst), worst),
            "headline": DIM_HEADLINE[worst],
            "evidence": evidence,
            "actions": list(DIM_ACTIONS[worst]),
            "confidence": _r3(1.0 - dims[worst]),
        },
    }


# --------------------------------------------------------------------------- #
# 2. Benchmark (per-language scoreboard)                                       #
# --------------------------------------------------------------------------- #
def benchmark(cases: Optional[List[Dict[str, Any]]]) -> Dict[str, Any]:
    """Aggregate evaluations into a Telugu/Hindi/Urdu/English scoreboard."""
    groups: Dict[str, Dict[str, Any]] = {}
    for case in (cases or []):
        lang = case.get("language") or "en"
        result = evaluate(case)
        g = groups.get(lang)
        if g is None:
            g = groups[lang] = {"runs": 0, "scores": [], "passed": 0,
                                "dims": {d: [] for d in DIMENSIONS}, "code_switched": 0}
        g["runs"] += 1
        g["scores"].append(result["score"])
        if result["passed"]:
            g["passed"] += 1
        for d in DIMENSIONS:
            g["dims"][d].append(result["dimensions"][d])
        g["code_switched"] += result["metrics"]["code_switched_turns"]

    order = [l for l in LANGUAGES if l in groups] + [l for l in groups if l not in LANGUAGES]
    rows = []
    all_scores: List[float] = []
    passed_total = 0
    for lang in order:
        g = groups[lang]
        rows.append({
            "language": lang,
            "label": _lang_label(lang),
            "runs": g["runs"],
            "avg_score": _r3(_avg(g["scores"])),
            "pass_rate": _r3(g["passed"] / g["runs"]),
            "dimensions": {d: _r3(_avg(g["dims"][d])) for d in DIMENSIONS},
            "code_switched_turns": g["code_switched"],
        })
        all_scores.extend(g["scores"])
        passed_total += g["passed"]

    total = sum(r["runs"] for r in rows)
    return {
        "ok": True,
        "languages": rows,
        "runs": total,
        "avg_score": _r3(_avg(all_scores)) if all_scores else None,
        "pass_rate": _r3(passed_total / total) if total else 0.0,
    }


# --------------------------------------------------------------------------- #
# Store (one JSON file: consents / sessions / tasks)                           #
# --------------------------------------------------------------------------- #
_LOAD_CACHE: Dict[str, tuple] = {}


def _load(path: str = VOICE_FILE) -> Dict[str, Any]:
    key = os.path.abspath(path)
    try:
        st = os.stat(path)
    except OSError:
        _LOAD_CACHE.pop(key, None)
        return {"consents": [], "sessions": [], "tasks": []}
    cached = _LOAD_CACHE.get(key)
    if cached is not None and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
        return cached[2]
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
        data = {"consents": list(raw.get("consents") or []),
                "sessions": list(raw.get("sessions") or []),
                "tasks": list(raw.get("tasks") or [])}
    except (OSError, ValueError):
        data = {"consents": [], "sessions": [], "tasks": []}
    _LOAD_CACHE[key] = (st.st_mtime_ns, st.st_size, data)
    return data


def _save(path: str, data: Dict[str, Any]) -> None:
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)


def load_consents(path: str = VOICE_FILE) -> List[Dict[str, Any]]:
    return _load(path)["consents"]


def load_sessions(path: str = VOICE_FILE) -> List[Dict[str, Any]]:
    return _load(path)["sessions"]


def load_tasks(path: str = VOICE_FILE) -> List[Dict[str, Any]]:
    return _load(path)["tasks"]


# --------------------------------------------------------------------------- #
# 3. Consent / provenance registry                                             #
# --------------------------------------------------------------------------- #
def grant(record: Dict[str, Any], path: str = VOICE_FILE) -> Dict[str, Any]:
    """Register a consent record; returns the stored entry (hash-chained)."""
    data = _load(path)
    consents = data["consents"]
    prev = consents[-1]["hash"] if consents else "genesis"
    now = _ts()
    subject = record.get("subject") or "unknown"
    scopes = _scopes(record.get("scopes"))
    entry = {
        "id": "%s-%d" % (now, len(consents) + 1),
        "subject": subject,
        "scopes": scopes,
        "granted_at": now,
        "status": "active",
        "expires_at": record.get("expires_at"),
        "retention_days": record.get("retention_days"),
        "purposes": list(record.get("purposes") or []),
        "prev_hash": prev,
        "hash": _hash(prev, "%s|%s|%s" % (subject, ",".join(scopes), now)),
    }
    consents.append(entry)
    data["consents"] = consents
    _save(path, data)
    return entry


def revoke(consent_id: str, reason: str = "", path: str = VOICE_FILE) -> Optional[Dict[str, Any]]:
    """Mark a consent record revoked; returns it, or None when unknown."""
    data = _load(path)
    for entry in data["consents"]:
        if entry.get("id") == consent_id:
            entry["status"] = "revoked"
            entry["revoked_at"] = _ts()
            entry["revoke_reason"] = reason or ""
            _save(path, data)
            return entry
    return None


def check(consent_ids: Optional[List[str]], scopes: Optional[List[str]],
          path: str = VOICE_FILE) -> Dict[str, Any]:
    """Is every required scope covered by an active, unexpired consent?"""
    data = _load(path)
    by_id = {c.get("id"): c for c in data["consents"]}
    now = _ts()
    covered = set()
    expired: List[str] = []
    for cid in (consent_ids or []):
        c = by_id.get(cid)
        if not c or c.get("status") != "active":
            continue
        if c.get("expires_at") and str(c["expires_at"]) <= now:
            expired.append(cid)
            continue
        covered.update(c.get("scopes") or [])
    required = _scopes(scopes)
    missing = [s for s in required if s not in covered]
    return {
        "ok": not missing,
        "required": required,
        "covered": [s for s in CONSENT_SCOPES if s in covered],
        "missing": missing,
        "expired": expired,
    }


def gate(consent_ids: Optional[List[str]], scopes: Optional[List[str]],
         path: str = VOICE_FILE) -> Dict[str, Any]:
    """The capture/use gate: allowed only when consent is satisfied."""
    res = check(consent_ids, scopes, path)
    if res["ok"]:
        reason = "consent satisfied"
    else:
        reason = "missing consent scopes: " + ", ".join(res["missing"])
    return {"allowed": res["ok"], "reason": reason, "check": res}


# --------------------------------------------------------------------------- #
# 4a. Two-channel capture                                                      #
# --------------------------------------------------------------------------- #
def create_session(session: Dict[str, Any], path: str = VOICE_FILE) -> Dict[str, Any]:
    """Open a two-channel capture session; gated on recording + transcription."""
    participants = session.get("participants") or []
    cids = [p.get("consent_id") for p in participants]
    g = gate(cids, ["recording", "transcription"], path)
    if not g["allowed"]:
        return {"ok": False, "error": g["reason"], "check": g["check"]}
    if len(participants) < 2:
        return {"ok": False, "error": "two participants are required for a two-channel recording"}

    data = _load(path)
    now = _ts()
    languages = session.get("languages") or ([session["language"]] if session.get("language") else ["en"])
    entry = {
        "id": "%s-%d" % (now, len(data["sessions"]) + 1),
        "created_at": now,
        "agent_id": session.get("agent_id") or "voice-agent",
        "languages": list(languages),
        "participants": [{"name": p.get("name") or "", "channel": p.get("channel", i),
                          "consent_id": p.get("consent_id")} for i, p in enumerate(participants)],
        "two_channel": bool(session.get("two_channel", True)),
        "utterances": [],
        "status": "capturing",
    }
    data["sessions"].append(entry)
    data["sessions"] = data["sessions"][-MAX_SESSIONS:]
    _save(path, data)
    return {"ok": True, "session": entry}


def add_utterance(session_id: str, utterance: Dict[str, Any],
                  path: str = VOICE_FILE) -> Dict[str, Any]:
    """Append one timed utterance to a capture session."""
    data = _load(path)
    for s in data["sessions"]:
        if s.get("id") == session_id:
            s["utterances"].append({
                "channel": utterance.get("channel", 0),
                "speaker": utterance.get("speaker") or "user",
                "start_ms": _num(utterance.get("start_ms")),
                "end_ms": _num(utterance.get("end_ms")),
                "text": utterance.get("text") or "",
                "lang": utterance.get("lang"),
                "asr_confidence": utterance.get("asr_confidence"),
            })
            _save(path, data)
            return {"ok": True, "session": s}
    return {"ok": False, "error": "session not found"}


def finalize_session(session_id: str, path: str = VOICE_FILE) -> Dict[str, Any]:
    """Close a session and emit a conversation ready for `evaluate`."""
    data = _load(path)
    for s in data["sessions"]:
        if s.get("id") != session_id:
            continue
        channels = {u.get("channel") for u in s["utterances"]}
        if s.get("two_channel") and len(channels) < 2:
            return {"ok": False, "error": "expected two channels before finalizing"}
        s["status"] = "captured"
        _save(path, data)
        conversation = {"agent_id": s["agent_id"],
                        "language": (s["languages"] or ["en"])[0],
                        "turns": s["utterances"]}
        return {"ok": True, "session": s, "conversation": conversation}
    return {"ok": False, "error": "session not found"}


# --------------------------------------------------------------------------- #
# 4b. Annotation pipeline                                                      #
# --------------------------------------------------------------------------- #
def create_task(task: Dict[str, Any], path: str = VOICE_FILE) -> Dict[str, Any]:
    """Queue an annotation task (transcription / diarization / labels)."""
    data = _load(path)
    now = _ts()
    entry = {
        "id": "%s-%d" % (now, len(data["tasks"]) + 1),
        "created_at": now,
        "session_id": task.get("session_id"),
        "language": task.get("language") or "en",
        "stage": "queued",
        "labels": {},
        "reviewer": None,
        "history": [],
    }
    data["tasks"].append(entry)
    _save(path, data)
    return {"ok": True, "task": entry}


def advance(task_id: str, payload: Dict[str, Any], path: str = VOICE_FILE) -> Dict[str, Any]:
    """Advance a task one stage (optionally attaching labels / a reviewer)."""
    data = _load(path)
    for t in data["tasks"]:
        if t.get("id") != task_id:
            continue
        idx = STAGES.index(t["stage"])
        if idx >= len(STAGES) - 1:
            return {"ok": False, "error": "task is already approved"}
        target = payload.get("to") or STAGES[idx + 1]
        if target not in STAGES:
            return {"ok": False, "error": "unknown stage: %s" % target}
        if STAGES.index(target) != idx + 1:
            return {"ok": False, "error": "stages advance one step at a time"}
        if payload.get("labels"):
            t["labels"].update(payload["labels"])
        if payload.get("reviewer"):
            t["reviewer"] = payload["reviewer"]
        t["history"].append({"from": t["stage"], "to": target, "at": _ts()})
        t["stage"] = target
        _save(path, data)
        return {"ok": True, "task": t}
    return {"ok": False, "error": "task not found"}


def annotation_summary(path: str = VOICE_FILE) -> Dict[str, Any]:
    """Counts per pipeline stage."""
    tasks = _load(path)["tasks"]
    return {"ok": True,
            "stages": {s: sum(1 for t in tasks if t.get("stage") == s) for s in STAGES},
            "total": len(tasks)}


# --------------------------------------------------------------------------- #
# Meta                                                                         #
# --------------------------------------------------------------------------- #
def meta() -> Dict[str, Any]:
    """Describe the Voice Intelligence pilot: languages, dimensions, scopes."""
    return {
        "languages": LANGUAGES_META,
        "dimensions": DIMENSIONS_META,
        "scopes": CONSENT_SCOPES_META,
        "stages": STAGES,
        "thresholds": dict(THRESHOLDS),
        "marketplace": False,
    }
