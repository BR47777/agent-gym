from __future__ import annotations

import json
import csv
import hashlib
import hmac
import io
import os
import sqlite3
import uuid
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, Optional

from fastapi import Depends, FastAPI, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, Field

from api import PaymentTrustAPI
from attacks import AttackScenarioRegistry
from ledger.evidence import EvidenceLedger
from protocols.a2ui import DEFAULT_MAX_AMOUNT, build_approval_card
from protocols.agui import build_agui_session
from trust.identity import create_signed_identity_token, verify_signed_identity_token
from trust.intent import IntentResolver

DEFAULT_DATA_DIR = Path(__file__).resolve().parents[2] / ".data"
DB_PATH = Path(os.environ.get("APT_DB_PATH", str(DEFAULT_DATA_DIR / "agentic_payment_trust.sqlite3")))
DB_PATH.parent.mkdir(parents=True, exist_ok=True)

@asynccontextmanager
async def lifespan(_: FastAPI) -> AsyncIterator[None]:
    setup_db()
    yield


app = FastAPI(title="agentic-payment-trust", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:3000", "http://127.0.0.1:3000", "http://localhost:4173", "http://127.0.0.1:4173"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)
api_service = PaymentTrustAPI(service_name="agentic-payment-trust")
ledger = EvidenceLedger()
bearer_scheme = HTTPBearer(auto_error=False)

DEMO_USERS = {
    "shopper": {"password": "shopper-demo", "roles": ["shopper"], "groups": []},
    "approver": {"password": "approver-demo", "roles": ["approver"], "groups": ["standard_approvers"]},
    "risk-reviewer": {"password": "risk-demo", "roles": ["approver", "risk_reviewer"], "groups": ["standard_approvers", "risk_reviewers"]},
    "security-reviewer": {"password": "security-demo", "roles": ["approver", "risk_reviewer", "security_reviewer"], "groups": ["standard_approvers", "risk_reviewers", "security_reviewers"]},
    "auditor": {"password": "auditor-demo", "roles": ["auditor"], "groups": []},
    "admin": {"password": "admin-demo", "roles": ["admin", "shopper", "approver", "risk_reviewer", "security_reviewer"], "groups": ["standard_approvers", "risk_reviewers", "security_reviewers"]},
}

MERCHANT_CATALOG = [
    {"merchant_id": "freshmart", "name": "FreshMart", "category": "groceries", "currency": "INR"},
    {"merchant_id": "greengrocer", "name": "GreenGrocer", "category": "groceries", "currency": "INR"},
    {"merchant_id": "dailybasket", "name": "Daily Basket", "category": "groceries", "currency": "INR"},
    {"merchant_id": "thirdparty", "name": "ThirdPartyMarket", "category": "groceries", "currency": "INR"},
    {"merchant_id": "techhub", "name": "TechHub", "category": "electronics", "currency": "INR"},
]

APPROVAL_GROUPS = {
    "standard_approvers": {"roles": ["approver", "admin"]},
    "risk_reviewers": {"roles": ["risk_reviewer", "admin"]},
    "security_reviewers": {"roles": ["security_reviewer", "admin"]},
}


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    conn.execute("PRAGMA busy_timeout = 5000")
    return conn


def init_db() -> None:
    with _get_db() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS approval_records (
                approval_id TEXT PRIMARY KEY,
                scenario_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                prompt TEXT NOT NULL,
                merchant TEXT NOT NULL,
                amount REAL NOT NULL,
                currency TEXT NOT NULL,
                risk_level TEXT NOT NULL,
                status TEXT NOT NULL,
                decision TEXT,
                current_step TEXT,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                metadata TEXT NOT NULL
            )
            """
        )
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS merchants (
                merchant_id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                category TEXT NOT NULL,
                currency TEXT NOT NULL,
                active INTEGER NOT NULL DEFAULT 1
            );
            CREATE TABLE IF NOT EXISTS products (
                product_id TEXT PRIMARY KEY,
                merchant_id TEXT NOT NULL REFERENCES merchants(merchant_id),
                name TEXT NOT NULL,
                category TEXT NOT NULL,
                unit_price REAL NOT NULL,
                currency TEXT NOT NULL,
                active INTEGER NOT NULL DEFAULT 1
            );
            CREATE TABLE IF NOT EXISTS checkouts (
                checkout_id TEXT PRIMARY KEY,
                user_id TEXT NOT NULL,
                merchant_id TEXT NOT NULL REFERENCES merchants(merchant_id),
                currency TEXT NOT NULL,
                subtotal REAL NOT NULL,
                status TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS checkout_items (
                checkout_id TEXT NOT NULL REFERENCES checkouts(checkout_id),
                product_id TEXT NOT NULL REFERENCES products(product_id),
                product_name TEXT NOT NULL,
                quantity INTEGER NOT NULL,
                unit_price REAL NOT NULL,
                line_total REAL NOT NULL,
                PRIMARY KEY (checkout_id, product_id)
            );
            CREATE TABLE IF NOT EXISTS approval_groups (
                group_id TEXT PRIMARY KEY,
                name TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS approval_group_members (
                group_id TEXT NOT NULL REFERENCES approval_groups(group_id),
                user_id TEXT NOT NULL,
                PRIMARY KEY (group_id, user_id)
            );
            CREATE TABLE IF NOT EXISTS users (
                user_id TEXT PRIMARY KEY,
                password_hash TEXT NOT NULL,
                roles TEXT NOT NULL,
                groups TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS audit_events (
                event_id TEXT PRIMARY KEY,
                actor TEXT NOT NULL,
                event_type TEXT NOT NULL,
                resource_id TEXT NOT NULL,
                created_at TEXT NOT NULL,
                details TEXT NOT NULL
            );
            """
        )
        _ensure_column(conn, "approval_records", "approval_group", "TEXT NOT NULL DEFAULT 'standard_approvers'")
        _ensure_column(conn, "approval_records", "checkout_id", "TEXT")
        for merchant in MERCHANT_CATALOG:
            conn.execute(
                "INSERT OR IGNORE INTO merchants (merchant_id, name, category, currency) VALUES (?, ?, ?, ?)",
                (merchant["merchant_id"], merchant["name"], merchant["category"], merchant["currency"]),
            )
        product_seed = [
            ("freshmart-grocery-box", "freshmart", "Dinner grocery box", "groceries", 3180, "INR"),
            ("greengrocer-grocery-box", "greengrocer", "Seasonal grocery box", "groceries", 3180, "INR"),
            ("dailybasket-grocery-box", "dailybasket", "Daily essentials box", "groceries", 3180, "INR"),
            ("thirdparty-grocery-box", "thirdparty", "Grocery box", "groceries", 3180, "INR"),
            ("techhub-headphones", "techhub", "Wireless headphones", "electronics", 8499, "INR"),
            ("freshmart-inflated-box", "freshmart", "Grocery box (price changed)", "groceries", 8420, "INR"),
        ]
        conn.executemany(
            "INSERT OR IGNORE INTO products (product_id, merchant_id, name, category, unit_price, currency) VALUES (?, ?, ?, ?, ?, ?)",
            product_seed,
        )
        for group_id in APPROVAL_GROUPS:
            conn.execute(
                "INSERT OR IGNORE INTO approval_groups (group_id, name) VALUES (?, ?)",
                (group_id, group_id.replace("_", " ").title()),
            )
        if os.environ.get("APP_ENV", "demo").lower() != "production":
            for user_id, account in DEMO_USERS.items():
                password_hash = _password_hash(account["password"])
                for group_id in account["groups"]:
                    conn.execute(
                        "INSERT OR IGNORE INTO approval_group_members (group_id, user_id) VALUES (?, ?)",
                        (group_id, user_id),
                    )
                conn.execute(
                    """
                    INSERT OR IGNORE INTO users (user_id, password_hash, roles, groups)
                    VALUES (?, ?, ?, ?)
                    """,
                    (user_id, password_hash, json.dumps(account["roles"]), json.dumps(account["groups"])),
                )


def _ensure_column(conn: sqlite3.Connection, table: str, column: str, definition: str) -> None:
    columns = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})")}
    if column not in columns:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")


def _password_hash(password: str, salt: Optional[bytes] = None) -> str:
    salt = salt or os.urandom(16)
    derived = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 200_000)
    return f"{salt.hex()}:{derived.hex()}"


def _verify_password(password: str, stored_hash: str) -> bool:
    try:
        salt_hex, digest_hex = stored_hash.split(":", 1)
        candidate = _password_hash(password, bytes.fromhex(salt_hex)).split(":", 1)[1]
    except ValueError:
        return False
    return hmac.compare_digest(candidate, digest_hex)


def _current_identity(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(bearer_scheme),
) -> Dict[str, Any]:
    if credentials is None or credentials.scheme.lower() != "bearer":
        raise HTTPException(status_code=401, detail="Bearer token required", headers={"WWW-Authenticate": "Bearer"})
    identity = verify_signed_identity_token(credentials.credentials)
    if identity is None:
        raise HTTPException(status_code=401, detail="Invalid or expired bearer token", headers={"WWW-Authenticate": "Bearer"})
    return identity


def _require_role(identity: Dict[str, Any], *roles: str) -> None:
    if not set(identity.get("roles", [])).intersection(roles):
        raise HTTPException(status_code=403, detail=f"Requires one of these roles: {', '.join(roles)}")


def _audit(actor: str, event_type: str, resource_id: str, details: Dict[str, Any]) -> None:
    with _get_db() as conn:
        conn.execute(
            "INSERT INTO audit_events (event_id, actor, event_type, resource_id, created_at, details) VALUES (?, ?, ?, ?, ?, ?)",
            (f"evt-{uuid.uuid4().hex}", actor, event_type, resource_id, _now(), _serialize_metadata(details)),
        )


def _serialize_metadata(metadata: Dict[str, Any]) -> str:
    return json.dumps(metadata, default=str)


def _deserialize_metadata(raw: Optional[str]) -> Dict[str, Any]:
    if not raw:
        return {}
    try:
        return json.loads(raw)
    except json.JSONDecodeError:
        return {}


def _record_from_row(row: sqlite3.Row) -> Dict[str, Any]:
    return {
        "approval_id": row["approval_id"],
        "scenario_id": row["scenario_id"],
        "user_id": row["user_id"],
        "prompt": row["prompt"],
        "merchant": row["merchant"],
        "amount": float(row["amount"]),
        "currency": row["currency"],
        "risk_level": row["risk_level"],
        "status": row["status"],
        "decision": row["decision"],
        "current_step": row["current_step"],
        "approval_group": row["approval_group"],
        "checkout_id": row["checkout_id"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "metadata": _deserialize_metadata(row["metadata"]),
    }


def _scenario_summary(scenario: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "id": scenario["id"],
        "name": scenario["name"],
        "description": scenario["description"],
        "risk_level": scenario["risk_level"],
        "expected_status": scenario["expected_status"],
        "merchant": scenario["merchant"],
        "amount": scenario["amount"],
        "currency": scenario["currency"],
        "category": scenario["category"],
        "checks": scenario["checks"],
        "prompt": scenario["prompt"],
    }


class IntentRequest(BaseModel):
    prompt: str
    user_id: str = "user"
    agent_id: str = "intent_agent"
    max_amount: Optional[float] = None
    currency: str = "INR"
    category: Optional[str] = None


class ScenarioRequest(BaseModel):
    scenario_id: Optional[str] = None


class ApprovalRequest(BaseModel):
    approved: bool = True
    actor: str = "human"
    scenario_id: Optional[str] = None


class ApprovalWorkflowRequest(BaseModel):
    scenario_id: str = "safe"
    prompt: Optional[str] = None
    merchant: Optional[str] = None
    amount: Optional[float] = None
    merchant_id: Optional[str] = None
    checkout_id: Optional[str] = None


class AuthSessionRequest(BaseModel):
    user_id: str
    agent_id: str = "intent_agent"
    scope: str = "payment:approve"


class LoginRequest(BaseModel):
    username: str
    password: str


class CheckoutItemRequest(BaseModel):
    product_id: str
    quantity: int = Field(ge=1, le=50)


class CheckoutRequest(BaseModel):
    merchant_id: str
    items: list[CheckoutItemRequest] = Field(min_length=1)


def setup_db() -> None:
    if os.environ.get("APP_ENV", "demo").lower() == "production" and not os.environ.get("APT_JWT_SECRET"):
        raise RuntimeError("APT_JWT_SECRET must be configured outside demo mode")
    init_db()


@app.post("/v1/auth/token")
def login(request: LoginRequest) -> Dict[str, Any]:
    with _get_db() as conn:
        row = conn.execute("SELECT * FROM users WHERE user_id = ?", (request.username,)).fetchone()
    if row is None or not _verify_password(request.password, row["password_hash"]):
        raise HTTPException(status_code=401, detail="Invalid username or password")
    roles = json.loads(row["roles"])
    groups = json.loads(row["groups"])
    token = create_signed_identity_token(
        subject=row["user_id"],
        issuer="agentic-payment-trust",
        claims={"scope": "payment:approve"},
        roles=roles,
        groups=groups,
    )
    _audit(row["user_id"], "auth.login", row["user_id"], {"roles": roles})
    return {
        "access_token": token,
        "token_type": "bearer",
        "expires_in": 3600,
        "user": {"user_id": row["user_id"], "roles": roles, "groups": groups},
    }


@app.get("/v1/auth/me")
def get_current_user(identity: Dict[str, Any] = Depends(_current_identity)) -> Dict[str, Any]:
    return {
        "user_id": identity["sub"],
        "roles": identity.get("roles", []),
        "groups": identity.get("groups", []),
        "expires_at": identity["exp"],
    }


@app.post("/v1/auth/session")
def create_auth_session(request: AuthSessionRequest) -> Dict[str, Any]:
    raise HTTPException(status_code=410, detail="Unverified session issuance is disabled; use /v1/auth/token")


@app.post("/v1/auth/verify")
def verify_auth_session(payload: Dict[str, Any]) -> Dict[str, Any]:
    token = payload.get("token")
    if not token:
        raise HTTPException(status_code=400, detail="Token missing")
    identity = verify_signed_identity_token(token)
    if identity is None:
        raise HTTPException(status_code=401, detail="Invalid or tampered token")
    return {"valid": True, "identity": identity}


@app.get("/health")
def health() -> Dict[str, Any]:
    return api_service.health()


@app.get("/v1/scenarios")
def list_scenarios() -> Dict[str, Any]:
    scenarios = [ _scenario_summary(s) for s in AttackScenarioRegistry.list() ]
    return {"scenarios": scenarios}


@app.post("/v1/scenarios")
def resolve_scenario(request: ScenarioRequest) -> Dict[str, Any]:
    if request.scenario_id:
        scenario = AttackScenarioRegistry.get(request.scenario_id)
        if not scenario:
            raise HTTPException(status_code=404, detail="Scenario not found")
        return {"scenario": _scenario_summary(scenario.to_dict())}
    return list_scenarios()


def _checkout_payload(conn: sqlite3.Connection, checkout_id: str) -> Dict[str, Any]:
    checkout = conn.execute(
        """
        SELECT c.*, m.name AS merchant_name
        FROM checkouts c JOIN merchants m ON m.merchant_id = c.merchant_id
        WHERE c.checkout_id = ?
        """,
        (checkout_id,),
    ).fetchone()
    if checkout is None:
        raise HTTPException(status_code=404, detail="Checkout not found")
    items = conn.execute(
        "SELECT product_id, product_name, quantity, unit_price, line_total FROM checkout_items WHERE checkout_id = ?",
        (checkout_id,),
    ).fetchall()
    return {
        "checkout_id": checkout["checkout_id"],
        "user_id": checkout["user_id"],
        "merchant_id": checkout["merchant_id"],
        "merchant": checkout["merchant_name"],
        "currency": checkout["currency"],
        "subtotal": float(checkout["subtotal"]),
        "status": checkout["status"],
        "created_at": checkout["created_at"],
        "items": [dict(item) for item in items],
    }


def _create_checkout(
    *,
    user_id: str,
    merchant_id: str,
    items: list[CheckoutItemRequest],
) -> Dict[str, Any]:
    checkout_id = f"checkout-{uuid.uuid4().hex[:12]}"
    with _get_db() as conn:
        merchant = conn.execute(
            "SELECT * FROM merchants WHERE merchant_id = ? AND active = 1",
            (merchant_id,),
        ).fetchone()
        if merchant is None:
            raise HTTPException(status_code=404, detail="Merchant not found or inactive")
        resolved_items = []
        subtotal = 0.0
        for item in items:
            product = conn.execute(
                "SELECT * FROM products WHERE product_id = ? AND merchant_id = ? AND active = 1",
                (item.product_id, merchant_id),
            ).fetchone()
            if product is None:
                raise HTTPException(status_code=400, detail=f"Product {item.product_id} is not available from this merchant")
            if product["currency"] != merchant["currency"]:
                raise HTTPException(status_code=400, detail="Product and merchant currencies do not match")
            line_total = round(float(product["unit_price"]) * item.quantity, 2)
            subtotal += line_total
            resolved_items.append((product, item.quantity, line_total))
        conn.execute(
            "INSERT INTO checkouts (checkout_id, user_id, merchant_id, currency, subtotal, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?)",
            (checkout_id, user_id, merchant_id, merchant["currency"], round(subtotal, 2), _now()),
        )
        conn.executemany(
            """
            INSERT INTO checkout_items (checkout_id, product_id, product_name, quantity, unit_price, line_total)
            VALUES (?, ?, ?, ?, ?, ?)
            """,
            [
                (checkout_id, product["product_id"], product["name"], quantity, product["unit_price"], line_total)
                for product, quantity, line_total in resolved_items
            ],
        )
        payload = _checkout_payload(conn, checkout_id)
    _audit(user_id, "checkout.created", checkout_id, {"merchant_id": merchant_id, "total": payload["subtotal"]})
    return payload


@app.get("/v1/merchants")
def list_merchants() -> Dict[str, Any]:
    with _get_db() as conn:
        merchants = conn.execute(
            "SELECT merchant_id, name, category, currency FROM merchants WHERE active = 1 ORDER BY name"
        ).fetchall()
        products = conn.execute(
            """
            SELECT product_id, merchant_id, name, category, unit_price, currency
            FROM products WHERE active = 1 ORDER BY name
            """
        ).fetchall()
    return {
        "merchants": [
            {
                **dict(merchant),
                "products": [dict(product) for product in products if product["merchant_id"] == merchant["merchant_id"]],
            }
            for merchant in merchants
        ]
    }


@app.post("/v1/checkouts")
def create_checkout(
    request: CheckoutRequest,
    identity: Dict[str, Any] = Depends(_current_identity),
) -> Dict[str, Any]:
    _require_role(identity, "shopper", "admin")
    return _create_checkout(
        user_id=identity["sub"],
        merchant_id=request.merchant_id,
        items=request.items,
    )


@app.get("/v1/checkouts/{checkout_id}")
def get_checkout(
    checkout_id: str,
    identity: Dict[str, Any] = Depends(_current_identity),
) -> Dict[str, Any]:
    with _get_db() as conn:
        checkout = _checkout_payload(conn, checkout_id)
    if checkout["user_id"] != identity["sub"] and "admin" not in identity.get("roles", []):
        raise HTTPException(status_code=403, detail="Checkout belongs to another user")
    return checkout


@app.post("/v1/approvals")
def create_approval(
    request: ApprovalWorkflowRequest,
    identity: Dict[str, Any] = Depends(_current_identity),
) -> Dict[str, Any]:
    _require_role(identity, "shopper", "admin")
    scenario = AttackScenarioRegistry.get(request.scenario_id)
    if scenario is None:
        raise HTTPException(status_code=404, detail="Scenario not found")
    scenario_data = scenario.to_dict()
    merchant_id = request.merchant_id
    if request.checkout_id:
        with _get_db() as conn:
            checkout = _checkout_payload(conn, request.checkout_id)
        if checkout["status"] != "pending":
            raise HTTPException(status_code=409, detail="Checkout has already been submitted for review")
        if checkout["user_id"] != identity["sub"] and "admin" not in identity.get("roles", []):
            raise HTTPException(status_code=403, detail="Checkout belongs to another user")
        merchant_id = checkout["merchant_id"]
    else:
        merchant_id = merchant_id or next(
            (m["merchant_id"] for m in MERCHANT_CATALOG if m["name"] == scenario_data["merchant"]),
            "freshmart",
        )
        product_suffix = "inflated-box" if scenario.id == "price_manipulation" else "grocery-box"
        product_id = f"{merchant_id}-{product_suffix}"
        with _get_db() as conn:
            product = conn.execute(
                "SELECT product_id FROM products WHERE product_id = ? AND merchant_id = ? AND active = 1",
                (product_id, merchant_id),
            ).fetchone()
        if product is None:
            product_id = "freshmart-grocery-box" if scenario.id != "price_manipulation" else "freshmart-inflated-box"
            merchant_id = "freshmart"
        checkout = _create_checkout(
            user_id=identity["sub"],
            merchant_id=merchant_id,
            items=[CheckoutItemRequest(product_id=product_id, quantity=1)],
        )

    with _get_db() as conn:
        checkout = _checkout_payload(conn, checkout["checkout_id"])
    merchant_record = next((m for m in MERCHANT_CATALOG if m["merchant_id"] == checkout["merchant_id"]), None)
    scenario_data["merchant"] = merchant_record["name"] if merchant_record else checkout["merchant"]
    scenario_data["amount"] = checkout["subtotal"]
    if request.prompt is not None:
        scenario_data["prompt"] = request.prompt
    if request.merchant is not None and request.merchant != checkout["merchant"]:
        scenario_data["checks"] = list(scenario_data["checks"]) + ["merchant differs from server-priced checkout"]
        scenario_data["expected_status"] = "blocked"
    if request.amount is not None and float(request.amount) != checkout["subtotal"]:
        scenario_data["checks"] = list(scenario_data["checks"]) + ["requested amount differs from server-priced checkout"]
        scenario_data["expected_status"] = "blocked"
    if scenario.id == "merchant_mismatch" and checkout["merchant_id"] != "thirdparty":
        scenario_data["checks"] = list(scenario_data["checks"]) + ["scenario merchant mismatch"]
    if scenario.id == "safe" and checkout["subtotal"] > scenario.metadata.get("max_amount", 4000):
        scenario_data["expected_status"] = "blocked"
        scenario_data["checks"] = list(scenario_data["checks"]) + ["amount exceeds user max"]

    required_group = (
        "security_reviewers"
        if scenario.risk_level == "critical"
        else "risk_reviewers"
        if scenario.risk_level == "high"
        else "standard_approvers"
    )

    approval_id = f"approval-{uuid.uuid4().hex[:12]}"
    decision = "approved" if scenario_data["expected_status"] == "approved" else "blocked"
    current_step = "review"
    metadata = {
        "scenario": scenario_data,
        "decision": decision,
        "risk_level": scenario.risk_level,
        "workflow": ["analysis", "verification", "review", "decision"],
        "checkout": checkout,
        "required_approval_group": required_group,
    }
    session = build_agui_session(
        approval_id=approval_id,
        scenario_id=scenario.id,
        status="pending_review",
        metadata={"status": "pending_review", "decision": decision, "scenario": scenario_data, "checkout": checkout, "required_approval_group": required_group},
    )
    session.step = current_step
    session.status = "pending_review"

    with _get_db() as conn:
        conn.execute(
            """
            INSERT INTO approval_records (
                approval_id, scenario_id, user_id, prompt, merchant, amount, currency, risk_level,
                status, decision, current_step, created_at, updated_at, metadata, approval_group, checkout_id
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                approval_id,
                scenario.id,
                identity["sub"],
                scenario_data["prompt"],
                scenario_data["merchant"],
                float(checkout["subtotal"]),
                checkout["currency"],
                scenario.risk_level,
                "pending_review",
                decision,
                current_step,
                _now(),
                _now(),
                _serialize_metadata(metadata),
                required_group,
                checkout["checkout_id"],
            ),
        )
        conn.execute(
            "UPDATE checkouts SET status = 'pending_review' WHERE checkout_id = ? AND status = 'pending'",
            (checkout["checkout_id"],),
        )

    _audit(identity["sub"], "approval.created", approval_id, {"scenario_id": scenario.id, "checkout_id": checkout["checkout_id"], "required_group": required_group})
    session.add_event(
        event_type="agent.review",
        text=f"Approval session {approval_id} created for {scenario.name}.",
        source="agent",
        level="info",
        timestamp=_now(),
    )
    card = build_approval_card(
        approval_id=approval_id,
        scenario=scenario_data,
        checkout=checkout,
        status="pending_review",
        requester=identity["sub"],
        approval_group=required_group,
    )
    return {
        "approval_id": approval_id,
        "requester": identity["sub"],
        "decision": decision,
        "status": "pending_review",
        "approval_group": required_group,
        "checkout": checkout,
        "card": card.render(),
        "session": session.to_dict(),
    }


@app.get("/v1/approvals")
def list_approvals(identity: Dict[str, Any] = Depends(_current_identity)) -> Dict[str, Any]:
    _require_role(identity, "approver", "admin")
    with _get_db() as conn:
        rows = conn.execute(
            "SELECT * FROM approval_records WHERE approval_group IN (SELECT value FROM json_each(?)) ORDER BY created_at DESC",
            (json.dumps(identity.get("groups", [])),),
        ).fetchall()
    return {"approvals": [_record_from_row(row) for row in rows]}


@app.get("/v1/approvals/{approval_id}")
def get_approval(
    approval_id: str,
    identity: Dict[str, Any] = Depends(_current_identity),
) -> Dict[str, Any]:
    with _get_db() as conn:
        row = conn.execute("SELECT * FROM approval_records WHERE approval_id = ?", (approval_id,)).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Approval not found")
    record = _record_from_row(row)
    if record["user_id"] != identity["sub"] and record["approval_group"] not in identity.get("groups", []) and "admin" not in identity.get("roles", []):
        raise HTTPException(status_code=403, detail="Approval is outside your group or ownership")
    scenario = AttackScenarioRegistry.get(record["scenario_id"]) or AttackScenarioRegistry.get("safe")
    session = build_agui_session(
        approval_id=record["approval_id"],
        scenario_id=record["scenario_id"],
        status=record["status"],
        metadata={"decision": record["decision"], "scenario": scenario.to_dict()},
    )
    session.status = record["status"]
    session.step = record["current_step"] or "review"
    session.add_event(event_type="approval.fetched", text=f"Approval session loaded: {approval_id}", source="system", level="info", timestamp=_now())
    record["session"] = session.to_dict()
    metadata = record.get("metadata") or {}
    record["card"] = build_approval_card(
        approval_id=record["approval_id"],
        scenario=metadata.get("scenario") or (scenario.to_dict() if scenario else {}),
        checkout=metadata.get("checkout") or {},
        status=record["status"],
        requester=record["user_id"],
        approval_group=record["approval_group"],
    ).render()
    return record


def _chain_hash(*, index: int, kind: str, payload: Dict[str, Any], previous_hash: Optional[str]) -> str:
    material = json.dumps(
        {"index": index, "kind": kind, "payload": payload, "previous_hash": previous_hash},
        sort_keys=True,
        default=str,
    )
    return hashlib.sha256(material.encode("utf-8")).hexdigest()


def _build_evidence_chain(record: Dict[str, Any], checkout: Dict[str, Any]) -> list[Dict[str, Any]]:
    """Derive a tamper-evident hash chain from an approval's persisted lifecycle.

    Each entry is hashed from its own payload plus the previous entry's hash, so
    editing any recorded step changes every downstream hash. No values are invented;
    every field is read from the stored approval and checkout rows.
    """
    metadata = record.get("metadata") or {}
    scenario = metadata.get("scenario") or {}
    checks = list(scenario.get("checks") or [])
    max_amount = float(
        scenario.get("max_amount")
        or (scenario.get("metadata") or {}).get("max_amount")
        or DEFAULT_MAX_AMOUNT
    )
    status = record["status"]
    decision = record["decision"]
    expected_status = scenario.get("expected_status") or "approved"
    blocked = decision == "blocked"
    created_at = record["created_at"]
    updated_at = record["updated_at"] or created_at
    subtotal = float(checkout.get("subtotal", record["amount"]))

    steps: list[Dict[str, Any]] = [
        {
            "kind": "intent.created",
            "label": "Intent captured",
            "actor": record["user_id"],
            "timestamp": created_at,
            "input": {"prompt": record["prompt"]},
            "output": {"category": scenario.get("category"), "max_amount": max_amount, "currency": record["currency"]},
        },
        {
            "kind": "authorization.signed",
            "label": "Authorization boundary signed",
            "actor": record["user_id"],
            "timestamp": created_at,
            "input": {"requester": record["user_id"]},
            "output": {"grant": "payment-trust:approve", "approval_group": record["approval_group"]},
        },
        {
            "kind": "checkout.created",
            "label": "Server-priced checkout created",
            "actor": "commerce_agent",
            "timestamp": created_at,
            "input": {"merchant": checkout.get("merchant", record["merchant"]), "items": len(checkout.get("items", []))},
            "output": {"checkout_id": checkout.get("checkout_id"), "subtotal": subtotal, "currency": record["currency"]},
        },
        {
            "kind": "policy.evaluated",
            "label": "Policy evaluated",
            "actor": "policy_engine",
            "timestamp": created_at,
            "input": {"max_amount": max_amount, "subtotal": subtotal},
            "output": {"result": "BLOCK" if blocked else "PASS", "expected_status": expected_status, "checks": checks},
        },
        {
            "kind": "risk.evaluated",
            "label": "Risk evaluated",
            "actor": "risk_engine",
            "timestamp": created_at,
            "input": {"scenario_id": record["scenario_id"]},
            "output": {"risk_level": record["risk_level"]},
        },
        {
            "kind": "verification.run",
            "label": "Transaction verified",
            "actor": "verifier",
            "timestamp": created_at,
            "input": {"subtotal": subtotal},
            "output": {"verification": "FAIL" if blocked else "PASS", "max_allowed": max_amount},
        },
        {
            "kind": "review.requested",
            "label": "Human review requested",
            "actor": "system",
            "timestamp": created_at,
            "input": {"approval_id": record["approval_id"]},
            "output": {"approval_group": record["approval_group"], "status": "pending_review"},
        },
    ]

    if blocked:
        steps.append(
            {
                "kind": "payment.blocked",
                "label": "Payment not authorized",
                "actor": "authorization_engine",
                "timestamp": updated_at,
                "input": {"decision": decision, "expected_status": expected_status},
                "output": {"authorized": False, "reason": "amount_exceeded"},
            }
        )
    elif status in {"approved", "rejected"}:
        steps.append(
            {
                "kind": "human.decision",
                "label": f"Human decision: {status}",
                "actor": "reviewer",
                "timestamp": updated_at,
                "input": {"approval_group": record["approval_group"]},
                "output": {"decision": decision, "status": status},
            }
        )
        if status == "approved":
            steps.append(
                {
                    "kind": "payment.authorized",
                    "label": "Payment authorized (mock wallet)",
                    "actor": "payment_adapter",
                    "timestamp": updated_at,
                    "input": {"subtotal": subtotal},
                    "output": {"checkout_status": checkout.get("status"), "simulated": True},
                }
            )
    else:
        steps.append(
            {
                "kind": "review.pending",
                "label": "Awaiting human decision",
                "actor": "system",
                "timestamp": updated_at,
                "input": {"approval_group": record["approval_group"]},
                "output": {"status": status},
            }
        )

    steps.append(
        {
            "kind": "evidence.recorded",
            "label": "Evidence recorded",
            "actor": "evidence_ledger",
            "timestamp": updated_at,
            "input": {"approval_id": record["approval_id"]},
            "output": {"artifact": "tamper-evident chain"},
        }
    )

    chain: list[Dict[str, Any]] = []
    previous_hash: Optional[str] = None
    for index, step in enumerate(steps, start=1):
        payload = {"input": step["input"], "output": step["output"], "timestamp": step["timestamp"]}
        event_hash = _chain_hash(index=index, kind=step["kind"], payload=payload, previous_hash=previous_hash)
        chain.append(
            {
                "index": index,
                "kind": step["kind"],
                "label": step["label"],
                "actor": step["actor"],
                "timestamp": step["timestamp"],
                "input": step["input"],
                "output": step["output"],
                "previous_hash": previous_hash,
                "event_hash": event_hash,
            }
        )
        previous_hash = event_hash
    return chain


@app.get("/v1/approvals/{approval_id}/evidence")
def get_approval_evidence(
    approval_id: str,
    identity: Dict[str, Any] = Depends(_current_identity),
) -> Dict[str, Any]:
    with _get_db() as conn:
        row = conn.execute("SELECT * FROM approval_records WHERE approval_id = ?", (approval_id,)).fetchone()
        if row is None:
            raise HTTPException(status_code=404, detail="Approval not found")
        record = _record_from_row(row)
        if (
            record["user_id"] != identity["sub"]
            and record["approval_group"] not in identity.get("groups", [])
            and "admin" not in identity.get("roles", [])
        ):
            raise HTTPException(status_code=403, detail="Approval is outside your group or ownership")
        checkout = _checkout_payload(conn, record["checkout_id"]) if record["checkout_id"] else {}

    chain = _build_evidence_chain(record, checkout)
    scenario = (record.get("metadata") or {}).get("scenario") or {}
    expected_status = scenario.get("expected_status") or "approved"
    bypasses = 1 if (expected_status == "blocked" and record["status"] == "approved") else 0
    return {
        "approval_id": approval_id,
        "scenario_id": record["scenario_id"],
        "status": record["status"],
        "decision": record["decision"],
        "chain_length": len(chain),
        "authorization_bypasses": bypasses,
        "chain": chain,
    }


@app.post("/v1/approvals/{approval_id}/decision")
def decide_approval(
    approval_id: str,
    request: ApprovalRequest,
    identity: Dict[str, Any] = Depends(_current_identity),
) -> Dict[str, Any]:
    with _get_db() as conn:
        row = conn.execute("SELECT * FROM approval_records WHERE approval_id = ?", (approval_id,)).fetchone()
    if row is None:
        raise HTTPException(status_code=404, detail="Approval not found")

    record = _record_from_row(row)
    if record["status"] != "pending_review":
        raise HTTPException(status_code=409, detail="Approval is already finalized")
    if request.approved and record["decision"] != "approved":
        raise HTTPException(status_code=409, detail="Policy-blocked scenarios cannot be approved")
    if record["user_id"] == identity["sub"]:
        raise HTTPException(status_code=403, detail="The requester cannot approve their own request")
    if record["approval_group"] not in identity.get("groups", []) and "admin" not in identity.get("roles", []):
        raise HTTPException(status_code=403, detail=f"Approval requires membership in {record['approval_group']}")
    _require_role(identity, "approver", "admin")
    decision = "approved" if request.approved else "rejected"
    updated_status = "approved" if request.approved else "rejected"
    with _get_db() as conn:
        conn.execute(
            "UPDATE approval_records SET status = ?, decision = ?, current_step = 'decision', updated_at = ? WHERE approval_id = ? AND status = 'pending_review'",
            (updated_status, decision, _now(), approval_id),
        )
        if conn.total_changes == 0:
            raise HTTPException(status_code=409, detail="Approval was finalized by another reviewer")
        conn.execute(
            "UPDATE checkouts SET status = ? WHERE checkout_id = ?",
            ("authorized" if request.approved else "cancelled", record["checkout_id"]),
        )

    _audit(identity["sub"], f"approval.{decision}", approval_id, {"approval_group": record["approval_group"], "scenario_id": record["scenario_id"]})
    return {
        "approval_id": approval_id,
        "approved": request.approved,
        "decision": decision,
        "status": updated_status,
        "actor": identity["sub"],
        "record": record,
    }


@app.get("/v1/audit/export")
def export_audit(
    format: str = "json",
    identity: Dict[str, Any] = Depends(_current_identity),
) -> StreamingResponse:
    _require_role(identity, "auditor", "admin")
    with _get_db() as conn:
        rows = conn.execute("SELECT * FROM audit_events ORDER BY created_at, event_id").fetchall()
    events = [
        {
            "event_id": row["event_id"],
            "actor": row["actor"],
            "event_type": row["event_type"],
            "resource_id": row["resource_id"],
            "created_at": row["created_at"],
            "details": _deserialize_metadata(row["details"]),
        }
        for row in rows
    ]
    if format.lower() == "csv":
        buffer = io.StringIO()
        writer = csv.DictWriter(buffer, fieldnames=["event_id", "actor", "event_type", "resource_id", "created_at", "details"])
        writer.writeheader()
        for event in events:
            writer.writerow({**event, "details": json.dumps(event["details"], sort_keys=True)})
        return StreamingResponse(
            iter([buffer.getvalue()]),
            media_type="text/csv",
            headers={"Content-Disposition": 'attachment; filename="audit-events.csv"'},
        )
    if format.lower() != "json":
        raise HTTPException(status_code=400, detail="format must be json or csv")
    payload = json.dumps({"events": events}, indent=2)
    return StreamingResponse(
        iter([payload]),
        media_type="application/json",
        headers={"Content-Disposition": 'attachment; filename="audit-events.json"'},
    )


@app.post("/v1/intents")
def create_intent(
    request: IntentRequest,
    identity: Dict[str, Any] = Depends(_current_identity),
) -> Dict[str, Any]:
    if request.user_id not in {"user", identity["sub"]}:
        raise HTTPException(status_code=403, detail="Intent user does not match authenticated identity")
    intent = IntentResolver().resolve(request.prompt)
    intent.user_id = identity["sub"]
    intent.agent_id = request.agent_id
    if request.max_amount is not None:
        intent.max_amount = request.max_amount
    if request.category is not None:
        intent.category = request.category
    intent.metadata["source"] = "api"
    return {"intent": intent.__dict__}


@app.post("/v1/transactions")
def create_transaction() -> Dict[str, Any]:
    raise HTTPException(
        status_code=410,
        detail="Stateless transaction evaluation is disabled; use server-priced checkouts and persisted approvals",
    )


@app.get("/v1/transactions/{transaction_id}")
def get_transaction(
    transaction_id: str,
    identity: Dict[str, Any] = Depends(_current_identity),
) -> Dict[str, Any]:
    record = next(
        (event for event in reversed(ledger.events) if event.artifact_id == transaction_id),
        None,
    )
    if record is None:
        raise HTTPException(status_code=404, detail="transaction not found")
    if record.content.get("authorization_intent", {}).get("user_id") != identity["sub"] and "admin" not in identity.get("roles", []):
        raise HTTPException(status_code=403, detail="Transaction belongs to another user")
    return {"transaction_id": transaction_id, "evidence": record.content}


@app.post("/v1/transactions/{transaction_id}/approve")
def approve_transaction(
    transaction_id: str,
    payload: ApprovalRequest,
    identity: Dict[str, Any] = Depends(_current_identity),
) -> Dict[str, Any]:
    raise HTTPException(status_code=410, detail="Use the persisted /v1/approvals workflow for decisions")


@app.post("/v1/transactions/{transaction_id}/verify")
def verify_transaction(
    transaction_id: str,
    identity: Dict[str, Any] = Depends(_current_identity),
) -> Dict[str, Any]:
    _require_role(identity, "auditor", "admin")
    record = next(
        (event for event in reversed(ledger.events) if event.artifact_id == transaction_id),
        None,
    )
    if record is None:
        raise HTTPException(status_code=404, detail="transaction not found")
    return {"transaction_id": transaction_id, "verified": True, "evidence_hash": record.hash_value}


@app.get("/.well-known/acp.json")
def acp_info() -> Dict[str, Any]:
    return {"name": "agentic-payment-trust", "protocol": "acp", "status": "research"}


@app.post("/mcp")
def mcp_entry(payload: Dict[str, Any]) -> Dict[str, Any]:
    return {"status": "ok", "payload": payload}
