"""Nebius Token Factory Sandbox execution shared by the code-generation API."""
import json
import time
from typing import Any
from urllib.parse import quote

import httpx

SANDBOX_API = "https://api.tokenfactory.nebius.com/sandboxes/v1"
SANDBOX_IMAGE = "tag:python:3.12-alpine"
SANDBOX_TIMEOUT_SECONDS = 30
SANDBOX_POLL_TIMEOUT_SECONDS = 60
MAX_CODE_CHARS = 16_000
MAX_OUTPUT_BYTES = 1_048_576
_TERMINAL_STATES = {"SUCCESS", "FAILED", "CANCELLED"}


def capabilities() -> dict[str, Any]:
    """Describe the enforced execution envelope shown to users."""
    return {
        "provider": "Nebius Token Factory Sandboxes (Beta)",
        "image": "Python 3.12 Alpine",
        "networking": "Disabled for the guest VM",
        "persistence": "Disposable; filesystem changes are not saved",
        "timeout_seconds": SANDBOX_TIMEOUT_SECONDS,
        "max_output_bytes": MAX_OUTPUT_BYTES,
        "secrets_in_guest": False,
    }


def _headers(api_key: str, project_id: str) -> dict[str, str]:
    return {
        "Authorization": f"Bearer {api_key}",
        "Project": project_id,
        "Content-Type": "application/json",
    }


def _decode_stream(stream: Any) -> tuple[str, bool]:
    if not isinstance(stream, dict):
        return "", False
    value = stream.get("value", "")
    if not isinstance(value, str):
        return "", bool(stream.get("truncated"))
    if stream.get("encoding") == "base64":
        import base64

        try:
            decoded = base64.b64decode(value, validate=True).decode("utf-8", errors="replace")
        except (ValueError, UnicodeError) as exc:
            raise RuntimeError("Sandbox returned an invalid base64 output stream") from exc
    elif stream.get("encoding") in (None, "ascii"):
        decoded = value
    else:
        raise RuntimeError("Sandbox returned an unsupported output encoding")
    return decoded, bool(stream.get("truncated"))


def run_code(api_key: str, project_id: str, code: str) -> dict[str, Any]:
    """Run Python source in a disposable, offline Nebius sandbox operation."""
    api_key = api_key.strip()
    project_id = project_id.strip()
    if not api_key or not project_id:
        raise ValueError("Nebius Sandbox API key and project ID are required")
    if not code.strip() or len(code) > MAX_CODE_CHARS:
        raise ValueError(f"Code must contain 1-{MAX_CODE_CHARS} characters")

    headers = _headers(api_key, project_id)
    request_body = {
        "image": SANDBOX_IMAGE,
        "command": "python",
        "args": ["-I", "-S", "-c", code],
        "shell": False,
        "disposable": True,
        "networking": {"enabled": False},
        "timeout": SANDBOX_TIMEOUT_SECONDS,
        "truncate_output_at": MAX_OUTPUT_BYTES,
    }
    deadline = time.monotonic() + SANDBOX_POLL_TIMEOUT_SECONDS
    with httpx.Client(timeout=httpx.Timeout(15, connect=5)) as client:
        try:
            submitted = client.post(f"{SANDBOX_API}/instances", headers=headers, json=request_body)
        except httpx.HTTPError as exc:
            raise RuntimeError("Could not submit the sandbox operation") from exc
        if submitted.status_code != 201:
            raise RuntimeError(f"Sandbox rejected the operation (HTTP {submitted.status_code})")
        try:
            operation_id = submitted.json().get("uuid")
        except (ValueError, AttributeError) as exc:
            raise RuntimeError("Sandbox returned an invalid operation response") from exc
        if not isinstance(operation_id, str) or not operation_id:
            raise RuntimeError("Sandbox response did not include an operation ID")

        while time.monotonic() < deadline:
            try:
                status_response = client.get(
                    f"{SANDBOX_API}/operations/{quote(operation_id, safe='')}",
                    headers=headers,
                )
            except httpx.HTTPError as exc:
                raise RuntimeError(f"Could not inspect sandbox operation {operation_id}") from exc
            if status_response.status_code != 200:
                raise RuntimeError(
                    f"Could not inspect sandbox operation {operation_id} "
                    f"(HTTP {status_response.status_code})"
                )
            try:
                operation = status_response.json()
            except ValueError as exc:
                raise RuntimeError("Sandbox returned an invalid operation status") from exc
            state = operation.get("status")
            if state in _TERMINAL_STATES:
                if state != "SUCCESS":
                    raise RuntimeError(
                        f"Sandbox operation {operation_id} ended with status {state}"
                    )
                result = ((operation.get("metadata") or {}).get("result") or {})
                process = result.get("state") or {}
                if not isinstance(process.get("exit_code"), int):
                    raise RuntimeError(
                        f"Sandbox operation {operation_id} completed without a process exit code"
                    )
                stdout, stdout_truncated = _decode_stream(result.get("stdout"))
                stderr, stderr_truncated = _decode_stream(result.get("stderr"))
                return {
                    "operation_id": operation_id,
                    "exit_code": process["exit_code"],
                    "timed_out": bool(process.get("timed_out")),
                    "signal": process.get("signal"),
                    "stdout": stdout,
                    "stderr": stderr,
                    "stdout_truncated": stdout_truncated,
                    "stderr_truncated": stderr_truncated,
                    "ok": process["exit_code"] == 0
                    and not process.get("timed_out")
                    and process.get("signal") in (None, -1),
                }
            if state not in {"PENDING", "ASSIGNED", "EXECUTING"}:
                raise RuntimeError(
                    f"Sandbox operation {operation_id} returned unknown status {state!r}"
                )
            time.sleep(min(1.0, max(0, deadline - time.monotonic())))

    raise TimeoutError(
        f"Sandbox operation {operation_id} is still running; inspect it before retrying"
    )
