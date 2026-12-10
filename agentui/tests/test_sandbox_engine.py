"""Focused tests for the Nebius Sandbox execution boundary."""
import base64
import sys
from pathlib import Path
from unittest.mock import patch

import pytest

AGENTUI = Path(__file__).resolve().parents[1]
if str(AGENTUI) not in sys.path:
    sys.path.insert(0, str(AGENTUI))

import sandbox_engine


class FakeResponse:
    def __init__(self, status_code, body):
        self.status_code = status_code
        self._body = body

    def json(self):
        return self._body


class FakeClient:
    def __init__(self, *, exit_code=0):
        self.exit_code = exit_code
        self.request_body = None
        self.headers = None

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return False

    def post(self, _url, *, headers, json):
        self.request_body = json
        self.headers = headers
        return FakeResponse(201, {"uuid": "operation-123"})

    def get(self, _url, *, headers):
        assert headers == self.headers
        return FakeResponse(200, {
            "status": "SUCCESS",
            "metadata": {
                "result": {
                    "state": {"exit_code": self.exit_code, "timed_out": False, "signal": None},
                    "stdout": {"encoding": "base64", "value": base64.b64encode(b"3.12.8\n").decode()},
                    "stderr": {"encoding": "ascii", "value": ""},
                },
            },
        })


def test_run_code_submits_offline_disposable_python_without_credentials_in_guest():
    client = FakeClient()
    with patch.object(sandbox_engine.httpx, "Client", return_value=client):
        result = sandbox_engine.run_code("secret-token", "project-1", "print('safe')")

    assert result["ok"] is True
    assert result["stdout"] == "3.12.8\n"
    assert result["operation_id"] == "operation-123"
    assert client.request_body["image"] == sandbox_engine.SANDBOX_IMAGE
    assert client.request_body["command"] == "python"
    assert client.request_body["args"] == ["-I", "-S", "-c", "print('safe')"]
    assert client.request_body["shell"] is False
    assert client.request_body["disposable"] is True
    assert client.request_body["networking"] == {"enabled": False}
    assert client.request_body["timeout"] == sandbox_engine.SANDBOX_TIMEOUT_SECONDS
    assert "secret-token" not in repr(client.request_body)
    assert client.headers["Authorization"] == "Bearer secret-token"
    assert client.headers["Project"] == "project-1"


def test_run_code_reports_nonzero_process_exit():
    client = FakeClient(exit_code=2)
    with patch.object(sandbox_engine.httpx, "Client", return_value=client):
        result = sandbox_engine.run_code("token", "project-1", "raise SystemExit(2)")
    assert result["ok"] is False
    assert result["exit_code"] == 2


def test_run_code_rejects_missing_credentials_before_network_access():
    with patch.object(sandbox_engine.httpx, "Client") as client:
        with pytest.raises(ValueError, match="API key and project ID"):
            sandbox_engine.run_code("", "project-1", "print('safe')")
    client.assert_not_called()


def test_capabilities_disclose_the_isolation_envelope():
    caps = sandbox_engine.capabilities()
    assert caps["networking"] == "Disabled for the guest VM"
    assert caps["persistence"].startswith("Disposable")
    assert caps["secrets_in_guest"] is False
