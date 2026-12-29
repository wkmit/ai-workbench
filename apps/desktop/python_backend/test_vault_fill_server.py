"""Offline regression tests for the stdlib vault fill HTTP service.

Run from apps/desktop/python_backend with: python -B -m unittest test_vault_fill_server
"""
import http.client
import json
import pathlib
import sqlite3
import tempfile
import unittest
from urllib.parse import quote, urlencode

from vault_fill_server import VaultFillServer

_DEFAULT_AUTH = object()


class VaultFillServerTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory(prefix="vault-fill-test-")
        self.tmp_path = pathlib.Path(self._tmp.name)
        self.db_path = self.tmp_path / "workbench.db"
        self.extension_path = str(self.tmp_path / "vault-fill-extension")
        self.decrypt_calls = []
        self.entry_order = []
        self._create_schema()
        self.set_setting("current_project_id", "p1")
        self.add_environment("env1", "生产环境")
        self.server = VaultFillServer(str(self.db_path), self.decrypt, self.extension_path)

    def tearDown(self):
        try:
            self.server.stop()
        finally:
            self._tmp.cleanup()

    # ------------------------------------------------------------------ helpers
    def decrypt(self, encrypted):
        self.decrypt_calls.append(encrypted)
        if encrypted.startswith("bad"):
            raise ValueError("cannot decrypt this entry")
        if encrypted == "no-plaintext":
            return None
        if encrypted.startswith("nonstr"):
            return 123
        return "plain:" + encrypted

    def _execute(self, sql, params=()):
        conn = sqlite3.connect(self.db_path)
        try:
            conn.execute(sql, params)
            conn.commit()
        finally:
            conn.close()

    def _create_schema(self):
        conn = sqlite3.connect(self.db_path)
        try:
            conn.executescript(
                """
                CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE project_environments (
                  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL,
                  kind TEXT NOT NULL DEFAULT '本地', base_url TEXT NOT NULL DEFAULT '',
                  is_current INTEGER NOT NULL DEFAULT 0,
                  created_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT ''
                );
                CREATE TABLE vault_entries (
                  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, environment_id TEXT NOT NULL,
                  type TEXT NOT NULL DEFAULT 'website',
                  site TEXT NOT NULL, url TEXT NOT NULL, username TEXT NOT NULL,
                  password_encrypted TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
                  strength TEXT NOT NULL, password_updated_at TEXT NOT NULL DEFAULT '',
                  allow_reveal INTEGER NOT NULL DEFAULT 1, allow_copy INTEGER NOT NULL DEFAULT 1,
                  allow_auto_fill INTEGER NOT NULL DEFAULT 0,
                  allowed_domains_json TEXT NOT NULL DEFAULT '[]',
                  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
                );
                CREATE TABLE vault_audit (
                  id TEXT PRIMARY KEY, project_id TEXT NOT NULL, entry_id TEXT NOT NULL,
                  action TEXT NOT NULL, detail TEXT NOT NULL, created_at TEXT NOT NULL
                );
                """
            )
        finally:
            conn.close()

    def set_setting(self, key, value):
        self._execute(
            "INSERT INTO settings (key, value) VALUES (?, ?) "
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
            (key, value),
        )

    def add_environment(self, env_id, name, project_id="p1"):
        self._execute(
            "INSERT INTO project_environments (id, project_id, name) VALUES (?, ?, ?)",
            (env_id, project_id, name),
        )

    def add_entry(
        self,
        entry_id,
        *,
        project_id="p1",
        environment_id="env1",
        site=None,
        url="https://example.com/login",
        username=None,
        encrypted=None,
        strength="强",
        allow_auto_fill=1,
        allowed_domains=None,
        allowed_domains_json=None,
        type="website",
    ):
        if allowed_domains_json is None:
            allowed_domains_json = json.dumps(
                ["example.com"] if allowed_domains is None else allowed_domains,
                ensure_ascii=False,
            )
        self._execute(
            "INSERT INTO vault_entries (id, project_id, environment_id, type, site, url, username, "
            "password_encrypted, strength, allow_auto_fill, allowed_domains_json, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            (
                entry_id,
                project_id,
                environment_id,
                type,
                site if site is not None else f"站点-{entry_id}",
                url,
                username if username is not None else f"user-{entry_id}",
                encrypted if encrypted is not None else f"enc-{entry_id}",
                strength,
                allow_auto_fill,
                allowed_domains_json,
                "2026-01-01T00:00:00.000Z",
                "2026-01-01T00:00:00.000Z",
            ),
        )
        self.entry_order.append(entry_id)

    def read_audits(self):
        conn = sqlite3.connect(self.db_path)
        conn.row_factory = sqlite3.Row
        try:
            rows = conn.execute(
                "SELECT id, project_id, entry_id, action, detail, created_at "
                "FROM vault_audit ORDER BY rowid ASC"
            ).fetchall()
            return [dict(row) for row in rows]
        finally:
            conn.close()

    @staticmethod
    def credentials_path(target):
        return "/v1/credentials?" + urlencode({"url": target})

    def request(self, method, path, *, auth=_DEFAULT_AUTH, headers=None):
        status = self.server.status()
        conn = http.client.HTTPConnection("127.0.0.1", status["port"], timeout=5)
        try:
            request_headers = dict(headers or {})
            if auth is _DEFAULT_AUTH:
                auth = "Bearer " + status["token"]
            if auth is not None:
                request_headers["Authorization"] = auth
            conn.request(method, path, headers=request_headers)
            response = conn.getresponse()
            raw = response.read()
            response_headers = {name.lower(): value for name, value in response.getheaders()}
            return response.status, response_headers, raw
        finally:
            conn.close()

    def json_request(self, method, path, *, auth=_DEFAULT_AUTH):
        status, headers, raw = self.request(method, path, auth=auth)
        body = json.loads(raw.decode("utf-8")) if raw else None
        return status, headers, body

    def intent_path(self, target):
        return "/v1/fill-intent?" + urlencode({"url": target})

    def assert_json_headers(self, headers):
        self.assertEqual(headers.get("content-type"), "application/json; charset=utf-8")
        self.assertEqual(headers.get("cache-control"), "no-store")
        self.assertEqual(headers.get("access-control-allow-origin"), "*")
        self.assertEqual(headers.get("access-control-allow-headers"), "Authorization, Content-Type")
        self.assertEqual(headers.get("access-control-allow-methods"), "GET, OPTIONS")

    def assert_started_status(self, status):
        self.assertIs(status["running"], True)
        self.assertIsInstance(status["port"], int)
        self.assertGreater(status["port"], 0)
        self.assertRegex(status["token"], r"^[0-9a-f]{64}$")
        self.assertEqual(status["url"], f"http://127.0.0.1:{status['port']}")
        self.assertEqual(status["extensionPath"], self.extension_path)
        self.assertEqual(
            set(status), {"running", "port", "token", "url", "extensionPath"}
        )

    def stopped_status(self):
        return {
            "running": False,
            "port": 0,
            "token": "",
            "url": "",
            "extensionPath": self.extension_path,
        }

    # -------------------------------------------------------------------- tests
    def test_initial_status_and_default_extension_path(self):
        self.assertEqual(self.server.status(), self.stopped_status())

        default_server = VaultFillServer(str(self.db_path), self.decrypt)
        try:
            self.assertEqual(default_server.status()["extensionPath"], "")
            self.assertEqual(default_server.status()["running"], False)
            # Stopping a never-started service is a harmless no-op.
            self.assertEqual(default_server.stop(), default_server.status())
        finally:
            default_server.stop()

    def test_health_is_public_and_json_responses_have_required_headers(self):
        started = self.server.start()
        self.assert_started_status(started)

        status, headers, raw = self.request("GET", "/health", auth=None)
        self.assertEqual(status, 200)
        self.assertEqual(
            json.loads(raw.decode("utf-8")),
            {"ok": True, "service": "ai-workbench-vault-fill", "version": 1},
        )
        self.assert_json_headers(headers)
        self.assertEqual(int(headers["content-length"]), len(raw))

        # A query string does not change the health route, and the route is
        # public even when a bad Authorization header is supplied.
        for path, auth in (("/health?probe=1", None), ("/health", "Bearer definitely-wrong")):
            status, headers, body = self.json_request("GET", path, auth=auth)
            self.assertEqual(status, 200)
            self.assertEqual(body["service"], "ai-workbench-vault-fill")
            self.assert_json_headers(headers)

    def test_options_cors_preflight_is_public_for_known_and_unknown_paths(self):
        self.server.start()
        paths = (
            "/health",
            "/v1/status",
            self.credentials_path("https://example.com/login"),
            "/not-a-route",
        )
        for path in paths:
            for auth in (None, "Bearer wrong"):
                status, headers, raw = self.request("OPTIONS", path, auth=auth)
                self.assertEqual(status, 204, path)
                self.assertEqual(raw, b"")
                self.assertEqual(headers.get("access-control-allow-origin"), "*")
                self.assertEqual(
                    headers.get("access-control-allow-headers"), "Authorization, Content-Type"
                )
                self.assertEqual(headers.get("access-control-allow-methods"), "GET, OPTIONS")
        self.assertEqual(self.decrypt_calls, [])
        self.assertEqual(self.read_audits(), [])

    def test_bearer_token_401_and_route_order(self):
        started = self.server.start()
        token = started["token"]
        bad_auth_values = (
            None,
            "",
            token,
            "Bearer",
            "Bearer ",
            "Bearer wrong",
            "Bearer " + "0" * 64,
            "Bearer " + token + "x",
            "bearer " + token,
            "Basic " + token,
            "Bearer  " + token,
        )
        for auth in bad_auth_values:
            status, headers, body = self.json_request("GET", "/v1/status", auth=auth)
            self.assertEqual(status, 401, auth)
            self.assertEqual(body, {"error": "缺少或无效的填充服务令牌"})
            self.assert_json_headers(headers)

        # Invalid token wins over URL validation and over unknown routes.
        status, _, body = self.json_request(
            "GET", "/v1/credentials?url=not-a-url", auth="Bearer wrong"
        )
        self.assertEqual((status, body), (401, {"error": "缺少或无效的填充服务令牌"}))
        status, _, body = self.json_request("GET", "/not-a-route", auth=None)
        self.assertEqual((status, body), (401, {"error": "缺少或无效的填充服务令牌"}))

        status, headers, body = self.json_request("GET", "/v1/status")
        self.assertEqual(status, 200)
        self.assertEqual(body, {"ok": True, "version": 1})
        self.assert_json_headers(headers)

        status, headers, body = self.json_request("GET", "/not-a-route")
        self.assertEqual(status, 404)
        self.assertEqual(body, {"error": "接口不存在"})
        self.assert_json_headers(headers)

        # Non-GET verbs with a valid token reach the same router and 404;
        # without a token they are rejected with JSON 401 (never HTML 501).
        for method in ("POST", "PUT", "PATCH", "DELETE"):
            status, headers, body = self.json_request(method, "/v1/status")
            self.assertEqual(status, 404, method)
            self.assertEqual(body, {"error": "接口不存在"})
            self.assert_json_headers(headers)
            status, _, body = self.json_request(method, "/v1/status", auth=None)
            self.assertEqual(status, 401, method)
            self.assertEqual(body, {"error": "缺少或无效的填充服务令牌"})

    def test_invalid_url_returns_400(self):
        self.server.start()
        bad_queries = (
            "",
            "?url=",
            "?url=not-a-url",
            "?url=ftp://example.com/file",
            "?url=javascript:alert(1)",
            "?url=http://",
            "?url=https:///missing-host",
            "?url=http://example.com:notaport/",
            "?url=http://example.com:70000/",
            "?other=https://example.com",
        )
        for query in bad_queries:
            status, headers, body = self.json_request("GET", "/v1/credentials" + query)
            self.assertEqual(status, 400, query)
            self.assertEqual(body, {"error": "url 参数必须是有效的 http/https 地址"})
            self.assert_json_headers(headers)

        for target in (
            "https://example.com",
            "http://sub.example.com:8080/account?next=1#fragment",
            "HTTPS://WWW.Example.COM/path",
            "https://user:pass@example.com/private",
        ):
            status, headers, body = self.json_request("GET", self.credentials_path(target))
            self.assertEqual(status, 200, target)
            self.assertEqual(body, {"credentials": []})
            self.assert_json_headers(headers)

        self.assertEqual(self.decrypt_calls, [])
        self.assertEqual(self.read_audits(), [])

    def test_no_current_project_returns_503_before_url_validation(self):
        self.server.start()
        self.add_entry("e1", allowed_domains=["example.com"])
        self._execute("DELETE FROM settings WHERE key = ?", ("current_project_id",))

        for query in (
            "",
            self.credentials_path("https://example.com").split("?", 1)[1],
            self.credentials_path("not-a-url").split("?", 1)[1],
        ):
            path = "/v1/credentials" + ("?" + query if query else "")
            status, headers, body = self.json_request("GET", path)
            self.assertEqual(status, 503, path)
            self.assertEqual(body, {"error": "工作空间尚未打开"})
            self.assert_json_headers(headers)

        # The public/status routes do not require a current project.
        status, _, body = self.json_request("GET", "/health", auth=None)
        self.assertEqual((status, body["ok"]), (200, True))
        status, _, body = self.json_request("GET", "/v1/status")
        self.assertEqual((status, body), (200, {"ok": True, "version": 1}))

        # An empty current_project_id is also "no project".
        self.set_setting("current_project_id", "")
        status, _, body = self.json_request(
            "GET", self.credentials_path("https://example.com")
        )
        self.assertEqual((status, body), (503, {"error": "工作空间尚未打开"}))

        self.assertEqual(self.decrypt_calls, [])
        self.assertEqual(self.read_audits(), [])

        # Restoring the setting makes the same running server work immediately.
        self.set_setting("current_project_id", "p1")
        status, _, body = self.json_request(
            "GET", self.credentials_path("https://example.com")
        )
        self.assertEqual(status, 200)
        self.assertEqual([item["id"] for item in body["credentials"]], ["e1"])

    def test_each_request_reads_fresh_project_state_from_sqlite(self):
        self.server.start()
        self.add_entry("e1", site="生产站点", environment_id="env1", allowed_domains=["example.com"])
        status, _, body = self.json_request(
            "GET", self.credentials_path("https://example.com")
        )
        self.assertEqual(status, 200)
        self.assertEqual([item["id"] for item in body["credentials"]], ["e1"])
        self.assertEqual(body["credentials"][0]["environment"], "生产环境")

        self.add_environment("env2", "预发环境", project_id="p2")
        self.add_entry(
            "e2",
            project_id="p2",
            environment_id="env2",
            site="预发站点",
            allowed_domains=["example.com"],
        )
        self.set_setting("current_project_id", "p2")
        status, _, body = self.json_request(
            "GET", self.credentials_path("https://example.com")
        )
        self.assertEqual(status, 200)
        self.assertEqual([item["id"] for item in body["credentials"]], ["e2"])
        self.assertEqual(body["credentials"][0]["environment"], "预发环境")
        self.assertEqual(body["credentials"][0]["password"], "plain:enc-e2")
        self.assertNotIn("enc-e1", [item["id"] for item in body["credentials"]])

        # A live permission edit in the DB is visible on the next request.
        self._execute(
            "UPDATE vault_entries SET allow_auto_fill = 0 WHERE id = ?", ("e2",)
        )
        status, _, body = self.json_request(
            "GET", self.credentials_path("https://example.com")
        )
        self.assertEqual(status, 200)
        self.assertEqual(body, {"credentials": []})
        # The disabled entry was not handed to the decrypt callback again.
        self.assertEqual(self.decrypt_calls, ["enc-e1", "enc-e2"])

        self.set_setting("current_project_id", "p1")
        self._execute("UPDATE vault_entries SET allow_auto_fill = 1 WHERE id = ?", ("e2",))
        status, _, body = self.json_request(
            "GET", self.credentials_path("https://example.com")
        )
        self.assertEqual(status, 200)
        self.assertEqual([item["id"] for item in body["credentials"]], ["e1"])

    def test_domain_matching_wildcard_suffix_fallback_and_only_matches_decrypt(self):
        self.add_entry("plain", allowed_domains=["example.com"])
        self.add_entry("wild", allowed_domains=["*.example.org"])
        self.add_entry(
            "urlpattern",
            allowed_domains=["https://www.Example.net/path"],
            url="https://ignored-for-this-entry.test/",
        )
        self.add_entry(
            "fallback",
            allowed_domains=[],
            url="https://www.fallback.test:8443/signin",
        )
        self.add_entry(
            "explicitwins",
            allowed_domains=["other.test"],
            url="https://fallback.test/",
        )
        self.add_entry(
            "badjson",
            allowed_domains_json="not valid json",
            url="https://badjson.test/login",
        )
        self.add_entry(
            "objectjson",
            allowed_domains_json='{"domain":"objectjson.test"}',
            url="https://objectjson.test/",
        )
        self.add_entry(
            "mixed",
            allowed_domains_json='["typed.test", 7, null, {"x": 1}, "*.Wild.test"]',
            url="https://ignored.test/",
        )
        self.add_entry(
            "emptyonly",
            allowed_domains_json='["", "   ", "http://"]',
            url="https://emptyonly.test/",
        )
        self.server.start()

        cases = [
            ("https://example.com/login", {"plain"}),
            ("https://sub.example.com/", {"plain"}),
            ("https://www.example.com/", {"plain"}),
            ("https://deep.sub.example.com:9443/x", {"plain"}),
            ("https://WWW.Example.com:8443/path?x=1", {"plain"}),
            ("https://notexample.com/", set()),
            ("https://example.com.evil.test/", set()),
            ("https://evil-example.com/", set()),
            ("https://example.org/", {"wild"}),
            ("https://a.example.org/", {"wild"}),
            ("https://deep.a.example.org/", {"wild"}),
            ("https://badexample.org/", set()),
            ("https://example.org.evil.test/", set()),
            ("https://Example.net/", {"urlpattern"}),
            ("https://sub.example.net/", {"urlpattern"}),
            ("https://notexample.net/", set()),
            ("http://fallback.test/", {"fallback"}),
            ("https://a.fallback.test/", {"fallback"}),
            ("https://notfallback.test/", set()),
            ("https://other.test/", {"explicitwins"}),
            ("https://badjson.test/login", {"badjson"}),
            ("https://sub.badjson.test/", {"badjson"}),
            ("https://objectjson.test/", {"objectjson"}),
            ("https://typed.test/", {"mixed"}),
            ("https://sub.typed.test/", {"mixed"}),
            ("https://anything.wild.test/", {"mixed"}),
            ("https://ignored.test/", set()),
            ("https://emptyonly.test/", set()),
        ]
        expected_audits = 0
        for target, expected_ids in cases:
            before_decrypt = len(self.decrypt_calls)
            status, headers, body = self.json_request(
                "GET", self.credentials_path(target)
            )
            self.assertEqual(status, 200, target)
            self.assert_json_headers(headers)
            expected_order = [entry for entry in self.entry_order if entry in expected_ids]
            self.assertEqual(
                [item["id"] for item in body["credentials"]],
                expected_order,
                target,
            )
            # Only matching entries were decrypted, and their passwords are plaintext.
            self.assertEqual(
                self.decrypt_calls[before_decrypt:],
                [f"enc-{entry_id}" for entry_id in expected_order],
                target,
            )
            for item in body["credentials"]:
                self.assertEqual(item["password"], f"plain:enc-{item['id']}")
                self.assertNotIn("passwordEncrypted", item)
            expected_audits += len(expected_order)
            self.assertEqual(len(self.read_audits()), expected_audits, target)

    def test_allow_auto_fill_filter_credentials_shape_and_audit_writes(self):
        self.add_entry(
            "auto",
            site="示例站点",
            url="https://example.com/login",
            username="alice",
            encrypted="enc-auto",
            strength="强",
            allow_auto_fill=1,
            allowed_domains=["example.com"],
        )
        self.add_entry(
            "disabled",
            allow_auto_fill=0,
            allowed_domains=["example.com"],
            encrypted="enc-disabled",
        )
        self.add_environment("env2", "测试环境", project_id="p2")
        self.add_entry(
            "other-project",
            project_id="p2",
            environment_id="env2",
            allowed_domains=["example.com"],
            encrypted="enc-other-project",
        )
        self.add_entry(
            "off-domain",
            allowed_domains=["other.test"],
            encrypted="enc-off-domain",
        )
        self.add_entry(
            "no-environment",
            environment_id="missing-environment",
            site="无环境站点",
            url="https://example.com/no-environment",
            username="bob",
            encrypted="enc-no-environment",
            strength="弱",
            allow_auto_fill=1,
            allowed_domains=["example.com"],
        )
        self.server.start()

        status, headers, body = self.json_request(
            "GET", self.credentials_path("https://www.example.com/account")
        )
        self.assertEqual(status, 200)
        self.assert_json_headers(headers)
        expected_credentials = [
            {
                "id": "auto",
                "site": "示例站点",
                "url": "https://example.com/login",
                "username": "alice",
                "password": "plain:enc-auto",
                "environment": "生产环境",
                "strength": "强",
            },
            {
                "id": "no-environment",
                "site": "无环境站点",
                "url": "https://example.com/no-environment",
                "username": "bob",
                "password": "plain:enc-no-environment",
                "environment": "",
                "strength": "弱",
            },
        ]
        self.assertEqual(body, {"credentials": expected_credentials})
        for credential in body["credentials"]:
            self.assertEqual(
                set(credential),
                {"id", "site", "url", "username", "password", "environment", "strength"},
            )
            self.assertNotIn("passwordEncrypted", credential)
        # Disabled, other-project and off-domain entries never reach decrypt.
        self.assertEqual(self.decrypt_calls, ["enc-auto", "enc-no-environment"])

        audits = self.read_audits()
        self.assertEqual(len(audits), 2)
        expected_audit = [
            ("auto", "example.com · 示例站点"),
            ("no-environment", "example.com · 无环境站点"),
        ]
        for audit, (entry_id, detail) in zip(audits, expected_audit):
            self.assertRegex(audit["id"], r"^vaudit-\d+-[0-9a-f]{8}$")
            self.assertEqual(audit["project_id"], "p1")
            self.assertEqual(audit["entry_id"], entry_id)
            self.assertEqual(audit["action"], "自动填充请求")
            self.assertEqual(audit["detail"], detail)
            self.assertRegex(audit["created_at"], r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$")
        self.assertEqual(len({audit["id"] for audit in audits}), 2)

        # Every successful fill request appends a fresh audit record.
        status, _, body = self.json_request(
            "GET", self.credentials_path("https://example.com/again")
        )
        self.assertEqual(status, 200)
        self.assertEqual([item["id"] for item in body["credentials"]], ["auto", "no-environment"])
        self.assertEqual(self.decrypt_calls, ["enc-auto", "enc-no-environment"] * 2)
        audits = self.read_audits()
        self.assertEqual(len(audits), 4)
        self.assertEqual(len({audit["id"] for audit in audits}), 4)

    def test_decrypt_failures_are_skipped_and_never_audited_or_returned(self):
        self.add_entry("good-1", allowed_domains=["example.com"], encrypted="enc-good-1")
        self.add_entry("raises", allowed_domains=["example.com"], encrypted="bad-raise")
        self.add_entry("returns-none", allowed_domains=["example.com"], encrypted="no-plaintext")
        self.add_entry("returns-int", allowed_domains=["example.com"], encrypted="nonstr-1")
        self.add_entry("good-2", allowed_domains=["example.com"], encrypted="enc-good-2", site="第二站点")
        self.add_entry("bad-only", allowed_domains=["bad.test"], encrypted="bad-only")
        self.server.start()

        status, headers, body = self.json_request(
            "GET", self.credentials_path("https://example.com/")
        )
        self.assertEqual(status, 200)
        self.assert_json_headers(headers)
        self.assertEqual([item["id"] for item in body["credentials"]], ["good-1", "good-2"])
        self.assertEqual(
            [item["password"] for item in body["credentials"]],
            ["plain:enc-good-1", "plain:enc-good-2"],
        )
        raw_credentials = json.dumps(body["credentials"], ensure_ascii=False)
        for undecryptable in ("bad-raise", "no-plaintext", "nonstr-1"):
            self.assertNotIn(undecryptable, raw_credentials)
            self.assertNotIn(undecryptable, [item["id"] for item in body["credentials"]])

        # Matching entries were attempted in order; the non-matching bad-only
        # entry was not decrypted at all.
        self.assertEqual(
            self.decrypt_calls,
            ["enc-good-1", "bad-raise", "no-plaintext", "nonstr-1", "enc-good-2"],
        )
        audits = self.read_audits()
        self.assertEqual([audit["entry_id"] for audit in audits], ["good-1", "good-2"])
        self.assertEqual(
            [audit["detail"] for audit in audits],
            ["example.com · 站点-good-1", "example.com · 第二站点"],
        )
        self.assertEqual(self.decrypt_calls.count("bad-only"), 0)

        # A target where every candidate cannot be decrypted is a normal 200
        # with an empty list; the failed decryption adds no audit row.
        status, _, body = self.json_request(
            "GET", self.credentials_path("https://bad.test/")
        )
        self.assertEqual(status, 200)
        self.assertEqual(body, {"credentials": []})
        self.assertEqual(self.decrypt_calls[-1], "bad-only")
        self.assertEqual(len(self.read_audits()), 2)

    def test_unexpected_database_error_returns_json_500(self):
        self.add_entry("e1", allowed_domains=["example.com"], encrypted="enc-e1")
        self._execute("DROP TABLE vault_audit")
        self.server.start()

        status, headers, body = self.json_request(
            "GET", self.credentials_path("https://example.com/")
        )
        self.assertEqual(status, 500)
        self.assert_json_headers(headers)
        self.assertEqual(set(body), {"error"})
        self.assertIn("vault_audit", body["error"])
        self.assertNotIn("plain:enc-e1", json.dumps(body, ensure_ascii=False))
        self.assertEqual(self.decrypt_calls, ["enc-e1"])

        # An unexpected error does not kill the server or leave a half-written response.
        status, _, body = self.json_request("GET", "/health", auth=None)
        self.assertEqual((status, body["ok"]), (200, True))
        status, _, body = self.json_request(
            "GET", self.credentials_path("https://example.com/")
        )
        self.assertEqual(status, 500)
        self.assertEqual(set(body), {"error"})

    def test_start_is_idempotent_and_stop_closes_cleanly_and_invalidates_token(self):
        self.assertEqual(self.server.status(), self.stopped_status())
        started = self.server.start()
        self.assert_started_status(started)
        first_token = started["token"]
        first_port = started["port"]

        # Repeated start returns the same status without rotating the token.
        self.assertEqual(self.server.start(), started)
        self.assertEqual(self.server.status(), started)
        status, _, body = self.json_request("GET", "/v1/status")
        self.assertEqual((status, body), (200, {"ok": True, "version": 1}))

        stopped = self.server.stop()
        self.assertEqual(stopped, self.stopped_status())
        self.assertEqual(self.server.status(), self.stopped_status())
        # Repeated stop is a harmless no-op.
        self.assertEqual(self.server.stop(), self.stopped_status())

        # The listening socket is actually closed after stop.
        conn = http.client.HTTPConnection("127.0.0.1", first_port, timeout=2)
        try:
            with self.assertRaises(OSError):
                conn.request("GET", "/health")
                conn.getresponse()
        finally:
            conn.close()

        # Restarting mints a new token; the old one is rejected.
        restarted = self.server.start()
        self.assert_started_status(restarted)
        self.assertNotEqual(restarted["token"], first_token)
        status, _, body = self.json_request(
            "GET", "/v1/status", auth="Bearer " + first_token
        )
        self.assertEqual((status, body), (401, {"error": "缺少或无效的填充服务令牌"}))
        status, _, body = self.json_request("GET", "/v1/status")
        self.assertEqual((status, body), (200, {"ok": True, "version": 1}))
        self.assertEqual(self.server.stop(), self.stopped_status())

    def test_entry_type_filter_and_single_use_fill_intent(self):
        self.add_entry(
            "alice", site="后台", username="alice", url="https://example.com/login",
            encrypted="enc-alice", allowed_domains=["example.com"],
        )
        self.add_entry(
            "bob", site="后台", username="bob", url="https://example.com/login",
            encrypted="enc-bob", allowed_domains=["example.com"],
        )
        self.add_entry(
            "disabled", allow_auto_fill=0, encrypted="enc-disabled", allowed_domains=["example.com"],
        )
        self.add_entry(
            "mysql-entry", site="数据库", username="root", url="mysql://db.example.com:3306/app",
            encrypted="enc-db", allowed_domains=["example.com"], type="mysql",
        )
        self.server.start()

        # 非网站类型不会出现在网页凭据列表中。
        status, _, body = self.json_request("GET", self.credentials_path("https://example.com/login"))
        self.assertEqual(status, 200)
        self.assertEqual([item["id"] for item in body["credentials"]], ["alice", "bob"])

        # 只有网站类型且开启自动填充权限的条目可以准备一次性填充请求。
        with self.assertRaisesRegex(ValueError, "仅网站类型凭据支持打开网址"):
            self.server.prepare_intent("mysql-entry", "https://example.com/login")
        with self.assertRaisesRegex(ValueError, "未开启自动填充权限"):
            self.server.prepare_intent("disabled", "https://example.com/login")
        with self.assertRaisesRegex(ValueError, "自动填充域名"):
            self.server.prepare_intent("alice", "https://other.test/login")

        intent = self.server.prepare_intent("bob", "https://example.com/login")
        self.assertRegex(intent["token"], r"^[A-Za-z0-9_-]{16,}$")

        # 其他域名的页面不会消耗该请求。
        status, _, body = self.json_request("GET", self.intent_path("https://other.example.net/login"))
        self.assertEqual((status, body), (200, {"credential": None}))

        # 指定用户 bob 的凭据返回一次。
        status, _, body = self.json_request("GET", self.intent_path("https://www.example.com/login"))
        self.assertEqual(status, 200)
        credential = body["credential"]
        self.assertEqual(
            credential,
            {
                "id": "bob", "site": "后台", "url": "https://example.com/login", "username": "bob",
                "password": "plain:enc-bob", "environment": "生产环境", "strength": "强",
            },
        )
        status, _, body = self.json_request("GET", self.intent_path("https://example.com/login"))
        self.assertEqual((status, body), (200, {"credential": None}))
        audits = [item for item in self.read_audits() if item["action"] == "自动填充请求（打开网址）"]
        self.assertEqual(len(audits), 1)
        self.assertEqual(audits[0]["entry_id"], "bob")
        self.assertEqual(audits[0]["detail"], "example.com · 后台")
        self.assertIn("enc-bob", self.decrypt_calls)


if __name__ == "__main__":
    unittest.main()
