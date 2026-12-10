"""AgentUI - a small web front-end for the Nine-Brain Agent Gym (OpenAI SDK).

Keys are provided by the user in the browser and are used per-request only;
nothing is written to disk except the run history (the promotion-gate outcome
of each evaluation, used as the regression baseline).
"""
import json
import re
import time
import uuid
from contextlib import asynccontextmanager
from typing import Any, Optional

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from openai import OpenAI

import envfile

envfile.load_env()  # load .env before run_history reads AGENT_GYM_RUNS_FILE

import agent_gym  # noqa: E402
import a2ui_ui  # noqa: E402
import decision_engine  # noqa: E402
import integrations  # noqa: E402
import model_registry  # noqa: E402
import ocr_engine  # noqa: E402
import rag_engine  # noqa: E402
import run_history  # noqa: E402
import security_gateway  # noqa: E402
import vision_engine  # noqa: E402
import wallet_engine  # noqa: E402

SERVICE_NAME = "bazai-agent-paradise"
SERVICE_VERSION = "1.7.0"
_START = time.time()

# Nebius Token Factory is OpenAI-compatible; the provider selectbox in the UI
# switches the base URL + which key is used for the run.
NEBIUS_BASE_URL = "https://api.tokenfactory.nebius.com/v1/"
NEBIUS_CHAT_MODEL = "Qwen/Qwen3-30B-A3B-Instruct-2507"
NEBIUS_EMBEDDING_MODEL = "Qwen/Qwen3-Embedding-8B"
NEBIUS_VISION_MODEL = "Qwen/Qwen2.5-VL-72B-Instruct"
OPENAI_DEFAULT_MODEL = "gpt-4o-mini"


def resolve_llm(provider: str, openai_key: str, nebius_key: str,
                base_url: str, model: str, provider_key: str = "") -> tuple[str, str, str]:
    """Resolve (api_key, base_url, model) for the selected provider.

    OpenAI and Nebius keep their original behaviour. Any other provider in the
    integration registry (`integrations.json`) is resolved from its spec, with
    its key taken from the generic `provider_key` field (the UI's provider key).
    """
    name = (provider or "openai").strip().lower()
    if name == "openai":
        return ((openai_key or "").strip(), (base_url or "").strip(),
                (model or "").strip() or OPENAI_DEFAULT_MODEL)
    spec = integrations.resolve(name)
    if spec["openai_compatible"]:
        key = (provider_key or "").strip()
        if not key and name == "nebius":
            key = (nebius_key or "").strip()
        base = (base_url or "").strip() or spec["base_url"]
        mdl = (model or "").strip() or spec["default_model"] or OPENAI_DEFAULT_MODEL
        return key, base, mdl
    return ((provider_key or openai_key or "").strip(), (base_url or "").strip(),
            (model or "").strip() or OPENAI_DEFAULT_MODEL)


@asynccontextmanager
async def lifespan(_app: FastAPI):
    """Log startup, then a graceful shutdown when the process stops."""
    print(f"[agentui] {SERVICE_NAME} v{SERVICE_VERSION} (python) listening", flush=True)
    yield
    print("[agentui] graceful shutdown complete", flush=True)


app = FastAPI(title="AgentUI", lifespan=lifespan)
app.mount("/static", StaticFiles(directory="static"), name="static")


@app.middleware("http")
async def access_log(request: Request, call_next):
    """Tag each request with an id and log method, path, status, latency."""
    request_id = uuid.uuid4().hex[:12]
    started = time.perf_counter()
    response = await call_next(request)
    elapsed_ms = (time.perf_counter() - started) * 1000
    response.headers["X-Request-Id"] = request_id
    print(f"[agentui] {request_id} {request.method} {request.url.path} -> "
          f"{response.status_code} ({elapsed_ms:.0f} ms)", flush=True)
    return response


class Keys(BaseModel):
    openai_api_key: str = ""
    # Model provider: "openai" (default) or "nebius" (Token Factory, OpenAI-compatible).
    provider: Optional[str] = "openai"
    provider_api_key: Optional[str] = ""
    base_url: Optional[str] = ""
    nebius_api_key: Optional[str] = ""
    e2b_api_key: Optional[str] = ""
    e2b_domain: Optional[str] = ""
    braintrust_api_key: Optional[str] = ""
    langfuse_public_key: Optional[str] = ""
    langfuse_secret_key: Optional[str] = ""
    langfuse_base_url: Optional[str] = ""
    agentlens_api_key: Optional[str] = ""
    agentlens_entity: Optional[str] = ""
    agentlens_project: Optional[str] = ""
    agentlens_endpoint: Optional[str] = ""
    you_api_key: Optional[str] = ""
    tavily_api_key: Optional[str] = ""
    pageindex_api_key: Optional[str] = ""
    pageindex_doc_id: Optional[str] = ""
    model: Optional[str] = "gpt-4o-mini"
    rounds: Optional[int] = 3
    goal: Optional[str] = ""


# Langfuse clients are cached per public key so repeated runs reuse one client
# (and one OTLP exporter) instead of piling up duplicate exporters.
_LANGFUSE_CLIENTS: dict = {}


def _langfuse_client(public_key: str, secret_key: str, base_url: str = ""):
    """Return a cached Langfuse client for these keys, creating it if needed."""
    from langfuse import Langfuse
    client = _LANGFUSE_CLIENTS.get(public_key)
    if client is None:
        client = Langfuse(
            public_key=public_key,
            secret_key=secret_key,
            host=(base_url or "").strip() or None,
            environment="agent-gym",
        )
        _LANGFUSE_CLIENTS[public_key] = client
    return client


class PageIndexUpload(BaseModel):
    pageindex_api_key: str = ""
    filename: str = ""
    file_base64: str = ""


class SttToken(BaseModel):
    assemblyai_api_key: str = ""


class RagFile(BaseModel):
    filename: str = ""
    file_base64: str = ""


class RagIngest(BaseModel):
    nebius_api_key: str = ""
    base_url: Optional[str] = ""
    embedding_model: Optional[str] = ""
    files: list[RagFile] = []
    max_chars: Optional[int] = 2400
    overlap_chars: Optional[int] = 300
    # PaddleOCR: recognise scanned PDFs and images that carry no text layer.
    ocr_enabled: Optional[bool] = False
    ocr_backend: Optional[str] = "service"   # service | local
    ocr_service_url: Optional[str] = ""
    ocr_api_key: Optional[str] = ""
    ocr_lang: Optional[str] = ""
    ocr_min_chars: Optional[int] = 20


class RagQuery(BaseModel):
    bundle_id: str = ""
    nebius_api_key: str = ""
    base_url: Optional[str] = ""
    chat_model: Optional[str] = ""
    question: str = ""
    top_k: Optional[int] = 5
    # Retrieval upgrade (txtai): "hybrid" | "dense" | "sparse" and, for hybrid,
    # the fusion strategy "convex" | "rrf" | "logodds".
    search_mode: Optional[str] = "hybrid"
    fusion: Optional[str] = "convex"
    # Security gateway: drop retrieved passages flagged as blocked injections.
    quarantine: Optional[bool] = False


class RagBundleId(BaseModel):
    bundle_id: str = ""


class SecurityText(BaseModel):
    text: str = ""


class SecurityValue(BaseModel):
    # Any one of: a raw value to inspect, or a tool description / output payload.
    value: Any = None
    tool: Any = None
    output: Any = None


class DecisionRequest(BaseModel):
    # Typed decision: "choice" | "predicate" | "score".
    type: Optional[str] = "choice"
    input: str = ""
    options: Optional[list] = None
    instructions: Optional[str] = ""
    # Optional live mode: forward the typed request to a /decisions endpoint.
    live: Optional[bool] = False
    api_key: Optional[str] = ""
    base_url: Optional[str] = ""
    model: Optional[str] = ""


class DecisionRouteReq(BaseModel):
    task: str = "summary"
    prompt: str = ""
    output_tokens: Optional[int] = 300


class ModelsCatalogReq(BaseModel):
    nebius_api_key: str = ""
    base_url: Optional[str] = ""
    force: Optional[bool] = False


class VisionAnalyze(BaseModel):
    # "nebius" runs a Token Factory VLM; "ultralytics" runs VLM-2B detection.
    backend: Optional[str] = "nebius"
    nebius_api_key: str = ""
    base_url: Optional[str] = ""
    model: Optional[str] = ""
    prompt: Optional[str] = ""
    ultralytics_api_key: Optional[str] = ""
    ultralytics_model: Optional[str] = ""
    classes: list[str] = []
    filename: str = "image.jpg"
    image_base64: str = ""
    image_width: Optional[int] = 0
    image_height: Optional[int] = 0


class VisionExport(BaseModel):
    format: Optional[str] = "yolo"  # yolo | csv | json
    classes: list[str] = []
    detections: list[dict] = []
    raw: dict = {}
    image_width: Optional[int] = 0
    image_height: Optional[int] = 0


class WalletLogin(BaseModel):
    username: str
    password: str


class WalletEvaluate(BaseModel):
    prompt: str
    user_id: str = "user"
    merchant: str = "example-merchant"
    cart_total: float = 0.0
    category: Optional[str] = None
    max_amount: Optional[float] = None


class WalletCheckoutItem(BaseModel):
    product_id: str
    quantity: int = 1


class WalletCheckout(BaseModel):
    merchant_id: str
    items: list[WalletCheckoutItem] = []


class WalletApproval(BaseModel):
    scenario_id: str = "safe"
    prompt: Optional[str] = None
    merchant: Optional[str] = None
    amount: Optional[float] = None
    merchant_id: Optional[str] = None
    checkout_id: Optional[str] = None


class WalletDecision(BaseModel):
    approved: bool = True
    actor: str = "human"


# In-memory Knowledge Hub registry: bundle_id -> {chunks, index, ...}. The
# vectors live server-side only; the browser never holds embeddings or keys.
_RAG_BUNDLES: dict = {}


@app.get("/")
def index():
    """The landing page: explains each brain and model, then connects a key."""
    return FileResponse("static/landing.html")


@app.get("/console")
def console():
    """The run console (the app itself) reached after a model is chosen."""
    return FileResponse("static/index.html")


@app.get("/rag")
def rag_workspace():
    """Knowledge Hub workspace: ingest documents and ask grounded questions."""
    return FileResponse("static/rag.html")


@app.get("/vision")
def vision_workspace():
    """Vision / Vision-Language workspace: detect and describe in images."""
    return FileResponse("static/vision.html")


@app.get("/wallet")
def wallet_workspace():
    """BAZAI Wallet console: agentic payment trust, approvals, evidence."""
    return FileResponse("static/wallet.html")


@app.get("/security")
def security_workspace():
    """Security Gateway workspace: injection detection and tool-poisoning defence."""
    return FileResponse("static/security.html")


@app.get("/decisions")
def decisions_workspace():
    """Decision Desk workspace: typed decisions and cost-aware model routing."""
    return FileResponse("static/decisions.html")


@app.get("/api/benchmark")
def benchmark():
    return {"goal": agent_gym.BENCHMARK["goal"],
            "success_criteria": agent_gym.BENCHMARK["success_criteria"],
            "sample_data": agent_gym.SAMPLE_DATA}


@app.get("/api/runs")
def runs():
    """Run history + the regression baseline the promotion gate uses."""
    return {
        "runs": run_history.recent_runs(50),
        "count": len(run_history.load_runs()),
        "baseline_score": run_history.baseline_score(),
        "regression_window": run_history.REGRESSION_WINDOW,
        "regression_tolerance": run_history.REGRESSION_TOLERANCE,
    }


@app.get("/api/leaderboard")
def leaderboard():
    """Per-model aggregation of the run history (best score first)."""
    return {"rows": run_history.leaderboard(), "count": len(run_history.load_runs())}


@app.get("/api/health")
def health():
    """Liveness/readiness probe with a little runtime state."""
    return {
        "status": "ok",
        "service": SERVICE_NAME,
        "runtime": "python",
        "version": SERVICE_VERSION,
        "uptime_s": round(time.time() - _START, 1),
        "runs": len(run_history.load_runs()),
        "baseline_score": run_history.baseline_score(),
    }


@app.get("/api/metrics")
def metrics():
    """Prometheus text exposition of process + run-history metrics."""
    m = run_history.metrics()
    lines = [
        "# HELP agentgym_up_seconds Process uptime in seconds.",
        "# TYPE agentgym_up_seconds gauge",
        f"agentgym_up_seconds {round(time.time() - _START, 1)}",
        "# HELP agentgym_runs_total Total recorded runs.",
        "# TYPE agentgym_runs_total counter",
        f"agentgym_runs_total {m['runs']}",
        "# HELP agentgym_promoted_total Runs whose promotion gate returned PROMOTE.",
        "# TYPE agentgym_promoted_total counter",
        f"agentgym_promoted_total {m['promoted']}",
        "# HELP agentgym_blocked_total Runs whose promotion gate returned BLOCK.",
        "# TYPE agentgym_blocked_total counter",
        f"agentgym_blocked_total {m['blocked']}",
        "# HELP agentgym_avg_evaluation_score Average evaluation score over all runs.",
        "# TYPE agentgym_avg_evaluation_score gauge",
        f"agentgym_avg_evaluation_score {m['avg_score'] if m['avg_score'] is not None else 'NaN'}",
        "# HELP agentgym_baseline_score Regression baseline (best of the recent window).",
        "# TYPE agentgym_baseline_score gauge",
        f"agentgym_baseline_score {m['baseline_score'] if m['baseline_score'] is not None else 'NaN'}",
        "# HELP agentgym_build_info Build information (always 1).",
        "# TYPE agentgym_build_info gauge",
        f'agentgym_build_info{{runtime="python",version="{SERVICE_VERSION}"}} 1',
    ]
    return Response("\n".join(lines) + "\n",
                    media_type="text/plain; version=0.0.4; charset=utf-8")


@app.get("/api/integrations")
def integrations_catalog():
    """Return the integration registry: groups + providers + which are wired."""
    return integrations.summary()


@app.post("/api/keys/check")
def check_keys(keys: Keys):
    results = {}

    # OpenAI: live validation (required unless the Nebius provider is selected).
    if not keys.openai_api_key.strip():
        results["openai"] = {"ok": None, "detail": "not provided (required unless provider = nebius)"}
    else:
        try:
            client = OpenAI(api_key=keys.openai_api_key.strip())
            client.models.list()
            results["openai"] = {"ok": True, "detail": "API key valid"}
        except Exception as e:  # noqa: BLE001
            results["openai"] = {"ok": False, "detail": str(e)[:240]}

    # Nebius Token Factory: validate the key by listing models on the endpoint.
    if (keys.nebius_api_key or "").strip():
        try:
            base = (keys.base_url or "").strip() or NEBIUS_BASE_URL
            nclient = OpenAI(api_key=keys.nebius_api_key.strip(), base_url=base)
            ids = {m.id for m in nclient.models.list().data}
            detail = f"API key valid ({len(ids)} models visible)"
            if (keys.model or "").strip() and keys.model.strip() in ids:
                detail += f"; model '{keys.model.strip()}' available"
            results["nebius"] = {"ok": True, "detail": detail}
        except Exception as e:  # noqa: BLE001
            results["nebius"] = {"ok": False, "detail": str(e)[:240]}
    else:
        results["nebius"] = {"ok": None, "detail": "not provided (optional)"}

    # Any other registry provider: validate the generic provider key live.
    prov = (keys.provider or "").strip().lower()
    if prov not in ("", "openai", "nebius") and (keys.provider_api_key or "").strip():
        spec = integrations.resolve(prov)
        base = (keys.base_url or "").strip() or spec["base_url"]
        if not base:
            results[prov] = {"ok": False,
                             "detail": "no base URL known for this provider; set the Base URL field"}
        else:
            try:
                pclient = OpenAI(api_key=keys.provider_api_key.strip(), base_url=base)
                pclient.models.list()
                results[prov] = {"ok": True, "detail": f"API key valid at {base}"}
            except Exception as e:  # noqa: BLE001
                results[prov] = {"ok": False, "detail": str(e)[:240]}

    # E2B: actually create and close a sandbox to validate the key.
    if keys.e2b_api_key and keys.e2b_api_key.strip():
        try:
            from e2b_code_interpreter import Sandbox
            domain = (keys.e2b_domain or "").strip()
            sbx = Sandbox.create(api_key=keys.e2b_api_key.strip(), **({"domain": domain} if domain else {}))
            try:
                sbx.run_code("print('ok')")
            finally:
                sbx.kill()
            results["e2b"] = {"ok": True,
                              "detail": "sandbox created, ran code, and closed successfully"
                              + (f" (domain={domain})" if domain else "")}
        except Exception as e:  # noqa: BLE001
            results["e2b"] = {"ok": False, "detail": f"sandbox failed: {str(e)[:220]}"}
    else:
        results["e2b"] = {"ok": None, "detail": "not provided (optional)"}

    # Braintrust: init a logger + push and flush a test span to validate the key.
    if keys.braintrust_api_key and keys.braintrust_api_key.strip():
        try:
            import braintrust
            logger = braintrust.init_logger(project="Bazai-Agent-Gym",
                                            api_key=keys.braintrust_api_key.strip())
            span = logger.start_span(name="key-check")
            span.log(input="key-check", output="ok")
            span.end()
            braintrust.flush()
            results["braintrust"] = {"ok": True, "detail": "logger verified and a test span was flushed"}
        except Exception as e:  # noqa: BLE001
            results["braintrust"] = {"ok": False, "detail": f"braintrust failed: {str(e)[:220]}"}
    else:
        results["braintrust"] = {"ok": None, "detail": "not provided (optional)"}

    # Langfuse: validate the key pair with a live auth check (tracing + scores).
    if (keys.langfuse_public_key or "").strip() and (keys.langfuse_secret_key or "").strip():
        try:
            lf = _langfuse_client(keys.langfuse_public_key.strip(),
                                  keys.langfuse_secret_key.strip(),
                                  keys.langfuse_base_url or "")
            ok = bool(lf.auth_check())
            results["langfuse"] = {
                "ok": ok,
                "detail": "keys valid (traces + scores enabled)" if ok
                          else "auth_check returned False; check the key pair",
            }
        except Exception as e:  # noqa: BLE001
            results["langfuse"] = {"ok": False, "detail": f"langfuse failed: {str(e)[:220]}"}
    else:
        results["langfuse"] = {"ok": None, "detail": "not provided (optional)"}

    # CoreWeave Agent Lens (W&B): OTLP/protobuf tracing. Validated as "provided"
    # because the ingest endpoint only responds to a real OTLP export.
    if (keys.agentlens_api_key or "").strip():
        entity = (keys.agentlens_entity or "").strip()
        project = (keys.agentlens_project or "").strip()
        route = f"{entity}/{project}" if entity and project else "(resource attributes not set)"
        results["agentlens"] = {
            "ok": True,
            "detail": f"traces + failure/evaluation signals will export to Agent Lens "
                      f"(project route: {route})",
        }
    else:
        results["agentlens"] = {"ok": None, "detail": "not provided (optional)"}

    # You.com: optional.
    if keys.you_api_key and keys.you_api_key.strip():
        results["you"] = {"ok": True, "detail": "provided; used for the Knowledge Brain"}
    else:
        results["you"] = {"ok": None, "detail": "not provided (optional)"}

    # Tavily: run a tiny live search to validate the key.
    if keys.tavily_api_key and keys.tavily_api_key.strip():
        try:
            import httpx
            r = httpx.post(
                "https://api.tavily.com/search",
                json={"api_key": keys.tavily_api_key.strip(),
                      "query": "ping", "max_results": 1, "search_depth": "basic"},
                timeout=15.0,
            )
            r.raise_for_status()
            n = len((r.json().get("results") or []))
            results["tavily"] = {"ok": True, "detail": f"search key valid ({n} result(s))"}
        except Exception as e:  # noqa: BLE001
            results["tavily"] = {"ok": False, "detail": f"tavily failed: {str(e)[:220]}"}
    else:
        results["tavily"] = {"ok": None, "detail": "not provided (optional)"}

    # PageIndex: validate the key by listing documents (READ tier).
    if keys.pageindex_api_key and keys.pageindex_api_key.strip():
        try:
            import httpx
            r = httpx.get(
                "https://api.pageindex.ai/docs",
                params={"limit": 1},
                headers={"Authorization": f"Bearer {keys.pageindex_api_key.strip()}"},
                timeout=15.0,
            )
            r.raise_for_status()
            total = r.json().get("total")
            detail = "document key valid" + (f" ({total} document(s))" if total is not None else "")
            doc = (keys.pageindex_doc_id or "").strip()
            if doc:
                detail += f"; using doc {doc}"
            results["pageindex"] = {"ok": True, "detail": detail}
        except Exception as e:  # noqa: BLE001
            results["pageindex"] = {"ok": False, "detail": f"pageindex failed: {str(e)[:220]}"}
    else:
        results["pageindex"] = {"ok": None, "detail": "not provided (optional)"}

    # The console enables Run when the *selected* provider's key verifies.
    results["ok"] = (bool(results["openai"]["ok"]) or bool(results["nebius"]["ok"])
                     or (prov not in ("", "openai", "nebius")
                         and bool(results.get(prov, {}).get("ok"))))
    return results


@app.post("/api/pageindex/upload")
def pageindex_upload(req: PageIndexUpload):
    """Upload a PDF to PageIndex Cloud and return its document id."""
    key = (req.pageindex_api_key or "").strip()
    if not key:
        return {"ok": False, "error": "PageIndex API key is required to upload"}
    if not req.file_base64:
        return {"ok": False, "error": "No file provided"}
    try:
        import base64

        import httpx
        data = base64.b64decode(req.file_base64)
        r = httpx.post(
            "https://api.pageindex.ai/doc",
            headers={"Authorization": f"Bearer {key}"},
            files={"file": (req.filename or "document.pdf", data)},
            data={"algorithm": "none", "wait": "60"},
            timeout=120.0,
        )
        r.raise_for_status()
        obj = r.json()
        return {"ok": True, "doc_id": obj.get("doc_id") or obj.get("id"),
                "name": obj.get("name"), "status": obj.get("status")}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": str(e)[:300]}


@app.post("/api/stt/token")
def stt_token(req: SttToken):
    """Mint a short-lived AssemblyAI streaming token.

    The browser captures mic audio, but the AssemblyAI API key stays with this
    server: it exchanges the user's key for a 60-second token which the browser
    then uses to open the streaming WebSocket directly. The key never appears in
    a client-side WebSocket URL.
    """
    key = (req.assemblyai_api_key or "").strip()
    if not key:
        return {"ok": False, "error": "AssemblyAI API key is required"}
    try:
        import httpx

        r = httpx.get(
            "https://streaming.assemblyai.com/v3/token",
            params={"expires_in_seconds": 60},
            headers={"Authorization": key},  # no "Bearer" prefix for streaming
            timeout=15.0,
        )
        r.raise_for_status()
        obj = r.json()
        return {"ok": True, "token": obj.get("token"),
                "expires_in_seconds": obj.get("expires_in_seconds")}
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": str(e)[:300]}


# --------------------------------------------------------------------------- #
# RAG Engine / Knowledge Hub                                                   #
# --------------------------------------------------------------------------- #
def _rag_client(nebius_key: str, base_url: str):
    """Build an OpenAI-compatible client for Nebius (or a custom base URL)."""
    key = (nebius_key or "").strip()
    if not key:
        raise ValueError("Nebius Token Factory API key is required")
    return OpenAI(api_key=key, base_url=(base_url or "").strip() or NEBIUS_BASE_URL,
                  timeout=90.0, max_retries=3)


@app.get("/api/rag/bundles")
def rag_bundles():
    """List the in-memory knowledge bundles currently held by the server."""
    return {"bundles": [
        {"bundle_id": bid, "name": b["name"], "chunks": len(b["chunks"]),
         "sources": b["sources"], "embedding_model": b["embedding_model"],
         "dimensions": b["dimensions"], "created": b["created"]}
        for bid, b in _RAG_BUNDLES.items()
    ]}


@app.get("/api/rag/ocr/backends")
def rag_ocr_backends():
    """Report which PaddleOCR backends this runtime can use."""
    return ocr_engine.backend_info()


@app.get("/api/rag/search/modes")
def rag_search_modes():
    """Report the retrieval modes and hybrid fusion strategies available."""
    return {
        "modes": list(rag_engine.SEARCH_MODES),
        "fusions": list(rag_engine.FUSIONS),
        "default_mode": rag_engine.DEFAULT_SEARCH_MODE,
        "default_fusion": rag_engine.DEFAULT_FUSION,
    }


@app.post("/api/rag/ingest")
def rag_ingest(req: RagIngest):
    """Extract -> chunk -> embed uploaded documents and build a search index."""
    import base64

    if not req.files:
        return {"ok": False, "error": "No files provided"}
    try:
        client = _rag_client(req.nebius_api_key, req.base_url or "")
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": str(e)}

    embedding_model = (req.embedding_model or "").strip() or NEBIUS_EMBEDDING_MODEL
    backend = (req.ocr_backend or "service").strip() or "service"
    ocr_used = False

    def _ocr(data: bytes, filename: str):
        nonlocal ocr_used
        ocr_used = True
        return ocr_engine.run_ocr(
            data, filename, backend=backend,
            service_url=req.ocr_service_url or "",
            api_key=req.ocr_api_key or "", lang=req.ocr_lang or "")

    ocr = _ocr if req.ocr_enabled else None
    ocr_min_chars = int(req.ocr_min_chars or 20)

    elements, file_errors = [], []
    for f in req.files:
        try:
            data = base64.b64decode(f.file_base64)
            elements.extend(rag_engine.extract_file(
                f.filename or "document", data, ocr=ocr,
                ocr_min_chars=ocr_min_chars))
        except Exception as e:  # noqa: BLE001
            file_errors.append({"file": f.filename, "error": str(e)[:200]})

    if not elements:
        return {"ok": False, "error": "No readable content extracted",
                "file_errors": file_errors}

    report = rag_engine.quality_report(elements)
    chunks = rag_engine.make_chunks(
        elements,
        max_chars=int(req.max_chars or rag_engine.MAX_CHARS),
        overlap_chars=int(req.overlap_chars or rag_engine.OVERLAP_CHARS),
    )
    if not chunks:
        return {"ok": False, "error": "No chunks produced", "file_errors": file_errors}

    try:
        vectors = rag_engine.embed_texts(client, embedding_model,
                                         [c["text"] for c in chunks])
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": f"Embedding failed: {str(e)[:300]}"}

    index = rag_engine.VectorIndex()
    index.add(vectors, chunks)
    sparse = rag_engine.SparseIndex()  # BM25 half of hybrid retrieval
    sparse.add(chunks)

    bundle_id = uuid.uuid4().hex[:12]
    sources = sorted({c["source"] for c in chunks})
    name = ", ".join(sources)[:120]
    _RAG_BUNDLES[bundle_id] = {
        "name": name, "chunks": chunks, "index": index, "sparse": sparse,
        "embedding_model": embedding_model,
        "dimensions": len(vectors[0]) if vectors else 0,
        "sources": sources, "created": time.time(),
    }
    return {
        "ok": True, "bundle_id": bundle_id, "name": name, "documents": report,
        "chunks": len(chunks), "dimensions": len(vectors[0]) if vectors else 0,
        "embedding_model": embedding_model, "file_errors": file_errors,
    }


@app.post("/api/rag/query")
def rag_query(req: RagQuery):
    """Answer a question from a bundle: embed -> cosine top-k -> grounded reply."""
    bundle = _RAG_BUNDLES.get((req.bundle_id or "").strip())
    if bundle is None:
        return {"ok": False, "error": "Unknown bundle — ingest documents first"}
    question = (req.question or "").strip()
    if not question:
        return {"ok": False, "error": "Question is required"}
    try:
        client = _rag_client(req.nebius_api_key, req.base_url or "")
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": str(e)}

    chat_model = (req.chat_model or "").strip() or NEBIUS_CHAT_MODEL
    top_k = max(1, min(int(req.top_k or 5), 20))
    mode = (req.search_mode or rag_engine.DEFAULT_SEARCH_MODE).strip().lower()
    fusion = (req.fusion or rag_engine.DEFAULT_FUSION).strip().lower()
    try:
        qvec = rag_engine.embed_texts(client, bundle["embedding_model"], [question])[0]
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": f"Embedding failed: {str(e)[:300]}"}

    matches = rag_engine.hybrid_search(
        bundle["index"], bundle.get("sparse"), qvec, question, top_k,
        mode=mode, fusion=fusion)
    # Security gateway: scan retrieved passages for indirect prompt injection.
    security = security_gateway.scan_matches(matches)
    quarantined = 0
    if req.quarantine and security["blocked"]:
        blocked = {c["index"] for c in security["chunks"] if c["action"] == "block"}
        quarantined = len(blocked)
        matches = [m for i, m in enumerate(matches) if i not in blocked]
    result = rag_engine.answer_question(client, chat_model, question, matches)
    return {"ok": result["status"] != "error", "top_k": top_k, "search_mode": mode,
            "fusion": fusion, "retrieved": len(matches), "security": security,
            "quarantined": quarantined, **result}


@app.post("/api/rag/export")
def rag_export(req: RagBundleId):
    """Download the bundle's chunks as an Open Knowledge Format (OKF) zip."""
    bundle = _RAG_BUNDLES.get((req.bundle_id or "").strip())
    if bundle is None:
        return {"ok": False, "error": "Unknown bundle"}
    blob = rag_engine.build_okf_zip(bundle["chunks"])
    safe = re.sub(r"[^A-Za-z0-9._-]+", "_", bundle["name"])[:60] or "bundle"
    return Response(content=blob, media_type="application/zip",
                    headers={"Content-Disposition": f'attachment; filename="{safe}.okf.zip"'})


@app.post("/api/rag/delete")
def rag_delete(req: RagBundleId):
    """Drop a bundle's index from memory."""
    return {"ok": _RAG_BUNDLES.pop((req.bundle_id or "").strip(), None) is not None}


# --------------------------------------------------------------------------- #
# Security Gateway (prompt-injection / tool-poisoning defence)                 #
# --------------------------------------------------------------------------- #
@app.get("/api/security/policy")
def security_policy():
    """Describe the detector: pattern names, severities and the active policy."""
    return {"ok": True, **security_gateway.policy()}


@app.post("/api/security/scan")
def security_scan(req: SecurityText):
    """Scan one piece of text for prompt-injection patterns."""
    return {"ok": True, **security_gateway.scan_text(req.text or "")}


@app.post("/api/security/inspect")
def security_inspect(req: SecurityValue):
    """Scan every string inside a JSON-like value (tool schema or tool output)."""
    return {"ok": True, **security_gateway.scan_value(req.value)}


@app.post("/api/security/evaluate")
def security_evaluate(req: SecurityValue):
    """Evaluate a tool/output payload and return the gateway decision."""
    payload: dict = {}
    if req.tool is not None:
        payload["tool"] = req.tool
    if req.output is not None:
        payload["output"] = req.output
    if not payload and req.value is not None:
        payload["value"] = req.value
    return {"ok": True, **security_gateway.evaluate(payload)}


# --------------------------------------------------------------------------- #
# Decision Desk (typed decisions + cost-aware model routing)                   #
# --------------------------------------------------------------------------- #
def _decision_payload(kind: str, text: str, req: "DecisionRequest") -> dict:
    """Build the typed request body for a live Decisions API call."""
    if kind == "predicate":
        return decision_engine.build_predicate_request(text, req.instructions or "", req.model or None)
    if kind == "score":
        return decision_engine.build_score_request(text, req.model or None)
    return decision_engine.build_choice_request(text, req.options, req.model or None)


@app.get("/api/decisions/meta")
def decisions_meta():
    """Describe the Decision Desk: decision types, routes, tasks and prices."""
    return {"ok": True, **decision_engine.meta()}


@app.post("/api/decisions/evaluate")
def decisions_evaluate(req: DecisionRequest):
    """Evaluate a typed decision (choice / predicate / score)."""
    text = (req.input or "").strip()
    if not text:
        return {"ok": False, "error": "Input is required"}
    if len(text) > 12000:
        return {"ok": False, "error": "Input is too long"}
    kind = (req.type or "choice").strip().lower()
    if req.live and (req.api_key or "").strip():
        try:
            response = decision_engine.call_decisions_api(
                _decision_payload(kind, text, req), req.api_key, req.base_url or None)
            answer = (response.get("answers") or [{}])[0]
            return {"ok": True, "mode": "live", "result": answer}
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "error": str(e)[:300]}
    try:
        return {"ok": True, **decision_engine.evaluate(kind, text, req.options, req.instructions)}
    except ValueError as e:
        return {"ok": False, "error": str(e)}


@app.post("/api/decisions/route")
def decisions_route(req: DecisionRouteReq):
    """Route a prompt to the cheapest allowed model and estimate the cost."""
    try:
        return {"ok": True, **decision_engine.route(
            (req.task or "summary").strip().lower(), req.prompt or "", req.output_tokens or 300)}
    except ValueError as e:
        return {"ok": False, "error": str(e)}


# --------------------------------------------------------------------------- #
# Model registry (Nebius Token Factory catalog)                               #
# --------------------------------------------------------------------------- #
@app.get("/api/models/catalog")
def models_catalog():
    """Return the cached Nebius catalog (all models + capabilities + defaults)."""
    cached = model_registry.load_catalog()
    if cached is None:
        return {"ok": False, "cached": False,
                "error": "No catalog cached yet — POST /api/models/refresh with a Nebius key."}
    return {"ok": True, "cached": True, **cached}


@app.post("/api/models/refresh")
def models_refresh(req: ModelsCatalogReq):
    """Download the full model catalog (verbose) from Token Factory and cache it."""
    try:
        catalog = model_registry.refresh(req.nebius_api_key, req.base_url or "")
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": str(e)[:300]}
    return {"ok": True, "cached": False, **catalog}


# --------------------------------------------------------------------------- #
# Vision / Vision-Language                                                     #
# --------------------------------------------------------------------------- #
@app.post("/api/vision/analyze")
def vision_analyze(req: VisionAnalyze):
    """Analyze an image with a Nebius VLM, or detect objects with Ultralytics VLM-2B."""
    import base64

    if not req.image_base64:
        return {"ok": False, "error": "No image provided"}
    try:
        image_bytes = base64.b64decode(req.image_base64)
    except Exception:  # noqa: BLE001
        return {"ok": False, "error": "image_base64 is not valid base64"}

    classes = req.classes or vision_engine.DEFAULT_CLASSES
    backend = (req.backend or "nebius").strip().lower()

    if backend == "ultralytics":
        try:
            payload = vision_engine.predict_ultralytics(
                req.ultralytics_api_key or "", image_bytes, req.filename or "image.jpg",
                classes, (req.ultralytics_model or "").strip() or vision_engine.ULTRALYTICS_MODEL)
        except Exception as e:  # noqa: BLE001
            return {"ok": False, "error": f"Ultralytics failed: {str(e)[:280]}"}
        detections = vision_engine.extract_detections(payload)
        width = req.image_width or vision_engine._num(vision_engine._dig(payload, "width"))
        height = req.image_height or vision_engine._num(vision_engine._dig(payload, "height"))
        return {"ok": True, "backend": "ultralytics", "classes": classes,
                "detections": detections, "analytics": vision_engine.analytics(detections, classes),
                "image_width": width, "image_height": height, "raw": payload}

    try:
        client = _rag_client(req.nebius_api_key, req.base_url or "")
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": str(e)}
    model = (req.model or "").strip() or NEBIUS_VISION_MODEL
    try:
        result = vision_engine.analyze_nebius(
            client, model, vision_engine.data_url(image_bytes), req.prompt or "")
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": f"Vision model failed: {str(e)[:280]}"}
    return {"ok": True, "backend": "nebius", "classes": classes, **result}


@app.post("/api/vision/export")
def vision_export(req: VisionExport):
    """Export detections as YOLO labels, CSV, or JSON."""
    fmt = (req.format or "yolo").strip().lower()
    classes = req.classes or vision_engine.DEFAULT_CLASSES
    detections = req.detections or (
        vision_engine.extract_detections(req.raw) if req.raw else [])
    if fmt == "csv":
        body, ext, media = vision_engine.detections_to_csv(detections), "csv", "text/csv"
    elif fmt == "json":
        body = vision_engine.detections_to_json(req.raw, detections, classes)
        ext, media = "json", "application/json"
    else:
        size = (req.image_width or 1, req.image_height or 1)
        body = vision_engine.export_yolo_labels(detections, classes, size)
        ext, media = "txt", "text/plain"
    return Response(content=body, media_type=f"{media}; charset=utf-8",
                    headers={"Content-Disposition": f'attachment; filename="detections.{ext}"'})


# --------------------------------------------------------------------------- #
# BAZAI Wallet — agentic payment trust (Trust Fabric)                          #
# --------------------------------------------------------------------------- #
def _wallet_identity(request: Request) -> dict:
    """Resolve the caller's identity from a signed ``Authorization: Bearer`` token."""
    header = request.headers.get("Authorization") or ""
    scheme, _, token = header.partition(" ")
    if scheme.lower() != "bearer" or not token.strip():
        raise HTTPException(status_code=401, detail="Missing bearer token")
    payload = wallet_engine.verify_signed_identity_token(token.strip())
    if payload is None:
        raise HTTPException(status_code=401, detail="Invalid or expired identity token")
    return payload


def _wallet_call(fn, *args, **kwargs):
    """Run a wallet-engine call, mapping WalletError to its HTTP status."""
    try:
        return fn(*args, **kwargs)
    except wallet_engine.WalletError as e:
        raise HTTPException(status_code=e.status, detail=e.detail) from e


@app.post("/api/wallet/login")
def wallet_login(req: WalletLogin):
    """Issue a signed HS256 identity token for a demo user."""
    return _wallet_call(wallet_engine.login, req.username, req.password)


@app.get("/api/wallet/scenarios")
def wallet_scenarios():
    """The adversarial scenario library (safe + the 5 attack classes)."""
    scenarios = wallet_engine.list_scenarios()
    return {"scenarios": scenarios, "count": len(scenarios)}


@app.get("/api/wallet/merchants")
def wallet_merchants():
    """The server-priced merchant catalog (prices are never trusted from clients)."""
    return wallet_engine.STORE.list_merchants()


@app.post("/api/wallet/evaluate")
def wallet_evaluate(req: WalletEvaluate):
    """Run the full intent -> policy -> risk -> authorization pipeline in one call."""
    return wallet_engine.evaluate_transaction(
        prompt=req.prompt, user_id=req.user_id, merchant=req.merchant,
        cart_total=req.cart_total, category=req.category, max_amount=req.max_amount)


@app.post("/api/wallet/checkouts")
def wallet_create_checkout(req: WalletCheckout, request: Request):
    """Create a server-priced checkout for the authenticated shopper."""
    identity = _wallet_identity(request)
    items = [item.model_dump() for item in req.items]
    return _wallet_call(wallet_engine.STORE.create_checkout, user_id=identity["sub"],
                        merchant_id=req.merchant_id, items=items)


@app.get("/api/wallet/checkouts/{checkout_id}")
def wallet_get_checkout(checkout_id: str, request: Request):
    """Fetch a checkout the caller owns (or any, as admin)."""
    identity = _wallet_identity(request)
    return _wallet_call(wallet_engine.STORE.get_checkout, checkout_id, identity)


@app.post("/api/wallet/approvals")
def wallet_create_approval(req: WalletApproval, request: Request):
    """Open a human-approval request (with its A2UI card + AG-UI session)."""
    identity = _wallet_identity(request)
    return _wallet_call(wallet_engine.STORE.create_approval, identity, req.model_dump())


@app.get("/api/wallet/approvals")
def wallet_list_approvals(request: Request):
    """List approvals visible to the caller's approval groups."""
    identity = _wallet_identity(request)
    return _wallet_call(wallet_engine.STORE.list_approvals, identity)


@app.get("/api/wallet/approvals/{approval_id}")
def wallet_get_approval(approval_id: str, request: Request):
    """Fetch one approval (with its card + AG-UI session)."""
    identity = _wallet_identity(request)
    return _wallet_call(wallet_engine.STORE.get_approval, approval_id, identity)


@app.post("/api/wallet/approvals/{approval_id}/decision")
def wallet_decide_approval(approval_id: str, req: WalletDecision, request: Request):
    """Approve or reject; enforces separation-of-duties and group membership."""
    identity = _wallet_identity(request)
    return _wallet_call(wallet_engine.STORE.decide_approval, approval_id, identity, req.approved)


@app.get("/api/wallet/approvals/{approval_id}/evidence")
def wallet_evidence(approval_id: str, request: Request):
    """The tamper-evident hash-chained evidence for an approval."""
    identity = _wallet_identity(request)
    return _wallet_call(wallet_engine.STORE.get_evidence, approval_id, identity)


@app.get("/api/wallet/audit/export")
def wallet_audit_export(request: Request, format: str = "json"):
    """Export the audit trail as JSON or CSV (auditor/admin only)."""
    identity = _wallet_identity(request)
    body, media, filename = _wallet_call(wallet_engine.STORE.export_audit, identity, format)
    return Response(content=body, media_type=f"{media}; charset=utf-8",
                    headers={"Content-Disposition": f'attachment; filename="{filename}"'})


@app.post("/api/run")
def run(keys: Keys):
    def sse(obj):
        return f"data: {json.dumps(obj, default=str)}\n\n"

    def event_stream():
        handler = None
        if keys.braintrust_api_key and keys.braintrust_api_key.strip():
            try:
                import braintrust
                try:
                    from braintrust.integrations.langchain import BraintrustCallbackHandler
                except Exception:  # noqa: BLE001
                    from braintrust_langchain import BraintrustCallbackHandler
                braintrust.init_logger(project="Bazai-Agent-Gym",
                                       api_key=keys.braintrust_api_key.strip())
                handler = BraintrustCallbackHandler()
                yield sse({"type": "info",
                           "message": "Braintrust tracing enabled (project='Bazai-Agent-Gym', LangChain callback handler attached)"})
            except Exception as e:  # noqa: BLE001
                yield sse({"type": "info", "message": f"Braintrust disabled: {e}"})

        # CoreWeave Agent Lens: export the run (and its Langfuse spans) to the
        # W&B OTLP endpoint over protobuf. Initialised *before* the Langfuse
        # client so the shared TracerProvider carries the wandb.entity/project
        # routing resource attributes and Langfuse then reuses it.
        lens = None
        if (keys.agentlens_api_key or "").strip():
            try:
                import agent_telemetry
                lens = agent_telemetry.init_agent_lens(
                    keys.agentlens_api_key.strip(),
                    entity=(keys.agentlens_entity or "").strip(),
                    project=(keys.agentlens_project or "").strip(),
                    endpoint=(keys.agentlens_endpoint or "").strip(),
                )
                if lens is not None:
                    yield sse({"type": "info",
                               "message": f"Agent Lens telemetry enabled (OTLP -> {lens.endpoint})"})
            except Exception as e:  # noqa: BLE001
                lens = None
                yield sse({"type": "info", "message": f"Agent Lens disabled: {e}"})

        llm_key, llm_base, llm_model = resolve_llm(
            keys.provider or "openai", keys.openai_api_key or "",
            keys.nebius_api_key or "", keys.base_url or "", keys.model or "",
            keys.provider_api_key or "")
        run_keys = {
            "openai_api_key": llm_key,
            "base_url": llm_base,
            "e2b_api_key": (keys.e2b_api_key or "").strip(),
            "e2b_domain": (keys.e2b_domain or "").strip(),
            "braintrust_api_key": (keys.braintrust_api_key or "").strip(),
            "you_api_key": (keys.you_api_key or "").strip(),
            "tavily_api_key": (keys.tavily_api_key or "").strip(),
            "pageindex_api_key": (keys.pageindex_api_key or "").strip(),
            "pageindex_doc_id": (keys.pageindex_doc_id or "").strip(),
        }
        model = llm_model
        rounds = int(keys.rounds or 3)
        goal = (keys.goal or "").strip()

        # Langfuse: optional second tracer. It captures the full agent run with
        # nested tool/generation observations and receives the evaluation scores.
        lf = None
        lf_handler = None
        if (keys.langfuse_public_key or "").strip() and (keys.langfuse_secret_key or "").strip():
            try:
                from langfuse.langchain import CallbackHandler as LangfuseCallbackHandler
                lf = _langfuse_client(keys.langfuse_public_key.strip(),
                                      keys.langfuse_secret_key.strip(),
                                      keys.langfuse_base_url or "")
                lf_handler = LangfuseCallbackHandler(public_key=keys.langfuse_public_key.strip())
                yield sse({"type": "info",
                           "message": "Langfuse tracing enabled (full agent run + nested tool/generation observations, with evaluation scores)"})
            except Exception as e:  # noqa: BLE001
                lf = None
                lf_handler = None
                yield sse({"type": "info", "message": f"Langfuse disabled: {e}"})

        # Group related runs so Langfuse can roll them up into one session.
        import hashlib
        session_id = "agent-gym-" + hashlib.md5(
            f"{goal}|{model}".encode("utf-8")).hexdigest()[:10]

        def pipeline_events(obs, sink):
            """Stream the pipeline, then score the finished run with the evaluators."""
            final_state = None
            for ev in agent_gym.run_pipeline(
                keys=run_keys, model=model, rounds=rounds, goal=goal,
                braintrust_handler=handler, langfuse_handler=lf_handler,
            ):
                if ev.get("type") == "final":
                    final_state = ev.get("state")
                yield ev

            if final_state is None:
                return
            sink["state"] = final_state
            try:
                outcome = agent_gym.run_evaluation(run_keys, model, final_state,
                                                   judge_handler=lf_handler, obs=obs)
                judge = outcome.get("judge") or {}
                sink["code"] = outcome.get("code")
                sink["judge"] = judge
                yield {"type": "evaluation", "code": outcome.get("code"),
                       "judge": judge, "overall": judge.get("overall"),
                       "failure_type": judge.get("failure_type")}
            except Exception as e:  # noqa: BLE001
                yield {"type": "info", "message": f"Evaluation skipped: {e}"}

        # The Bazai metadata contract + GenAI semantic conventions applied to the
        # run's root span (folded into the existing Langfuse OTel span).
        root_attrs = {
            "gen_ai.operation.name": "invoke_agent",
            "gen_ai.conversation.id": session_id,
            "user.id": "agent-gym-user",
            "gen_ai.request.model": model,
            "bazai.agent_id": "nine-brain-agent-gym",
            "bazai.agent_version": "1.0.0",
            "bazai.tenant_id": "agent-gym-tenant",
            "bazai.workflow_id": "nine-brain-eval",
            "bazai.security_policy": "zero-trust",
            "bazai.quarantine_status": "active",
            "bazai.model": model,
            "gen_ai.input.messages": json.dumps(
                [{"role": "user", "content": goal or agent_gym.BENCHMARK["goal"]}]),
        }
        sink: dict = {}
        # The regression baseline is the best recent score, read *before* this
        # run is recorded so a run never becomes its own baseline.
        baseline = run_history.baseline_score()

        def governance_event(root_span):
            """Turn the evaluation into a Bazai control-plane decision.

            The promotion gate is always computed (its score also feeds the
            regression baseline); the Agent Lens span enrichment and failure
            signal are only produced when Agent Lens is enabled.
            """
            if not sink.get("judge"):
                return None
            gov = agent_telemetry.governance_signals(sink.get("code"), sink.get("judge"),
                                                     baseline_score=baseline)
            gate = agent_telemetry.promotion_gate(
                gov["evaluation_score"], gov["risk_score"], gov["regression_passed"],
                gov.get("regression_reason"))
            quarantine = "quarantined" if gate["decision"] == "BLOCK" else "active"
            judge = sink.get("judge") or {}
            if lens is not None:
                if gov["failure_type"] and gov["failure_type"] != "none":
                    agent_telemetry.record_failure(
                        agent_id="nine-brain-agent-gym", failure_type=gov["failure_type"],
                        risk_score=gov["risk_score"], quarantine_status=quarantine,
                        details=(judge.get("reason") or "see judge failure_type")[:500])
                if root_span is not None:
                    execution = (sink.get("state") or {}).get("execution") or {}
                    agent_telemetry.set_span_attributes(root_span, {
                        "bazai.risk_score": gov["risk_score"],
                        "bazai.evaluation_score": gov["evaluation_score"],
                        "bazai.quarantine_status": quarantine,
                        "gen_ai.output.messages": json.dumps(
                            [{"role": "assistant", "content": execution.get("result") or ""}]),
                    })
                    if gate["decision"] == "BLOCK":
                        from opentelemetry.trace import Status, StatusCode
                        root_span.set_status(Status(StatusCode.ERROR, "; ".join(gate["reasons"])))
            run_history.record_run({
                "runtime": "python",
                "session_id": session_id,
                "goal": goal or agent_gym.BENCHMARK["goal"],
                "model": model,
                "evaluation_score": gov["evaluation_score"],
                "risk_score": gov["risk_score"],
                "code_passed": gov["code_passed"],
                "regression_passed": gov["regression_passed"],
                "baseline_score": gov["baseline_score"],
                "delta": gov["delta"],
                "failure_type": gov["failure_type"],
                "decision": gate["decision"],
                "reasons": gate["reasons"],
            })
            return {"type": "governance", "runtime": "python", "gate": gate, **gov}

        def governance_frames(frame):
            """The governance decision, plus the A2UI update that fills the gate card."""
            yield sse(frame)
            yield sse({"type": "a2ui", "surface_id": a2ui_ui.SURFACE_ID,
                       "messages": a2ui_ui.build_governance_messages(
                           sink.get("code") or {}, sink.get("judge") or {},
                           frame.get("gate") or {})})

        try:
            if lf is not None:
                from langfuse import propagate_attributes
                with lf.start_as_current_observation(
                    as_type="agent",
                    name="Nine-Brain Agent Gym",
                    input={"goal": goal or "(benchmark)", "model": model, "rounds": rounds},
                    metadata={"runtime": "python", "session_id": session_id},
                ) as root:
                    root_span = None
                    if lens is not None:
                        from opentelemetry import trace as _otel
                        root_span = _otel.get_current_span()
                        agent_telemetry.set_span_attributes(root_span, root_attrs)
                    with propagate_attributes(
                        session_id=session_id,
                        user_id="agent-gym-user",
                        environment="agent-gym",
                        trace_name="Nine-Brain Agent Gym",
                        tags=["agent-gym", "python"],
                    ):
                        for ev in pipeline_events(root, sink):
                            yield sse(ev)
                    frame = governance_event(root_span)
                    if frame is not None:
                        yield from governance_frames(frame)
            elif lens is not None:
                with agent_telemetry.bazai_span("invoke_agent", **root_attrs) as root_span:
                    for ev in pipeline_events(None, sink):
                        yield sse(ev)
                    frame = governance_event(root_span)
                    if frame is not None:
                        yield from governance_frames(frame)
            else:
                for ev in pipeline_events(None, sink):
                    yield sse(ev)
                frame = governance_event(None)
                if frame is not None:
                    yield from governance_frames(frame)
        except Exception as e:  # noqa: BLE001
            yield sse({"type": "error", "message": str(e)})

        if handler is not None:
            try:
                import braintrust
                braintrust.flush()
                yield sse({"type": "info", "message": "Braintrust traces flushed to the dashboard"})
            except Exception as e:  # noqa: BLE001
                yield sse({"type": "info", "message": f"Braintrust flush failed: {e}"})

        if lf is not None:
            try:
                lf.flush()
                yield sse({"type": "info", "message": "Langfuse traces flushed to the dashboard"})
            except Exception as e:  # noqa: BLE001
                yield sse({"type": "info", "message": f"Langfuse flush failed: {e}"})

        if lens is not None:
            try:
                lens.flush()
                yield sse({"type": "info",
                           "message": "Agent Lens traces + failure signals flushed (OTLP)"})
            except Exception as e:  # noqa: BLE001
                yield sse({"type": "info", "message": f"Agent Lens flush failed: {e}"})

        yield sse({"type": "done"})

    return StreamingResponse(event_stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


if __name__ == "__main__":
    import os

    import uvicorn
    uvicorn.run(app, host=os.environ.get("HOST", "127.0.0.1"),
                port=int(os.environ.get("PORT", "8000")),
                timeout_graceful_shutdown=10)
