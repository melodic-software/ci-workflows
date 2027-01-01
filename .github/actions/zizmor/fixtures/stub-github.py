"""HTTPS stand-in for a GitHub host, so zizmor's own error text can be captured offline.

Usage: stub-github.py CERT KEY PORT_FILE LOG_FILE STATUS SCOPE
Each request is appended to LOG_FILE. With SCOPE `all` every request is answered with
STATUS; with SCOPE `api` a Git ref listing gets one tag, v1.0.0, and only the REST API
requests get STATUS. STATUS 0 closes the connection without a response. A 403 or 429
carries GitHub's rate-limit headers, so a test can tell whether zizmor surfaces them.
The bound port is written to PORT_FILE.
"""

import http.server
import pathlib
import ssl
import sys

cert, key, port_file, log_file, status_argument, scope = sys.argv[1:7]
status = int(status_argument)


def pkt(line: str) -> bytes:
    return f"{len(line) + 4:04x}{line}".encode()


REFS = pkt(f"{'a' * 40} refs/tags/v1.0.0\n") + b"0000"


class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self) -> None:
        with pathlib.Path(log_file).open("a", encoding="utf-8") as log:
            log.write(f"{self.command} {self.path}\n")
        if scope == "api" and self.path.endswith(".git/git-upload-pack"):
            self.reply(200, REFS, "application/x-git-upload-pack-result")
        elif status == 0:
            self.close_connection = True
            self.connection.close()
        else:
            self.reply(status, b'{"message": "stub"}', "application/json")

    def do_POST(self) -> None:
        self.do_GET()

    def reply(self, code: int, body: bytes, kind: str) -> None:
        self.send_response(code)
        if code in (403, 429):
            self.send_header("x-ratelimit-remaining", "0")
            self.send_header("retry-after", "60")
        self.send_header("Content-Type", kind)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:
        pass


server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.minimum_version = ssl.TLSVersion.TLSv1_2
context.load_cert_chain(cert, key)
server.socket = context.wrap_socket(server.socket, server_side=True)
pathlib.Path(port_file).write_text(str(server.server_address[1]), encoding="utf-8")
server.serve_forever()
