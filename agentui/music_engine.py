"""BAZAI MUSIC STUDIO — a small, dependency-free song-generation pilot
(Python runtime).

It turns a text idea into a *song plan* and wires that plan to an open
full-song generation backend. The reference is
`YuE <https://github.com/multimodal-art-projection/YuE>`_ — an open foundation
model for lyrics-to-song generation with style tags — typically self-hosted on a
GPU and exposed through a serverless wrapper such as
`runpod-yue2 <https://github.com/Kilo-Loco/runpod-yue2>`_.

The engine does four things:

  1. Plan        — deterministically turn a prompt + style + language + length
                   into a structured song (genre, bpm, key, style tags, a
                   section timeline and a lyric scaffold) plus a backend payload.
  2. Evaluate    — score a rendered take across the dimensions that matter for
                   generated music: prompt adherence, song structure, mix
                   quality, lyric intelligibility and novelty.
  3. Generate    — a job queue with a lifecycle (queued → generating → mixing →
                   ready) that carries the plan and the provider payload.
  4. Providers   — describe the YuE backends (RunPod serverless / Replicate) and
                   build their request bodies.

Pure functions operate on plain dicts so the Python and Node runtimes can be
verified against the same golden fixtures (`tests/fixtures/music_golden.json`).
"""
from __future__ import annotations

import hashlib
import json
import math
import os
import re
import time
from typing import Any, Dict, List, Optional

MUSIC_FILE = os.environ.get("AGENT_GYM_MUSIC_FILE", "music.json")
MAX_JOBS = 100

# --------------------------------------------------------------------------- #
# Vocabulary                                                                   #
# --------------------------------------------------------------------------- #
GENRES = [
    {"key": "pop", "label": "Pop", "bpm": 120, "scale": "C major",
     "tags": ["pop", "catchy", "radio-ready"],
     "instruments": ["synth", "drums", "bass", "vocals"],
     "keywords": ["pop", "chart", "hit", "love song"]},
    {"key": "rock", "label": "Rock", "bpm": 132, "scale": "E minor",
     "tags": ["rock", "guitar", "driving"],
     "instruments": ["electric guitar", "bass", "drums"],
     "keywords": ["rock", "guitar", "band", "anthem"]},
    {"key": "hip_hop", "label": "Hip-hop", "bpm": 90, "scale": "F minor",
     "tags": ["hip-hop", "boom bap", "808"],
     "instruments": ["808", "hi-hats", "samples"],
     "keywords": ["hip hop", "hip-hop", "rap", "beat", "trap"]},
    {"key": "edm", "label": "EDM", "bpm": 128, "scale": "A minor",
     "tags": ["edm", "club", "drop"],
     "instruments": ["synth lead", "kick", "bass"],
     "keywords": ["edm", "dance", "club", "festival", "techno", "house"]},
    {"key": "lo_fi", "label": "Lo-fi", "bpm": 80, "scale": "D major",
     "tags": ["lo-fi", "chill", "study"],
     "instruments": ["vinyl keys", "soft drums"],
     "keywords": ["lo-fi", "lofi", "chill", "study", "relax"]},
    {"key": "cinematic", "label": "Cinematic", "bpm": 96, "scale": "G minor",
     "tags": ["cinematic", "epic", "trailer"],
     "instruments": ["strings", "brass", "percussion"],
     "keywords": ["cinematic", "epic", "trailer", "film", "orchestra", "score"]},
    {"key": "folk", "label": "Folk", "bpm": 104, "scale": "G major",
     "tags": ["folk", "acoustic", "warm"],
     "instruments": ["acoustic guitar", "fiddle", "vocals"],
     "keywords": ["folk", "acoustic", "country", "campfire"]},
    {"key": "jazz", "label": "Jazz", "bpm": 112, "scale": "Bb major",
     "tags": ["jazz", "swing", "smooth"],
     "instruments": ["piano", "upright bass", "brushes"],
     "keywords": ["jazz", "swing", "blues", "sax"]},
    {"key": "bollywood", "label": "Bollywood", "bpm": 118, "scale": "A major",
     "tags": ["bollywood", "filmi", "dhol"],
     "instruments": ["dhol", "tabla", "strings", "vocals"],
     "keywords": ["bollywood", "filmi", "hindi", "desi"]},
    {"key": "indian_classical", "label": "Indian classical", "bpm": 84, "scale": "C# minor",
     "tags": ["raga", "tanpura", "carnatic"],
     "instruments": ["tanpura", "tabla", "veena"],
     "keywords": ["raga", "classical", "carnatic", "hindustani", "sitar"]},
]

LANGUAGES = ["en", "hi", "te", "ur", "zh", "ja", "ko"]
LANGUAGES_META = [
    {"key": "en", "label": "English"},
    {"key": "hi", "label": "Hindi"},
    {"key": "te", "label": "Telugu"},
    {"key": "ur", "label": "Urdu"},
    {"key": "zh", "label": "Mandarin"},
    {"key": "ja", "label": "Japanese"},
    {"key": "ko", "label": "Korean"},
]

MOODS = [
    {"key": "upbeat", "words": ["happy", "upbeat", "party", "dance", "joy", "energetic", "bright"]},
    {"key": "melancholy", "words": ["sad", "melancholy", "lonely", "rain", "tears", "goodbye"]},
    {"key": "romantic", "words": ["love", "romance", "heart", "kiss", "darling"]},
    {"key": "epic", "words": ["epic", "hero", "battle", "victory", "rise"]},
    {"key": "calm", "words": ["calm", "peace", "dream", "soft", "gentle"]},
]

DIMENSIONS = ["prompt_adherence", "structure", "mix_quality", "intelligibility", "novelty"]
DIMENSIONS_META = [
    {"key": "prompt_adherence", "label": "Prompt adherence",
     "what_goes_wrong": "The song drifts away from the requested style or theme.",
     "provides": "Stronger style tags, a seed lock, an evaluation rerun."},
    {"key": "structure", "label": "Song structure",
     "what_goes_wrong": "Verses and choruses are unbalanced or the song rambles.",
     "provides": "Section timeline, bar budget, a structure-aware prompt."},
    {"key": "mix_quality", "label": "Mix quality",
     "what_goes_wrong": "The render clips, is muddy or is too quiet.",
     "provides": "Loudness target, stem separation, a mastering pass."},
    {"key": "intelligibility", "label": "Lyric intelligibility",
     "what_goes_wrong": "Vocals are hard to make out against the backing.",
     "provides": "Vocal-forward mix, clearer lyric phrasing, re-render."},
    {"key": "novelty", "label": "Novelty",
     "what_goes_wrong": "The output sounds like a copy of the training data.",
     "provides": "Seed variation, style blending, dedupe against known songs."},
]

STAGES = ["queued", "generating", "mixing", "ready"]

PROVIDERS = [
    {"key": "runpod_yue2", "label": "YuE 2 (RunPod serverless)", "env": "RUNPOD_API_KEY",
     "base_url": None, "docs": "https://github.com/Kilo-Loco/runpod-yue2",
     "note": "YuE 2 wrapped as a RunPod serverless endpoint; supply your endpoint id + base URL."},
    {"key": "replicate_yue", "label": "YuE (Replicate)", "env": "REPLICATE_API_TOKEN",
     "base_url": "https://api.replicate.com/v1",
     "docs": "https://github.com/multimodal-art-projection/YuE",
     "note": "Host the YuE weights on Replicate and call the prediction endpoint."},
]

DEFAULT_DURATION_S = 120.0
DURATION_MIN_S = 30.0
DURATION_MAX_S = 300.0

THRESHOLDS = {
    "score_low": 0.70,
    "prompt_adherence_low": 0.70,
    "structure_low": 0.65,
    "mix_quality_low": 0.65,
    "intelligibility_low": 0.65,
    "novelty_low": 0.55,
}

# Section timeline weights (must sum to 1.0). Cumulative offsets are listed
# explicitly so the two runtimes never disagree on floating-point accumulation.
SECTION_PLAN = [
    {"name": "intro", "label": "intro", "start": 0.00, "end": 0.08},
    {"name": "verse", "label": "verse 1", "start": 0.08, "end": 0.28},
    {"name": "chorus", "label": "chorus 1", "start": 0.28, "end": 0.52},
    {"name": "verse", "label": "verse 2", "start": 0.52, "end": 0.72},
    {"name": "chorus", "label": "chorus 2", "start": 0.72, "end": 1.00},
]

VERSE_LINES = [
    "We {0} beneath the {1}",
    "Every {2} turns to gold",
    "I hear the {1} calling",
    "And it never lets me go",
]
CHORUS_LINES = [
    "{3} — we rise tonight",
    "Sing it out, {1}, so bright",
    "Nothing here can hold us down",
    "{1}, we own the light",
]

STOP_WORDS = {
    "a", "an", "the", "of", "to", "and", "in", "on", "for", "with", "my", "me",
    "i", "you", "at", "it", "is", "that", "this", "be", "so", "we", "as", "by",
}
THEME_FALLBACK = ["dream", "night", "fire"]

DIM_HEADLINE = {
    "prompt_adherence": "Prompt adherence is the weak point: the song drifts from the requested style or theme.",
    "structure": "Song structure is the weak point: sections are unbalanced or the song rambles.",
    "mix_quality": "Mix quality is the weak point: the render clips, is muddy or is too quiet.",
    "intelligibility": "Lyric intelligibility is the weak point: the vocals are buried in the mix.",
    "novelty": "Novelty is the weak point: the output leans on well-worn patterns.",
}

DIM_ACTIONS = {
    "prompt_adherence": ["Sharpen the style tags and keep the seed fixed.",
                         "Add the genre + mood explicitly to the prompt.",
                         "Re-run and compare against the plan."],
    "structure": ["Follow the section timeline and bar budget.",
                  "Cap the agent's verse length; give the chorus room.",
                  "Re-plan with an explicit song structure."],
    "mix_quality": ["Target a loudness (LUFS) window and avoid clipping.",
                    "Separate stems, then master the vocal and backing.",
                    "Lower the backing under the vocal."],
    "intelligibility": ["Mix the vocal forward over the backing.",
                        "Simplify lyric phrasing at the hook.",
                        "Re-render with clearer vocal style tags."],
    "novelty": ["Vary the seed and blend two style tags.",
                "Dedupe generated takes against known songs.",
                "Encourage a less common instrumentation."],
}

DIM_EVIDENCE = {
    "prompt_adherence": "style/theme match below target",
    "structure": "section balance below target",
    "mix_quality": "mix quality below target",
    "intelligibility": "lyric clarity below target",
    "novelty": "novelty below target",
}


# --------------------------------------------------------------------------- #
# Small helpers (kept identical to the Node mirror)                            #
# --------------------------------------------------------------------------- #
def _r3(v: float) -> float:
    """Round half-up to 3 decimals (matches JS Math.round(v*1000)/1000)."""
    return math.floor(float(v) * 1000 + 0.5) / 1000


def _r1(v: float) -> float:
    """Round half-up to 1 decimal (matches JS Math.round(v*10)/10)."""
    return math.floor(float(v) * 10 + 0.5) / 10


def _round_int(v: float) -> int:
    """Round half-up to an integer (matches JS Math.round)."""
    return int(math.floor(float(v) + 0.5))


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


def _cap(s: str) -> str:
    return s[:1].upper() + s[1:]


def _seed(prompt: str) -> int:
    """A stable seed derived from the prompt (matches parseInt(hex, 16))."""
    return int(hashlib.sha256(prompt.encode("utf-8")).hexdigest()[:8], 16)


def _genre(key: str) -> Optional[Dict[str, Any]]:
    for g in GENRES:
        if g["key"] == key:
            return g
    return None


def _provider(key: Optional[str]) -> Dict[str, Any]:
    for p in PROVIDERS:
        if p["key"] == key:
            return p
    return PROVIDERS[0]


# --------------------------------------------------------------------------- #
# 1. Plan — prompt → structured song                                           #
# --------------------------------------------------------------------------- #
def _kw_hit(text: str, kw: str) -> bool:
    """True when `kw` occurs in `text` as a whole word (or phrase)."""
    return re.search(r"(?<![a-z0-9])" + re.escape(kw) + r"(?![a-z0-9])", text) is not None


def _pick_genre(prompt: str, style: Optional[str]) -> Dict[str, Any]:
    text = (prompt or "").lower()
    if style:
        sk = str(style).strip().lower().replace(" ", "_").replace("-", "_")
        for g in GENRES:
            if g["key"] == sk:
                return g
        sl = str(style).strip().lower()
        for g in GENRES:
            if g["label"].lower() == sl:
                return g
    # Whole-word matching keeps "beat" out of "upbeat"/"beats"; longest match
    # wins so specific genres (e.g. `lo_fi`) beat generic ones (`hip_hop`).
    best: Optional[Dict[str, Any]] = None
    best_score = 0
    for g in GENRES:
        score = max((len(kw) for kw in g["keywords"] if _kw_hit(text, kw)), default=0)
        if score > best_score:
            best_score = score
            best = g
    if best is not None:
        return best
    return GENRES[0]


def _pick_moods(prompt: str) -> List[str]:
    text = (prompt or "").lower()
    return [m["key"] for m in MOODS if any(w in text for w in m["words"])]


def _theme_words(prompt: str) -> List[str]:
    text = (prompt or "").lower()
    words = [w for w in re.findall(r"[a-z0-9]+", text) if w not in STOP_WORDS]
    theme = words[:3]
    for fallback in THEME_FALLBACK:
        if len(theme) >= 3:
            break
        theme.append(fallback)
    return theme[:3]


def plan(prompt: str, style: Optional[str] = None, language: Optional[str] = None,
         duration_s: Optional[float] = None, backend: Optional[str] = None) -> Dict[str, Any]:
    """Turn a text idea into a structured song plan (deterministic)."""
    prompt = (prompt or "").strip()
    genre = _pick_genre(prompt, style)
    lang = language if language in LANGUAGES else "en"
    prov = _provider(backend)

    dur = _num(duration_s, DEFAULT_DURATION_S) if duration_s is not None else DEFAULT_DURATION_S
    if dur < DURATION_MIN_S:
        dur = DURATION_MIN_S
    if dur > DURATION_MAX_S:
        dur = DURATION_MAX_S
    dur = _r1(dur)

    bpm = genre["bpm"]
    theme = _theme_words(prompt)
    tags = list(genre["tags"]) + _pick_moods(prompt)

    sections: List[Dict[str, Any]] = []
    for part in SECTION_PLAN:
        start = _r1(part["start"] * dur)
        end = _r1(part["end"] * dur)
        bars = _round_int((end - start) * bpm / 240.0)
        sections.append({"name": part["name"], "label": part["label"],
                         "start_s": start, "end_s": end, "bars": bars})

    lyrics: List[Dict[str, Any]] = []
    for sec in sections:
        if sec["name"] in ("intro", "outro"):
            lines = ["[instrumental]"]
        elif sec["name"] == "verse":
            lines = [ln.format(theme[0], theme[1], theme[2], _cap(theme[1])) for ln in VERSE_LINES]
        else:
            lines = [ln.format(theme[0], theme[1], theme[2], _cap(theme[1])) for ln in CHORUS_LINES]
        lyrics.append({"section": sec["label"], "lines": lines})

    lyric_parts: List[str] = []
    for item in lyrics:
        lyric_parts.append("[%s]" % item["section"])
        lyric_parts.extend(item["lines"])
    lyrics_text = "\n".join(lyric_parts)

    return {
        "prompt": prompt,
        "genre": genre["key"],
        "genre_label": genre["label"],
        "language": lang,
        "duration_s": dur,
        "bpm": bpm,
        "musical_key": genre["scale"],
        "style_tags": tags,
        "instruments": list(genre["instruments"]),
        "seed": _seed(prompt),
        "structure": " · ".join(s["label"] for s in sections),
        "sections": sections,
        "lyrics": lyrics,
        "lyrics_text": lyrics_text,
        "backend": prov["key"],
    }


# --------------------------------------------------------------------------- #
# 2. Evaluate — score a rendered take                                          #
# --------------------------------------------------------------------------- #
def evaluate(take: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Score a rendered take across the five music dimensions."""
    take = take or {}
    job_id = take.get("job_id") or "music-job"
    language = take.get("language") or "en"
    dims_in = take.get("dimensions") or {}
    dims = {d: _r3(_clamp01(_num(dims_in.get(d), 0.0))) for d in DIMENSIONS}
    score = _r3(sum(dims.values()) / len(dims))
    th = THRESHOLDS

    passed = (score >= th["score_low"]
              and all(dims[d] >= th[d + "_low"] for d in DIMENSIONS))

    worst = min(DIMENSIONS, key=lambda d: (dims[d], DIMENSIONS.index(d)))
    failing = dims[worst] < th[worst + "_low"] or score < th["score_low"]
    evidence: List[str] = []
    if failing:
        evidence.append(DIM_EVIDENCE[worst])
    evidence.append("weakest of five dimensions")

    return {
        "job_id": job_id,
        "language": language,
        "score": score,
        "passed": passed,
        "dimensions": dims,
        "metrics": dict(take.get("metrics") or {}),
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
# 3. Generate — job queue                                                      #
# --------------------------------------------------------------------------- #
def provider_payload(plan_obj: Optional[Dict[str, Any]],
                     provider: Optional[str] = None) -> Dict[str, Any]:
    """Build the request body for a YuE backend from a song plan."""
    plan_obj = plan_obj or {}
    prov = _provider(provider or plan_obj.get("backend"))
    body: Dict[str, Any] = {
        "prompt": ", ".join(plan_obj.get("style_tags") or []),
        "lyrics": plan_obj.get("lyrics_text") or "",
        "duration": plan_obj.get("duration_s") or 0.0,
        "seed": plan_obj.get("seed") or 0,
        "language": plan_obj.get("language") or "en",
    }
    if prov["key"] == "replicate_yue":
        body["output_format"] = "mp3"
    return {"provider": prov["key"], "input": body}


_LOAD_CACHE: Dict[str, tuple] = {}


def _load(path: str = MUSIC_FILE) -> Dict[str, Any]:
    key = os.path.abspath(path)
    try:
        st = os.stat(path)
    except OSError:
        _LOAD_CACHE.pop(key, None)
        return {"jobs": []}
    cached = _LOAD_CACHE.get(key)
    if cached is not None and cached[0] == st.st_mtime_ns and cached[1] == st.st_size:
        return cached[2]
    try:
        with open(path, "r", encoding="utf-8") as fh:
            raw = json.load(fh)
        data = {"jobs": list(raw.get("jobs") or [])}
    except (OSError, ValueError):
        data = {"jobs": []}
    _LOAD_CACHE[key] = (st.st_mtime_ns, st.st_size, data)
    return data


def _save(path: str, data: Dict[str, Any]) -> None:
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(data, fh, ensure_ascii=False, indent=2)


def load_jobs(path: str = MUSIC_FILE) -> List[Dict[str, Any]]:
    return _load(path)["jobs"]


def create_job(job: Dict[str, Any], path: str = MUSIC_FILE) -> Dict[str, Any]:
    """Plan a song and queue it for generation."""
    prompt = (job.get("prompt") or "").strip()
    if not prompt:
        return {"ok": False, "error": "a prompt is required"}
    plan_obj = plan(prompt, style=job.get("style"), language=job.get("language"),
                    duration_s=job.get("duration_s"), backend=job.get("backend"))
    payload = provider_payload(plan_obj, plan_obj["backend"])
    data = _load(path)
    now = _ts()
    entry = {
        "id": "%s-%d" % (now, len(data["jobs"]) + 1),
        "created_at": now,
        "status": "queued",
        "stage": "queued",
        "backend": plan_obj["backend"],
        "plan": plan_obj,
        "payload": payload,
        "audio_url": None,
        "history": [{"from": None, "to": "queued", "at": now}],
    }
    data["jobs"].append(entry)
    data["jobs"] = data["jobs"][-MAX_JOBS:]
    _save(path, data)
    return {"ok": True, "job": entry}


def advance(job_id: str, payload: Optional[Dict[str, Any]] = None,
            path: str = MUSIC_FILE) -> Dict[str, Any]:
    """Advance a generation job one stage (optionally attaching an audio URL)."""
    payload = payload or {}
    data = _load(path)
    for job in data["jobs"]:
        if job.get("id") != job_id:
            continue
        idx = STAGES.index(job["stage"])
        if idx >= len(STAGES) - 1:
            return {"ok": False, "error": "job is already ready"}
        target = payload.get("to") or STAGES[idx + 1]
        if target not in STAGES:
            return {"ok": False, "error": "unknown stage: %s" % target}
        if STAGES.index(target) != idx + 1:
            return {"ok": False, "error": "stages advance one step at a time"}
        if payload.get("audio_url"):
            job["audio_url"] = payload["audio_url"]
        job["history"].append({"from": job["stage"], "to": target, "at": _ts()})
        job["stage"] = target
        job["status"] = target
        _save(path, data)
        return {"ok": True, "job": job}
    return {"ok": False, "error": "job not found"}


# --------------------------------------------------------------------------- #
# Meta                                                                         #
# --------------------------------------------------------------------------- #
def meta() -> Dict[str, Any]:
    """Describe the Music Studio pilot: genres, languages, dimensions, backends."""
    return {
        "genres": [{"key": g["key"], "label": g["label"], "bpm": g["bpm"],
                    "musical_key": g["scale"], "tags": g["tags"]} for g in GENRES],
        "languages": LANGUAGES_META,
        "dimensions": DIMENSIONS_META,
        "stages": STAGES,
        "thresholds": dict(THRESHOLDS),
        "providers": [{"key": p["key"], "label": p["label"], "env": p["env"],
                       "base_url": p["base_url"], "docs": p["docs"], "note": p["note"]}
                      for p in PROVIDERS],
    }
