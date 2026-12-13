"""Tests for pages_service.py: run with `python service/test_pages.py`."""
import base64, hashlib, json, os, subprocess, sys, threading, time, urllib.error, urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer

HERE = os.path.dirname(os.path.abspath(__file__))
hits = []
PAGES = {
    ("ann", "mygameofpong"): {
        "handle": "ann", "slug": "MyGameOfPong", "title": "Pong <b>&", "published_at": 1,
        "html": "<!doctype html><html><head><title>x</title></head><body><script>window.pong=1</script></body></html>",
    },
    ("ann", "bare"): {"handle": "ann", "slug": "bare", "title": "Bare", "html": "<p>hi</p>", "published_at": 1},
    # the server's `badge` capability is off: no Tinker tile in the corner
    ("ann", "nobadge"): {"handle": "ann", "slug": "nobadge", "title": "Plain", "html": "<p>hi</p>", "published_at": 1, "badge": False},
}


PNG = base64.b64encode(b"\x89PNG\r\n\x1a\n-pretend-").decode()


def bundle(files):
    return '<script type="application/json" id="tinker-files">' + json.dumps({"files": files}).replace("<", "\\u003c") + "</script>"


PAGES[("ann", "pics")] = {
    "handle": "ann", "slug": "pics", "title": "Pics", "published_at": 1,
    "html": "<p>gallery</p>" + bundle([
        {"id": 7, "name": "cat</script><script>alert(1)</script>.png", "mime": "image/png", "size": 12, "created_at": 5, "data": PNG},
        {"id": 8, "name": "evil.html", "mime": "text/html", "size": 3, "created_at": 5, "data": PNG},
        {"id": 9, "name": "bad.png", "mime": "image/png", "size": 3, "created_at": 5, "data": "***not base64***"},
    ]),
}
PAGES[("ann", "rawpics")] = {  # a hostile publisher who did not escape: the block is cut short and dropped
    "handle": "ann", "slug": "rawpics", "title": "Raw", "published_at": 1,
    "html": "<p>y</p>" + '<script type="application/json" id="tinker-files">' + json.dumps({"files": [{"id": 1, "name": "</script><script>alert(2)</script>", "mime": "image/png", "size": 1, "created_at": 1, "data": PNG}]}) + "</script>",
}
OWNER = "PowQqzMVPdcYScnt1bBe60WqYVt9G5_Hbu8hjuquwAs.IpTHX7GhwDKXg2bPgfWsXJwxMXUrOqSgeW4x5taZWyI"
ARBITER = "un258CW9n4yWnB-C7sOBRR-9A1PsFXLN9E-mSAU5_2s.IzffNpSuMxzeTuPeecaeSLDCPyVEDqh0ZH4qUEzDN70"
PAGES[("ann", "ongun")] = {  # shared data on GUN: the server names the space and the super node
    "handle": "ann", "slug": "ongun", "title": "Party", "published_at": 1, "html": "<p>party</p>",
    "gun": {"owner": OWNER, "uid": "app1", "relay": "https://tinker.click/gun", "arbiter": ARBITER},
}
PAGES[("ann", "badgun")] = {  # values that must never reach the page or its CSP
    "handle": "ann", "slug": "badgun", "title": "Bad", "published_at": 1, "html": "<p>x</p>",
    "gun": {"owner": OWNER, "uid": "app1", "relay": "wss://evil.example/gun'; script-src *", "arbiter": ARBITER},
}
PAGES[("ann", "plaingun")] = {  # a plain ws:// relay is only for development on this machine
    "handle": "ann", "slug": "plaingun", "title": "Plain", "published_at": 1, "html": "<p>x</p>",
    "gun": {"owner": OWNER, "uid": "app1", "relay": "ws://relay.example/gun", "arbiter": None},
}
PAGES[("ann", "form")] = {  # an OpenUI app: the interface is a program, read by the renderer
    "handle": "ann", "slug": "form", "title": "Form", "published_at": 1,
    "html": '<!doctype html>\n<html><head><title>Form</title></head>\n<body>\n<script type="text/openui" id="openui-src">\n'
            'root = Stack([t], "column", "m")\nt = TextContent("Hello", "default")\n</script>\n</body></html>\n',
}
PAGES[("ann", "badpics")] = {
    "handle": "ann", "slug": "badpics", "title": "Bad", "published_at": 1,
    "html": "<p>x</p>" + '<script type="application/json" id="tinker-files">{not json</script>',
}

# Pictures the server keeps, named by their SHA-256 (what /v1/site/<h>/<s>/files/<sha> serves).
CAT = b"\x89PNG\r\n\x1a\n-a-cat-"
SHA_CAT = hashlib.sha256(CAT).hexdigest()
SHA_SEA = hashlib.sha256(b"sea").hexdigest()
SHA_SUN = hashlib.sha256(b"sun").hexdigest()
SHA_GONE = "0" * 64  # listed by the page, but the server has no such picture
SHA_HTML = "1" * 64  # the server answers with something that is not a picture
SERVED = {SHA_CAT: ("image/png", CAT), SHA_SEA: ("image/jpeg", b"\xff\xd8\xff-sea"),
          SHA_SUN: ("image/webp", b"RIFF----WEBPsun"), SHA_HTML: ("text/html", b"<script>x</script>")}
PAGES[("ann", "served")] = {
    "handle": "ann", "slug": "served", "title": "Served", "published_at": 1,
    "html": "<p>kept apart</p>" + '<script type="application/json" id="tinker-files">' + json.dumps({
        "files": [
            {"id": 7, "name": "cat.png", "mime": "image/png", "size": len(CAT), "created_at": 5, "sha256": SHA_CAT},
            {"id": 8, "name": "nohash.png", "mime": "image/png", "size": 1, "created_at": 5},
            {"id": 9, "name": "badhash.png", "mime": "image/png", "size": 1, "created_at": 5, "sha256": "XYZ"},
            {"id": 10, "name": "gone.png", "mime": "image/png", "size": 1, "created_at": 5, "sha256": SHA_GONE},
            {"id": 11, "name": "page.html", "mime": "image/png", "size": 1, "created_at": 5, "sha256": SHA_HTML},
        ],
        "folders": [
            {"folder": "pictures", "path": "2024/sea.jpg", "mime": "image/jpeg", "size": 9, "modified": 3, "sha256": SHA_SEA},
            {"folder": "pictures", "path": "../escape.jpg", "mime": "image/jpeg", "size": 1, "sha256": SHA_SEA},
            {"folder": "pictures", "path": "a.svg", "mime": "image/svg+xml", "size": 1, "sha256": SHA_SEA},
        ],
        "fetched": [
            {"url": "https://example.com/sun.webp", "mime": "image/webp", "sha256": SHA_SUN},
            {"url": "javascript:alert(3)", "mime": "image/webp", "sha256": SHA_SUN},
        ],
    }).replace("<", "\\u003c") + "</script>",
}


class Api(BaseHTTPRequestHandler):
    def do_GET(self):
        parts = self.path.split("/")  # '', v1, site, handle, slug[, files, sha]
        hits.append(self.path)
        if len(parts) == 7 and parts[5] == "files":
            listed = PAGES.get((parts[3].lower(), parts[4].lower()))
            mime, body = SERVED.get(parts[6], (None, b"")) if listed else (None, b"")
            self.send_response(200 if mime else 404)
            if mime:
                self.send_header("Content-Type", mime)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        page = PAGES.get((parts[3].lower(), parts[4].lower())) if len(parts) == 5 else None
        body = json.dumps(page).encode() if page else b""
        self.send_response(200 if page else 404)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


threading.Thread(target=HTTPServer(("127.0.0.1", 18910), Api).serve_forever, daemon=True).start()
env = dict(os.environ, TENKTS_API_URL="http://127.0.0.1:18910", PAGES_PORT="18911",
           PAGE_CACHE_SECONDS="60", REPORT_EMAIL="abuse@example.com")
p = subprocess.Popen([sys.executable, "-I", os.path.join(HERE, "pages_service.py")], env=env, stderr=subprocess.DEVNULL)
time.sleep(1)


def get(path, method="GET", data=None, headers=None, raw=False):
    r = urllib.request.Request("http://127.0.0.1:18911" + path, method=method, data=data, headers=headers or {})
    try:
        x = urllib.request.urlopen(r)
        body = x.read()
        return x.status, body if raw else body.decode(), x.headers
    except urllib.error.HTTPError as e:
        body = e.read()
        return e.code, body if raw else body.decode(), e.headers


failed = []


def check(name, ok):
    print(("ok   " if ok else "FAIL ") + name)
    if not ok:
        failed.append(name)


try:
    s, body, h = get("/ann/MyGameOfPong")
    check("wrapper served", s == 200 and '<iframe id="app" data-src="/ann/MyGameOfPong/raw"' in body)
    check("the frame loads only once the host script runs", ' src="/ann/MyGameOfPong/raw"' not in body)
    check("wrapper escapes the title", "Pong &lt;b&gt;&amp;" in body and "<b>" not in body)
    check("wrapper iframe is sandboxed without same-origin", 'sandbox="allow-scripts' in body and "allow-same-origin" not in body)
    check("wrapper CSP", "frame-src 'self'" in h["Content-Security-Policy"] and "frame-ancestors 'none'" in h["Content-Security-Policy"])
    check("report link", "mailto:abuse@example.com" in body)
    check("the corner badge comes first, links home, and nothing else says Made with Tinker",
          body.index('<a id="corner" href="/"') < body.index('<iframe id="app"')
          and 'src="/_tinker/tinker-icon-white.png"' in body and 'srcset="/_tinker/tinker-icon-dark.png"' in body and "Made with Tinker" not in body)

    s, body, h = get("/ann/nobadge")
    check("with the badge off, the wrapper has the app and the report link but no tile",
          s == 200 and '<iframe id="app" data-src="/ann/nobadge/raw"' in body and "mailto:abuse@example.com" in body
          and 'id="corner"' not in body and "tinker-icon" not in body)

    s, body, h = get("/ann/mygameofpong/raw")
    check("raw served with the runtime first", s == 200 and body.index("window.tinker") < body.index("window.pong=1"))
    check("raw is sandboxed by header", h["Content-Security-Policy"].startswith("sandbox allow-scripts") and "allow-same-origin" not in h["Content-Security-Policy"])
    check("raw keeps the doctype once", body.lower().startswith("<!doctype html>") and not body.lower().startswith("<!doctype html><!doctype"))
    check("nosniff", h["X-Content-Type-Options"] == "nosniff")

    s, body, h = get("/ann/bare/raw")
    check("a fragment is wrapped in a page", s == 200 and "<body><p>hi</p></body>" in body)
    check("an HTML app gets no OpenUI renderer", "openui-root" not in body)

    s, body, h = get("/ann/form/raw")
    check("an OpenUI app gets its renderer, before its program",
          s == 200 and "openui-root" in body and body.index("openui-root") < body.index('id="openui-src"'))

    n = len(hits)
    get("/ann/bare/raw"); get("/ann/bare")
    check("pages are cached", len(hits) == n)

    s, wrapper, h = get("/ann/pics")
    _, raw, _ = get("/ann/pics/raw")
    start = wrapper.index('id="tinker-files">') + len('id="tinker-files">')
    data = json.loads(wrapper[start:wrapper.index("</script>", start)])
    check("pictures go to the wrapper as data", [f["id"] for f in data["files"]] == [7] and data["files"][0]["data"] == PNG)
    check("only picture types and valid data are kept", "text/html" not in wrapper and "evil.html" not in wrapper and "bad.png" not in wrapper)
    check("a name cannot end the data block", "alert(1)</script>" not in wrapper and "\\u003c/script" in wrapper)
    check("the app keeps no copy of the bundle", "tinker-files" not in raw and "<p>gallery</p>" in raw)
    check("the wrapper still has one script of its own", wrapper.count('<script src="/_tinker/host.js') == 1)
    s, wrapper, _ = get("/ann/badpics")
    _, raw, _ = get("/ann/badpics/raw")
    check("a broken bundle is dropped", 'id="tinker-files"' not in wrapper and "tinker-files" not in raw and "{not json" not in wrapper + raw)

    _, wrapper, _ = get("/ann/rawpics")
    check("an unescaped block cannot inject script", "alert(2)" not in wrapper and 'id="tinker-files"' not in wrapper)

    # Pictures the server keeps: the page lists them by hash, and the site passes them on.
    s, wrapper, _ = get("/ann/served")
    _, raw, _ = get("/ann/served/raw")
    start = wrapper.index('id="tinker-files">') + len('id="tinker-files">')
    data = json.loads(wrapper[start:wrapper.index("</script>", start)])
    check("stored pictures are listed by hash, without data",
          [(f["id"], f.get("sha256")) for f in data["files"]] == [(7, SHA_CAT), (10, SHA_GONE), (11, SHA_HTML)]
          and not any("data" in f for f in data["files"]))
    check("folder pictures keep their folder and path, and no path leaves the folder",
          [(f["folder"], f["path"]) for f in data["folders"]] == [("pictures", "2024/sea.jpg")])
    check("web pictures keep their address, and only web addresses",
          [f["url"] for f in data["fetched"]] == ["https://example.com/sun.webp"] and "javascript" not in wrapper)
    check("the app keeps no copy of the list", "tinker-files" not in raw and "<p>kept apart</p>" in raw)

    s, body, h = get(f"/ann/served/~f/{SHA_CAT}", raw=True)
    check("a listed picture is passed on, as it is", s == 200 and body == CAT and h["Content-Type"] == "image/png")
    check("it is cached, and sandboxed if opened",
          "max-age=86400" in h["Cache-Control"] and h["Content-Security-Policy"] == "default-src 'none'; sandbox"
          and h["X-Content-Type-Options"] == "nosniff")
    check("folder and web pictures too",
          get(f"/ann/served/~f/{SHA_SEA}", raw=True)[1] == SERVED[SHA_SEA][1]
          and get(f"/ann/Served/~f/{SHA_SUN}", raw=True)[1] == SERVED[SHA_SUN][1])
    check("HEAD works for a picture", get(f"/ann/served/~f/{SHA_CAT}", "HEAD")[0] == 200)
    n = len(hits)
    check("a picture the page does not list is not found", get(f"/ann/served/~f/{'2' * 64}")[0] == 404)
    check("nor one of a page that is not published", get(f"/ann/nope/~f/{SHA_CAT}")[0] == 404)
    check("an odd name is not found", get("/ann/served/~f/ABC")[0] == 404 and get(f"/An%20n/served/~f/{SHA_CAT}")[0] == 404)
    check("none of those reach the server for a picture", not any("/files/" in x for x in hits[n:]))
    check("a picture the server no longer has is not found", get(f"/ann/served/~f/{SHA_GONE}")[0] == 404)
    check("what is not a picture is never passed on", get(f"/ann/served/~f/{SHA_HTML}")[0] == 502)
    check("an inline picture has no address", get(f"/ann/pics/~f/{SHA_CAT}")[0] == 404)

    check("unknown page is 404", get("/ann/nope")[0] == 404)
    n = len(hits)
    get("/ann/nope")
    check("a missing page is cached briefly too", len(hits) == n)
    check("odd names never reach the server", get("/An%20n/x")[0] == 404 and get("/ann/a.b")[0] == 404 and get("/ann/..%2f..")[0] == 404 and len(hits) == n)
    check("404 page is a page", "Nothing here" in get("/ann/nope")[1])
    check("HEAD works", get("/ann/bare", "HEAD")[0] == 200)
    check("POST refused", get("/ann/bare", "POST")[0] == 405)

    check("the wrapper may reach its own site (shared data)", "connect-src 'self'" in get("/ann/bare")[2]["Content-Security-Policy"])
    # Shared data is on GUN only: the old /shared calls are gone and never reach the server.
    n = len(hits)
    check("the old shared-data address is no page", get("/ann/bare/shared")[0] == 404)
    check("and takes no changes", get("/ann/bare/shared", "POST", b"{}", {"Content-Type": "application/json"})[0] == 405)
    check("neither reaches the server", not any("/shared" in h for h in hits[n:]))

    s, body, h = get("/ann/ongun")
    start = body.index('id="tinker-gun">') + len('id="tinker-gun">')
    space = json.loads(body[start:body.index("</script>", start)])
    check("a GUN page carries its space, with the relay as a websocket address",
          space == {"owner": OWNER, "uid": "app1", "relay": "wss://tinker.click/gun", "arbiter": ARBITER})
    check("a GUN page loads GUN and the visitor module",
          '<script src="/_tinker/gun/sea.js' in body and '<script type="module" src="/_tinker/gun-visitor.js' in body)
    check("and may connect to that relay, and nowhere else",
          "connect-src 'self' wss://tinker.click;" in h["Content-Security-Policy"])
    _, raw, _ = get("/ann/ongun/raw")
    check("the app itself knows nothing of the space", "tinker-gun" not in raw and OWNER not in raw)
    s, body, h = get("/ann/badgun")
    check("a strange relay is dropped, and the page still opens",
          s == 200 and "tinker-gun" not in body and "evil.example" not in h["Content-Security-Policy"]
          and "connect-src 'self';" in h["Content-Security-Policy"])
    s, body, h = get("/ann/plaingun")
    check("plain ws:// only on this machine", "tinker-gun" not in body and "relay.example" not in h["Content-Security-Policy"])
    check("pages off GUN load none of it", "gun-visitor" not in get("/ann/bare")[1])
finally:
    p.terminate()
sys.exit(1 if failed else 0)
