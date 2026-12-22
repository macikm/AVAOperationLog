import os
import json
import time
import base64
import logging
import smtplib
import threading
import asyncio
from datetime import datetime, timezone
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from concurrent.futures import ThreadPoolExecutor, as_completed
from typing import Any, Dict, List, Optional, Tuple

import api_client

logger = logging.getLogger("ava-grpc-monitor")

ENVIRONMENTS = {
    "Alpha": "alpha.avaplace.com",
    "Beta": "beta.avaplace.com",
    "Demo": "demo.avaplace.com",
    "Dev": "dev.avaplace.com",
    "Produkce": "avaplace.com",
}

DEFAULT_STATE_FILE = os.path.join(os.path.dirname(__file__), "data", "grpc_monitor_state.json")
DEFAULT_CRITICAL_CODES = [
    "ASOLEU-BankApp-AP-",
    "ASOLEU-ViDA-AP-",
    "ASOLEU-ViDA-Pooling-AP-",
    "ASOLEU-ViDA-Outbox-AP-",
]

_run_lock = threading.Lock()
_token_cache_lock = threading.Lock()
_cached_token: Optional[str] = None
_cached_token_exp: float = 0.0


def _env_bool(name: str, default: bool) -> bool:
    val = os.getenv(name)
    if val is None or val.strip() == "":
        return default
    return val.strip().lower() in ("1", "true", "yes", "on", "ano")


def _env_int(name: str, default: int, min_val: int = 1) -> int:
    val = os.getenv(name)
    if val is None or val.strip() == "":
        return default
    try:
        parsed = int(val.strip())
        return max(min_val, parsed)
    except ValueError:
        return default


def get_monitor_config() -> Dict[str, Any]:
    """Načte aktuální konfiguraci monitoringu z proměnných prostředí a aplikuje UI přepsání ze stavového souboru."""
    recipients_raw = os.getenv(
        "GRPC_MONITOR_RECIPIENTS",
        "martin.macko@assecosol.com,martin.macko@seznam.cz",
    )
    recipients = [r.strip() for r in recipients_raw.split(",") if r.strip()]

    critical_raw = os.getenv("GRPC_MONITOR_CRITICAL_CODES", "")
    critical_codes = (
        [c.strip() for c in critical_raw.split(",") if c.strip()]
        if critical_raw.strip()
        else list(DEFAULT_CRITICAL_CODES)
    )

    smtp_user = os.getenv("SMTP_USER", "").strip()
    smtp_from = os.getenv("SMTP_FROM", "").strip() or smtp_user
    smtp_port = _env_int("SMTP_PORT", 465, min_val=1)
    smtp_use_ssl = _env_bool("SMTP_USE_SSL", smtp_port == 465)
    state_file = os.getenv("GRPC_MONITOR_STATE_FILE", DEFAULT_STATE_FILE).strip() or DEFAULT_STATE_FILE

    cfg = {
        "enabled": _env_bool("GRPC_MONITOR_ENABLED", False),
        "interval_minutes": _env_int("GRPC_MONITOR_INTERVAL_MINUTES", 30, min_val=1),
        "threshold": _env_int("GRPC_MONITOR_THRESHOLD", 5, min_val=0),
        "env": os.getenv("GRPC_MONITOR_ENV", "Produkce").strip() or "Produkce",
        "tenant_id": os.getenv("GRPC_MONITOR_TENANT_ID", "ASOLEU").strip() or "ASOLEU",
        "username": os.getenv("GRPC_MONITOR_USERNAME", "").strip(),
        "password": os.getenv("GRPC_MONITOR_PASSWORD", ""),
        "max_workers": _env_int("GRPC_MONITOR_MAX_WORKERS", 15, min_val=1),
        "state_file": state_file,
        "recipients": recipients,
        "critical_codes": critical_codes,
        "smtp_host": os.getenv("SMTP_HOST", "smtp.seznam.cz").strip() or "smtp.seznam.cz",
        "smtp_port": smtp_port,
        "smtp_use_ssl": smtp_use_ssl,
        "smtp_user": smtp_user,
        "smtp_password": os.getenv("SMTP_PASSWORD", ""),
        "smtp_from": smtp_from,
    }

    state = _load_state(state_file)
    overrides = state.get("config_overrides") or {}
    if isinstance(overrides, dict):
        if isinstance(overrides.get("recipients"), list):
            clean_rec = [str(r).strip() for r in overrides["recipients"] if str(r).strip()]
            cfg["recipients"] = clean_rec
        if "threshold" in overrides and overrides["threshold"] is not None:
            try:
                cfg["threshold"] = max(0, int(overrides["threshold"]))
            except (TypeError, ValueError):
                pass
        if "interval_minutes" in overrides and overrides["interval_minutes"] is not None:
            try:
                cfg["interval_minutes"] = max(1, int(overrides["interval_minutes"]))
            except (TypeError, ValueError):
                pass
        if "enabled" in overrides and isinstance(overrides["enabled"], bool):
            cfg["enabled"] = overrides["enabled"]

    return cfg


def _decode_jwt_exp(token: str) -> float:
    """Extrahuje exp timestamp z JWT tokenu (bez ověření podpisu)."""
    try:
        parts = token.split(".")
        if len(parts) < 2:
            return 0.0
        payload_b64 = parts[1]
        padding = "=" * (-len(payload_b64) % 4)
        payload = json.loads(base64.urlsafe_b64decode(payload_b64 + padding).decode("utf-8"))
        return float(payload.get("exp") or 0.0)
    except Exception:
        return 0.0


def _get_service_token(cfg: Dict[str, Any], force_refresh: bool = False) -> str:
    """Získá nebo obnoví Bearer token servisního účtu."""
    global _cached_token, _cached_token_exp

    if not cfg["username"] or not cfg["password"]:
        raise RuntimeError(
            "Chybí GRPC_MONITOR_USERNAME nebo GRPC_MONITOR_PASSWORD v konfiguraci (.env)."
        )

    with _token_cache_lock:
        now = time.time()
        if not force_refresh and _cached_token and (_cached_token_exp == 0.0 or _cached_token_exp - now > 120):
            return _cached_token

        domain = ENVIRONMENTS.get(cfg["env"], ENVIRONMENTS["Produkce"])
        idp_url = f"https://{domain}/api/asol/idp"
        res = api_client.fetch_token(
            idp_base_url=idp_url,
            tenant_id=cfg["tenant_id"],
            username=cfg["username"],
            password=cfg["password"],
        )
        token = res.get("access_token") if isinstance(res, dict) else (res if isinstance(res, str) else None)
        if not token:
            raise RuntimeError("IDP nevrátilo access_token pro servisní účet.")

        exp = _decode_jwt_exp(token)
        if exp <= 0.0:
            expires_in = float(res.get("expires_in") or 900) if isinstance(res, dict) else 900.0
            exp = time.time() + expires_in
        _cached_token = token
        _cached_token_exp = exp
        return token


def _get_admin_users() -> List[str]:
    raw = os.getenv("GRPC_MONITOR_ADMIN_USERS", "martin.macko@assecosol.com")
    return [u.strip().lower() for u in raw.split(",") if u.strip()]


def _load_state(state_file: str) -> Dict[str, Any]:
    if not os.path.exists(state_file):
        return {"active_incidents": {}, "last_run": None, "config_overrides": {}, "admin_subs": []}
    try:
        with open(state_file, "r", encoding="utf-8") as f:
            data = json.load(f)
        if not isinstance(data, dict):
            return {"active_incidents": {}, "last_run": None, "config_overrides": {}, "admin_subs": []}
        data.setdefault("active_incidents", {})
        data.setdefault("last_run", None)
        data.setdefault("config_overrides", {})
        data.setdefault("admin_subs", [])
        return data
    except Exception as e:
        logger.warning(f"Nepodařilo se načíst stavový soubor {state_file}: {e}")
        return {"active_incidents": {}, "last_run": None, "config_overrides": {}, "admin_subs": []}


def _save_state(state_file: str, state: Dict[str, Any]) -> None:
    parent = os.path.dirname(os.path.abspath(state_file))
    if parent:
        os.makedirs(parent, exist_ok=True)
    tmp_path = f"{state_file}.tmp"
    with open(tmp_path, "w", encoding="utf-8") as f:
        json.dump(state, f, ensure_ascii=False, indent=2)
    os.replace(tmp_path, state_file)


def _to_int(val: Any) -> Optional[int]:
    if isinstance(val, bool):
        return None
    if isinstance(val, (int, float)):
        return int(val)
    if isinstance(val, str) and val.strip() != "":
        try:
            return int(float(val.strip()))
        except ValueError:
            return None
    return None


def _extract_metrics(stat: Dict[str, Any]) -> Dict[str, Any]:
    total = _to_int(stat.get("totalMessages") if "totalMessages" in stat else stat.get("TotalMessages"))
    ready = _to_int(stat.get("readyMessages") if "readyMessages" in stat else stat.get("ReadyMessages"))
    unacked = _to_int(
        stat.get("unacknowledgedMessages")
        if "unacknowledgedMessages" in stat
        else stat.get("UnacknowledgedMessages")
    )
    unprocessable = _to_int(
        stat.get("unprocessableMessages")
        if "unprocessableMessages" in stat
        else stat.get("UnprocessableMessages")
    )
    if total is None:
        total = ready if ready is not None else 0
    return {
        "total": total,
        "ready": ready if ready is not None else 0,
        "unacked": unacked if unacked is not None else 0,
        "unprocessable": unprocessable if unprocessable is not None else 0,
        "connected": bool(stat.get("connected", False)),
        "health": str(stat.get("status") or stat.get("healthStatus") or "Unknown"),
    }


def _format_duration(iso_start: str, now_dt: datetime) -> str:
    try:
        start_dt = datetime.fromisoformat(iso_start)
        if start_dt.tzinfo is None:
            start_dt = start_dt.replace(tzinfo=timezone.utc)
        delta_sec = max(0, int((now_dt - start_dt).total_seconds()))
        hours, rem = divmod(delta_sec, 3600)
        minutes = rem // 60
        if hours >= 24:
            days, hrs = divmod(hours, 24)
            return f"{days}d {hrs}h {minutes}m"
        if hours > 0:
            return f"{hours}h {minutes}m"
        return f"{minutes}m"
    except Exception:
        return "-"


def _is_critical_consumer(code: str, critical_codes: List[str]) -> bool:
    """Zjistí, zda kód konzumenta patří mezi kritické / prioritně sledované aplikace."""
    if not code or not critical_codes:
        return False
    low = code.strip().lower()
    for crit in critical_codes:
        c = crit.strip().lower()
        if c and (low == c or low.startswith(c)):
            return True
    return False


def _build_email_bodies(
    cfg: Dict[str, Any],
    run_time_str: str,
    total_consumers: int,
    new_alerts: List[Dict[str, Any]],
    persisting_alerts: List[Dict[str, Any]],
    resolved_alerts: List[Dict[str, Any]],
    errors_count: int,
) -> Tuple[str, str, str]:
    """Vytvoří předmět, plain-text a HTML tělo souhrnného e-mailu."""
    parts = []
    if new_alerts:
        parts.append(f"{len(new_alerts)} nových")
    if persisting_alerts:
        parts.append(f"{len(persisting_alerts)} trvá")
    if resolved_alerts:
        parts.append(f"{len(resolved_alerts)} vyřešeno")
    summary_tag = ", ".join(parts) if parts else "přehled"

    critical_active_count = sum(
        1 for it in (new_alerts + persisting_alerts) if it.get("is_critical")
    )
    crit_prefix = f"⚠️ KRITICKÉ ({critical_active_count}) | " if critical_active_count > 0 else ""

    subject = f"{crit_prefix}[AVA Monitor - {cfg['env']}] gRPC fronty ({summary_tag})"

    # Plain-text
    lines = [
        f"AVA Monitor - Souhrn kontroly front gRPC konzumentů ({cfg['env']})",
        f"Čas kontroly: {run_time_str}",
        f"Zkontrolováno konzumentů: {total_consumers} | Práh: totalMessages > {cfg['threshold']} | Chyby dotazů: {errors_count}",
        "",
    ]
    if new_alerts:
        lines.append(f"=== NOVĚ NAD PRAHEM ({len(new_alerts)}) ===")
        for item in new_alerts:
            tag = "[KRITICKÝ] " if item.get("is_critical") else ""
            lines.append(
                f"- {tag}{item['code']} | total: {item['total']} (ready: {item['ready']}, unacked: {item['unacked']}, unproc: {item['unprocessable']}) | stav: {'Připojen' if item['connected'] else 'Odpojen'}"
            )
        lines.append("")

    if persisting_alerts:
        lines.append(f"=== STÁLE NAD PRAHEM / PŘIPOMENUTÍ ({len(persisting_alerts)}) ===")
        for item in persisting_alerts:
            tag = "[KRITICKÝ] " if item.get("is_critical") else ""
            diff = item["delta"]
            diff_str = f"+{diff}" if diff > 0 else (str(diff) if diff < 0 else "stejně (0)")
            lines.append(
                f"- {tag}{item['code']} | total: {item['total']} (změna: {diff_str}, trvá: {item['duration']}, kolečko #{item['checks_count']}) | stav: {'Připojen' if item['connected'] else 'Odpojen'}"
            )
        lines.append("")

    if resolved_alerts:
        lines.append(f"=== VYŘEŠENO - FRONTA PRÁZDNÁ ({len(resolved_alerts)}) ===")
        for item in resolved_alerts:
            tag = "[KRITICKÝ] " if item.get("is_critical") else ""
            lines.append(f"- {tag}{item['code']} | původně: {item['prev_total']} -> nyní: 0 (trvalo: {item['duration']})")
        lines.append("")

    text_body = "\n".join(lines)

    # HTML
    def render_rows(items: List[Dict[str, Any]], mode: str) -> str:
        rows_html = []
        for it in items:
            is_crit = bool(it.get("is_critical"))
            row_style = "background:#fef2f2;" if is_crit else ""
            code_cell_style = (
                "padding:8px;border-bottom:1px solid #e2e8f0;font-family:monospace;font-size:12px;"
                + ("border-left:4px solid #dc2626;font-weight:700;color:#991b1b;" if is_crit else "")
            )
            crit_badge = (
                "<span style='display:inline-block;margin-right:6px;padding:1px 6px;border-radius:4px;"
                "background:#dc2626;color:#ffffff;font-family:Segoe UI,Arial,sans-serif;font-size:10px;"
                "font-weight:700;letter-spacing:0.3px;vertical-align:middle;'>KRITICKÝ</span>"
                if is_crit
                else ""
            )
            conn_badge = (
                '<span style="color:#059669;font-weight:600;">Připojen</span>'
                if it.get("connected")
                else '<span style="color:#dc2626;font-weight:600;">Odpojen</span>'
            )
            if mode == "new":
                extra = f"ready: {it['ready']} / unacked: {it['unacked']} / unproc: {it['unprocessable']}"
                rows_html.append(
                    f"<tr style='{row_style}'>"
                    f"<td style='{code_cell_style}'>{crit_badge}{it['code']}</td>"
                    f"<td style='padding:8px;border-bottom:1px solid #e2e8f0;font-weight:700;color:#b91c1c;text-align:right;'>{it['total']}</td>"
                    f"<td style='padding:8px;border-bottom:1px solid #e2e8f0;font-size:12px;color:#475569;'>{extra}</td>"
                    f"<td style='padding:8px;border-bottom:1px solid #e2e8f0;font-size:12px;'>{conn_badge}</td>"
                    f"</tr>"
                )
            elif mode == "persisting":
                diff = it["delta"]
                if diff > 0:
                    diff_html = f"<span style='color:#dc2626;font-weight:600;'>+{diff}</span>"
                elif diff < 0:
                    diff_html = f"<span style='color:#059669;font-weight:600;'>{diff}</span>"
                else:
                    diff_html = "<span style='color:#64748b;'>stejně (0)</span>"
                rows_html.append(
                    f"<tr style='{row_style}'>"
                    f"<td style='{code_cell_style}'>{crit_badge}{it['code']}</td>"
                    f"<td style='padding:8px;border-bottom:1px solid #e2e8f0;font-weight:700;color:#d97706;text-align:right;'>{it['total']}</td>"
                    f"<td style='padding:8px;border-bottom:1px solid #e2e8f0;font-size:12px;text-align:right;'>{diff_html}</td>"
                    f"<td style='padding:8px;border-bottom:1px solid #e2e8f0;font-size:12px;'>{it['duration']} (#{it['checks_count']})</td>"
                    f"<td style='padding:8px;border-bottom:1px solid #e2e8f0;font-size:12px;'>{conn_badge}</td>"
                    f"</tr>"
                )
            else:
                rows_html.append(
                    f"<tr style='{row_style}'>"
                    f"<td style='{code_cell_style}'>{crit_badge}{it['code']}</td>"
                    f"<td style='padding:8px;border-bottom:1px solid #e2e8f0;font-size:12px;text-align:right;'>{it['prev_total']} &rarr; <strong>0</strong></td>"
                    f"<td style='padding:8px;border-bottom:1px solid #e2e8f0;font-size:12px;'>{it['duration']}</td>"
                    f"</tr>"
                )
        return "\n".join(rows_html)

    sections = []
    if new_alerts:
        sections.append(
            f"""
            <h3 style="color:#b91c1c;margin:20px 0 8px 0;">Nově nad prahem ({len(new_alerts)})</h3>
            <table style="width:100%;border-collapse:collapse;background:#fff;border:1px solid #e2e8f0;">
              <thead>
                <tr style="background:#fef2f2;text-align:left;font-size:12px;color:#7f1d1d;">
                  <th style="padding:8px;border-bottom:1px solid #fecaca;">Kód konzumenta</th>
                  <th style="padding:8px;border-bottom:1px solid #fecaca;text-align:right;">Total</th>
                  <th style="padding:8px;border-bottom:1px solid #fecaca;">Detail fronty</th>
                  <th style="padding:8px;border-bottom:1px solid #fecaca;">Konektivita</th>
                </tr>
              </thead>
              <tbody>{render_rows(new_alerts, "new")}</tbody>
            </table>
            """
        )

    if persisting_alerts:
        sections.append(
            f"""
            <h3 style="color:#b45309;margin:20px 0 8px 0;">Stále ve frontě — připomenutí ({len(persisting_alerts)})</h3>
            <table style="width:100%;border-collapse:collapse;background:#fff;border:1px solid #e2e8f0;">
              <thead>
                <tr style="background:#fffbeb;text-align:left;font-size:12px;color:#78350f;">
                  <th style="padding:8px;border-bottom:1px solid #fde68a;">Kód konzumenta</th>
                  <th style="padding:8px;border-bottom:1px solid #fde68a;text-align:right;">Total</th>
                  <th style="padding:8px;border-bottom:1px solid #fde68a;text-align:right;">Změna</th>
                  <th style="padding:8px;border-bottom:1px solid #fde68a;">Doba trvání</th>
                  <th style="padding:8px;border-bottom:1px solid #fde68a;">Konektivita</th>
                </tr>
              </thead>
              <tbody>{render_rows(persisting_alerts, "persisting")}</tbody>
            </table>
            """
        )

    if resolved_alerts:
        sections.append(
            f"""
            <h3 style="color:#047857;margin:20px 0 8px 0;">Vyřešeno — fronta prázdná ({len(resolved_alerts)})</h3>
            <table style="width:100%;border-collapse:collapse;background:#fff;border:1px solid #e2e8f0;">
              <thead>
                <tr style="background:#ecfdf5;text-align:left;font-size:12px;color:#064e3b;">
                  <th style="padding:8px;border-bottom:1px solid #a7f3d0;">Kód konzumenta</th>
                  <th style="padding:8px;border-bottom:1px solid #a7f3d0;text-align:right;">Původně &rarr; Nyní</th>
                  <th style="padding:8px;border-bottom:1px solid #a7f3d0;">Celková doba</th>
                </tr>
              </thead>
              <tbody>{render_rows(resolved_alerts, "resolved")}</tbody>
            </table>
            """
        )

    html_body = f"""
    <html>
      <body style="font-family:Segoe UI,Arial,sans-serif;color:#0f172a;background:#f8fafc;padding:16px;">
        <div style="max-width:860px;margin:0 auto;background:#ffffff;border:1px solid #e2e8f0;border-radius:8px;padding:20px;">
          <h2 style="margin:0 0 6px 0;color:#0f172a;">AVA Monitor — Stav front gRPC konzumentů</h2>
          <p style="margin:0 0 14px 0;font-size:13px;color:#475569;">
            Prostředí: <strong>{cfg['env']}</strong> | Čas kontroly: <strong>{run_time_str}</strong> |
            Zkontrolováno: <strong>{total_consumers}</strong> | Práh: <strong>totalMessages &gt; {cfg['threshold']}</strong>
            {f" | Chyby dotazů: <strong>{errors_count}</strong>" if errors_count else ""}
          </p>
          {''.join(sections)}
          <p style="margin-top:20px;font-size:11px;color:#94a3b8;">
            Automatická zpráva z AVA Monitor background workeru.
          </p>
        </div>
      </body>
    </html>
    """

    return subject, text_body, html_body


def send_summary_email(cfg: Dict[str, Any], subject: str, text_body: str, html_body: str) -> None:
    """Odešle souhrnný e-mail přes nakonfigurovaný SMTP server (výchozí Seznam.cz)."""
    if not cfg["recipients"]:
        raise RuntimeError("Nejsou nastaveni žádní příjemci (GRPC_MONITOR_RECIPIENTS).")
    if not cfg["smtp_user"] or not cfg["smtp_password"]:
        raise RuntimeError("Chybí SMTP_USER nebo SMTP_PASSWORD v konfiguraci (.env).")

    msg = MIMEMultipart("alternative")
    msg["Subject"] = subject
    msg["From"] = cfg["smtp_from"] or cfg["smtp_user"]
    msg["To"] = ", ".join(cfg["recipients"])
    msg.attach(MIMEText(text_body, "plain", "utf-8"))
    msg.attach(MIMEText(html_body, "html", "utf-8"))

    if cfg["smtp_use_ssl"]:
        with smtplib.SMTP_SSL(cfg["smtp_host"], cfg["smtp_port"], timeout=30) as server:
            server.login(cfg["smtp_user"], cfg["smtp_password"])
            server.sendmail(msg["From"], cfg["recipients"], msg.as_string())
    else:
        with smtplib.SMTP(cfg["smtp_host"], cfg["smtp_port"], timeout=30) as server:
            server.ehlo()
            server.starttls()
            server.ehlo()
            server.login(cfg["smtp_user"], cfg["smtp_password"])
            server.sendmail(msg["From"], cfg["recipients"], msg.as_string())


def run_check(
    override_token: Optional[str] = None,
    override_tenant_id: Optional[str] = None,
    override_env: Optional[str] = None,
    send_email: bool = True,
) -> Dict[str, Any]:
    """Provede kontrolu všech gRPC konzumentů, aktualizuje stav a případně odešle souhrnný e-mail."""
    if not _run_lock.acquire(blocking=False):
        raise RuntimeError("Kontrola gRPC konzumentů právě probíhá. Vyčkejte prosím na dokončení.")

    try:
        cfg = get_monitor_config()
        if override_env:
            cfg["env"] = override_env
        if override_tenant_id and not (cfg["username"] and cfg["password"]):
            cfg["tenant_id"] = override_tenant_id

        domain = ENVIRONMENTS.get(cfg["env"], ENVIRONMENTS["Produkce"])
        api_url = f"https://{domain}/api/asol/ds/api/v1/OperatingLogs"

        using_service_account = bool(cfg["username"] and cfg["password"])
        if using_service_account:
            token = _get_service_token(cfg)
        elif override_token:
            token = override_token
        else:
            raise RuntimeError(
                "Nejsou nastaveny servisní údaje GRPC_MONITOR_USERNAME/PASSWORD ani předán uživatelský token."
            )

        tenant_id = cfg["tenant_id"]

        # 1. Načteme seznam všech gRPC konzumentů
        try:
            consumers = api_client.fetch_msggw_grpc_consumers(api_url, token, tenant_id)
        except Exception as err:
            if using_service_account and ("401" in str(err) or "Unauthorized" in str(err)):
                token = _get_service_token(cfg, force_refresh=True)
                consumers = api_client.fetch_msggw_grpc_consumers(api_url, token, tenant_id)
            else:
                raise

        if not isinstance(consumers, list):
            consumers = []

        # 2. Paralelní dotaz na individuální status každého konzumenta (vrací totalMessages)
        results_by_key: Dict[str, Dict[str, Any]] = {}
        errors_count = 0

        def check_one(c: Dict[str, Any]) -> Tuple[str, Optional[Dict[str, Any]], Optional[str]]:
            c_code = c.get("code") or c.get("consumerCode") or ""
            c_id = c.get("id") or c.get("consumerId") or ""
            key = str(c_code or c_id)
            if not key:
                return "", None, "Chybí identifikátor"
            try:
                stat, _ = api_client.fetch_msggw_grpc_consumer_status_smart(
                    api_url=api_url,
                    token=token,
                    tenant_id=tenant_id,
                    code=c_code or None,
                    consumer_id=c_id or None,
                )
                metrics = _extract_metrics(stat if isinstance(stat, dict) else {})
                return key, {
                    "key": key,
                    "code": str(c_code or c_id),
                    "consumer_id": str(c_id),
                    **metrics,
                }, None
            except Exception as err:
                return key, None, str(err)

        with ThreadPoolExecutor(max_workers=cfg["max_workers"]) as executor:
            futures = [executor.submit(check_one, c) for c in consumers]
            for fut in as_completed(futures):
                key, item, err_msg = fut.result()
                if item:
                    results_by_key[key] = item
                elif key:
                    errors_count += 1
                    logger.warning(f"Chyba kontroly gRPC konzumenta {key}: {err_msg}")

        # 3. Porovnání se stavovou pamětí
        now_dt = datetime.now().astimezone()
        now_iso = now_dt.isoformat(timespec="seconds")
        run_time_str = now_dt.strftime("%d. %m. %Y %H:%M:%S")

        state = _load_state(cfg["state_file"])
        prev_incidents: Dict[str, Dict[str, Any]] = state.get("active_incidents", {})
        next_incidents: Dict[str, Dict[str, Any]] = {}

        new_alerts: List[Dict[str, Any]] = []
        persisting_alerts: List[Dict[str, Any]] = []
        resolved_alerts: List[Dict[str, Any]] = []

        threshold = cfg["threshold"]
        critical_codes = cfg.get("critical_codes") or []

        for key, item in results_by_key.items():
            total = item["total"]
            was_active = key in prev_incidents
            is_critical = _is_critical_consumer(item["code"], critical_codes)

            if total > threshold or (was_active and total > 0):
                if was_active:
                    prev = prev_incidents[key]
                    first_seen = prev.get("first_seen") or now_iso
                    prev_total = int(prev.get("last_total", total))
                    checks_count = int(prev.get("checks_count", 1)) + 1
                    delta = total - prev_total
                    duration = _format_duration(first_seen, now_dt)

                    persisting_alerts.append({
                        **item,
                        "is_critical": is_critical,
                        "first_seen": first_seen,
                        "prev_total": prev_total,
                        "delta": delta,
                        "checks_count": checks_count,
                        "duration": duration,
                    })
                    next_incidents[key] = {
                        "code": item["code"],
                        "consumer_id": item["consumer_id"],
                        "first_seen": first_seen,
                        "last_seen": now_iso,
                        "last_total": total,
                        "checks_count": checks_count,
                    }
                else:
                    new_alerts.append({
                        **item,
                        "is_critical": is_critical,
                        "first_seen": now_iso,
                        "checks_count": 1,
                        "duration": "0m",
                    })
                    next_incidents[key] = {
                        "code": item["code"],
                        "consumer_id": item["consumer_id"],
                        "first_seen": now_iso,
                        "last_seen": now_iso,
                        "last_total": total,
                        "checks_count": 1,
                    }
            elif was_active and total <= 0:
                prev = prev_incidents[key]
                first_seen = prev.get("first_seen") or now_iso
                resolved_alerts.append({
                    **item,
                    "is_critical": is_critical,
                    "prev_total": int(prev.get("last_total", 0)),
                    "duration": _format_duration(first_seen, now_dt),
                })

        # Pokud se některý dříve sledovaný konzument nepodařilo ověřit kvůli síťové chybě, zachováme jeho incident
        for key, prev in prev_incidents.items():
            if key not in results_by_key:
                next_incidents[key] = prev

        # Seřadit: kritičtí konzumenti vždy nahoře, pak podle počtu zpráv sestupně
        new_alerts.sort(key=lambda x: (bool(x.get("is_critical")), x["total"]), reverse=True)
        persisting_alerts.sort(key=lambda x: (bool(x.get("is_critical")), x["total"]), reverse=True)
        resolved_alerts.sort(key=lambda x: (bool(x.get("is_critical")), x["prev_total"]), reverse=True)

        # 4. Odeslání souhrnného e-mailu
        email_sent = False
        email_error: Optional[str] = None
        should_notify = bool(new_alerts or persisting_alerts or resolved_alerts)

        if send_email and should_notify:
            try:
                subject, text_body, html_body = _build_email_bodies(
                    cfg=cfg,
                    run_time_str=run_time_str,
                    total_consumers=len(consumers),
                    new_alerts=new_alerts,
                    persisting_alerts=persisting_alerts,
                    resolved_alerts=resolved_alerts,
                    errors_count=errors_count,
                )
                send_summary_email(cfg, subject, text_body, html_body)
                email_sent = True
                logger.info(
                    f"gRPC monitor odeslal souhrnný e-mail ({len(new_alerts)} nových, "
                    f"{len(persisting_alerts)} trvajících, {len(resolved_alerts)} vyřešených)."
                )
            except Exception as mail_err:
                email_error = str(mail_err)
                logger.error(f"Odeslání e-mailu z gRPC monitoru selhalo: {mail_err}")

        last_run = {
            "timestamp": now_iso,
            "display_time": run_time_str,
            "env": cfg["env"],
            "tenant_id": tenant_id,
            "threshold": threshold,
            "total_consumers": len(consumers),
            "checked_consumers": len(results_by_key),
            "errors_count": errors_count,
            "new_count": len(new_alerts),
            "persisting_count": len(persisting_alerts),
            "resolved_count": len(resolved_alerts),
            "active_incidents_count": len(next_incidents),
            "email_sent": email_sent,
            "email_error": email_error,
            "top_incidents": (new_alerts + persisting_alerts)[:10],
        }

        state["active_incidents"] = next_incidents
        state["last_run"] = last_run
        _save_state(cfg["state_file"], state)

        return last_run
    finally:
        _run_lock.release()


def register_admin_sub_if_allowed(username: str, token: str) -> None:
    """Pokud se přihlásí oprávněný správce monitoru, uloží jeho JWT sub pro autorizaci úprav konfigurace."""
    if not username or not token:
        return
    if username.strip().lower() not in _get_admin_users():
        return
    claims = api_client.parse_jwt_token(token)
    sub = str(claims.get("sub") or "").strip()
    if not sub:
        return
    state_file = os.getenv("GRPC_MONITOR_STATE_FILE", DEFAULT_STATE_FILE).strip() or DEFAULT_STATE_FILE
    state = _load_state(state_file)
    admin_subs = [str(s) for s in (state.get("admin_subs") or []) if s]
    if sub not in admin_subs:
        admin_subs.append(sub)
        state["admin_subs"] = admin_subs
        _save_state(state_file, state)


def is_monitor_admin(token: Optional[str]) -> bool:
    """Ověří, zda Bearer token patří oprávněnému správci monitoru (martin.macko@assecosol.com)."""
    if not token:
        return False
    claims = api_client.parse_jwt_token(token)
    if not claims:
        return False

    allowed = set(_get_admin_users())
    for field in ("email", "unique_name", "preferred_username", "upn", "name", "login_username"):
        val = claims.get(field)
        if isinstance(val, str) and val.strip().lower() in allowed:
            return True

    sub = str(claims.get("sub") or "").strip()
    if sub:
        state_file = os.getenv("GRPC_MONITOR_STATE_FILE", DEFAULT_STATE_FILE).strip() or DEFAULT_STATE_FILE
        state = _load_state(state_file)
        if sub in (state.get("admin_subs") or []):
            return True

    return False


def update_monitor_config(updates: Dict[str, Any], token: Optional[str] = None) -> Dict[str, Any]:
    """Uloží přepsání konfigurace monitoru (příjemci, práh, interval, enabled) do stavového souboru."""
    state_file = os.getenv("GRPC_MONITOR_STATE_FILE", DEFAULT_STATE_FILE).strip() or DEFAULT_STATE_FILE
    state = _load_state(state_file)
    overrides = dict(state.get("config_overrides") or {})

    if "recipients" in updates and updates["recipients"] is not None:
        raw_list = updates["recipients"]
        if not isinstance(raw_list, list):
            raise ValueError("Pole recipients musí být seznam e-mailových adres.")
        cleaned: List[str] = []
        seen = set()
        for item in raw_list:
            addr = str(item).strip()
            if not addr:
                continue
            if "@" not in addr or "." not in addr.split("@")[-1]:
                raise ValueError(f"Neplatná e-mailová adresa: {addr}")
            low = addr.lower()
            if low not in seen:
                seen.add(low)
                cleaned.append(addr)
        if not cleaned:
            raise ValueError("Musí být zadán alespoň jeden platný e-mail příjemce.")
        overrides["recipients"] = cleaned

    if "threshold" in updates and updates["threshold"] is not None:
        val = int(updates["threshold"])
        if val < 0:
            raise ValueError("Práh zpráv musí být >= 0.")
        overrides["threshold"] = val

    if "interval_minutes" in updates and updates["interval_minutes"] is not None:
        val = int(updates["interval_minutes"])
        if val < 1:
            raise ValueError("Interval kontroly musí být alespoň 1 minuta.")
        overrides["interval_minutes"] = val

    if "enabled" in updates and updates["enabled"] is not None:
        overrides["enabled"] = bool(updates["enabled"])

    state["config_overrides"] = overrides
    _save_state(state_file, state)
    return get_monitor_status(token=token)


def get_monitor_status(token: Optional[str] = None) -> Dict[str, Any]:
    """Vrátí konfiguraci (bez hesel) a stav posledního běhu monitoru."""
    cfg = get_monitor_config()
    state = _load_state(cfg["state_file"])
    return {
        "enabled": cfg["enabled"],
        "interval_minutes": cfg["interval_minutes"],
        "threshold": cfg["threshold"],
        "env": cfg["env"],
        "tenant_id": cfg["tenant_id"],
        "has_service_account": bool(cfg["username"] and cfg["password"]),
        "service_username": cfg["username"] or None,
        "has_smtp_credentials": bool(cfg["smtp_user"] and cfg["smtp_password"]),
        "smtp_host": cfg["smtp_host"],
        "smtp_port": cfg["smtp_port"],
        "recipients": cfg["recipients"],
        "can_edit_config": is_monitor_admin(token) if token else False,
        "is_running": _run_lock.locked(),
        "active_incidents_count": len(state.get("active_incidents", {})),
        "last_run": state.get("last_run"),
    }


async def background_monitor_loop(stop_event: asyncio.Event) -> None:
    """Asynchronní smyčka na pozadí spouštěná v rámci FastAPI lifespanu."""
    # Krátké počáteční zpoždění po startu serveru, aby Uvicorn stihl naběhnout
    try:
        await asyncio.wait_for(stop_event.wait(), timeout=15)
        return
    except asyncio.TimeoutError:
        pass

    was_enabled = False
    while not stop_event.is_set():
        cfg = get_monitor_config()
        if not cfg["enabled"]:
            if was_enabled:
                logger.info("gRPC background monitor byl pozastaven.")
                was_enabled = False
            try:
                await asyncio.wait_for(stop_event.wait(), timeout=60)
                break
            except asyncio.TimeoutError:
                continue

        if not was_enabled:
            logger.info(
                f"gRPC background monitor aktivní: interval={cfg['interval_minutes']} min, "
                f"práh > {cfg['threshold']}, prostředí={cfg['env']}, příjemci={cfg['recipients']}"
            )
            was_enabled = True

        try:
            await asyncio.to_thread(run_check)
        except Exception as e:
            logger.error(f"Chyba v cyklu gRPC background monitoru: {e}")

        interval_sec = get_monitor_config()["interval_minutes"] * 60
        try:
            await asyncio.wait_for(stop_event.wait(), timeout=interval_sec)
            break
        except asyncio.TimeoutError:
            continue
