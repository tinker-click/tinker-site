#!/usr/bin/env python3
"""Serves the apps people publish from Tinker at tinker.click/<handle>/<name>.

The apps live on the Tinker server (tenkts-server). This service fetches a
published page from it, keeps it for a few seconds, and serves three things:

  /<handle>/<name>              a small wrapper page that holds the app in a sandboxed iframe
  /<handle>/<name>/raw          the app itself, with Tinker's runtime in front of it
  /<handle>/<name>/~f/<sha256>  a picture of the page, passed on from the Tinker server

A page's shared data (bookings, sign-ups, answers) lives on GUN: the Tinker server names its
space with `gun` in the page, the wrapper loads public/_tinker/gun-visitor.js, which talks to
the super node the server names, and the wrapper's CSP lets it connect there and nowhere else.

An app is someone else's code, so it never runs on tinker.click's own origin: the
iframe has no allow-same-origin, and /raw also carries a CSP sandbox header, so
opening it directly is sandboxed too. The wrapper (public/_tinker/host.js) answers
the few things an app asks its host for, such as saving its data in the visitor's
browser; everything that needs the owner's computer is refused.

Standard library only. Listens on loopback; nginx proxies to it and sets X-Real-IP.
"""

import base64
import binascii
import html
import json
import logging
import os
import re
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

log = logging.getLogger("tinker-pages")

HANDLE_RE = re.compile(r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
SLUG_RE = re.compile(r"^[A-Za-z0-9_-]{1,60}$")
PATH_RE = re.compile(r"^/([^/]+)/([^/]+?)(/raw)?/?$")
# A picture of a page, by the SHA-256 of its bytes: /<handle>/<name>/~f/<sha256>.
FILE_RE = re.compile(r"^/([^/]+)/([^/]+)/~f/([0-9a-f]{64})$")
MAX_PICTURE = 10 * 1024 * 1024  # the server's limit for one picture (site_files::MAX_FILE)
MAX_PAGE = 12 * 1024 * 1024  # the server caps a page at 8 MB; JSON escaping adds a little
CACHE_MAX = 500
CACHE_BYTES = 128 * 1024 * 1024  # pages with pictures are big: the cache is bounded by size too
HERE = os.path.dirname(os.path.abspath(__file__))

SANDBOX = "allow-scripts allow-forms allow-modals allow-popups allow-downloads"

WRAPPER_CSP = (
    "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; frame-src 'self'; connect-src 'self'; "
    "img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
)
# The app's own page: sandboxed even when opened directly, never same-origin.
RAW_CSP = "sandbox " + SANDBOX

# The pictures of a page, as the desktop's Publish dialog lists them: one JSON block at the
# end of the page. It is cut out of the app and handed to the wrapper, which answers the
# app's tinker.files, tinker.folder and tinker.fetch calls from it (public/_tinker/host.js).
# A picture is in the block itself (`data`, base64: pages published before the server kept
# pictures), or named by the SHA-256 of its bytes (`sha256`): the server keeps it and this
# service passes it on at /<handle>/<name>/~f/<sha256>. Besides stored pictures (`files`),
# a page may carry pictures the app showed from shared folders (`folders`) and from the
# web (`fetched`); the server always keeps those.
BUNDLE_MARKER = '<script type="application/json" id="tinker-files">'
BUNDLE_MIMES = ("image/png", "image/jpeg", "image/gif", "image/webp")
BUNDLE_MAX_FILES = 200  # the server's limit for one page (site_files::MAX_PAGE_FILES)
SHA_RE = re.compile(r"^[0-9a-f]{64}$")

# Shared data on GUN: the page's space and the super node, as the Tinker server gives them.
GUN_PUB_RE = re.compile(r"^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{43}$")
GUN_UID_RE = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
LOCAL_HOSTS = ("localhost", "127.0.0.1", "::1")  # where a ws:// relay is allowed (development)


def gun_space(raw):
    """(the space as safe JSON text, the relay's websocket origin), or (None, None).

    Only the fields we know, checked: the relay must be https/wss (ws/http only on this
    machine, for development), and is given to the browser as a websocket address."""
    if not isinstance(raw, dict):
        return None, None
    owner, uid, relay, arbiter = raw.get("owner"), raw.get("uid"), raw.get("relay"), raw.get("arbiter")
    if not (isinstance(owner, str) and GUN_PUB_RE.match(owner) and isinstance(uid, str) and GUN_UID_RE.match(uid)):
        return None, None
    if arbiter is not None and not (isinstance(arbiter, str) and GUN_PUB_RE.match(arbiter)):
        return None, None
    try:
        u = urllib.parse.urlsplit(relay if isinstance(relay, str) else "")
    except ValueError:
        return None, None
    scheme = {"https": "wss", "wss": "wss", "http": "ws", "ws": "ws"}.get(u.scheme)
    host = (u.hostname or "").lower()
    if not scheme or not host or u.username or u.password or u.query or u.fragment:
        return None, None
    if scheme == "ws" and host not in LOCAL_HOSTS:
        return None, None
    netloc = u.netloc.lower()
    if not re.match(r"^[a-z0-9.\-\[\]:]+$", netloc):
        return None, None
    origin = f"{scheme}://{netloc}"
    path = u.path if re.match(r"^[A-Za-z0-9/_.-]*$", u.path or "") else None
    if path is None:
        return None, None
    text = json.dumps({"owner": owner, "uid": uid, "relay": origin + (path or "/gun"), "arbiter": arbiter},
                      separators=(",", ":"))
    return text.replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026"), origin


def wrapper_csp(gun_origin=None):
    """The wrapper's CSP; a GUN page may also open a websocket to its super node."""
    if not gun_origin:
        return WRAPPER_CSP
    return WRAPPER_CSP.replace("connect-src 'self';", f"connect-src 'self' {gun_origin};")


def _sha(f):
    sha = f.get("sha256")
    if not (isinstance(sha, str) and SHA_RE.match(sha)):
        raise ValueError("no sha256")
    return sha


def _text(v, most):
    if not isinstance(v, str) or not v or len(v) > most:
        raise ValueError("bad text")
    return v


def _picture_mime(f):
    mime = f["mime"]
    if mime not in BUNDLE_MIMES:
        raise ValueError("not a picture")
    return mime


def _clean_file(f):
    """A stored picture: in the block (`data`) or kept by the server (`sha256`)."""
    out = {
        "id": int(f["id"]),
        "name": str(f.get("name", ""))[:200],
        "mime": _picture_mime(f),
        "size": int(f.get("size", 0)),
        "created_at": int(f.get("created_at", 0)),
    }
    if "data" in f:
        data = f["data"]
        if not isinstance(data, str):
            raise ValueError("bad data")
        base64.b64decode(data, validate=True)
        out["data"] = data
    else:
        out["sha256"] = _sha(f)
    return out


def _clean_folder(f):
    """A picture from a shared folder: the folder's name and its path there."""
    path = _text(f["path"], 500)
    if path.startswith("/") or "\\" in path or any(p in ("", ".", "..") for p in path.split("/")):
        raise ValueError("bad path")
    return {
        "folder": _text(f["folder"], 100),
        "path": path,
        "mime": _picture_mime(f),
        "size": int(f.get("size", 0)),
        "modified": int(f.get("modified", 0)),
        "sha256": _sha(f),
    }


def _clean_fetched(f):
    """A picture the app fetched from the web: its address, as the app asked for it."""
    url = _text(f["url"], 2000)
    if urllib.parse.urlsplit(url).scheme not in ("http", "https"):
        raise ValueError("not a web address")
    return {"url": url, "mime": _picture_mime(f), "sha256": _sha(f)}


def split_bundle(page_html):
    """(the app without its bundle block, the bundle as safe JSON text or None).

    The bundle comes from whoever published, so it is parsed and written out again with
    only the fields and picture types we know, and with <, > and & escaped: it can
    never end the script block it is placed in, whatever was sent. At most
    BUNDLE_MAX_FILES pictures in all; one bad entry does not cost the others."""
    at = page_html.rfind(BUNDLE_MARKER)
    if at < 0:
        return page_html, None
    end = page_html.find("</script>", at)
    if end < 0:
        return page_html[:at], None
    body = page_html[at + len(BUNDLE_MARKER):end]
    rest = page_html[:at] + page_html[end + len("</script>"):]
    try:
        raw = json.loads(body)
    except ValueError:
        return rest, None
    if not isinstance(raw, dict):
        return rest, None
    clean = {}
    room = BUNDLE_MAX_FILES
    for kind, tidy in (("files", _clean_file), ("folders", _clean_folder), ("fetched", _clean_fetched)):
        entries = raw.get(kind)
        if not isinstance(entries, list):
            continue
        kept = []
        for f in entries:
            if not room:
                break
            try:
                kept.append(tidy(f))
                room -= 1
            except (ValueError, KeyError, TypeError, AttributeError, binascii.Error):
                continue  # one bad entry does not cost the others
        if kept:
            clean[kind] = kept
    if not clean:
        return rest, None
    text = json.dumps(clean, separators=(",", ":"))
    return rest, text.replace("<", "\\u003c").replace(">", "\\u003e").replace("&", "\\u0026")


def bundle_shas(bundle):
    """The pictures a page's bundle names by SHA-256: the only ones /~f/ passes on for it."""
    if not bundle:
        return frozenset()
    raw = json.loads(bundle)
    return frozenset(f["sha256"] for kind in ("files", "folders", "fetched") for f in raw.get(kind, []) if "sha256" in f)


COMMON_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
}


def load_config():
    env = os.environ.get
    return {
        "api": env("TENKTS_API_URL", "https://app.tinker.click").rstrip("/"),
        "ttl": float(env("PAGE_CACHE_SECONDS", "30")),
        "timeout": int(env("API_TIMEOUT", "8")),
        "report_email": env("REPORT_EMAIL", ""),
        "trust_proxy_headers": env("TRUST_PROXY_HEADERS", "1") == "1",
        "host": env("LISTEN_HOST", "127.0.0.1"),
        "port": int(env("PAGES_PORT", "8792")),
        # Local development only: also serve public/_tinker from this folder (nginx does it in production).
        "static_dir": env("STATIC_DIR", ""),
    }


def read_runtime(base=HERE):
    """The same runtime files the desktop app puts in front of an app."""
    def read(name):
        with open(os.path.join(base, "runtime", name), encoding="utf-8") as f:
            return f.read()

    css = read("widget_runtime.css") + read("widget_kit.css")
    return css, read("widget_runtime.js"), read("widget_kit.js"), read("openui_renderer.js")


# An OpenUI app keeps its program in this block (TenKts core/src/openui.rs); without the
# renderer nothing reads it and the page is blank.
OPENUI_MARK = '<script type="text/openui" id="openui-src">'


def inject_prelude(page, prelude):
    """Put `prelude` at the top of <head> (a port of widgets.rs inject_prelude)."""
    lower = page.lower()
    doctype = "" if lower.lstrip().startswith("<!doctype") else "<!doctype html>"
    for tag in ("<head", "<html"):
        start = lower.find(tag)
        if start < 0:
            continue
        rel = lower[start:].find(">")
        if rel < 0:
            continue
        at = start + rel + 1
        before, after = page[:at], page[at:]
        if tag == "<head":
            return f"{doctype}{before}{prelude}{after}"
        return f"{doctype}{before}<head>{prelude}</head>{after}"
    return f"<!doctype html><html><head>{prelude}</head><body>{page}</body></html>"


def safe_script(js):
    # A script body must not be able to close its own element.
    return js.replace("</script", "<\\/script")


def app_document(page_html, runtime):
    css, runtime_js, kit_js, openui_js = runtime
    prelude = (
        '<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">'
        f"<style>{css}</style><script>{safe_script(runtime_js)}</script>"
        f"<script>{safe_script(kit_js)}</script>"
    )
    if OPENUI_MARK in page_html:
        prelude += f"<script>{safe_script(openui_js)}</script>"
    return inject_prelude(page_html, prelude)


# The Tinker tile in the top left of every published page, unless the server says not to.
CORNER = (
    '<a id="corner" href="/" title="Created with Tinker.Click"><picture>'
    '<source srcset="/_tinker/tinker-icon-dark.png" media="(prefers-color-scheme: dark)">'
    '<img src="/_tinker/tinker-icon-white.png" width="40" height="40" alt="Created with Tinker.Click"></picture></a>\n'
)


def wrapper_document(handle, slug, title, report_email, bundle=None, gun=None, badge=True):
    """The page around the app. `badge` is the Tinker tile in the corner: the server says
    `"badge": false` in a page when its `badge` capability is off."""
    key = f"{handle}/{slug}"
    shown = html.escape(title or slug)
    report = ""
    if report_email:
        subject = urllib.parse.quote(f"Report: tinker.click/{key}")
        report = f'<footer id="report"><a href="mailto:{html.escape(report_email)}?subject={subject}">Report this page</a></footer>'
    corner = CORNER if badge else ""
    data = f'<script type="application/json" id="tinker-files">{bundle}</script>\n' if bundle else ""
    if gun:
        data += (
            f'<script type="application/json" id="tinker-gun">{gun}</script>\n'
            '<script src="/_tinker/gun/gun.js?v=d5aab03917"></script>\n'
            '<script src="/_tinker/gun/sea.js?v=9718dd5d1f"></script>\n'
            '<script src="/_tinker/gun/radix.js?v=d22a416342"></script>\n'
            '<script src="/_tinker/gun/radisk.js?v=d2cd92bb98"></script>\n'
            '<script src="/_tinker/gun/store.js?v=4073bfcf13"></script>\n'
            '<script src="/_tinker/gun/rindexed.js?v=feca46b114"></script>\n'
            '<script type="module" src="/_tinker/gun-visitor.js?v=d821b6fd5b"></script>\n'
        )
    return f"""<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>{shown} · Tinker.Click</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/_tinker/wrapper.css?v=e6aaf558ee">
</head>
<body data-key="{html.escape(key)}">
{corner}<iframe id="app" data-src="/{html.escape(key)}/raw" title="{shown}" sandbox="{SANDBOX}"></iframe>
{report}
{data}<script src="/_tinker/host.js?v=a81480281d"></script>
</body>
</html>
"""


TRY_AGAIN = """<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Try again · Tinker.Click</title><link rel="stylesheet" href="/_tinker/wrapper.css?v=e6aaf558ee"></head>
<body class="missing"><main><h1>Try again</h1>
<p>This page can't be loaded right now. Please try again in a moment.</p>
<p><a href="/">Back to tinker.click</a></p></main></body></html>
"""


NOT_FOUND = """<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Not found · Tinker.Click</title><link rel="stylesheet" href="/_tinker/wrapper.css?v=e6aaf558ee"></head>
<body class="missing"><main><h1>Nothing here</h1>
<p>This page isn't published, or its owner took it down.</p>
<p><a href="/">Back to tinker.click</a></p></main></body></html>
"""


class PageCache:
    """Published pages fetched from the Tinker server, kept for `ttl` seconds.

    A page that is not there is kept too (shorter), so a crowd asking for a name
    that does not exist cannot turn into a crowd asking the Tinker server."""

    def __init__(self, config):
        self.config = config
        self.items = {}
        self.lock = threading.Lock()

    def get(self, handle, slug):
        """The page as a dict, None when it is not published. Raises OSError when the
        Tinker server cannot be reached and nothing usable is cached."""
        key = (handle, slug.lower())
        now = time.time()
        with self.lock:
            hit = self.items.get(key)
        if hit and hit[0] > now:
            return hit[1]
        try:
            page = self._fetch(handle, slug)
        except OSError:
            if hit:  # serve the old copy while the server is away
                return hit[1]
            raise
        ttl = self.config["ttl"] if page else min(self.config["ttl"], 10)
        size = len(page["html"]) + len(page.get("bundle") or "") if page else 0
        with self.lock:
            used = sum(v[2] for v in self.items.values())
            if len(self.items) >= CACHE_MAX or used + size > CACHE_BYTES:
                self.items = {k: v for k, v in self.items.items() if v[0] > now}
                used = sum(v[2] for v in self.items.values())
                if len(self.items) >= CACHE_MAX or used + size > CACHE_BYTES:
                    self.items.clear()
            self.items[key] = (now + ttl, page, size)
        return page

    def _fetch(self, handle, slug):
        url = "{}/v1/site/{}/{}".format(
            self.config["api"], urllib.parse.quote(handle, safe=""), urllib.parse.quote(slug, safe="")
        )
        req = urllib.request.Request(
            url, headers={"Accept": "application/json", "User-Agent": "tinker.click-pages/1.0"}
        )
        try:
            with urllib.request.urlopen(req, timeout=self.config["timeout"]) as resp:
                body = resp.read(MAX_PAGE + 1)
        except urllib.error.HTTPError as e:
            if e.code == 404:
                return None
            log.error("Tinker server answered HTTP %s for %s", e.code, url)
            raise OSError(f"HTTP {e.code}") from e
        except urllib.error.URLError as e:
            log.error("Tinker server request failed: %s", e)
            raise OSError(str(e)) from e
        if len(body) > MAX_PAGE:
            log.error("page too large: %s", url)
            return None
        try:
            page = json.loads(body)
        except ValueError:
            raise OSError("bad JSON") from None
        if not isinstance(page, dict) or not isinstance(page.get("html"), str):
            raise OSError("unexpected reply")
        page["html"], page["bundle"] = split_bundle(page["html"])
        page["shas"] = bundle_shas(page["bundle"])
        page["gun"], page["gun_origin"] = gun_space(page.get("gun"))
        return page


def make_handler(config, cache, runtime):
    class Handler(BaseHTTPRequestHandler):
        server_version = "tinker-pages"
        sys_version = ""

        def log_message(self, fmt, *args):
            log.info("%s %s", self.client_address[0], fmt % args)

        def send(self, status, body, ctype="text/html; charset=utf-8", headers=None, head=False):
            data = body.encode("utf-8")
            self.send_response(status)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            for k, v in {**COMMON_HEADERS, **(headers or {})}.items():
                self.send_header(k, v)
            self.end_headers()
            if not head:
                self.wfile.write(data)

        def do_GET(self, head=False):
            parts = urllib.parse.urlsplit(self.path)
            path = parts.path
            if config["static_dir"] and path.startswith("/_tinker/"):
                return self.static(path, head)
            f = FILE_RE.match(path)
            if f:
                return self.picture(f.group(1), f.group(2), f.group(3), head)
            m = PATH_RE.match(path)
            if not m or not HANDLE_RE.match(m.group(1)) or not SLUG_RE.match(m.group(2)):
                return self.send(404, NOT_FOUND, headers={"Content-Security-Policy": WRAPPER_CSP}, head=head)
            handle, slug, raw = m.group(1), m.group(2), bool(m.group(3))
            try:
                page = cache.get(handle, slug)
            except OSError:
                return self.send(
                    502,
                    TRY_AGAIN,
                    headers={"Cache-Control": "no-store", "Content-Security-Policy": WRAPPER_CSP},
                    head=head,
                )
            if page is None:
                return self.send(
                    404, NOT_FOUND,
                    headers={"Cache-Control": "no-store", "Content-Security-Policy": WRAPPER_CSP}, head=head,
                )
            cache_control = {"Cache-Control": f"public, max-age={int(config['ttl'])}"}
            if raw:
                return self.send(
                    200, app_document(page["html"], runtime),
                    headers={**cache_control, "Content-Security-Policy": RAW_CSP}, head=head,
                )
            self.send(
                200,
                wrapper_document(
                    page.get("handle", handle), page.get("slug", slug), page.get("title", ""),
                    config["report_email"], page.get("bundle"), page.get("gun"),
                    page.get("badge") is not False,
                ),
                headers={**cache_control, "Content-Security-Policy": wrapper_csp(page.get("gun_origin"))}, head=head,
            )

        def picture(self, handle, slug, sha, head):
            """A picture of a published page, passed on from the Tinker server. Only one the
            page's bundle names: a page that is not published, or a name it does not list,
            never reaches the server."""
            missing = {"Cache-Control": "no-store", "Content-Security-Policy": WRAPPER_CSP}
            if not HANDLE_RE.match(handle) or not SLUG_RE.match(slug):
                return self.send(404, "", headers=missing, head=head)
            try:
                page = cache.get(handle, slug)
            except OSError:
                return self.send(502, "", headers=missing, head=head)
            if page is None or sha not in page.get("shas", ()):
                return self.send(404, "", headers=missing, head=head)
            url = "{}/v1/site/{}/{}/files/{}".format(
                config["api"], urllib.parse.quote(handle, safe=""), urllib.parse.quote(slug, safe=""), sha
            )
            req = urllib.request.Request(url, headers={"User-Agent": "tinker.click-pages/1.0"})
            try:
                resp = urllib.request.urlopen(req, timeout=config["timeout"])
            except urllib.error.HTTPError as e:
                if e.code != 404:
                    log.error("Tinker server answered HTTP %s for %s", e.code, url)
                return self.send(404 if e.code == 404 else 502, "", headers=missing, head=head)
            except urllib.error.URLError as e:
                log.error("Tinker server request failed: %s", e)
                return self.send(502, "", headers=missing, head=head)
            with resp:
                ctype = (resp.headers.get("Content-Type") or "").split(";")[0].strip().lower()
                data = resp.read(MAX_PICTURE + 1)
            if ctype not in BUNDLE_MIMES or len(data) > MAX_PICTURE:
                log.error("not a picture, or too large: %s", url)
                return self.send(502, "", headers=missing, head=head)
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            # Its name is its hash, so it never changes; kept a day, so a page taken down
            # stops being served from caches soon after.
            self.send_header("Cache-Control", "public, max-age=86400")
            self.send_header("Content-Security-Policy", "default-src 'none'; sandbox")
            self.send_header("Cross-Origin-Resource-Policy", "cross-origin")
            for k, v in COMMON_HEADERS.items():
                self.send_header(k, v)
            self.end_headers()
            if not head:
                self.wfile.write(data)

        def static(self, path, head):
            name = os.path.basename(path)
            sub = "gun" if path.startswith("/_tinker/gun/") else ""
            full = os.path.join(config["static_dir"], "_tinker", sub, name)
            if not os.path.isfile(full):
                return self.send(404, "", head=head)
            ctype = {".js": "text/javascript", ".css": "text/css", ".png": "image/png"}.get(
                os.path.splitext(name)[1], "application/octet-stream"
            )
            with open(full, "rb") as f:
                data = f.read()
            self.send_response(200)
            self.send_header("Content-Type", ctype)
            self.send_header("Content-Length", str(len(data)))
            for k, v in COMMON_HEADERS.items():
                self.send_header(k, v)
            self.end_headers()
            if not head:
                self.wfile.write(data)

        def do_HEAD(self):
            self.do_GET(head=True)

        def _refuse(self):
            self.send_response(405)
            self.send_header("Allow", "GET, HEAD")
            self.send_header("Content-Length", "0")
            self.end_headers()

        do_POST = do_PUT = do_DELETE = do_PATCH = _refuse

    return Handler


def main():
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    config = load_config()
    server = ThreadingHTTPServer(
        (config["host"], config["port"]), make_handler(config, PageCache(config), read_runtime())
    )
    server.daemon_threads = True
    log.info("listening on %s:%s, pages from %s", config["host"], config["port"], config["api"])
    server.serve_forever()


if __name__ == "__main__":
    main()
