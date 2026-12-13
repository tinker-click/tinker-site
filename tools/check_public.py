#!/usr/bin/env python3
"""Check that public/ fits the server that serves it.

    python3 tools/check_public.py        # public/, as CI runs it
    python3 tools/check_public.py DIR    # a copy of it (publish_design.py checks its result before writing)

Each rule comes from something the server does, so a page that breaks one looks fine on a
laptop and fails on tinker.click:

  policy  nginx answers every page with
          Content-Security-Policy: default-src 'self'; style-src 'self'; script-src 'self'; form-action 'self'
          so a browser drops a style="" attribute, a <style> block, an inline <script>, an on*=""
          handler, and any script, style, font, picture or form address on another site.
  route   /<handle>/<name> belongs to published apps (service/nginx-pages.conf). A page of ours
          at such an address is answered by the apps service, with "Nothing here".
  link    a link inside the site names a file in public/, or an address the server answers
          itself (SERVER_ROUTES), and a #part names an id on that page.
  share   og:image and twitter:image name a picture in public/, as an absolute https://tinker.click
          address: a link preview fetches it from outside, and a missing one fails without a word.
  signup  the home page posts email and the honeypot website to /subscribe.php, the two fields
          service/subscribe_service.py reads.
  kept    the files the services' own pages link (/site.css from the downloads page,
          /_tinker/host.js from a published app) are still here.
  design  the files tools/publish_design.py wrote are as it wrote them, from pushed design work.
  nginx   the redirects and error pages in service/nginx-*.conf send people to files in public/.

A note, which does not fail the check: in a workbench, the container setup beside this checkout
(app/deploy/containers/nginx/) has every line of service/nginx-*.conf, so both servers answer alike.
"""
import hashlib
import json
import os
import re
import sys
from html.parser import HTMLParser
from urllib.parse import urlsplit

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PUBLIC = os.path.join(ROOT, "public")
MANIFEST = os.path.join(ROOT, "tools", "design-manifest.json")
ORIGIN = "https://tinker.click"

# Addresses nginx answers without a file in public/.
SERVER_ROUTES = {
    "/subscribe.php",  # service/nginx-location.conf
    "/delete-request",  # service/nginx-location.conf
    "/downloads/",     # the installers folder, /srv/tinker/media/downloads
}
# The services' own pages: every /address they link must be a file in public/.
SERVICE_PAGES = ("service/pages_service.py", "tools/make-downloads-page.py")
SERVICE_LINK = re.compile(r'(?:href|src|srcset)="(/[^"?#{}\s]+)')
# <script> types a browser does not run.
DATA_SCRIPT = re.compile(r"^(application/(ld\+)?json|importmap|text/plain)$", re.I)
# <link rel> values that fetch something, which the policy then judges.
FETCHING_REL = {"stylesheet", "icon", "preload", "modulepreload", "manifest", "apple-touch-icon", "prefetch"}
# (tag, attribute) pairs that fetch or post. <a href> and <link href> are handled apart.
FETCHING = {
    ("script", "src"), ("img", "src"), ("img", "srcset"), ("source", "src"), ("source", "srcset"),
    ("video", "src"), ("video", "poster"), ("audio", "src"), ("track", "src"), ("iframe", "src"),
    ("embed", "src"), ("object", "data"), ("use", "href"), ("use", "xlink:href"), ("form", "action"),
    ("input", "src"), ("image", "href"),
}
SHARE_TAGS = {"og:image", "twitter:image"}
# The site's nginx lines, and the container setup's copy of them in a workbench (app/ beside site/).
SITE_NGINX = ("service/nginx-location.conf", "service/nginx-pages.conf", "service/nginx-missing.conf")
CONTAINER_NGINX = tuple(os.path.join(os.path.dirname(ROOT), "app", "deploy", "containers", "nginx", "conf.d", name)
                        for name in ("00-common.conf", "20-site.conf"))
NGINX_STATEMENT = re.compile(r"""(?:"[^"]*"|'[^']*'|[^"'{};])*[{};]""")
NGINX_TARGET = re.compile(r"^(?:return 30[1278]|error_page(?: \d{3})+) (\S+);$")
CSS_URL = re.compile(r"""@import\s+(?:url\()?\s*["']?([^"')\s;]+)|url\(\s*["']?([^"')\s]+)""")


def sha256(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def directives(path):
    """A config file's statements (each ends at ; or {), spaces collapsed, so a block on one line
    and on three compare alike. A # starts a comment only at the start of a word, so
    /privacy/#cookies is an address; quotes keep the ; and {} of a header or a pattern."""
    with open(path, encoding="utf-8") as f:
        text = "\n".join(re.sub(r"(^|\s)#.*", "", line) for line in f)
    return [s for s in (" ".join(m.group(0).split()) for m in NGINX_STATEMENT.finditer(text)) if s != "}"]


def container_drift():
    """The lines of service/nginx-*.conf the container setup lacks, or None outside a workbench."""
    if not all(os.path.isfile(p) for p in CONTAINER_NGINX):
        return None
    theirs = {line for p in CONTAINER_NGINX for line in directives(p)}
    missing = [f"{source}: {line}" for source in SITE_NGINX
               for line in directives(os.path.join(ROOT, source)) if line not in theirs]
    return list(dict.fromkeys(missing))


def app_routes():
    """The address patterns nginx hands to the published-apps service."""
    with open(os.path.join(ROOT, "service", "nginx-pages.conf"), encoding="utf-8") as f:
        return [re.compile(p) for p in re.findall(r'^location ~ "([^"]+)"', f.read(), re.M)]


class Page(HTMLParser):
    """One page's ids, forms, and the addresses it fetches and links."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.problems = []   # policy problems, as text
        self.fetches = []    # (what, url): subject to the policy
        self.links = []      # url: <a href>
        self.ids = set()
        self.forms = []      # {"action", "method", "fields"}
        self.shares = []     # (tag, url): og:image, twitter:image
        self._script = None  # [line, text] of the inline <script> being read

    def handle_starttag(self, tag, attrs):
        a = {k: (v or "") for k, v in attrs}
        line = self.getpos()[0]
        if "id" in a:
            self.ids.add(a["id"])
        if tag == "a" and a.get("name"):
            self.ids.add(a["name"])
        if tag == "style":
            self.problems.append(f"line {line}: <style> block")
        if "style" in a:
            self.problems.append(f'line {line}: style="" attribute on <{tag}>')
        for name in a:
            if name.startswith("on") and name[2:].isalpha():
                self.problems.append(f'line {line}: {name}="" handler on <{tag}>')
        if tag == "script" and "src" not in a and not DATA_SCRIPT.match(a.get("type", "")):
            self._script = [line, ""]
        if tag == "form":
            self.forms.append({"action": a.get("action", ""), "method": a.get("method", "get").lower(), "fields": set()})
        if tag in ("input", "textarea", "select", "button") and a.get("name") and self.forms:
            self.forms[-1]["fields"].add(a["name"])
        if tag == "a" and "href" in a:
            self.links.append(a["href"])
        if tag == "meta" and (a.get("property") or a.get("name")) in SHARE_TAGS:
            self.shares.append((a.get("property") or a.get("name"), a.get("content", "")))
        if tag == "link" and "href" in a and FETCHING_REL & set(a.get("rel", "").lower().split()):
            self.fetches.append((f'<link rel="{a.get("rel")}">', a["href"]))
        for name, value in a.items():
            if (tag, name) in FETCHING:
                urls = [part.split()[0] for part in value.split(",") if part.split()] if name == "srcset" else [value]
                self.fetches.extend((f"<{tag} {name}>", url) for url in urls)

    handle_startendtag = handle_starttag

    def handle_data(self, data):
        if self._script:
            self._script[1] += data

    def handle_endtag(self, tag):
        if tag == "script" and self._script:
            if self._script[1].strip():
                self.problems.append(f"line {self._script[0]}: inline <script>")
            self._script = None


def site_path(url, page_url):
    """The path on this site a URL names, with its #part, or None for another site or scheme."""
    if url.startswith(ORIGIN + "/") or url == ORIGIN:
        url = url[len(ORIGIN):] or "/"
    parts = urlsplit(url)
    if parts.scheme or parts.netloc or url.startswith("//"):
        return None
    path = parts.path
    if not path:
        path = page_url
    elif not path.startswith("/"):
        path = os.path.normpath(os.path.join(os.path.dirname(page_url) if not page_url.endswith("/") else page_url, path)).replace(os.sep, "/")
        if parts.path.endswith("/"):
            path += "/"
    return path, parts.fragment


def check(public):
    problems = []
    pages = {}   # url -> Page
    files = set()  # urls of every file

    def say(rel, rule, text):
        problems.append(f"{rel}: {rule}: {text}")

    routes = app_routes()
    for folder, dirs, names in os.walk(public):
        dirs.sort()
        for name in sorted(names):
            path = os.path.join(folder, name)
            rel = os.path.relpath(path, public).replace(os.sep, "/")
            url = "/" + rel
            files.add(url)
            addresses = [url]
            if name == "index.html":
                folder_url = url[: -len("index.html")]
                files.add(folder_url)
                addresses += [folder_url, folder_url.rstrip("/")]
            for address in addresses:
                if address and any(r.search(address) for r in routes):
                    say(rel, "route", f"{address} is a published app's address (service/nginx-pages.conf); the apps service would answer it")
                    break
            if name.endswith(".html"):
                page = Page()
                with open(path, encoding="utf-8") as f:
                    page.feed(f.read())
                page.close()
                page.rel = rel
                pages[url] = page
                if name == "index.html":
                    pages[url[: -len("index.html")]] = page
                for text in page.problems:
                    say(rel, "policy", text + "; the browser drops it")
            elif name.endswith(".css") and "/cdn/" not in url:
                with open(path, encoding="utf-8") as f:
                    for m in CSS_URL.finditer(f.read()):
                        target = m.group(1) or m.group(2)
                        if not target.startswith("data:") and site_path(target, url) is None:
                            say(rel, "policy", f"fetches {target} from another site; the browser refuses it")

    def resolve(rel, page_url, url, what):
        """Check one address a page names; True when it is on this site."""
        if url.startswith(("mailto:", "tel:")):
            return False
        if url.strip().lower().startswith("javascript:"):
            say(rel, "policy", f"{what} runs a javascript: address; the browser refuses it")
            return False
        found = site_path(url, page_url)
        if found is None:
            return False
        path, part = found
        if rel == "404.html" and not url.startswith(("/", "#", ORIGIN)):
            say(rel, "link", f"{what} {url} is relative; the 404 page is shown at any address, so start it with /")
        target = path if path in files else path + "/" if path + "/" in files else None
        if target is None:
            if path not in SERVER_ROUTES:
                say(rel, "link", f"{what} {url} names nothing in public/")
        elif part and target in pages and part not in pages[target].ids:
            say(rel, "link", f"{what} {url} names #{part}, which {pages[target].rel} does not have")
        return True

    seen = set()
    for page_url, page in sorted(pages.items()):
        if id(page) in seen:
            continue
        seen.add(id(page))
        page_url = "/" + page.rel if not page.rel.endswith("index.html") else "/" + page.rel[: -len("index.html")]
        for what, url in page.fetches:
            if url.startswith("data:") and what.startswith("<img"):
                continue
            if not resolve(page.rel, page_url, url, what) and not url.startswith(("mailto:", "tel:")):
                say(page.rel, "policy", f"{what} {url} is on another site; the browser refuses it")
        for url in page.links:
            resolve(page.rel, page_url, url, "<a href>")
        for name, url in page.shares:
            if not url.startswith(ORIGIN + "/"):
                say(page.rel, "share", f'{name} "{url}" must be a full {ORIGIN}/ address; link previews fetch it from outside')
            elif urlsplit(url).path not in files:
                say(page.rel, "share", f"{name} {url} names nothing in public/")

    # nginx: the addresses the site's nginx lines send people to
    for source in SITE_NGINX:
        for line in dict.fromkeys(directives(os.path.join(ROOT, source))):
            m = NGINX_TARGET.match(line)
            found = site_path(m.group(1), "/") if m else None
            if found is None:
                continue
            path, part = found
            target = path if path in files else path + "/" if path + "/" in files else None
            if target is None:
                say(source, "nginx", f"{line} sends people to {m.group(1)}, which names nothing in public/")
            elif part and target in pages and part not in pages[target].ids:
                say(source, "nginx", f"{line} names #{part}, which {pages[target].rel} does not have")

    # signup: the home page's form is the one the service answers
    home = pages.get("/")
    if home is None:
        say("index.html", "signup", "there is no home page")
    else:
        wanted = [f for f in home.forms if (site_path(f["action"], "/") or ("",))[0] == "/subscribe.php"]
        if not wanted:
            say("index.html", "signup", "no form posts to /subscribe.php")
        for form in wanted:
            if form["method"] != "post":
                say("index.html", "signup", "the form must use method=\"post\"")
            for field in ("email", "website"):
                if field not in form["fields"]:
                    say("index.html", "signup", f'the form has no field named "{field}", which service/subscribe_service.py reads')

    # kept: what the services' own pages link
    for source in SERVICE_PAGES:
        with open(os.path.join(ROOT, source), encoding="utf-8") as f:
            for url in sorted(set(SERVICE_LINK.findall(f.read()))):
                if url not in files and url not in SERVER_ROUTES:
                    say(url.lstrip("/"), "kept", f"{source} links it, and it is not in public/")

    # design: the published files are as publish_design.py wrote them
    if os.path.abspath(public) == PUBLIC and os.path.isfile(MANIFEST):
        with open(MANIFEST, encoding="utf-8") as f:
            manifest = json.load(f)
        if manifest["source"]["commit"].endswith("-dirty"):
            say("tools/design-manifest.json", "design", "published with --preview, from design work that is not pushed; push it and publish again")
        for rel, digest in sorted(manifest["files"].items()):
            path = os.path.join(public, rel)
            if not os.path.isfile(path):
                say(rel, "design", "tools/publish_design.py wrote it and it is gone; publish again")
            elif sha256(path) != digest:
                say(rel, "design", "changed by hand since it was published; make the change in the design repo and publish again")
    return problems


def main(argv):
    public = os.path.abspath(argv[0]) if argv else PUBLIC
    problems = check(public)
    for line in problems:
        print(line)
    drift = container_drift()
    if drift:
        where = os.path.relpath(os.path.dirname(CONTAINER_NGINX[0]), os.path.dirname(ROOT))
        print(f"note: the container setup ({where}) lacks {len(drift)} statement(s) of service/nginx-*.conf;"
              " change both copies, or tell the team (this does not fail the check):")
        print("\n".join("note:   " + line for line in drift))
    if problems:
        print(f"\n{len(problems)} problem(s) in {public}; what each rule protects is at the top of tools/check_public.py")
        return 1
    print(f"{public} fits the server")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
