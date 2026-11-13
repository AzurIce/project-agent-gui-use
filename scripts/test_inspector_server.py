import http.client
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.parse import quote


SPEC = importlib.util.spec_from_file_location("inspector_server", Path(__file__).resolve().parents[1] / "inspector/server.py")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class InspectorServerTests(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        self.logs = Path(self.directory.name) / ".logs"
        self.logs.mkdir()
        self.quiet = patch.object(MODULE.Handler, "log_message", lambda *args: None)
        self.quiet.start()
        self.server = MODULE.create_server(self.logs, 0)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()
        self.quiet.stop()
        self.directory.cleanup()

    def request(self, path, method="GET", headers=None):
        connection = http.client.HTTPConnection(*self.server.server_address)
        connection.request(method, path, headers=headers or {})
        response = connection.getresponse()
        result = response.status, dict(response.getheaders()), response.read()
        connection.close()
        return result

    def test_lists_regular_logs_only_newest_first_without_reading_contents(self):
        for index, name in enumerate(["older.log", "newer.jsonl", "unicode 中文.ndjson"]):
            path = self.logs / name
            path.write_text("PRIVATE CONTENT", encoding="utf-8")
            os.utime(path, (100 + index, 100 + index))
        (self.logs / "secret.key").write_text("KEY")
        (self.logs / ".hidden.jsonl").write_text("HIDDEN")
        (self.logs / "subdir.jsonl").mkdir()
        (self.logs / "symlink.jsonl").symlink_to(self.logs / "newer.jsonl")
        status, headers, body = self.request("/api/logs")
        self.assertEqual(status, 200)
        payload = json.loads(body)
        self.assertEqual([file["name"] for file in payload["files"]], ["unicode 中文.ndjson", "newer.jsonl", "older.log"])
        self.assertNotIn(b"PRIVATE CONTENT", body)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertNotIn("Access-Control-Allow-Origin", headers)

    def test_reads_selected_log_and_supports_head(self):
        content = '{"fields":{"event":"test","text":"晚安"}}\n'.encode()
        (self.logs / "测试.jsonl").write_bytes(content)
        url = f"/api/log?name={quote('测试.jsonl')}"
        status, headers, body = self.request(url)
        self.assertEqual(status, 200)
        self.assertEqual(body, content)
        self.assertEqual(headers["Content-Length"], str(len(content)))
        self.assertEqual(headers["Cross-Origin-Resource-Policy"], "same-origin")
        status, _, body = self.request(url, method="HEAD")
        self.assertEqual((status, body), (200, b""))

    def test_rejects_traversal_duplicate_names_hidden_files_and_wrong_extensions(self):
        for name in ["../outside.jsonl", "/etc/passwd", "sub/file.jsonl", "sub\\file.jsonl", ".hidden.jsonl", "secret.key", "bad\x00.jsonl"]:
            self.assertEqual(self.request(f"/api/log?name={quote(name, safe='')}")[0], 400)
        self.assertEqual(self.request("/api/log?name=a.jsonl&name=b.jsonl")[0], 400)
        self.assertEqual(self.request("/api/log")[0], 400)
        self.assertEqual(self.request("/api/log?name=missing.jsonl")[0], 404)

    def test_rejects_symlink_swapped_after_listing(self):
        path = self.logs / "run.jsonl"
        path.write_text("LOCAL")
        self.assertEqual(len(json.loads(self.request("/api/logs")[2])["files"]), 1)
        outside = Path(self.directory.name) / "outside.jsonl"
        outside.write_text("SECRET OUTSIDE ROOT")
        path.unlink()
        path.symlink_to(outside)
        status, _, body = self.request("/api/log?name=run.jsonl")
        self.assertEqual(status, 404)
        self.assertNotIn(b"SECRET OUTSIDE ROOT", body)

    def test_rejects_dns_rebinding_cross_origin_and_cross_site_requests(self):
        for headers in [{"Host": "attacker.example"}, {"Origin": "https://attacker.example"}, {"Origin": "null"}, {"Sec-Fetch-Site": "cross-site"}]:
            self.assertEqual(self.request("/api/logs", headers=headers)[0], 403)
        origin = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.assertEqual(self.request("/api/logs", headers={"Origin": origin})[0], 200)
        self.assertEqual(self.server.server_address[0], "127.0.0.1")

    def test_static_allowlist_does_not_expose_repository_or_server_sources(self):
        for url in ["/", "/app.js", "/model.js", "/worker.js", "/style.css"]:
            self.assertEqual(self.request(url)[0], 200)
        for url in ["/server.py", "/tests/", "/.logs/", "/../Cargo.toml", "/%2e%2e/Cargo.toml"]:
            self.assertEqual(self.request(url)[0], 404)
        self.assertEqual(self.request("/api/logs", method="POST")[0], 501)

    def test_missing_log_directory_has_empty_list(self):
        self.logs.rmdir()
        status, _, body = self.request("/api/logs")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["files"], [])


if __name__ == "__main__":
    unittest.main()
