"""AgentUI - a small web front-end for the Nine-Brain Agent Gym (OpenAI SDK).

Keys are provided by the user in the browser and are used per-request only;
nothing is written to disk except the run history (the promotion-gate outcome
of each evaluation, used as the regression baseline).
"""
import json
import time
import uuid
from contextlib import asynccontextmanager
from typing import Optional

from fastapi import FastAPI, Request
from fastapi.responses import FileResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from openai import OpenAI

import envfile

envfile.load_env()  # load .env before run_history reads AGENT_GYM_RUNS_FILE

import agent_gym  # noqa: E402
import a2ui_ui  # noqa: E402
import run_history  # noqa: E402

SERVICE_NAME = "bazai-agent-paradise"
SERVICE_VERSION = "1.2.0"
_START = time.time()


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


@app.get("/")
def index():
    """The landing page: explains each brain and model, then connects a key."""
    return FileResponse("static/landing.html")


@app.get("/console")
def console():
    """The run console (the app itself) reached after a model is chosen."""
    return FileResponse("static/index.html")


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


@app.post("/api/keys/check")
def check_keys(keys: Keys):
    results = {}

    # OpenAI: live validation (required).
    if not keys.openai_api_key.strip():
        results["openai"] = {"ok": False, "detail": "OpenAI API key is required"}
    else:
        try:
            client = OpenAI(api_key=keys.openai_api_key.strip())
            client.models.list()
            results["openai"] = {"ok": True, "detail": "API key valid"}
        except Exception as e:  # noqa: BLE001
            results["openai"] = {"ok": False, "detail": str(e)[:240]}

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

    results["ok"] = bool(results["openai"]["ok"])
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

        run_keys = {
            "openai_api_key": keys.openai_api_key.strip(),
            "e2b_api_key": (keys.e2b_api_key or "").strip(),
            "e2b_domain": (keys.e2b_domain or "").strip(),
            "braintrust_api_key": (keys.braintrust_api_key or "").strip(),
            "you_api_key": (keys.you_api_key or "").strip(),
            "tavily_api_key": (keys.tavily_api_key or "").strip(),
            "pageindex_api_key": (keys.pageindex_api_key or "").strip(),
            "pageindex_doc_id": (keys.pageindex_doc_id or "").strip(),
        }
        model = (keys.model or "gpt-4o-mini").strip()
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
