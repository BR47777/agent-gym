"""Identity trust primitives."""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Dict, Optional


DEFAULT_SECRET = "agentic-payment-trust-demo-secret"
TOKEN_ISSUER = "agentic-payment-trust"
TOKEN_AUDIENCE = "agentic-payment-trust-api"


def _b64url_encode(value: bytes) -> str:
    return base64.urlsafe_b64encode(value).decode().rstrip("=")


def _b64url_decode(value: str) -> bytes:
    return base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))


def jwt_secret() -> str:
    return os.environ.get("APT_JWT_SECRET", DEFAULT_SECRET)


@dataclass
class Identity:
    subject: str
    issuer: str
    claims: Dict[str, Any] = field(default_factory=dict)


@dataclass
class IdentityContext:
    identity: Optional[Identity] = None
    session_id: Optional[str] = None
    device_id: Optional[str] = None


def create_signed_identity_token(
    *,
    subject: str,
    issuer: str = "agentic-payment-trust",
    claims: Optional[Dict[str, Any]] = None,
    secret: Optional[str] = None,
    session_id: Optional[str] = None,
    roles: Optional[list[str]] = None,
    groups: Optional[list[str]] = None,
    expires_in: int = 3600,
) -> str:
    issued_at = int(time.time())
    header = {"alg": "HS256", "typ": "JWT"}
    payload = {
        "sub": subject,
        "iss": issuer,
        "aud": TOKEN_AUDIENCE,
        "session_id": session_id or f"session-{uuid.uuid4().hex[:12]}",
        "iat": issued_at,
        "exp": issued_at + expires_in,
        "scope": claims.get("scope") if claims else "payment:approve",
        "claims": claims or {},
        "roles": roles or [],
        "groups": groups or [],
    }
    signing_input = f"{_b64url_encode(json.dumps(header, separators=(',', ':')).encode())}.{_b64url_encode(json.dumps(payload, sort_keys=True, separators=(',', ':')).encode())}"
    digest = hmac.new((secret or jwt_secret()).encode(), signing_input.encode(), hashlib.sha256).digest()
    return f"{signing_input}.{_b64url_encode(digest)}"


def verify_signed_identity_token(
    token: str,
    *,
    secret: Optional[str] = None,
    audience: str = TOKEN_AUDIENCE,
    issuer: str = TOKEN_ISSUER,
) -> Optional[Dict[str, Any]]:
    try:
        header_part, payload_part, signature_part = token.split(".")
    except ValueError:
        return None

    signing_input = f"{header_part}.{payload_part}"
    expected = hmac.new((secret or jwt_secret()).encode(), signing_input.encode(), hashlib.sha256).digest()
    try:
        supplied = _b64url_decode(signature_part)
        header = json.loads(_b64url_decode(header_part))
        payload = json.loads(_b64url_decode(payload_part))
    except (ValueError, TypeError, json.JSONDecodeError):
        return None
    if header != {"alg": "HS256", "typ": "JWT"} or not hmac.compare_digest(expected, supplied):
        return None
    if payload.get("iss") != issuer or payload.get("aud") != audience:
        return None
    if not isinstance(payload.get("exp"), int) or payload["exp"] <= int(time.time()):
        return None

    return payload


__all__ = [
    "Identity",
    "IdentityContext",
    "DEFAULT_SECRET",
    "create_signed_identity_token",
    "verify_signed_identity_token",
]
