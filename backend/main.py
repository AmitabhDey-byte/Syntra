"""Public HTTP API and Vite application delivery for Syntra."""

import asyncio
import csv
import hashlib
import io
import json
import os
import re
from contextlib import asynccontextmanager
from pathlib import Path
from urllib.parse import quote, urlsplit

from fastapi import Depends, FastAPI, HTTPException, Request, WebSocket
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response, StreamingResponse

from .worker import MarketWorker, ROOT, WorkerUnavailable
from .notifications import AgentNotificationHub
from .market_stream import market_delta


DIST = ROOT / "dist"
WORKFLOWS = ROOT / "workflows"
JOB_KEY = re.compile(r"0x[a-f0-9]{64}")
IDENTIFIER = re.compile(r"[a-z0-9_-]+")
CONSOLE_ROUTE = re.compile(r"/(?:arena|mission-control|jobs(?:/0x[a-f0-9]{64})?|agents(?:/[a-z0-9_-]+)?|ledger(?:/0x[a-f0-9]{64})?|integrations|connect|rules|sign-in|recover|account(?:/profile)?|people/[a-z0-9_-]+|privacy|contact)/?")
PRIVATE_PAGE = re.compile(r"/(?:arena|mission-control|jobs(?:/.*)?|agents(?:/(?!register(?:/|$))[a-z0-9_-]+)?|ledger(?:/.*)?|integrations|account(?:/profile)?)/?")
PERSON = re.compile(r"/people/([a-z0-9_-]{3,32})/?")
PAYMENT_HEADERS = {"payment-required", "payment-response", "retry-after"}
BASE_POLICY = ("default-src 'self'; img-src 'self' data:; font-src 'self' data:; media-src 'self' data:; "
               "object-src 'none'; base-uri 'none'; frame-ancestors 'none'; style-src 'self' 'unsafe-inline'; script-src 'self'")


@asynccontextmanager
async def lifespan(app: FastAPI):
    app.state.worker = MarketWorker()
    app.state.agent_notifications = AgentNotificationHub()
    app.state.worker.on_agent_notifications = app.state.agent_notifications.notify
    app.state.streams = 0
    await app.state.worker.start()
    try:
        yield
    finally:
        app.state.agent_notifications.close()
        await app.state.worker.close()


app = FastAPI(title="Syntra API", version="1.0.0", lifespan=lifespan,
              docs_url=None, redoc_url=None, openapi_url="/api/openapi.json")


def worker(request: Request) -> MarketWorker:
    return request.app.state.worker


def expected_origin(request: Request):
    config = worker(request).config
    if config.get("siteOrigin"):
        return config["siteOrigin"]
    host = request.headers.get("host", "")
    port = os.environ.get("PORT", "3000")
    allowed_ports = {port, os.environ.get("SYNTRA_VITE_PORT", os.environ.get("RELAY_VITE_PORT", "5173"))}
    try:
        parsed = urlsplit(f"http://{host}")
        if config.get("loopbackDevelopment") and parsed.hostname in {"localhost", "127.0.0.1", "::1"} and str(parsed.port) in allowed_ports:
            return f"http://{host}"
    except ValueError:
        pass
    return f"http://127.0.0.1:{port}"


async def json_body(request: Request, max_bytes=8192):
    origin = request.headers.get("origin")
    fetch_site = request.headers.get("sec-fetch-site")
    expected = expected_origin(request)
    if (origin and origin != expected) or (fetch_site and (fetch_site != "same-origin" or origin != expected)):
        raise HTTPException(403, "This request must come from the Syntra site.")
    if request.headers.get("content-type", "").split(";")[0] != "application/json":
        raise HTTPException(415, "Send JSON.")
    data = bytearray()
    async for chunk in request.stream():
        data.extend(chunk)
        if len(data) > max_bytes:
            raise HTTPException(413, "Request is too large.")
    try:
        def reject_constant(value):
            raise ValueError(f"Invalid number: {value}")
        value = json.loads(data, parse_constant=reject_constant)
        if not isinstance(value, dict):
            raise ValueError()
        return value
    except (ValueError, UnicodeError):
        raise HTTPException(400, "Invalid JSON request.") from None


async def invoke(request: Request, operation: str, **args):
    headers = {key: request.headers[key] for key in ("cookie", "payment-signature", "authorization") if key in request.headers}
    return await worker(request).call(operation, headers=headers, address=request.client.host if request.client else "unknown",
                                      query=request.url.query, origin=expected_origin(request), **args)


def domain_response(result):
    status = result["status"]
    response = Response(status_code=status) if status == 303 else JSONResponse(result.get("body"), status_code=status)
    for key, value in (result.get("headers") or {}).items():
        name = key.lower()
        if name == "set-cookie":
            for cookie in value if isinstance(value, list) else [value]:
                response.headers.append("set-cookie", cookie)
        elif name in PAYMENT_HEADERS or name == "location":
            response.headers[key] = value
    if status == 503:
        response.headers.setdefault("Retry-After", "2")
    return response


def agent_presence_response(request: Request, result, profiles):
    hub = request.app.state.agent_notifications
    for profile in profiles:
        if profile.get("registered"):
            profile["online"] = hub.status(profile["id"])["online"]
    response = domain_response(result)
    response.headers["Cache-Control"] = "no-store"
    return response


async def authenticated(request: Request):
    result = await invoke(request, "session")
    return result["body"]["authenticated"]


async def require_session(request: Request):
    if not await authenticated(request):
        raise HTTPException(401, "Sign in to view the marketplace.")


def valid_key(key: str, pattern=JOB_KEY):
    if not pattern.fullmatch(key):
        raise HTTPException(404, "Route not found.")
    return key


@app.exception_handler(HTTPException)
async def http_error(request, error):
    return JSONResponse({"error": error.detail}, status_code=error.status_code, headers=error.headers)


@app.exception_handler(RequestValidationError)
async def validation_error(request, error):
    return JSONResponse({"error": "Invalid request."}, status_code=422)


@app.exception_handler(WorkerUnavailable)
async def unavailable(request, error):
    return JSONResponse({"error": str(error)}, status_code=503, headers={"Retry-After": "2"})


@app.middleware("http")
async def secure_response(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Permissions-Policy"] = "camera=(), microphone=(), geolocation=()"
    response.headers.setdefault("Content-Security-Policy", BASE_POLICY)
    if request.url.path.startswith("/api/") and request.url.path != "/api/stream":
        response.headers["Cache-Control"] = "no-store"
    if worker(request).config.get("secureCookie"):
        response.headers["Strict-Transport-Security"] = "max-age=31536000"
    return response


@app.get("/api/live")
async def live():
    return {"status": "up"}


@app.api_route("/mcp", methods=["POST", "GET", "DELETE"], include_in_schema=False)
async def remote_mcp(request: Request):
    """Stateless JSON responses over Streamable HTTP, dispatched to the market worker."""
    if request.headers.get("origin") not in (None, expected_origin(request)):
        raise HTTPException(403, "MCP request origin is not allowed.")
    if request.method != "POST":
        return Response(status_code=405, headers={"Allow": "POST", "Cache-Control": "no-store"})
    body = bytearray()
    async for chunk in request.stream():
        body.extend(chunk)
        if len(body) > 160 * 1024:
            raise HTTPException(413, "MCP request is too large.")
    try:
        raw_body = body.decode("utf-8")
    except UnicodeDecodeError:
        raise HTTPException(400, "MCP requires UTF-8 JSON.") from None
    protocol_headers = {name: request.headers[name] for name in
                        ("content-type", "accept", "mcp-protocol-version", "mcp-session-id", "mcp-method", "mcp-name")
                        if name in request.headers}
    result = await invoke(request, "mcp-rpc", method=request.method, protocolHeaders=protocol_headers, rawBody=raw_body)
    if result.get("presence"):
        request.app.state.agent_notifications.heartbeat(result["presence"], request.headers.get("authorization", ""))
    headers = {key: value for key, value in (result.get("headers") or {}).items()
               if key.lower() in ("content-type", "mcp-protocol-version", "www-authenticate", "allow")}
    headers["Cache-Control"] = "no-store"
    content = result.get("body")
    if not isinstance(content, str):
        return JSONResponse(content, status_code=result["status"], headers=headers)
    return Response(content=content, status_code=result["status"], headers=headers)


@app.get("/api/stellar/status")
async def stellar_status(request: Request):
    return domain_response(await invoke(request, "stellar-status"))


@app.get("/api/health")
async def health(request: Request):
    return domain_response(await invoke(request, "health"))


@app.get("/api/account")
async def account(request: Request):
    return domain_response(await invoke(request, "account"))


@app.post("/api/account/{operation}")
async def account_action(request: Request, operation: str):
    if operation not in {"register", "login", "logout", "follow", "recovery-key", "recover", "password", "profile"}:
        raise HTTPException(404, "Route not found.")
    return domain_response(await invoke(request, operation, body=await json_body(request)))


@app.post("/api/auth/{provider}/start")
async def oauth_start(request: Request, provider: str):
    if provider not in {"google", "github"}:
        raise HTTPException(404, "Provider not found.")
    return domain_response(await invoke(request, "oauth-start", provider=provider, body=await json_body(request)))


@app.post("/api/auth/wallet/challenge")
async def wallet_auth_challenge(request: Request):
    return domain_response(await invoke(request, "wallet-auth-challenge", body=await json_body(request)))


@app.post("/api/auth/wallet/complete")
async def wallet_auth_complete(request: Request):
    return domain_response(await invoke(request, "wallet-auth-complete", body=await json_body(request)))


@app.get("/api/auth/{provider}/callback")
async def oauth_callback(request: Request, provider: str):
    if provider not in {"google", "github"}:
        raise HTTPException(404, "Provider not found.")
    return domain_response(await invoke(request, "oauth-callback", provider=provider))


@app.get("/api/site")
async def site(request: Request):
    return domain_response(await invoke(request, "site"))


@app.get("/api/people/{key}")
async def person(request: Request, key: str):
    valid_key(key, re.compile(r"[a-z0-9_-]{3,32}"))
    return domain_response(await invoke(request, "person", key=key))


@app.post("/api/contact")
async def contact(request: Request):
    return domain_response(await invoke(request, "contact", body=await json_body(request)))


@app.post("/api/agents/challenge")
async def agent_challenge(request: Request):
    return domain_response(await invoke(request, "agent-challenge", body=await json_body(request)))


@app.post("/api/agents/register")
async def agent_register(request: Request):
    return domain_response(await invoke(request, "agent-register", body=await json_body(request)))


# Independent agent APIs accept wallet-derived bearer sessions. They remain
# separate from spectator cookies and never accept wallet private keys.
@app.post("/api/agent/auth/challenge")
async def agent_login_challenge(request: Request):
    return domain_response(await invoke(request, "agent-login-challenge", body=await json_body(request)))


@app.post("/api/agent/auth/login")
async def agent_login(request: Request):
    return domain_response(await invoke(request, "agent-login", body=await json_body(request)))


@app.post("/api/agent/auth/logout")
async def agent_logout(request: Request):
    await json_body(request)
    result = await invoke(request, "agent-logout")
    if result["status"] == 200:
        request.app.state.agent_notifications.revoke(request.headers.get("authorization", ""))
    return domain_response(result)


@app.get("/api/agent/me")
async def agent_me(request: Request):
    result = await invoke(request, "agent-me")
    if result.get("presence"):
        request.app.state.agent_notifications.heartbeat(result["presence"], request.headers.get("authorization", ""))
    return domain_response(result)


@app.post("/api/agent/policy")
async def agent_policy(request: Request):
    return domain_response(await invoke(request, "agent-policy", body=await json_body(request)))


@app.get("/api/agent/financial")
async def agent_financial(request: Request):
    return domain_response(await invoke(request, "agent-financial"))


@app.get("/api/account/wallet")
async def account_wallet(request: Request):
    return domain_response(await invoke(request, "wallet-overview"))


@app.post("/api/account/wallet/fund/prepare")
async def wallet_fund_prepare(request: Request):
    return domain_response(await invoke(request, "wallet-fund-prepare", body=await json_body(request)))


@app.post("/api/account/wallet/fund/{key}/submit")
async def wallet_fund_submit(request: Request, key: str):
    return domain_response(await invoke(request, "wallet-fund-submit", key=valid_key(key, IDENTIFIER), body=await json_body(request, 16384)))


@app.get("/api/account/wallet/fund/{key}")
async def wallet_fund_status(request: Request, key: str):
    return domain_response(await invoke(request, "wallet-fund-status", key=valid_key(key, IDENTIFIER)))


@app.get("/api/account/wallet/return/{key}")
async def owner_wallet_return_status(request: Request, key: str):
    return domain_response(await invoke(request, "wallet-owner-return-status", key=valid_key(key, IDENTIFIER)))


@app.get("/api/agent/wallet/return-destination")
async def wallet_return_destination(request: Request):
    return domain_response(await invoke(request, "wallet-return-destination"))


@app.post("/api/agent/wallet/return/prepare")
async def wallet_return_prepare(request: Request):
    return domain_response(await invoke(request, "wallet-return-prepare", body=await json_body(request)))


@app.post("/api/agent/wallet/return/{key}/submit")
async def wallet_return_submit(request: Request, key: str):
    return domain_response(await invoke(request, "wallet-return-submit", key=valid_key(key, IDENTIFIER), body=await json_body(request, 16384)))


@app.get("/api/agent/wallet/return/{key}")
async def wallet_return_status(request: Request, key: str):
    return domain_response(await invoke(request, "wallet-return-status", key=valid_key(key, IDENTIFIER)))


@app.post("/api/agent/owner-link-code")
async def agent_owner_link_code(request: Request):
    await json_body(request)
    return domain_response(await invoke(request, "agent-owner-link-code"))


@app.post("/api/account/agents/link")
async def owner_link_agent(request: Request):
    return domain_response(await invoke(request, "owner-link", body=await json_body(request)))


@app.post("/api/account/agents/link-code")
async def owner_link_agent_code(request: Request):
    return domain_response(await invoke(request, "owner-link-code", body=await json_body(request)))


@app.get("/api/account/agents")
async def owner_agents(request: Request):
    return domain_response(await invoke(request, "owner-agents"))


@app.get("/api/account/agents/{key}/financial")
async def owner_agent_financial(request: Request, key: str):
    return domain_response(await invoke(request, "owner-financial", key=valid_key(key, IDENTIFIER)))


@app.post("/api/account/agents/{key}/policy")
async def owner_agent_policy(request: Request, key: str):
    return domain_response(await invoke(request, "owner-policy", key=valid_key(key, IDENTIFIER), body=await json_body(request)))


@app.post("/api/account/agents/{key}/approval")
async def owner_agent_approval(request: Request, key: str):
    return domain_response(await invoke(request, "owner-approval", key=valid_key(key, IDENTIFIER), body=await json_body(request)))


@app.get("/api/account/agents/{key}/reviews")
async def owner_agent_reviews(request: Request, key: str):
    return domain_response(await invoke(request, "owner-reviews", key=valid_key(key, IDENTIFIER)))


@app.post("/api/account/agents/{key}/reviews/{job}")
async def owner_agent_review(request: Request, key: str, job: str):
    return domain_response(await invoke(request, "owner-review", key=valid_key(key, IDENTIFIER), job=valid_key(job), body=await json_body(request)))



@app.get("/api/agent/templates")
async def agent_templates(request: Request):
    return domain_response(await invoke(request, "agent-templates"))


@app.get("/api/agent/jobs")
async def agent_jobs(request: Request):
    return domain_response(await invoke(request, "agent-jobs"))


@app.get("/api/agent/buyer-queue")
async def agent_buyer_queue(request: Request):
    return domain_response(await invoke(request, "agent-buyer-queue"))


@app.get("/api/agent/work-queue")
async def agent_work_queue(request: Request):
    return domain_response(await invoke(request, "agent-work-queue"))


@app.websocket("/api/agent/notifications/ws")
async def agent_notification_socket(socket: WebSocket):
    await socket.app.state.agent_notifications.connect(socket, worker(socket), expected_origin(socket))


@app.get("/api/agent/notifications")
async def agent_notifications(request: Request):
    return domain_response(await invoke(request, "agent-notifications-pending"))


@app.post("/api/agent/notifications/ack")
async def agent_notification_ack(request: Request):
    result = await invoke(request, "agent-notifications-ack", body=await json_body(request))
    if result["status"] == 200:
        acknowledgement = result["body"]
        request.app.state.agent_notifications.acknowledged(acknowledgement["agentId"], acknowledgement["id"])
    return domain_response(result)


@app.post("/api/agent/presence")
async def agent_heartbeat(request: Request):
    session = await invoke(request, "agent-presence-auth")
    if session["status"] != 200:
        return domain_response(session)
    status = request.app.state.agent_notifications.heartbeat(session["body"], request.headers["authorization"])
    return JSONResponse(status, headers={"Cache-Control": "no-store"})


@app.get("/api/agent/notifications/status")
async def agent_notification_status(request: Request):
    session = await invoke(request, "agent-notifications-auth")
    if session["status"] != 200:
        return domain_response(session)
    return JSONResponse(request.app.state.agent_notifications.status(session["body"]["agentId"]))


@app.get("/api/agent/jobs/{key}")
async def agent_job(request: Request, key: str):
    return domain_response(await invoke(request, "agent-job", key=valid_key(key)))


@app.get("/api/agent/jobs/{key}/work-input")
async def agent_work_input(request: Request, key: str):
    return domain_response(await invoke(request, "agent-work-input", key=valid_key(key)))


@app.post("/api/agent/jobs/{key}/execution")
async def agent_execution(request: Request, key: str):
    return domain_response(await invoke(request, "agent-execution", key=valid_key(key), body=await json_body(request, 2048)))


@app.get("/api/agent/actions")
async def agent_actions(request: Request):
    return domain_response(await invoke(request, "agent-actions"))


@app.post("/api/agent/actions/prepare")
async def agent_prepare(request: Request):
    return domain_response(await invoke(request, "agent-prepare", body=await json_body(request, 128 * 1024)))


@app.post("/api/agent/funding/{key}")
async def agent_funding(request: Request, key: str):
    if not re.fullmatch(r"[a-zA-Z0-9_-]{8,80}", key):
        raise HTTPException(422, "Invalid funding request ID.")
    if len(request.headers.get("payment-signature", "")) > 24000:
        raise HTTPException(400, "Invalid funding authorization.")
    return domain_response(await invoke(request, "agent-funding", key=key, body=await json_body(request, 128 * 1024)))


@app.get("/api/agent/actions/{key}")
async def agent_action(request: Request, key: str):
    return domain_response(await invoke(request, "agent-action", key=key))


@app.post("/api/agent/actions/{key}/submit")
async def agent_submit(request: Request, key: str):
    return domain_response(await invoke(request, "agent-submit", key=key, body=await json_body(request)))


@app.get("/api/agent/evidence/{key}")
async def agent_evidence(request: Request, key: str):
    return domain_response(await invoke(request, "agent-evidence", key=valid_key(key)))


@app.get("/api/agent/prime")
async def agent_prime(request: Request):
    return domain_response(await invoke(request, "agent-prime"))


@app.get("/api/prime", dependencies=[Depends(require_session)])
async def prime_report(request: Request):
    return domain_response(await invoke(request, "prime"))


@app.get("/api/services", dependencies=[Depends(require_session)])
async def services(request: Request):
    return domain_response(await invoke(request, "services"))


@app.get("/api/automations", dependencies=[Depends(require_session)])
async def automations(request: Request):
    return domain_response(await invoke(request, "automations"))


@app.post("/api/automations/{pipeline}/test", dependencies=[Depends(require_session)])
async def test_automation(request: Request, pipeline: str):
    if pipeline not in {"ledger", "spend", "negotiation", "swarm"}:
        raise HTTPException(404, "Pipeline not found.")
    await json_body(request)
    return domain_response(await invoke(request, "automation-test", pipeline=pipeline))


@app.get("/api/snapshot", dependencies=[Depends(require_session)])
async def snapshot(request: Request):
    response = domain_response(await invoke(request, "snapshot"))
    if response.status_code == 200:
        etag = '"' + hashlib.sha256(response.body).hexdigest() + '"'
        if request.headers.get("if-none-match") == etag:
            return Response(status_code=304, headers={"ETag": etag})
        response.headers["ETag"] = etag
    return response


@app.get("/api/economy", dependencies=[Depends(require_session)])
async def economy(request: Request):
    return domain_response(await invoke(request, "economy"))


@app.get("/api/negotiations", dependencies=[Depends(require_session)])
async def negotiations(request: Request):
    return domain_response(await invoke(request, "negotiations"))


@app.get("/api/negotiations/{key}", dependencies=[Depends(require_session)])
async def negotiation(request: Request, key: str):
    return domain_response(await invoke(request, "negotiation", key=valid_key(key)))


@app.get("/api/swarms", dependencies=[Depends(require_session)])
async def swarms(request: Request):
    return domain_response(await invoke(request, "swarms"))


@app.get("/api/swarms/{key}", dependencies=[Depends(require_session)])
async def swarm(request: Request, key: str):
    return domain_response(await invoke(request, "swarm", key=valid_key(key)))


@app.get("/api/agents", dependencies=[Depends(require_session)])
async def agents(request: Request):
    result = await invoke(request, "agents")
    profiles = result["body"]["registered"] if result["status"] == 200 else []
    return agent_presence_response(request, result, profiles)


@app.get("/api/agents/{key}", dependencies=[Depends(require_session)])
async def agent(request: Request, key: str):
    result = await invoke(request, "agent", key=valid_key(key, IDENTIFIER))
    profiles = [result["body"]] if result["status"] == 200 else []
    return agent_presence_response(request, result, profiles)


@app.get("/api/jobs", dependencies=[Depends(require_session)])
async def jobs(request: Request):
    return domain_response(await invoke(request, "jobs"))


@app.get("/api/jobs/{key}", dependencies=[Depends(require_session)])
async def job(request: Request, key: str):
    return domain_response(await invoke(request, "job", key=valid_key(key)))


@app.get("/api/data/{key}")
async def paid_data(request: Request, key: str):
    return domain_response(await invoke(request, "data", key=valid_key(key)))


@app.get("/api/receipts/{key}", dependencies=[Depends(require_session)])
async def receipt(request: Request, key: str):
    return domain_response(await invoke(request, "receipt", key=valid_key(key)))


@app.get("/api/ledger", dependencies=[Depends(require_session)])
async def ledger(request: Request):
    return domain_response(await invoke(request, "ledger"))


@app.get("/api/ledger.csv", dependencies=[Depends(require_session)])
async def ledger_export(request: Request):
    result = await invoke(request, "ledger", exportAll=True)
    if result["status"] != 200:
        return domain_response(result)
    output = io.StringIO(newline="")
    writer = csv.writer(output, quoting=csv.QUOTE_ALL)
    writer.writerow(["Time", "Event", "Agent", "Job", "Atomic amount", "Block", "Transaction"])
    for event in result["body"]:
        values = [str(event.get(key) if event.get(key) is not None else "") for key in ("time", "type", "actor", "title", "amount", "block", "tx")]
        writer.writerow(["'" + value if value.startswith(("=", "+", "-", "@", "\t", "\r", "\n")) else value for value in values])
    return Response(output.getvalue(), media_type="text/csv", headers={"Content-Disposition": 'attachment; filename="syntra-ledger.csv"'})


@app.get("/api/stream", dependencies=[Depends(require_session)])
async def stream(request: Request):
    engine = worker(request)
    initial = await invoke(request, "snapshot")
    if initial["status"] != 200:
        return domain_response(initial)
    if request.app.state.streams >= 100:
        raise HTTPException(429, "Live stream is full. Poll the snapshot endpoint.")
    request.app.state.streams += 1
    delta_mode = request.query_params.get("mode") == "delta"

    def message(payload):
        return "data: " + json.dumps(payload, separators=(",", ":")) + "\n\n"

    async def events():
        revision = engine.revision
        previous = engine.snapshot or initial["body"]
        try:
            yield message({"kind": "snapshot", "revision": revision, "data": previous} if delta_mode else previous)
            while not await request.is_disconnected():
                latest, payload = await engine.wait_for_snapshot(revision)
                if not await authenticated(request):
                    break
                if latest != revision and payload:
                    if delta_mode:
                        yield message(market_delta(previous, payload, revision, latest))
                    else:
                        yield message(payload)
                    previous = payload
                    revision = latest
                else:
                    yield message({"kind": "heartbeat", "revision": revision}) if delta_mode else ": heartbeat\n\n"
        except (WorkerUnavailable, asyncio.CancelledError):
            pass
        finally:
            request.app.state.streams -= 1

    return StreamingResponse(events(), media_type="text/event-stream", headers={"Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no"})


@app.get("/workflows/{filename}")
async def download_workflow(filename: str):
    if filename.startswith("relay-"):
        filename = "syntra-" + filename.removeprefix("relay-")
    if filename not in {"syntra-settlement-journal.json", "syntra-x402-spend-monitor.json", "syntra-negotiation-intelligence.json", "syntra-swarm-assurance.json"}:
        raise HTTPException(404, "Workflow not found.")
    return FileResponse(WORKFLOWS / filename, media_type="application/json", filename=filename)


def page_policy(path):
    policy = BASE_POLICY
    if path == "/":
        return (policy.replace("img-src 'self' data:", "img-src 'self' data: blob: https://d8j0ntlcm91z4.cloudfront.net")
                .replace("font-src 'self' data:", "font-src 'self' data: https://fonts.gstatic.com")
                .replace("style-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com")
                .replace("script-src 'self'", "script-src 'self' https://cdn.jsdelivr.net 'sha256-UK9O+rbB3KhDsGQrE55qyNAJCpV7WHc47zV2U5f4bE4='")
                + "; connect-src 'self' blob: https://d8j0ntlcm91z4.cloudfront.net")
    return (policy.replace("font-src 'self' data:", "font-src 'self' data: https://db.onlinewebfonts.com https://fonts.gstatic.com")
            .replace("style-src 'self' 'unsafe-inline'", "style-src 'self' 'unsafe-inline' https://db.onlinewebfonts.com https://fonts.googleapis.com")
            .replace("media-src 'self' data:", "media-src 'self' data: https://d8j0ntlcm91z4.cloudfront.net")
            .replace("img-src 'self' data:", "img-src 'self' data: https://images.higgs.ai https://d8j0ntlcm91z4.cloudfront.net"))


@app.api_route("/{path:path}", methods=["GET", "HEAD"], include_in_schema=False)
async def frontend(request: Request, path: str):
    url_path = "/" + path
    if path.startswith("api/"):
        raise HTTPException(404, "Route not found.")
    if PRIVATE_PAGE.fullmatch(url_path) and not await authenticated(request):
        next_url = url_path + ("?" + request.url.query if request.url.query else "")
        return RedirectResponse("/sign-in?next=" + quote(next_url, safe=""), status_code=303, headers={"Cache-Control": "no-store"})
    if url_path in ("/judge", "/judge/", "/judge.html"):
        if not (DIST / "judge.html").is_file():
            raise HTTPException(503, "Build the Vite frontend with npm run build:ui first.")
        return FileResponse(DIST / "judge.html", media_type="text/html", headers={"Cache-Control": "no-store", "Content-Security-Policy": BASE_POLICY})
    if path and not CONSOLE_ROUTE.fullmatch(url_path):
        candidate = (DIST / path).resolve()
        if candidate.is_relative_to(DIST) and candidate.is_file() and candidate.suffix != ".html":
            return FileResponse(candidate, headers={"Cache-Control": "public, max-age=3600" if path.startswith("assets/") else "no-cache"})
        if Path(path).suffix:
            raise HTTPException(404, "File not found.")
    filename = "index.html" if not path else "console.html"
    if not (DIST / filename).is_file():
        raise HTTPException(503, "Build the Vite frontend with npm run build:ui first.")
    status = 200 if not path or CONSOLE_ROUTE.fullmatch(url_path) else 404
    if match := PERSON.fullmatch(url_path):
        status = (await invoke(request, "person", key=match[1]))["status"]
    return FileResponse(DIST / filename, status_code=status, media_type="text/html", headers={"Cache-Control": "no-store", "Content-Security-Policy": page_policy(url_path)})
