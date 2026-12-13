#!/usr/bin/env python3
"""Signup and account deletion endpoints for tinker.click.

Receives the email from the landing page and forwards it to a Mautic form
server-side, so the Mautic URL and form ID stay out of the browser.

Responds with JSON when the request asks for it (the fetch() path in app.js),
otherwise redirects back to the landing page (the no-JS path).

POST /delete-request (the form on /delete-account/) checks the email and password
by signing in to the Tinker server, signs out again, and records the email in a
SQLite database for the account to be deleted later. The password is never stored
or logged.

Standard library only. Listens on loopback; nginx proxies both addresses to it
and sets X-Real-IP.
"""

import email.parser
import email.policy
import json
import logging
import os
import re
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

log = logging.getLogger("tinker-subscribe")

MAX_BODY = 16 * 1024
EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def load_config():
    env = os.environ.get
    return {
        "mautic_url": env("MAUTIC_URL", "").rstrip("/"),
        "mautic_form_id": int(env("MAUTIC_FORM_ID", "0")),
        "mautic_form_name": env("MAUTIC_FORM_NAME", ""),
        "mautic_email_field": env("MAUTIC_EMAIL_FIELD", "email"),
        "timeout": int(env("MAUTIC_TIMEOUT", "10")),
        "rate_limit_per_hour": int(env("RATE_LIMIT_PER_HOUR", "10")),
        "trust_proxy_headers": env("TRUST_PROXY_HEADERS", "1") == "1",
        "redirect_to": env("REDIRECT_TO", "/"),
        "tenkts_api_url": env("TENKTS_API_URL", "https://app.tinker.click").rstrip("/"),
        # systemd sets STATE_DIRECTORY from the unit's StateDirectory=
        "deletion_db": env("DELETION_DB") or os.path.join(
            env("STATE_DIRECTORY", "/var/lib/tinker-subscribe"), "deletion-requests.db"),
        "host": env("LISTEN_HOST", "127.0.0.1"),
        "port": int(env("LISTEN_PORT", "8791")),
    }


class RateLimiter:
    """In-memory sliding window per IP (single process, so no file locking)."""

    def __init__(self, per_hour):
        self.per_hour = per_hour
        self.hits = {}
        self.lock = threading.Lock()

    def limited(self, ip):
        if self.per_hour <= 0:
            return False
        now = time.time()
        with self.lock:
            if len(self.hits) > 10000:  # keep memory bounded
                self.hits = {k: v for k, v in self.hits.items() if v and v[-1] > now - 3600}
            recent = [t for t in self.hits.get(ip, []) if t > now - 3600]
            if len(recent) >= self.per_hour:
                self.hits[ip] = recent
                return True
            recent.append(now)
            self.hits[ip] = recent
            return False


def parse_form(content_type, raw):
    """Parses urlencoded and multipart/form-data bodies into {name: first value}."""
    ctype = (content_type or "").lower()
    if ctype.startswith("multipart/form-data"):
        msg = email.parser.BytesParser(policy=email.policy.HTTP).parsebytes(
            b"Content-Type: " + content_type.encode() + b"\r\n\r\n" + raw
        )
        out = {}
        if msg.is_multipart():
            for part in msg.iter_parts():
                name = part.get_param("name", header="content-disposition")
                if name and name not in out and part.get_filename() is None:
                    out[name] = part.get_content()
        return out
    parsed = urllib.parse.parse_qs(raw.decode("utf-8", "replace"), keep_blank_values=True)
    return {k: v[0] for k, v in parsed.items() if v}


def valid_email(email):
    return 0 < len(email) <= 254 and EMAIL_RE.match(email) is not None


def submit_to_mautic(config, email, ip):
    """Posts to Mautic's public form endpoint, as an embedded Mautic form would."""
    form_id = config["mautic_form_id"]
    url = f"{config['mautic_url']}/form/submit?formId={form_id}"
    fields = {
        f"mauticform[{config['mautic_email_field']}]": email,
        "mauticform[formId]": str(form_id),
        "mauticform[return]": "",
        "mauticform[messenger]": "1",
    }
    if config["mautic_form_name"]:
        fields["mauticform[formName]"] = config["mautic_form_name"]

    req = urllib.request.Request(
        url,
        data=urllib.parse.urlencode(fields).encode(),
        method="POST",
        headers={
            "X-Requested-With": "XMLHttpRequest",  # ask Mautic for a JSON reply
            "Accept": "application/json",
            # Lets Mautic record the visitor's IP (Mautic must trust this server as a proxy).
            "X-Forwarded-For": ip,
            "User-Agent": "tinker.click-signup/2.0 (+https://tinker.click)",
        },
    )
    # Don't follow redirects: a 3xx is treated as failure, as in the PHP version.
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        with opener.open(req, timeout=config["timeout"]) as resp:
            status, body = resp.status, resp.read(1 << 20)
    except urllib.error.HTTPError as e:
        log.error("Mautic responded HTTP %s: %s", e.code, e.read(500).decode("utf-8", "replace"))
        return False
    except (urllib.error.URLError, OSError) as e:
        log.error("Mautic request failed: %s", e)
        return False

    if not 200 <= status < 400:
        log.error("Mautic responded HTTP %s: %s", status, body[:500])
        return False
    try:
        data = json.loads(body)
    except ValueError:
        return True
    # The AJAX reply is JSON; a failed validation comes back with success = 0.
    if isinstance(data, dict) and "success" in data and not data["success"]:
        log.error("Mautic rejected submission: %s", body[:500])
        return False
    return True


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def check_password(config, email, password, ip):
    """Signs in to the Tinker server and straight out again.

    Returns "ok", "wrong", "limited" or "error".
    """
    api = config["tenkts_api_url"]
    headers = {"User-Agent": "tinker.click-delete-account/1.0", "X-Forwarded-For": ip}
    opener = urllib.request.build_opener(_NoRedirect)
    req = urllib.request.Request(
        api + "/v1/auth/password",
        data=json.dumps({"email": email, "password": password}).encode(),
        method="POST",
        headers=dict(headers, **{"Content-Type": "application/json"}),
    )
    try:
        with opener.open(req, timeout=config["timeout"]) as resp:
            token = json.loads(resp.read(1 << 20))["token"]
    except urllib.error.HTTPError as e:
        if e.code == 401:
            return "wrong"
        if e.code == 429:
            return "limited"
        log.error("Tinker server responded HTTP %s to a sign-in", e.code)
        return "error"
    except (OSError, ValueError, KeyError, TypeError) as e:
        log.error("Tinker server sign-in failed: %s", type(e).__name__)
        return "error"

    out = urllib.request.Request(
        api + "/v1/auth/logout", data=b"", method="POST",
        headers=dict(headers, Authorization="Bearer " + token),
    )
    try:
        opener.open(out, timeout=config["timeout"]).close()
    except OSError as e:
        log.warning("could not end the session: %s", type(e).__name__)
    return "ok"


def save_deletion_request(path, email):
    """Records the request; asking again keeps the first date."""
    try:
        db = sqlite3.connect(path, timeout=10)
        try:
            with db:
                db.execute(
                    "CREATE TABLE IF NOT EXISTS deletion_requests ("
                    "email TEXT PRIMARY KEY, requested_at TEXT NOT NULL DEFAULT (datetime('now')))"
                )
                db.execute("INSERT OR IGNORE INTO deletion_requests (email) VALUES (?)", (email,))
        finally:
            db.close()
    except sqlite3.Error as e:
        log.error("could not save a deletion request to %s: %s", path, e)
        return False
    return True


# What the form can come to: HTTP status, and the message for a JSON caller. A browser
# without JSON is sent to /delete-account/#request-<name>, where the page says the same.
DELETION_RESULTS = {
    "received": (200, ""),
    "wrong": (401, "Wrong email or password."),
    "limited": (429, "Too many attempts. Please try again later."),
    "failed": (502, "Something went wrong. Please try again."),
}


def make_handler(config, limiter, deletion_limiter):
    class Handler(BaseHTTPRequestHandler):
        server_version = "tinker-subscribe"
        sys_version = ""

        def log_message(self, fmt, *args):
            log.info("%s %s", self.client_address[0], fmt % args)

        def client_ip(self):
            if config["trust_proxy_headers"]:
                real = self.headers.get("X-Real-IP", "").strip()
                if real:
                    return real
            return self.client_address[0]

        def wants_json(self):
            return "application/json" in self.headers.get("Accept", "")

        def respond(self, status, ok, message=""):
            if self.wants_json():
                body = json.dumps({"ok": ok, "message": message}, ensure_ascii=False).encode()
                self.send_response(status)
                self.send_header("Content-Type", "application/json; charset=utf-8")
                self.send_header("Cache-Control", "no-store")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            to = config["redirect_to"]
            to += ("&" if "?" in to else "?") + (
                "subscribed=1" if ok else "error=" + urllib.parse.quote(message, safe="")
            )
            self.send_response(303)
            self.send_header("Location", to)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def do_GET(self):
            self.send_response(405)
            self.send_header("Allow", "POST")
            self.send_header("Content-Length", "0")
            self.end_headers()

        do_HEAD = do_PUT = do_DELETE = do_PATCH = do_GET

        def deletion_result(self, name):
            status, message = DELETION_RESULTS[name]
            if self.wants_json():
                return self.respond(status, name == "received", message)
            self.send_response(303)
            self.send_header("Location", "/delete-account/#request-" + name)
            self.send_header("Content-Length", "0")
            self.end_headers()

        def request_deletion(self, form):
            email = str(form.get("email", "")).strip().lower()
            password = str(form.get("password", ""))  # as typed: spaces count
            if not valid_email(email) or not password:
                return self.deletion_result("wrong")
            ip = self.client_ip()
            if deletion_limiter.limited(ip):
                return self.deletion_result("limited")
            checked = check_password(config, email, password, ip)
            if checked == "ok" and save_deletion_request(config["deletion_db"], email):
                return self.deletion_result("received")
            self.deletion_result(checked if checked in ("wrong", "limited") else "failed")

        def do_POST(self):
            path = self.path.split("?", 1)[0]
            if path not in ("/subscribe.php", "/delete-request"):
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            try:
                length = int(self.headers.get("Content-Length", "0"))
            except ValueError:
                length = -1
            if length < 0 or length > MAX_BODY:
                return self.respond(413, False, "Request too large.")
            try:
                form = parse_form(self.headers.get("Content-Type"), self.rfile.read(length))
            except Exception:
                log.exception("could not parse request body")
                form = {}
            if path == "/delete-request":
                return self.request_deletion(form)
            field = lambda name: str(form.get(name, "")).strip()

            # Bots fill every field; humans never see this one. Pretend it worked.
            if field("website"):
                return self.respond(200, True)

            email = field("email")
            if not valid_email(email):
                return self.respond(422, False, "Please enter a valid email address.")

            ip = self.client_ip()
            if limiter.limited(ip):
                return self.respond(429, False, "Too many attempts. Please try again later.")

            if not config["mautic_url"] or config["mautic_form_id"] <= 0:
                log.error("Mautic is not configured; dropping signup.")
                return self.respond(503, False, "Signups are not open yet. Please try again soon.")

            if not submit_to_mautic(config, email, ip):
                return self.respond(502, False, "Something went wrong. Please try again.")
            self.respond(200, True)

    return Handler


def main():
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    config = load_config()
    limiter = RateLimiter(config["rate_limit_per_hour"])
    deletion_limiter = RateLimiter(config["rate_limit_per_hour"])
    handler = make_handler(config, limiter, deletion_limiter)
    server = ThreadingHTTPServer((config["host"], config["port"]), handler)
    server.daemon_threads = True
    log.info("listening on %s:%s", config["host"], config["port"])
    server.serve_forever()


if __name__ == "__main__":
    main()
