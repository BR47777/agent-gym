"""Bazai telemetry -> CoreWeave Agent Lens.

Shared OpenTelemetry layer for the Nine-Brain Agent Gym. It implements the
`Bazai Agent Paradise -> CoreWeave Agent Lens` notebook: it (a) exports the
existing Langfuse-instrumented run to CoreWeave Agent Lens over OTLP/protobuf,
and (b) attaches the Bazai metadata contract (`bazai.*`) and the OpenTelemetry
GenAI semantic conventions (`gen_ai.*`) to those same spans, so the control
plane can read identity, security, sandbox and lifecycle state from one trace.

Runtime flow:
    Agent Runtime -> Bazai Telemetry -> OpenTelemetry -> CoreWeave Agent Lens
                  -> failure/evaluation signal -> Bazai Control Plane
                  -> sandbox/quarantine -> regression evaluation -> promotion
"""
from __future__ import annotations

import json
from contextlib import contextmanager
from typing import Any, Dict, Optional

from opentelemetry import trace
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.trace import Status, StatusCode

# CoreWeave Agent Lens OTLP ingest. Uses protobuf over HTTP (the W&B endpoint
# does not accept the JSON encoding), so the exporter is the *proto* variant.
AGENT_LENS_DEFAULT_ENDPOINT = "https://trace.wandb.ai/agents/otel/v1/traces"
SERVICE_NAME = "bazai-agent-paradise"
SERVICE_VERSION = "1.1.0"

# The Bazai metadata contract. Keep these names stable even if the agent
# framework underneath changes.
BAZAI_ATTRIBUTES = [
    "bazai.agent_id",
    "bazai.agent_version",
    "bazai.tenant_id",
    "bazai.workflow_id",
    "bazai.tool_id",
    "bazai.mcp_server",
    "bazai.sandbox_id",
    "bazai.security_policy",
    "bazai.risk_score",
    "bazai.quarantine_status",
    "bazai.model",
    "bazai.token_cost",
    "bazai.evaluation_score",
]

# Promotion-gate thresholds (from the notebook's Bazai promotion gate).
BLOCK_RISK_SCORE = 0.80
BLOCK_EVALUATION_SCORE = 0.90

# A run that scores more than this below the recent baseline is a regression.
REGRESSION_TOLERANCE = 0.05


class AgentLensHandle:
    """Handle to the Agent Lens span processor attached to the shared provider."""

    def __init__(self, provider: TracerProvider, processor: BatchSpanProcessor, endpoint: str):
        self.provider = provider
        self.processor = processor
        self.endpoint = endpoint

    def flush(self) -> None:
        self.processor.force_flush()


def _tracer() -> trace.Tracer:
    # Resolve lazily so the tracer binds to the provider that is current at call
    # time (our provider is registered before Langfuse reuses it).
    return trace.get_tracer(SERVICE_NAME, SERVICE_VERSION)


def set_span_attributes(span: trace.Span, attributes: Dict[str, Any]) -> None:
    """Set OTel attributes, coercing values into the types OTel accepts."""
    for key, value in attributes.items():
        if value is None:
            continue
        if isinstance(value, (bool, int, float, str)):
            span.set_attribute(key, value)
        elif isinstance(value, (list, tuple, dict)):
            span.set_attribute(key, json.dumps(value, ensure_ascii=False, default=str))
        else:
            span.set_attribute(key, str(value))


def current_span() -> trace.Span:
    return trace.get_current_span()


@contextmanager
def bazai_span(name: str, operation_name: Optional[str] = None, **attributes: Any):
    """Create a span carrying the Bazai metadata contract, recording failures."""
    with _tracer().start_as_current_span(name) as span:
        if operation_name:
            span.set_attribute("gen_ai.operation.name", operation_name)
        set_span_attributes(span, attributes)
        try:
            yield span
        except Exception as exc:  # noqa: BLE001
            span.record_exception(exc)
            span.set_attribute("error.type", type(exc).__name__)
            span.set_status(Status(StatusCode.ERROR, str(exc)))
            raise


def init_agent_lens(api_key: str, entity: str = "", project: str = "",
                    endpoint: str = "", service_version: str = SERVICE_VERSION
                    ) -> Optional[AgentLensHandle]:
    """Attach a protobuf OTLP exporter to the shared TracerProvider.

    The provider is created here (before the Langfuse client is constructed) so
    its resource carries the `wandb.entity` / `wandb.project` routing attributes
    and Langfuse then reuses the same provider, exporting one trace to both
    backends ("fold into the existing Langfuse OTel spans").
    """
    api_key = (api_key or "").strip()
    if not api_key:
        return None

    endpoint = (endpoint or "").strip() or AGENT_LENS_DEFAULT_ENDPOINT

    provider = trace.get_tracer_provider()
    if not isinstance(provider, TracerProvider):
        attrs: Dict[str, str] = {
            "service.name": SERVICE_NAME,
            "service.version": service_version,
        }
        if entity:
            attrs["wandb.entity"] = entity
        if project:
            attrs["wandb.project"] = project
        provider = TracerProvider(resource=Resource.create(attrs))
        trace.set_tracer_provider(provider)

    headers = {"wandb-api-key": api_key}
    # `project_id` is the documented header fallback for routing when the
    # resource attributes are not propagated (format: [TEAM]/[PROJECT]).
    if entity and project:
        headers["project_id"] = f"{entity}/{project}"

    exporter = OTLPSpanExporter(endpoint=endpoint, headers=headers, timeout=30)
    processor = BatchSpanProcessor(exporter)
    provider.add_span_processor(processor)
    return AgentLensHandle(provider, processor, endpoint)


def governance_signals(code: Optional[Dict[str, Any]], judge: Optional[Dict[str, Any]],
                       baseline_score: Optional[float] = None) -> Dict[str, Any]:
    """Derive the control-plane signals from the two evaluators.

    * evaluation_score: the judge's 1-5 `overall`, normalised to 0-1.
    * risk_score: 0-1, higher when faithfulness is low / hallucination is high.
    * code_passed: every deterministic code evaluator passed.
    * regression_passed: the code evaluators passed *and* the score did not drop
      more than `REGRESSION_TOLERANCE` below `baseline_score` (the best recent
      run). With no baseline the score is simply not compared.
    """
    code = code or {}
    judge = judge or {}

    evaluators = [float(v) for v in code.values()]
    code_passed = bool(evaluators) and all(v >= 1.0 for v in evaluators)

    overall = float(judge.get("overall") or 0.0)  # 1-5
    evaluation_score = round(overall / 5.0, 3)

    faithfulness = float(judge.get("faithfulness") or 5.0)
    hallucination = float(judge.get("hallucination") or 5.0)
    risk_score = round(max(0.0, min(1.0, (1 - faithfulness / 5) * 0.5
                                     + (1 - hallucination / 5) * 0.5)), 3)

    delta: Optional[float] = None
    score_regressed = False
    if baseline_score is not None:
        delta = round(evaluation_score - float(baseline_score), 3)
        score_regressed = delta < -REGRESSION_TOLERANCE

    if code_passed and not score_regressed:
        regression_reason = None
    elif code_passed and score_regressed:
        regression_reason = (f"regression vs baseline (evaluation_score {evaluation_score:.2f} "
                             f"< baseline {float(baseline_score):.2f} - {REGRESSION_TOLERANCE:.2f})")
    elif not code_passed and score_regressed:
        regression_reason = "regression vs baseline and code evaluators failed"
    else:
        regression_reason = "code evaluators failed"

    return {
        "evaluation_score": evaluation_score,
        "risk_score": risk_score,
        "code_passed": code_passed,
        "regression_passed": code_passed and not score_regressed,
        "score_regressed": score_regressed,
        "baseline_score": baseline_score,
        "delta": delta,
        "failure_type": judge.get("failure_type") or "none",
        "regression_reason": regression_reason,
    }


def promotion_gate(evaluation_score: float, risk_score: float,
                   regression_passed: bool,
                   regression_reason: Optional[str] = None) -> Dict[str, Any]:
    """Bazai retains the final control-plane decision Agent Lens informs.

    BLOCK if the agent is high-risk, if a regression was detected, or if the
    evaluation score is below threshold; otherwise PROMOTE.
    """
    reasons = []
    if risk_score >= BLOCK_RISK_SCORE:
        reasons.append(f"high-risk agent (risk_score={risk_score:.2f} >= {BLOCK_RISK_SCORE:.2f})")
    if not regression_passed:
        reasons.append(regression_reason or "regression detected")
    if evaluation_score < BLOCK_EVALUATION_SCORE:
        reasons.append(f"evaluation score below threshold "
                       f"({evaluation_score:.2f} < {BLOCK_EVALUATION_SCORE:.2f})")

    decision = "PROMOTE" if not reasons else "BLOCK"
    return {
        "decision": decision,
        "reasons": reasons,
        "release": "eligible for promotion" if decision == "PROMOTE"
                   else "quarantined · keep in sandbox",
        "evaluation_score": evaluation_score,
        "risk_score": risk_score,
        "regression_passed": regression_passed,
    }


def record_failure(agent_id: str, failure_type: str, risk_score: float,
                   quarantine_status: str, details: str) -> Dict[str, Any]:
    """Capture a production failure as an evaluation candidate.

    Agent Lens clusters detected failures and turns them into evaluation cases;
    Bazai preserves its own security/risk state so the control plane can decide
    whether the agent is quarantined, sandboxed, or eligible for promotion.
    """
    failure_type = failure_type or "unknown"
    with bazai_span(
        "bazai.agent_failure",
        operation_name="invoke_agent",
        **{
            "bazai.agent_id": agent_id,
            "bazai.risk_score": float(risk_score),
            "bazai.quarantine_status": quarantine_status,
            "bazai.failure_type": failure_type,
        },
    ) as span:
        span.set_attribute("bazai.failure.details", details)
        span.set_attribute("error.type", failure_type)
        span.set_status(Status(StatusCode.ERROR, failure_type))
    return {
        "agent_id": agent_id,
        "failure_type": failure_type,
        "risk_score": risk_score,
        "quarantine_status": quarantine_status,
    }
