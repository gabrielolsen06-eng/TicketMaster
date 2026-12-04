"""Start the desktop app.

    tm-app              open the native window (pywebview)
    tm-app --browser    serve the same UI at http://127.0.0.1:PORT instead
"""

from __future__ import annotations

import argparse
import json
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib import resources
from pathlib import Path

from ticket_master.app.api import Api
from ticket_master.core.service import TicketMaster

STATIC = Path(str(resources.files("ticket_master.app") / "static"))
TYPES = {".html": "text/html", ".css": "text/css", ".js": "text/javascript", ".svg": "image/svg+xml"}


def make_handler(api: Api) -> type[BaseHTTPRequestHandler]:
    names = Api.method_names()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):  # keep the terminal quiet
            pass

        def _send(self, code: int, body: bytes, ctype: str) -> None:
            self.send_response(code)
            self.send_header("Content-Type", ctype + "; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("Cache-Control", "no-store")
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self):
            name = self.path.split("?")[0].lstrip("/") or "index.html"
            f = (STATIC / name).resolve()
            if STATIC.resolve() not in f.parents or not f.is_file():
                return self._send(404, b"not found", "text/plain")
            self._send(200, f.read_bytes(), TYPES.get(f.suffix, "application/octet-stream"))

        def do_POST(self):
            # Only accept same-origin requests from the page this server serves.
            host = self.headers.get("Host", "")
            origin = self.headers.get("Origin")
            if origin and origin != f"http://{host}":
                return self._send(403, b"forbidden", "text/plain")
            method = self.path.removeprefix("/api/")
            if method not in names:
                return self._send(404, b"unknown method", "text/plain")
            length = int(self.headers.get("Content-Length") or 0)
            args = json.loads(self.rfile.read(length) or b"[]")
            result = getattr(api, method)(*args)
            self._send(200, json.dumps(result, default=str).encode(), "application/json")

    return Handler


def serve(api: Api, port: int = 0) -> ThreadingHTTPServer:
    """Start the browser-mode server on 127.0.0.1 in a background thread."""
    httpd = ThreadingHTTPServer(("127.0.0.1", port), make_handler(api))
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="tm-app", description="Ticket Master desktop app.")
    p.add_argument("--db", help="Path to the database (default: your Ticket Master folder).")
    p.add_argument("--browser", action="store_true", help="Open in your web browser instead of a window.")
    p.add_argument("--port", type=int, default=0, help="Port for --browser mode.")
    args = p.parse_args(argv)

    tm = TicketMaster(args.db)
    tm.run_daily_maintenance()
    api = Api(tm)

    if args.browser:
        httpd = serve(api, args.port)
        url = f"http://127.0.0.1:{httpd.server_port}/"
        print(f"Ticket Master is running at {url}  (Ctrl+C to stop)")
        webbrowser.open(url)
        try:
            threading.Event().wait()
        except KeyboardInterrupt:
            httpd.shutdown()
        return

    import webview

    webview.create_window(
        "Ticket Master", url=str(STATIC / "index.html"), js_api=api,
        width=1280, height=820, min_size=(900, 600),
    )
    webview.start(private_mode=False, storage_path=str(tm.path.parent / "webview") if tm.path else None)


if __name__ == "__main__":
    main()
