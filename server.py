import os
import json
import asyncio
import logging
import requests
from contextlib import asynccontextmanager
from typing import Optional, List, Dict, Any
from fastapi import FastAPI, Header, HTTPException, Query, Response, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
from fastapi.responses import FileResponse
from pydantic import BaseModel

import api_client
import grpc_monitor

ENVIRONMENTS = {
    "Alpha": "alpha.avaplace.com",
    "Beta": "beta.avaplace.com",
    "Demo": "demo.avaplace.com",
    "Dev": "dev.avaplace.com",
    "Produkce": "avaplace.com",
}
DEFAULT_TENANT_ID = "ASOLEU"

# Logging setup
logging.basicConfig(level=logging.INFO, format="%(asctime)s [%(levelname)s] %(message)s")
logger = logging.getLogger("ava-server")


@asynccontextmanager
async def lifespan(app_instance: FastAPI):
    stop_event = asyncio.Event()
    monitor_task = asyncio.create_task(grpc_monitor.background_monitor_loop(stop_event))
    try:
        yield
    finally:
        stop_event.set()
        try:
            await asyncio.wait_for(monitor_task, timeout=5)
        except Exception:
            monitor_task.cancel()


app = FastAPI(title="AVA Monitor API", version="2.0.0", lifespan=lifespan)

# Enable CORS for local Vite dev server (e.g. localhost:5173, localhost:3000)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


def get_environment_urls(env_name: str) -> tuple[str, str]:
    domain = ENVIRONMENTS.get(env_name, ENVIRONMENTS["Produkce"])
    idp_url = f"https://{domain}/api/asol/idp"
    api_url = f"https://{domain}/api/asol/ds/api/v1/OperatingLogs"
    return idp_url, api_url


def extract_token_and_tenant(
    authorization: Optional[str],
    x_tenant: Optional[str],
) -> tuple[str, str]:
    if not authorization:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Chybí autorizační token (Authorization hlavička).")
    token = authorization.replace("Bearer ", "").strip()
    tenant_id = (x_tenant or "").strip()
    return token, tenant_id


def is_unauthorized_error(exc: Exception) -> bool:
    if isinstance(exc, HTTPException) and exc.status_code == status.HTTP_401_UNAUTHORIZED:
        return True
    if isinstance(exc, requests.exceptions.HTTPError):
        if exc.response is not None and exc.response.status_code == 401:
            return True
    msg = str(exc)
    return "401" in msg and ("Unauthorized" in msg or "401 Client Error" in msg or "401 Error" in msg)


def raise_api_error(exc: Exception, fallback_message: Optional[str] = None):
    if isinstance(exc, HTTPException):
        raise exc
    if is_unauthorized_error(exc):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Platnost přístupového tokenu vypršela nebo je token neplatný (HTTP 401 Unauthorized).",
        )
    if isinstance(exc, requests.exceptions.HTTPError) and exc.response is not None:
        code = exc.response.status_code
        parsed = api_client.parse_response_error(exc.response)
        if code == 403:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Nedostatečná oprávnění (HTTP 403 Forbidden): {parsed}",
            )
        if code in (400, 404, 409, 422, 429):
            raise HTTPException(status_code=code, detail=parsed)
        raise HTTPException(status_code=502 if code >= 500 else code, detail=parsed or str(exc))
    raise HTTPException(status_code=500, detail=fallback_message or str(exc))


# --- HEALTH CHECKS ---
@app.get("/health")
@app.get("/_stcore/health")
def health_check():
    return {"status": "ok", "app": "AVA Monitor", "version": "2.0.0"}


# --- CONFIG & ENVIRONMENTS ---
@app.get("/api/config/environments")
def get_environments():
    return {
        "environments": ENVIRONMENTS,
        "default_env": "Produkce",
        "default_tenant": DEFAULT_TENANT_ID,
    }


# --- AUTHENTICATION & TOKENS ---
class LoginRequest(BaseModel):
    environment: str = "Produkce"
    username: str = ""
    password: str = ""
    tenant_id: Optional[str] = "ASOLEU"
    client_id: Optional[str] = ""
    scope: Optional[str] = ""


@app.post("/api/auth/login")
def login(req: LoginRequest):
    idp_url, api_url = get_environment_urls(req.environment)

    if not req.username or not req.username.strip() or not req.password:
        raise HTTPException(status_code=400, detail="Zadejte uživatelské jméno a heslo.")

    try:
        token = api_client.fetch_token(
            idp_base_url=idp_url,
            tenant_id=req.tenant_id,
            username=req.username,
            password=req.password,
            scope=req.scope,
            client_id=req.client_id,
        )

        if not token:
            raise HTTPException(status_code=400, detail="IDP nevrátil žádný access_token.")

        grpc_monitor.register_admin_sub_if_allowed(req.username, token)
        claims = api_client.parse_jwt_token(token)
        claims["login_username"] = req.username.strip()
        expiration = api_client.get_token_expiration_info(token)

        return {
            "access_token": token,
            "user_claims": claims,
            "expiration": expiration,
            "environment": req.environment,
            "tenant_id": req.tenant_id or "ASOLEU",
        }
    except HTTPException:
        raise
    except Exception as e:
        logger.error(f"Login failed: {e}")
        raise HTTPException(status_code=400, detail=str(e))


class ImpersonateRequest(BaseModel):
    environment: str = "Produkce"
    target_tenant_id: str
    target_org_code: Optional[str] = None
    client_id: Optional[str] = None


@app.post("/api/auth/impersonate")
def impersonate(
    req: ImpersonateRequest,
    authorization: Optional[str] = Header(None),
):
    if not authorization:
        raise HTTPException(status_code=401, detail="Chybí Master autorizační token.")
    master_token = authorization.replace("Bearer ", "").strip()
    _, api_url = get_environment_urls(req.environment)

    imp_token, log_info = api_client.fetch_impersonation_token(
        api_url=api_url,
        master_token=master_token,
        target_tenant_id=req.target_tenant_id,
        target_org_code=req.target_org_code,
        client_id=req.client_id,
    )

    if not imp_token and log_info and "401" in str(log_info) and "Unauthorized" in str(log_info):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Platnost Master tokenu vypršela (HTTP 401 Unauthorized).",
        )

    claims = api_client.parse_jwt_token(imp_token) if imp_token else {}
    expiration = api_client.get_token_expiration_info(imp_token) if imp_token else {}

    return {
        "success": bool(imp_token),
        "access_token": imp_token,
        "log": log_info,
        "claims": claims,
        "expiration": expiration,
        "target_tenant_id": req.target_tenant_id,
        "target_org_code": req.target_org_code,
    }


# --- TENANTS ---
@app.get("/api/tenants")
def get_user_tenants(
    env: str = "Produkce",
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    try:
        tenants = api_client.fetch_user_tenants(api_url, token, tenant_id)
        return {"items": tenants, "totalCount": len(tenants)}
    except Exception as e:
        logger.error(f"Error fetching tenants: {e}")
        raise_api_error(e)


# --- TAB 1: PROVOZNÍ LOGY (OperatingLogs) ---
@app.get("/api/logs")
def get_operating_logs(
    env: str = "Produkce",
    limit: int = 100,
    offset: int = 0,
    operation_id: Optional[str] = None,
    severity_level: Optional[str] = None,
    include_system: bool = True,
    agent_code: Optional[str] = None,
    agent_id: Optional[str] = None,
    source_id: Optional[str] = None,
    op_scope: Optional[str] = None,
    use_time: bool = False,
    created_from: Optional[str] = None,
    created_to: Optional[str] = None,
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    filters = {
        "operationId": operation_id or "",
        "severity_level": severity_level or "Všechny",
        "include_system": include_system,
        "agent_code": agent_code or "",
        "agent_id": agent_id or "",
        "source_id": source_id or "",
        "op_scope": op_scope or "",
        "use_time": use_time,
    }

    try:
        # Note: if created_from / created_to are provided in ISO format
        if use_time and (created_from or created_to):
            # We handle custom parameter injection if needed
            pass

        data = api_client.fetch_logs_page(api_url, token, tenant_id, limit=limit, offset=offset, filters=filters)
        items = data.get("items", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
        total = data.get("totalCount", len(items)) if isinstance(data, dict) else len(items)
        return {"items": items, "totalCount": total, "limit": limit, "offset": offset}
    except Exception as e:
        logger.error(f"Error fetching logs: {e}")
        raise_api_error(e)


class OperationCountsRequest(BaseModel):
    operation_ids: List[str]
    env: str = "Produkce"


@app.post("/api/logs/operation-counts")
def get_operation_counts(
    req: OperationCountsRequest,
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(req.env)

    unique_ids: List[str] = []
    seen = set()
    for raw_id in req.operation_ids:
        op_id = str(raw_id or "").strip()
        if op_id and op_id not in seen:
            seen.add(op_id)
            unique_ids.append(op_id)
        if len(unique_ids) >= 60:
            break

    if not unique_ids:
        return {"counts": {}}

    from concurrent.futures import ThreadPoolExecutor, as_completed

    counts: Dict[str, int] = {}
    unauthorized_detected = False

    def fetch_one(op_id: str):
        try:
            data = api_client.fetch_logs_page(
                api_url,
                token,
                tenant_id,
                limit=1000,
                offset=0,
                filters={"operationId": op_id, "include_system": True},
            )
            if isinstance(data, dict):
                items = data.get("items", [])
                items_len = len(items) if isinstance(items, list) else 0
                total = data.get("totalCount")
                total_int = int(total) if total is not None else 0
                return op_id, max(total_int, items_len), False
            if isinstance(data, list):
                return op_id, len(data), False
            return op_id, None, False
        except Exception as err:
            if is_unauthorized_error(err):
                return op_id, None, True
            return op_id, None, False

    with ThreadPoolExecutor(max_workers=15) as executor:
        futures = [executor.submit(fetch_one, op_id) for op_id in unique_ids]
        for fut in as_completed(futures):
            op_id, total, is_unauth = fut.result()
            if is_unauth:
                unauthorized_detected = True
                continue
            if total is not None:
                counts[op_id] = total

    if unauthorized_detected and not counts:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Platnost přístupového tokenu vypršela při načítání počtu událostí (HTTP 401).",
        )

    return {"counts": counts}


# --- TAB 2: VSTUPNÍ FRONTA (SourcingData) ---
@app.get("/api/input-queue")
def get_input_queue(
    env: str = "Produkce",
    limit: int = 100,
    offset: int = 0,
    version: str = "v2",
    source_id: Optional[str] = None,
    agent_id: Optional[str] = None,
    client_id: Optional[str] = None,
    operation_id: Optional[str] = None,
    status: Optional[str] = "Všechny",
    use_time: bool = False,
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    filters = {
        "sourcing_api_version": version,
        "source_id": source_id or "",
        "agent_id": agent_id or "",
        "client_id": client_id or "",
        "operation_id": operation_id or "",
        "status": status or "Všechny",
        "use_time": use_time,
    }

    try:
        data = api_client.fetch_input_queue(api_url, token, tenant_id, limit=limit, offset=offset, filters=filters)
        items = data.get("items", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])

        # Lokální filtrování na backendu (pokud remote DataService API ignoruje query parametry jako operationId)
        if operation_id and operation_id.strip():
            op_f = operation_id.strip().lower()
            items = [
                it for it in items
                if op_f in str(it.get("operationId") or it.get("operation_id") or "").lower()
            ]
        if status and status.strip() and status != "Všechny":
            st_f = status.strip().lower()
            items = [
                it for it in items
                if str(it.get("status") or "").lower() == st_f
            ]
        if agent_id and agent_id.strip():
            ag_f = agent_id.strip().lower()
            items = [
                it for it in items
                if ag_f in str(it.get("agentId") or it.get("agent_id") or "").lower()
            ]
        if client_id and client_id.strip():
            cl_f = client_id.strip().lower()
            items = [
                it for it in items
                if cl_f in str(it.get("clientId") or it.get("client_id") or "").lower()
            ]

        total = len(items) if (operation_id or (status and status != "Všechny") or agent_id or client_id) else (
            data.get("totalCount", len(items)) if isinstance(data, dict) else len(items)
        )
        return {"items": items, "totalCount": total, "limit": limit, "offset": offset}
    except Exception as e:
        logger.error(f"Error fetching input queue: {e}")
        raise_api_error(e)


# --- TAB 3: VÝSTUPNÍ FRONTA (QueryingData) ---
@app.get("/api/output-queue")
def get_output_queue(
    env: str = "Produkce",
    limit: int = 100,
    offset: int = 0,
    version: str = "v2",
    result_id: Optional[str] = None,
    model_id: Optional[str] = None,
    client_id: Optional[str] = None,
    consumer_source_id: Optional[str] = None,
    publisher_source_id: Optional[str] = None,
    operation_id: Optional[str] = None,
    mandant_code: Optional[str] = None,
    include_deleted: bool = True,
    use_time: bool = False,
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    filters = {
        "querying_api_version": version,
        "result_id": result_id or "",
        "model_id": model_id or "",
        "client_id": client_id or "",
        "consumer_source_id": consumer_source_id or "",
        "publisher_source_id": publisher_source_id or "",
        "operation_id": operation_id or "",
        "mandant_code": mandant_code or "",
        "include_deleted": include_deleted,
        "use_time": use_time,
    }

    try:
        data = api_client.fetch_output_queue(api_url, token, tenant_id, limit=limit, offset=offset, filters=filters)
        items = data.get("items", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
        total = data.get("totalCount", len(items)) if isinstance(data, dict) else len(items)
        queue_info = data.get("queueInfo") if isinstance(data, dict) else None
        return {
            "items": items,
            "totalCount": total,
            "queueInfo": queue_info,
            "limit": limit,
            "offset": offset,
            "resolved_model_id": filters.get("model_id"),
            "resolved_result_id": filters.get("result_id"),
        }
    except Exception as e:
        logger.error(f"Error fetching output queue: {e}")
        raise_api_error(e)


@app.get("/api/output-queue/payload")
def get_record_payload(
    env: str = "Produkce",
    model_id: Optional[str] = None,
    record_id: Optional[str] = None,
    result_id: Optional[str] = None,
    item_id: Optional[str] = None,
    external_id: Optional[str] = None,
    mandant_code: Optional[str] = None,
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    try:
        payload = api_client.fetch_data_record_payload(
            api_url=api_url,
            token=token,
            tenant_id=tenant_id,
            model_id=model_id,
            record_id=record_id,
            result_id=result_id,
            item_id=item_id,
            external_id=external_id,
            mandant_code=mandant_code,
        )
        return {"payload": payload}
    except Exception as e:
        logger.error(f"Error fetching payload: {e}")
        raise_api_error(e)


# --- TAB 4: DATA SOURCES ---
@app.get("/api/data-sources")
def get_data_sources(
    env: str = "Produkce",
    limit: int = 500,
    offset: int = 0,
    agent_id: Optional[str] = None,
    application_code: Optional[str] = None,
    fetch_all: bool = False,
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    filters = {}
    if agent_id: filters["agent_id"] = agent_id
    if application_code: filters["application_code"] = application_code

    try:
        if fetch_all:
            items = api_client.fetch_all_data_sources(api_url, token, tenant_id, filters=filters)
            return {"items": items, "totalCount": len(items)}
        else:
            data = api_client.fetch_data_sources(api_url, token, tenant_id, limit=limit, offset=offset, filters=filters)
            items = data.get("items", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
            total = data.get("totalCount", len(items)) if isinstance(data, dict) else len(items)
            return {"items": items, "totalCount": total}
    except Exception as e:
        logger.error(f"Error fetching data sources: {e}")
        raise_api_error(e)


@app.get("/api/data-sources/{source_id}/info")
def get_datasource_info(
    source_id: str,
    env: str = "Produkce",
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    try:
        info = api_client.fetch_datasource_info(api_url, token, tenant_id, source_id)
        return {"data": info}
    except Exception as e:
        logger.error(f"Error fetching datasource info: {e}")
        raise_api_error(e)


@app.get("/api/data-sources/{source_id}/transformations")
def get_transformations(
    source_id: str,
    env: str = "Produkce",
    agent_id: Optional[str] = None,
    access_level: Optional[str] = None,
    limit: int = 100,
    offset: int = 0,
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    try:
        data = api_client.fetch_data_transformations(
            api_url=api_url,
            token=token,
            tenant_id=tenant_id,
            source_id=source_id,
            agent_id=agent_id,
            access_level=access_level,
            limit=limit,
            offset=offset,
        )
        items = data.get("items", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
        total = data.get("totalCount", len(items)) if isinstance(data, dict) else len(items)
        return {"items": items, "totalCount": total}
    except Exception as e:
        logger.error(f"Error fetching transformations: {e}")
        raise_api_error(e)


# --- TAB 5: DATA AGENTS ---
@app.get("/api/data-agents")
def get_data_agents(
    env: str = "Produkce",
    limit: int = 500,
    offset: int = 0,
    provider_code: Optional[str] = None,
    custom_code: Optional[str] = None,
    include_deleted: bool = False,
    fetch_all: bool = False,
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    filters = {
        "provider_code": provider_code or "",
        "custom_code": custom_code or "",
        "include_deleted": include_deleted,
    }

    try:
        if fetch_all:
            items = api_client.fetch_all_data_agents(api_url, token, tenant_id, filters=filters)
            return {"items": items, "totalCount": len(items)}
        else:
            data = api_client.fetch_data_agents(api_url, token, tenant_id, limit=limit, offset=offset, filters=filters)
            items = data.get("items", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
            total = data.get("totalCount", len(items)) if isinstance(data, dict) else len(items)
            return {"items": items, "totalCount": total}
    except Exception as e:
        logger.error(f"Error fetching data agents: {e}")
        raise_api_error(e)


@app.get("/api/data-agents/by-code")
def get_data_agent_by_code(
    code: str,
    client_id: Optional[str] = None,
    env: str = "Produkce",
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    """Vyhledá Data Agenta podle kódu (v aktuálním tenantovi, případně automatickou impersonací podle prefixu kódu)."""
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    import re

    target_codes = {c.strip().lower() for c in [code, client_id] if c and str(c).strip()}

    def find_matching_agent(items: list):
        if not isinstance(items, list):
            return None
        for ag in items:
            if not isinstance(ag, dict):
                continue
            ag_code = str(ag.get("code") or "").strip().lower()
            ag_custom = str(ag.get("customCode") or "").strip().lower()
            if ag_code and ag_code in target_codes:
                return ag
            if ag_custom and ag_custom in target_codes:
                return ag
        # Fallback: match by customCode suffix inside consumer code
        for ag in items:
            if not isinstance(ag, dict):
                continue
            ag_custom = str(ag.get("customCode") or "").strip().lower()
            if ag_custom and len(ag_custom) >= 8:
                for tc in target_codes:
                    if tc.endswith(ag_custom):
                        return ag
        return None

    try:
        # 1. Zkusíme najít agenta v aktuálním tenantovi
        local_items = api_client.fetch_all_data_agents(
            api_url, token, tenant_id, filters={"include_deleted": True}
        )
        matched = find_matching_agent(local_items)
        if matched:
            return {"agent": matched, "tenant_id": tenant_id, "impersonated": False}

        # 2. Pokud se nenalezl, zkusíme vyextrahovat child Tenant ID z prefixu kódu (např. "ASBCzechRe-<uuid>-...")
        m = re.match(
            r"^([A-Za-z0-9_]+-[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})(?:-|$)",
            code.strip(),
        )
        inferred_tid = m.group(1) if m else None
        if inferred_tid and inferred_tid.lower() != (tenant_id or "").lower():
            imp_token, _ = api_client.fetch_impersonation_token(
                api_url=api_url,
                master_token=token,
                target_tenant_id=inferred_tid,
            )
            if imp_token:
                child_items = api_client.fetch_all_data_agents(
                    api_url, imp_token, inferred_tid, filters={"include_deleted": True}
                )
                matched = find_matching_agent(child_items)
                if matched:
                    return {"agent": matched, "tenant_id": inferred_tid, "impersonated": True}

        return {"agent": None, "tenant_id": inferred_tid or tenant_id, "impersonated": False}
    except Exception as e:
        logger.error(f"Error looking up data agent by code '{code}': {e}")
        raise_api_error(e)


@app.get("/api/data-agents/consumers")
def get_data_agent_consumers(
    env: str = "Produkce",
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    try:
        grpc_consumers = api_client.fetch_msggw_grpc_consumers(api_url, token, tenant_id)
        raw_statuses = api_client.fetch_msggw_all_consumers_statuses(api_url, token, tenant_id)

        statuses_map = {}
        if isinstance(raw_statuses, list):
            for s in raw_statuses:
                if isinstance(s, dict):
                    c_code = s.get("code") or s.get("consumerCode")
                    cid = s.get("id")
                    if c_code:
                        statuses_map[str(c_code)] = s
                    if cid:
                        statuses_map[str(cid)] = s
        elif isinstance(raw_statuses, dict):
            items_list = raw_statuses.get("items")
            if isinstance(items_list, list):
                for s in items_list:
                    if isinstance(s, dict):
                        c_code = s.get("code") or s.get("consumerCode")
                        cid = s.get("id")
                        if c_code:
                            statuses_map[str(c_code)] = s
                        if cid:
                            statuses_map[str(cid)] = s
            else:
                statuses_map = raw_statuses

        return {
            "grpc_consumers": grpc_consumers,
            "all_statuses": statuses_map,
        }
    except Exception as e:
        logger.error(f"Error fetching agent consumers: {e}")
        raise_api_error(e)


@app.get("/api/grpc-consumers")
def get_grpc_consumers(
    env: str = "Produkce",
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    try:
        grpc_consumers = api_client.fetch_msggw_grpc_consumers(api_url, token, tenant_id)
        raw_statuses = api_client.fetch_msggw_all_consumers_statuses(api_url, token, tenant_id)

        statuses_map = {}
        if isinstance(raw_statuses, list):
            for s in raw_statuses:
                if isinstance(s, dict):
                    c_code = s.get("code") or s.get("consumerCode")
                    cid = s.get("id")
                    if c_code:
                        statuses_map[str(c_code)] = s
                    if cid:
                        statuses_map[str(cid)] = s
        elif isinstance(raw_statuses, dict):
            items_list = raw_statuses.get("items")
            if isinstance(items_list, list):
                for s in items_list:
                    if isinstance(s, dict):
                        c_code = s.get("code") or s.get("consumerCode")
                        cid = s.get("id")
                        if c_code:
                            statuses_map[str(c_code)] = s
                        if cid:
                            statuses_map[str(cid)] = s
            else:
                statuses_map = raw_statuses

        return {
            "grpc_consumers": grpc_consumers,
            "all_statuses": statuses_map,
        }
    except Exception as e:
        logger.error(f"Error fetching grpc consumers: {e}")
        raise_api_error(e)


@app.get("/api/grpc-consumers/status")
def get_grpc_consumer_status(
    code: Optional[str] = None,
    consumer_id: Optional[str] = None,
    env: str = "Produkce",
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    try:
        res_json, log_info = api_client.fetch_msggw_grpc_consumer_status_smart(
            api_url=api_url,
            token=token,
            tenant_id=tenant_id,
            code=code,
            consumer_id=consumer_id,
        )
        return {"status": res_json, "log": log_info}
    except Exception as e:
        if is_unauthorized_error(e):
            raise_api_error(e)
        logger.warning(f"Consumer status warning for {code or consumer_id}: {e}")
        return {
            "status": {"connected": False, "status": "Odpojen", "error": str(e)},
            "log": f"Nepodařilo se ověřit stav consumera ({code or consumer_id}): {e}"
        }


class VerifyConsumerItem(BaseModel):
    code: Optional[str] = None
    id: Optional[str] = None


class VerifyConsumersBatchRequest(BaseModel):
    codes: Optional[List[str]] = None
    items: Optional[List[VerifyConsumerItem]] = None
    env: str = "Produkce"


@app.post("/api/grpc-consumers/verify-batch")
def verify_grpc_consumers_batch(
    req: VerifyConsumersBatchRequest,
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(req.env)

    # Připravíme seznam identifikátorů (dvojice code a id)
    targets = []
    if req.items:
        for it in req.items:
            targets.append((it.code, it.id))
    elif req.codes:
        for c in req.codes:
            targets.append((c, None))

    results = {}
    from concurrent.futures import ThreadPoolExecutor, as_completed

    def check_one(target):
        c_code, c_id = target
        key = c_code or c_id or "unknown"
        try:
            stat, _ = api_client.fetch_msggw_grpc_consumer_status_smart(
                api_url=api_url,
                token=token,
                tenant_id=tenant_id,
                code=c_code,
                consumer_id=c_id,
            )
            return key, c_code, c_id, stat, False
        except Exception as err:
            if is_unauthorized_error(err):
                return key, c_code, c_id, None, True
            return key, c_code, c_id, {"connected": False, "status": "Odpojen", "error": str(err)}, False

    # Až 20 paralelních vláken pro bleskové hromadné ověření
    unauthorized_detected = False
    with ThreadPoolExecutor(max_workers=20) as executor:
        futures = {executor.submit(check_one, t): t for t in targets[:350]}
        for f in as_completed(futures):
            key, c_code, c_id, stat, is_unauth = f.result()
            if is_unauth:
                unauthorized_detected = True
                continue
            if c_code:
                results[str(c_code)] = stat
            if c_id:
                results[str(c_id)] = stat

    if unauthorized_detected and not results:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Platnost přístupového tokenu vypršela během hromadného ověřování (HTTP 401 Unauthorized).",
        )

    return {"statuses": results}


class GrpcMonitorRunRequest(BaseModel):
    env: Optional[str] = None
    send_email: bool = True


class GrpcMonitorConfigRequest(BaseModel):
    recipients: Optional[List[str]] = None
    threshold: Optional[int] = None
    interval_minutes: Optional[int] = None
    enabled: Optional[bool] = None


@app.get("/api/grpc-monitor/status")
def get_grpc_monitor_status(
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, _ = extract_token_and_tenant(authorization, x_tenant)
    return grpc_monitor.get_monitor_status(token=token)


@app.put("/api/grpc-monitor/config")
def update_grpc_monitor_config(
    req: GrpcMonitorConfigRequest,
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, _ = extract_token_and_tenant(authorization, x_tenant)
    if not grpc_monitor.is_monitor_admin(token):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Úprava konfigurace monitoru je povolena pouze pro oprávněného správce.",
        )
    try:
        updated = grpc_monitor.update_monitor_config(
            {
                "recipients": req.recipients,
                "threshold": req.threshold,
                "interval_minutes": req.interval_minutes,
                "enabled": req.enabled,
            },
            token=token,
        )
        return {"status": "ok", "monitor": updated}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/grpc-monitor/run")
def run_grpc_monitor_now(
    req: Optional[GrpcMonitorRunRequest] = None,
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token = None
    tenant_id = None
    if authorization and authorization.startswith("Bearer "):
        token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    else:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Chybí Bearer token.")

    try:
        result = grpc_monitor.run_check(
            override_token=token,
            override_tenant_id=tenant_id,
            override_env=req.env if req else None,
            send_email=req.send_email if req else True,
        )
        return {"status": "ok", "run": result, "monitor": grpc_monitor.get_monitor_status(token=token)}
    except RuntimeError as e:
        raise HTTPException(status_code=400, detail=str(e))
    except Exception as e:
        if is_unauthorized_error(e):
            raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail=str(e))
        logger.error(f"Manual gRPC monitor run failed: {e}")
        raise HTTPException(status_code=500, detail=f"Kontrola gRPC monitoru selhala: {e}")


def normalize_webhook_dict(w: dict) -> dict:
    if not isinstance(w, dict):
        return w
    msg_types = (
        w.get("messageTypes")
        or w.get("MessageTypes")
        or w.get("subscribedMessageTypes")
        or w.get("SubscribedMessageTypes")
        or []
    )
    filters = (
        w.get("messageTypesWithFilters")
        or w.get("MessageTypesWithFilters")
        or {}
    )
    expr_filters = (
        w.get("messageTypesWithExpressionFilters")
        or w.get("MessageTypesWithExpressionFilters")
        or {}
    )
    if not msg_types and filters:
        msg_types = list(filters.keys())
    if not msg_types and expr_filters:
        msg_types = list(expr_filters.keys())

    w["messageTypes"] = msg_types
    w["messageTypesWithFilters"] = filters
    w["messageTypesWithExpressionFilters"] = expr_filters
    w["code"] = w.get("code") or w.get("Code") or ""
    w["id"] = w.get("id") or w.get("Id") or ""
    w["webhookUrl"] = w.get("webhookUrl") or w.get("WebhookUrl") or ""
    return w


# --- TAB 6: WEBHOOKY & ROUTING ---
@app.get("/api/webhooks")
def get_webhooks(
    env: str = "Produkce",
    fetch_statuses: bool = True,
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    try:
        webhooks = api_client.fetch_msggw_webhook_consumers(api_url, token, tenant_id)
        if webhooks:
            webhooks = api_client.fetch_all_msggw_webhook_details(api_url, token, tenant_id, webhooks)
            webhooks = [normalize_webhook_dict(w) for w in webhooks]

        statuses = {}
        if fetch_statuses and webhooks:
            statuses = api_client.fetch_all_msggw_webhook_statuses(api_url, token, tenant_id, webhooks)
        return {"items": webhooks, "statuses": statuses}
    except Exception as e:
        logger.error(f"Error fetching webhooks: {e}")
        raise_api_error(e)


@app.get("/api/webhooks/detail")
def get_webhook_detail(
    code: Optional[str] = None,
    consumer_id: Optional[str] = None,
    env: str = "Produkce",
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    try:
        detail = api_client.fetch_msggw_webhook_consumer_smart(
            api_url=api_url,
            token=token,
            tenant_id=tenant_id,
            code=code,
            consumer_id=consumer_id,
        )
        return {"detail": normalize_webhook_dict(detail)}
    except Exception as e:
        logger.error(f"Error fetching webhook detail: {e}")
        raise_api_error(e)


@app.get("/api/webhooks/status")
def get_webhook_status(
    code: Optional[str] = None,
    consumer_id: Optional[str] = None,
    env: str = "Produkce",
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    try:
        stat, log_info = api_client.fetch_msggw_webhook_consumer_status_smart(
            api_url=api_url,
            token=token,
            tenant_id=tenant_id,
            code=code,
            consumer_id=consumer_id,
        )
        return {"status": stat, "log": log_info}
    except Exception as e:
        logger.error(f"Error fetching webhook status: {e}")
        raise_api_error(e)


@app.get("/api/webhooks/routing")
def get_webhook_routing(
    env: str = "Produkce",
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    try:
        msg_types = api_client.fetch_msggw_message_types(api_url, token, tenant_id)
        routings = api_client.fetch_msggw_message_routings(api_url, token, tenant_id)
        return {"message_types": msg_types, "routings": routings}
    except Exception as e:
        logger.error(f"Error fetching routing: {e}")
        raise_api_error(e)


# --- TAB 7: STATISTIKA TENANTŮ & USAGE ---
@app.get("/api/usage-statistics/applications")
def get_integrated_applications(
    env: str = "Produkce",
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    try:
        data = api_client.fetch_integrated_applications(api_url, token, tenant_id)
        items = data.get("items", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
        return {"items": items}
    except Exception as e:
        logger.error(f"Error fetching integrated applications: {e}")
        raise_api_error(e)


@app.get("/api/usage-statistics/tenants-using-application")
def get_tenants_using_application(
    env: str = "Produkce",
    application_code: Optional[str] = None,
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    try:
        data = api_client.fetch_usage_statistics(api_url, token, tenant_id, application_code)
        items = data.get("items", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
        return {"items": items}
    except Exception as e:
        logger.error(f"Error fetching usage statistics: {e}")
        raise_api_error(e)


class UsedAppsRequest(BaseModel):
    tenant_ids: Optional[List[str]] = None
    include_smart_check_status: bool = True
    env: str = "Produkce"


@app.post("/api/usage-statistics/applications-used-by-tenants")
def get_applications_used_by_tenants(
    req: UsedAppsRequest,
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    token, tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(req.env)

    try:
        data = api_client.fetch_applications_used_by_tenants(
            api_url=api_url,
            token=token,
            tenant_id=tenant_id,
            tenant_ids=req.tenant_ids,
            include_smart_check_status=req.include_smart_check_status,
        )
        items = data.get("items", []) if isinstance(data, dict) else (data if isinstance(data, list) else [])
        return {"items": items}
    except Exception as e:
        logger.error(f"Error fetching apps used by tenants: {e}")
        raise_api_error(e)


@app.get("/api/smartcheck/report")
def get_smartcheck_report(
    result_id: str,
    tenant_id: Optional[str] = None,
    owner_org_code: Optional[str] = None,
    group_code: Optional[str] = None,
    env: str = "Produkce",
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    master_token, master_tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    target_tenant_id = tenant_id.strip() if tenant_id and tenant_id.strip() else master_tenant_id
    effective_token = master_token
    imp_log = ""

    if target_tenant_id != master_tenant_id:
        try:
            claims = api_client.parse_jwt_token(master_token) or {}
            client_id = claims.get("client_id")
            child_token, log = api_client.fetch_impersonation_token(
                api_url=api_url,
                master_token=master_token,
                target_tenant_id=target_tenant_id,
                target_org_code=owner_org_code,
                client_id=client_id,
            )
            if child_token:
                effective_token = child_token
        except Exception as imp_err:
            logger.warning(f"Impersonation for smartcheck report failed ({imp_err}), trying with master token")
            imp_log = f"Impersonace za tenanta {target_tenant_id} selhala: {imp_err}"

    try:
        content, content_type = api_client.fetch_smartcheck_report(
            api_url=api_url,
            token=effective_token,
            tenant_id=target_tenant_id,
            result_id=result_id,
            group_code=group_code,
        )
        return Response(content=content, media_type=content_type)
    except Exception as e:
        logger.error(f"Error fetching smart check report: {e}")
        raise_api_error(e)


@app.get("/api/smartcheck/details")
def get_smartcheck_details(
    result_id: str,
    tenant_id: Optional[str] = None,
    owner_org_code: Optional[str] = None,
    group_code: Optional[str] = None,
    env: str = "Produkce",
    authorization: Optional[str] = Header(None),
    x_tenant: Optional[str] = Header(None),
):
    master_token, master_tenant_id = extract_token_and_tenant(authorization, x_tenant)
    _, api_url = get_environment_urls(env)

    target_tenant_id = tenant_id.strip() if tenant_id and tenant_id.strip() else master_tenant_id
    effective_token = master_token
    imp_log = ""

    if target_tenant_id != master_tenant_id:
        try:
            claims = api_client.parse_jwt_token(master_token) or {}
            client_id = claims.get("client_id")
            child_token, log = api_client.fetch_impersonation_token(
                api_url=api_url,
                master_token=master_token,
                target_tenant_id=target_tenant_id,
                target_org_code=owner_org_code,
                client_id=client_id,
            )
            if child_token:
                effective_token = child_token
        except Exception as imp_err:
            logger.warning(f"Impersonation for smartcheck details failed ({imp_err}), trying with master token")
            imp_log = f"Impersonace za tenanta {target_tenant_id} selhala: {imp_err}"

    # Pomocná funkce pro rozparsování adhocReportu na sekce
    def _parse_report_sections(rep_text: str):
        import html as py_html
        import re
        raw_clean = py_html.unescape(rep_text)
        raw_clean = re.sub(r'<(script|style).*?>.*?</\1>', '', raw_clean, flags=re.DOTALL | re.IGNORECASE)
        raw_clean = re.sub(r'<br\s*/?>', '\n', raw_clean, flags=re.IGNORECASE)
        raw_clean = re.sub(r'</(p|div|tr|li)>', '\n', raw_clean, flags=re.IGNORECASE)
        raw_clean = re.sub(r'<[^>]+>', '', raw_clean)

        parsed_sections = {}
        current_key = None
        for line in raw_clean.splitlines():
            line_str = line.strip()
            if not line_str:
                continue
            if '|' in line_str and any(st in line_str for st in ['Healthy', 'Degraded', 'Unhealthy']):
                parts = line_str.split('|', 1)
                current_key = parts[1].strip()
                if current_key not in parsed_sections:
                    parsed_sections[current_key] = []
            elif line_str.startswith('-') and current_key:
                parsed_sections[current_key].append(line_str.lstrip('- ').strip())
        return parsed_sections

    # 1. Zkusíme načíst podrobný strukturovaný JSON detail
    details = None
    try:
        details = api_client.fetch_smartcheck_result_details(
            api_url=api_url,
            token=effective_token,
            tenant_id=target_tenant_id,
            result_id=result_id,
        )
    except Exception as e_det:
        if is_unauthorized_error(e_det):
            raise_api_error(e_det)
        logger.info(f"fetch_smartcheck_result_details returned error ({e_det}), synthesizing from adhocReport...")

    # 2. Vždy se pokusíme načíst i adhocReport – obsahuje přesné textové nálezy (ERROR, WARNING),
    # kterými obohatíme childResults (nebo z nich vygenerujeme strukturu, pokud JSON chyběl)
    report_text = ""
    try:
        content, _ = api_client.fetch_smartcheck_report(
            api_url=api_url,
            token=effective_token,
            tenant_id=target_tenant_id,
            result_id=result_id,
            group_code=group_code,
        )
        report_text = content.decode("utf-8", errors="replace") if isinstance(content, bytes) else str(content)
    except Exception as e_rep:
        if is_unauthorized_error(e_rep):
            raise_api_error(e_rep)
        logger.info(f"fetch_smartcheck_report returned: {e_rep}")

    if details and isinstance(details, dict):
        # Pokud je zadán group_code konkrétní aplikace, vyfiltrujeme childResults jen na tuto aplikaci
        if group_code and group_code.strip():
            gc_clean = group_code.strip().lower()
            gc_uuid_part = gc_clean.split("|", 1)[1].strip() if "|" in gc_clean else ""
            raw_children = details.get("childResults") or []
            filtered_children = []
            for sub in raw_children:
                sub_code = str(sub.get("code") or "").strip().lower()
                if (
                    sub_code == gc_clean
                    or (gc_uuid_part and len(gc_uuid_part) >= 8 and gc_uuid_part in sub_code)
                    or (len(gc_clean) >= 8 and (gc_clean in sub_code or sub_code in gc_clean))
                ):
                    filtered_children.append(sub)
            if filtered_children:
                details = dict(details)
                details["childResults"] = filtered_children
                statuses = [str(c.get("status") or "") for c in filtered_children]
                if any(s == "Unhealthy" for s in statuses):
                    details["status"] = "Unhealthy"
                elif any(s == "Degraded" for s in statuses):
                    details["status"] = "Degraded"
                elif statuses:
                    details["status"] = statuses[0]

        # Obohatíme existující childResults o textové nálezy z reportu
        if report_text:
            try:
                import re
                parsed_sections = _parse_report_sections(report_text)
                child_results = details.get("childResults") or []
                for sub in child_results:
                    sub_code = str(sub.get("code") or "")
                    sub_name = ""
                    names = sub.get("name")
                    if isinstance(names, dict) and "values" in names and names["values"]:
                        sub_name = str(names["values"][0].get("value") or "")
                    
                    sub_uuids = set(re.findall(r'[0-9a-fA-F]{8}', f"{sub_code} {sub_name}"))
                    matched_issues = []

                    for sec_name, issues in parsed_sections.items():
                        sec_uuids = set(re.findall(r'[0-9a-fA-F]{8}', f"{sec_name} {' '.join(issues)}"))
                        if sub_uuids and sec_uuids and (sub_uuids & sec_uuids):
                            matched_issues.extend(issues)
                            continue
                        if sub_name and (sub_name.lower() in sec_name.lower() or sec_name.lower() in sub_name.lower()):
                            matched_issues.extend(issues)
                            continue
                        if sub_code and len(sub_code) > 5 and (sub_code.lower() in sec_name.lower() or sec_name.lower() in sub_code.lower()):
                            matched_issues.extend(issues)
                            continue

                    if matched_issues:
                        sub["issues"] = matched_issues
                        if not sub.get("description"):
                            sub["description"] = "\n".join(matched_issues)
            except Exception as e_enrich:
                logger.warning(f"Error enriching childResults: {e_enrich}")
    elif report_text:
        # Záložní větev: syntetizujeme details z reportu
        try:
            parsed_sections = _parse_report_sections(report_text)
            child_results = []
            for sec_name, issues in parsed_sections.items():
                is_unhealthy = any("unhealthy" in iss.lower() or "error" in iss.lower() for iss in issues)
                is_degraded = any("degraded" in iss.lower() or "warning" in iss.lower() for iss in issues)
                st_val = "Unhealthy" if is_unhealthy else ("Degraded" if is_degraded else "Healthy")
                child_results.append({
                    "id": f"parsed-{len(child_results)}",
                    "code": sec_name,
                    "status": st_val,
                    "description": "\n".join(issues) if issues else "Bez zjištěných chyb",
                    "issues": issues,
                })

            has_unhealthy = any(r["status"] == "Unhealthy" for r in child_results)
            has_degraded = any(r["status"] == "Degraded" for r in child_results)
            root_status = "Unhealthy" if has_unhealthy else ("Degraded" if has_degraded else "Healthy")

            details = {
                "id": result_id,
                "status": root_status,
                "type": "AdhocReportParsed",
                "childResults": child_results,
            }
        except Exception as e_syn:
            logger.error(f"Synthesizing details failed: {e_syn}")
            raise HTTPException(status_code=500, detail="Načtení SmartCheck selhalo")
    else:
        raise HTTPException(status_code=500, detail="Načtení detailu ani protokolu SmartCheck se nezdařilo")

    return {"data": details, "impersonation_log": imp_log, "tenant_id": target_tenant_id}


# --- STATIC FILES SERVING (React SPA) ---
FRONTEND_DIST = os.path.join(os.path.dirname(__file__), "frontend", "dist")

if os.path.exists(FRONTEND_DIST):
    # Mount assets directly
    assets_dir = os.path.join(FRONTEND_DIST, "assets")
    if os.path.exists(assets_dir):
        app.mount("/assets", StaticFiles(directory=assets_dir), name="assets")

    # Catch-all route to serve index.html for SPA client-side routing (no-cache so deployments take effect immediately)
    @app.get("/{full_path:path}")
    def serve_spa(full_path: str):
        file_path = os.path.join(FRONTEND_DIST, full_path)
        if full_path and os.path.exists(file_path) and os.path.isfile(file_path):
            return FileResponse(file_path)
        return FileResponse(
            os.path.join(FRONTEND_DIST, "index.html"),
            headers={
                "Cache-Control": "no-cache, no-store, must-revalidate",
                "Pragma": "no-cache",
                "Expires": "0",
            },
        )
else:
    @app.get("/")
    def index_placeholder():
        return {
            "message": "AVA Monitor API běží. Frontend zatím nebyl sestaven (spusťte npm run build v adresáři frontend).",
            "docs": "/docs",
            "health": "/health"
        }

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("server:app", host="0.0.0.0", port=8501, reload=True)
