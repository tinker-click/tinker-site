import json, os, sqlite3, subprocess, sys, tempfile, threading, time, urllib.error, urllib.parse, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

seen = []

class Tinker(BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
        seen.append((self.path, self.headers.get("Authorization")))
        status, out = 204, b""
        if self.path == "/v1/auth/password":
            ok = json.loads(body)["password"] == " right "
            status, out = (200, b'{"token":"t1"}') if ok else (401, b"wrong email or password")
        self.send_response(status)
        self.send_header("Content-Length", str(len(out)))
        self.end_headers()
        self.wfile.write(out)

    def log_message(self, *a):
        pass

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a, **k):
        return None

def post(email, password, ip="1.1.1.1"):
    req = urllib.request.Request(
        "http://127.0.0.1:18911/delete-request",
        data=urllib.parse.urlencode({"email": email, "password": password}).encode(),
        headers={"X-Real-IP": ip},
    )
    try:
        r = urllib.request.build_opener(NoRedirect).open(req)
    except urllib.error.HTTPError as e:
        r = e
    return r.headers.get("Location", "").rpartition("#request-")[2]

threading.Thread(target=HTTPServer(("127.0.0.1", 18910), Tinker).serve_forever, daemon=True).start()
with tempfile.TemporaryDirectory() as tmp:
    path = os.path.join(tmp, "d.db")
    env = dict(os.environ, TENKTS_API_URL="http://127.0.0.1:18910", DELETION_DB=path,
               LISTEN_PORT="18911", RATE_LIMIT_PER_HOUR="3")
    service = os.path.join(os.path.dirname(os.path.abspath(__file__)), "subscribe_service.py")
    p = subprocess.Popen([sys.executable, "-I", service], env=env, stderr=subprocess.DEVNULL)
    try:
        time.sleep(1)
        assert post("a@b.co", "nope") == "wrong"
        assert not os.path.exists(path)
        assert post("A@b.co", " right ") == "received"
        assert seen[-1] == ("/v1/auth/logout", "Bearer t1")
        assert post("a@b.co", " right ") == "received"
        assert post("a@b.co", " right ") == "limited"
        db = sqlite3.connect(path)
        assert [r[0] for r in db.execute("SELECT email FROM deletion_requests")] == ["a@b.co"]
        db.close()
        with open(path, "rb") as f:
            assert b" right " not in f.read()
    finally:
        p.terminate()
        p.wait()
print("delete-account tests passed")
