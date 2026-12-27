"""Loopback HTTP credential-fill service for the desktop password vault.

This is a standard-library port of ``src/main/vaultFillServer.ts``. The service
reads the current project and vault entries straight from the workbench SQLite
database, so it can run in the Python backend without an Electron workspace
manager or sidecar RPC. Each HTTP request uses its own short-lived connection.
"""
from __future__ import annotations

import hmac
import json
import os
import secrets
import sqlite3
import threading
import time
import uuid
from contextlib import closing
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any, Callable, Dict, List, Optional, Tuple
from urllib.parse import parse_qs, urlsplit

_SERVICE_NAME = "ai-workbench-vault-fill"
_CORS_ALLOW_HEADERS = "Authorization, Content-Type"
_CORS_ALLOW_METHODS = "GET, OPTIONS"
_AUDIT_ACTION = "自动填充请求"

_ERROR_UNAUTHORIZED = "缺少或无效的填充服务令牌"
_ERROR_NO_WORKSPACE = "工作空间尚未打开"
_ERROR_BAD_URL = "url 参数必须是有效的 http/https 地址"
_ERROR_NOT_FOUND = "接口不存在"
_ERROR_INTERNAL = "服务内部错误"


def _strip_www(host: str) -> str:
    return host[4:] if host.startswith("www.") else host


def _host_of(value: Any) -> str:
    """Mirror the TypeScript hostOf helper: URL hostname, else a text fallback.

    URL hostnames are lower-cased and lose one leading ``www.``. Values that
    are not absolute URLs go through the same lowercase/``www.`` cleanup as
    plain text (so stored domain patterns like ``*.example.com`` still work).
    """
    raw = value if isinstance(value, str) else ("" if value is None else str(value))
    raw = raw.strip()
    try:
        parsed = urlsplit(raw)
        if not parsed.scheme or not parsed.netloc:
            raise ValueError("not an absolute URL")
        _ = parsed.port  # Accessing the port validates it, like the WHATWG URL parser.
        hostname = parsed.hostname
        if not hostname:
            raise ValueError("URL has no hostname")
        hostname = hostname.lower()
        # WHATWG URL.hostname keeps brackets around IPv6 literals; urlsplit does not.
        if ":" in hostname and not hostname.startswith("["):
            hostname = f"[{hostname}]"
        return _strip_www(hostname)
    except (ValueError, UnicodeError):
        return _strip_www(raw.lower())


def _matches_domain(host: str, patterns: List[str], fallback_url: str) -> bool:
    """Mirror the TypeScript matchesDomain helper.

    Explicit patterns win (even if they are unusable); only an empty pattern
    list falls back to the entry URL. ``*.example.com`` matches both the apex
    and subdomains. Plain patterns match the exact host or any subdomain.
    """
    domains = patterns if patterns else ([_host_of(fallback_url)] if fallback_url else [])
    for domain in domains:
        clean = _host_of(domain)
        if not clean:
            continue
        if clean.startswith("*."):
            suffix = clean[2:]
            if host == suffix or host.endswith("." + suffix):
                return True
        elif host == clean or host.endswith("." + clean):
            return True
    return False


def _parse_allowed_domains(value: Any) -> List[str]:
    """Match safeJsonArray: only a JSON array of strings is usable."""
    if not value:
        return []
    try:
        parsed = json.loads(value)
    except (TypeError, ValueError):
        return []
    if not isinstance(parsed, list):
        return []
    return [item for item in parsed if isinstance(item, str)]


def _allow_auto_fill(value: Any) -> bool:
    # The TypeScript row mapper uses ``row.allow_auto_fill !== 0``.
    return value != 0


def _validated_target_host(target: str) -> Optional[str]:
    """Return the normalized host of a valid absolute http(s) URL, else None."""
    raw = (target or "").strip()
    try:
        parsed = urlsplit(raw)
        if parsed.scheme.lower() not in ("http", "https"):
            return None
        _ = parsed.port  # Raises ValueError for a non-numeric/out-of-range port.
        if not parsed.hostname:
            return None
    except (ValueError, UnicodeError):
        return None
    host = _host_of(raw)
    return host or None


def _utc_now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _new_audit_id() -> str:
    # Same shape as the workbench nextId('vaudit') helper.
    return f"vaudit-{int(time.time() * 1000)}-{uuid.uuid4().hex[:8]}"


class _VaultFillRequestHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "VaultFillServer"
    sys_version = ""

    def log_message(self, format: str, *args: Any) -> None:  # noqa: A002 - stdlib signature
        """Keep request URLs, tokens and credentials out of stderr logs."""
        return

    def do_GET(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler naming
        self._safe_handle()

    def do_OPTIONS(self) -> None:  # noqa: N802 - BaseHTTPRequestHandler naming
        self._safe_handle()

    def __getattr__(self, name: str) -> Any:
        # BaseHTTPRequestHandler answers unsupported verbs with an HTML 501.
        # The Node service sends every other verb through the same router, so
        # POST/PUT/... get the normal JSON 401/404 response instead.
        if name.startswith("do_"):
            return self._safe_handle
        raise AttributeError(name)

    def _safe_handle(self) -> None:
        self._response_started = False
        try:
            self._dispatch()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        except Exception as exc:  # Unexpected service/database failure -> JSON 500.
            if not self._response_started:
                try:
                    self._write_json(500, {"error": str(exc) or _ERROR_INTERNAL})
                except Exception:
                    pass
        finally:
            # Every response carries ``Connection: close``; never try to reuse
            # this socket (also makes shutdown/restart deterministic).
            self.close_connection = True

    def _dispatch(self) -> None:
        control: "VaultFillServer" = self.server.control  # type: ignore[attr-defined]
        parts = urlsplit(self.path)
        method = self.command

        if method == "OPTIONS":
            self._write_options()
            return

        if method == "GET" and parts.path == "/health":
            self._write_json(200, {"ok": True, "service": _SERVICE_NAME, "version": 1})
            return

        if not control._authorized_header(self.headers.get("Authorization", "")):
            self._write_json(401, {"error": _ERROR_UNAUTHORIZED})
            return

        if method == "GET" and parts.path == "/v1/status":
            self._write_json(200, {"ok": True, "version": 1})
            return

        if method == "GET" and parts.path == "/v1/credentials":
            status, body = control._credentials_for_query(parts.query)
            self._write_json(status, body)
            return

        self._write_json(404, {"error": _ERROR_NOT_FOUND})

    def _write_options(self) -> None:
        self._response_started = True
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", _CORS_ALLOW_HEADERS)
        self.send_header("Access-Control-Allow-Methods", _CORS_ALLOW_METHODS)
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True

    def _write_json(self, status: int, body: Dict[str, Any]) -> None:
        payload = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        self._response_started = True
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", _CORS_ALLOW_HEADERS)
        self.send_header("Access-Control-Allow-Methods", _CORS_ALLOW_METHODS)
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        if self.command != "HEAD":
            self.wfile.write(payload)


class _VaultFillHTTPServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self, server_address: Tuple[str, int], control: "VaultFillServer") -> None:
        self.control = control
        super().__init__(server_address, _VaultFillRequestHandler)


class VaultFillServer:
    """Localhost credential-fill HTTP service backed directly by SQLite.

    ``db_path`` is the workbench database file (normally
    ``<workspace>/.workbench/workbench.db``). ``decrypt_callback`` receives the
    stored ``password_encrypted`` value and must return its plaintext; any
    exception (or non-string result) marks that entry as undecryptable and it
    is omitted from the response and the audit trail.
    """

    def __init__(
        self,
        db_path: str,
        decrypt_callback: Callable[[str], str],
        extension_path: str = "",
    ) -> None:
        self.db_path = os.fspath(db_path)
        self._decrypt_callback = decrypt_callback
        self.extension_path = extension_path
        self._lock = threading.RLock()
        self._server: Optional[_VaultFillHTTPServer] = None
        self._thread: Optional[threading.Thread] = None
        self._port = 0
        self._token = ""

    @property
    def port(self) -> int:
        return self._port

    @property
    def token(self) -> str:
        return self._token

    def status(self) -> Dict[str, Any]:
        with self._lock:
            return {
                "running": self._server is not None,
                "port": self._port,
                "token": self._token,
                "url": f"http://127.0.0.1:{self._port}" if self._port else "",
                "extensionPath": self.extension_path,
            }

    def start(self) -> Dict[str, Any]:
        """Bind an ephemeral localhost port, start serving, and return status.

        The server socket is already bound when this method returns. Calling
        start again while running is a no-op: the port and token are kept.
        """
        with self._lock:
            if self._server is not None:
                return self.status()

            token = secrets.token_hex(32)
            httpd: Optional[_VaultFillHTTPServer] = None
            try:
                httpd = _VaultFillHTTPServer(("127.0.0.1", 0), self)
                port = int(httpd.server_address[1])
                thread = threading.Thread(
                    target=httpd.serve_forever,
                    kwargs={"poll_interval": 0.05},
                    name=f"vault-fill-server-{port}",
                    daemon=True,
                )
                self._server = httpd
                self._thread = thread
                self._port = port
                self._token = token
                thread.start()
            except Exception:
                self._server = None
                self._thread = None
                self._port = 0
                self._token = ""
                if httpd is not None:
                    httpd.server_close()
                raise
            return self.status()

    def stop(self) -> Dict[str, Any]:
        """Stop serving, close the listening socket and invalidate the token."""
        with self._lock:
            httpd = self._server
            thread = self._thread
            self._server = None
            self._thread = None
            self._port = 0
            self._token = ""
            try:
                if httpd is not None:
                    httpd.shutdown()
            finally:
                if httpd is not None:
                    httpd.server_close()
                if thread is not None and thread is not threading.current_thread():
                    thread.join(timeout=5.0)
            return self.status()

    def _authorized_header(self, header: Any) -> bool:
        token = self._token
        if not token:
            return False
        expected = f"Bearer {token}".encode("utf-8")
        if not isinstance(header, str):
            return False
        candidate = header.encode("utf-8", "surrogateescape")
        return hmac.compare_digest(candidate, expected)

    def _current_project_id(self, conn: sqlite3.Connection) -> Any:
        try:
            row = conn.execute(
                "SELECT value FROM settings WHERE key = ?", ("current_project_id",)
            ).fetchone()
        except sqlite3.OperationalError as exc:
            # An empty/uninitialised workspace database has never had a project.
            if "no such table" in str(exc).lower() and "settings" in str(exc).lower():
                return None
            raise
        return row["value"] if row is not None else None

    def _credentials_for_query(self, query: str) -> Tuple[int, Dict[str, Any]]:
        target = ""
        values = parse_qs(query, keep_blank_values=True).get("url")
        if values:
            target = values[0]

        # No database file at all means no workspace is open. Do not let the
        # GET request create an empty database as a side effect.
        if not os.path.isfile(self.db_path):
            return 503, {"error": _ERROR_NO_WORKSPACE}

        # One short-lived connection per request: settings and vault changes
        # made by the desktop app are visible immediately.
        with closing(sqlite3.connect(self.db_path)) as conn:
            conn.row_factory = sqlite3.Row

            project_id = self._current_project_id(conn)
            if not project_id:
                # This check deliberately precedes URL validation, as in TS.
                return 503, {"error": _ERROR_NO_WORKSPACE}

            host = _validated_target_host(target)
            if host is None:
                return 400, {"error": _ERROR_BAD_URL}

            environment_names: Dict[Any, Any] = {
                row["id"]: row["name"]
                for row in conn.execute(
                    "SELECT id, name FROM project_environments WHERE project_id = ?",
                    (project_id,),
                ).fetchall()
            }
            entries = conn.execute(
                "SELECT id, environment_id, site, url, username, password_encrypted, strength, "
                "allow_auto_fill, allowed_domains_json FROM vault_entries "
                "WHERE project_id = ? ORDER BY rowid ASC",
                (project_id,),
            ).fetchall()

            decrypt = self._decrypt_callback
            credentials: List[Dict[str, Any]] = []
            audit_rows: List[Tuple[Any, ...]] = []
            for entry in entries:
                if not _allow_auto_fill(entry["allow_auto_fill"]):
                    continue
                patterns = _parse_allowed_domains(entry["allowed_domains_json"])
                if not _matches_domain(host, patterns, entry["url"] or ""):
                    continue

                # Decrypt only entries that are eligible for this target.
                try:
                    password = decrypt(entry["password_encrypted"])
                except Exception:
                    # The current OS user cannot decrypt this entry: never
                    # expose it, never audit it as a successful fill.
                    continue
                if not isinstance(password, str):
                    continue

                site = entry["site"]
                credentials.append(
                    {
                        "id": entry["id"],
                        "site": site,
                        "url": entry["url"],
                        "username": entry["username"],
                        "password": password,
                        "environment": environment_names.get(entry["environment_id"]) or "",
                        "strength": entry["strength"],
                    }
                )
                audit_rows.append(
                    (
                        _new_audit_id(),
                        project_id,
                        entry["id"],
                        _AUDIT_ACTION,
                        f"{host} · {site}",
                        _utc_now_iso(),
                    )
                )

            if audit_rows:
                # Audit rows and the returned credentials are committed
                # together; an audit failure fails the request (500).
                with conn:
                    conn.executemany(
                        "INSERT INTO vault_audit (id, project_id, entry_id, action, detail, created_at) "
                        "VALUES (?, ?, ?, ?, ?, ?)",
                        audit_rows,
                    )

            return 200, {"credentials": credentials}


__all__ = ["VaultFillServer"]
