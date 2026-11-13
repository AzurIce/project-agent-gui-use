#!/usr/bin/env python3
"""Loopback-only Inspector with a narrowly scoped, read-only log directory API."""

import argparse
import json
import os
import stat
from datetime import datetime, timezone
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlsplit

STATIC_DIR = Path(__file__).resolve().parent
EXTENSIONS = {".jsonl", ".ndjson", ".log"}
ASSETS = {"/", "/index.html", "/app.js", "/model.js", "/sample.js", "/worker.js", "/style.css"}


def log_name(name):
    return (
        bool(name)
        and not name.startswith(".")
        and not any(char in name for char in ("/", "\\", "\x00"))
        and Path(name).suffix.lower() in EXTENSIONS
    )


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(STATIC_DIR), **kwargs)

    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Content-Security-Policy", "frame-ancestors 'none'")
        super().end_headers()

    def do_GET(self):
        self.route(head=False)

    def do_HEAD(self):
        self.route(head=True)

    def route(self, head):
        port = self.server.server_address[1]
        hosts = {f"127.0.0.1:{port}", f"localhost:{port}"}
        # Reject DNS rebinding and cross-origin browser access to private logs.
        if self.headers.get("Host", "").lower() not in hosts:
            self.send_error(403, "Invalid host")
            return
        origin = self.headers.get("Origin")
        if (origin and origin not in {f"http://{host}" for host in hosts}) or self.headers.get("Sec-Fetch-Site") == "cross-site":
            self.send_error(403, "Cross-origin access denied")
            return
        try:
            url = urlsplit(self.path)
        except ValueError:
            self.send_error(400, "Invalid URL")
            return
        if url.path == "/api/logs":
            self.list_logs(head)
        elif url.path == "/api/log":
            names = parse_qs(url.query, keep_blank_values=True).get("name", [])
            if len(names) != 1 or not log_name(names[0]):
                self.send_error(400, "Invalid log filename")
                return
            self.read_log(names[0], head)
        elif url.path in ASSETS:
            if head:
                super().do_HEAD()
            else:
                super().do_GET()
        else:
            self.send_error(404, "Not found")

    def json(self, value, head=False):
        payload = json.dumps(value, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        if not head:
            self.wfile.write(payload)

    def list_logs(self, head):
        files = []
        try:
            with os.scandir(self.server.log_dir) as entries:
                for entry in entries:
                    if not log_name(entry.name):
                        continue
                    try:
                        info = entry.stat(follow_symlinks=False)
                    except OSError:
                        continue
                    if not stat.S_ISREG(info.st_mode):
                        continue
                    files.append({"name": entry.name, "size": info.st_size, "modified": datetime.fromtimestamp(info.st_mtime, timezone.utc).isoformat()})
        except FileNotFoundError:
            # A fresh checkout may not have logged a task yet.
            pass
        except OSError:
            self.send_error(503, "Log directory unavailable")
            return
        files.sort(key=lambda item: (item["modified"], item["name"]), reverse=True)
        self.json({"directory": self.server.log_dir.name, "files": files}, head)

    def read_log(self, name, head):
        try:
            directory = os.open(self.server.log_dir, os.O_RDONLY | os.O_DIRECTORY)
            try:
                # dir_fd + O_NOFOLLOW prevents both traversal and symlink swaps.
                descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
            finally:
                os.close(directory)
            with os.fdopen(descriptor, "rb") as source:
                info = os.fstat(source.fileno())
                if not stat.S_ISREG(info.st_mode):
                    self.send_error(404, "Log not found")
                    return
                self.send_response(200)
                self.send_header("Content-Type", "application/x-ndjson; charset=utf-8")
                self.send_header("Content-Disposition", f"attachment; filename*=UTF-8''{quote(name, safe='')}")
                self.send_header("Content-Length", str(info.st_size))
                self.end_headers()
                if not head:
                    # Read only the size observed when opening: a live log can grow.
                    remaining = info.st_size
                    while remaining:
                        chunk = source.read(min(256 * 1024, remaining))
                        if not chunk:
                            break
                        self.wfile.write(chunk)
                        remaining -= len(chunk)
        except (BrokenPipeError, ConnectionResetError):
            pass
        except OSError:
            self.send_error(404, "Log not found or unreadable")


def create_server(log_dir, port=4173):
    server = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    server.log_dir = Path(log_dir).resolve()
    return server


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--port", type=int, default=4173)
    parser.add_argument("--logs-dir", type=Path, default=STATIC_DIR.parent / ".logs")
    args = parser.parse_args()
    with create_server(args.logs_dir, args.port) as server:
        print(f"Inspector: http://127.0.0.1:{server.server_address[1]}\nRead-only logs: {server.log_dir}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
