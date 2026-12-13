#!/usr/bin/env python3
"""Stamp each stylesheet and script link with a hash of its file: /site.css?v=1a2b3c4d5e.

The server sends no cache rules for these files, so a browser can keep an old /site.css
for days after a deploy and show a new page with old styles. A link that changes with
the file makes the browser fetch the new one. After changing a .css or .js in public/:

    python3 tools/stamp_assets.py          # rewrite the links, then commit them
    python3 tools/stamp_assets.py --check  # what CI runs: fails if a link is stale

It stamps the pages in public/ and the links in service/pages_service.py, and the
relative imports of the wrapper's modules in public/_tinker/ (import ... from "./gun/x.js"),
which a browser caches as long as the files they name: a change deep down (shared-rules.js)
changes every module that imports it, up to the link in the page.
tools/make-downloads-page.py stamps the page it writes with stamped().
"""
import hashlib
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PUBLIC = os.path.join(ROOT, "public")
# href="/site.css", src="app.js", with or without an earlier ?v= stamp; never a full URL.
LINK = re.compile(r'((?:href|src)=")([^"?#:]+\.(?:css|js))(?:\?v=[0-9a-f]*)?(")')
# import ... from "./gun/gun-host.js", import "./x.js": relative module imports only.
IMPORT = re.compile(r'((?:\bfrom|^import)\s*")(\.{1,2}/[^"?#:]+\.js)(?:\?v=[0-9a-f]*)?(")', re.M)
MODULES = os.path.join(PUBLIC, "_tinker")


# Files as this run has rewritten them so far (path -> text), so a stamp follows the new text.
PENDING = {}


def stamp_of(path):
    """The file's hash, the same on every checkout whatever its line endings."""
    path = os.path.normpath(path)
    if path in PENDING:
        data = PENDING[path].encode("utf-8")
    else:
        with open(path, "rb") as f:
            data = f.read()
    return hashlib.sha256(data.replace(b"\r\n", b"\n")).hexdigest()[:10]


def stamped(text, base=PUBLIC, pattern=LINK):
    """text with every link to a file in public/ stamped; base is where relative links start."""
    def one(m):
        url = m.group(2)
        path = os.path.join(PUBLIC, url.lstrip("/")) if url.startswith("/") else os.path.join(base, url)
        if not os.path.isfile(path):
            return m.group(0)
        return f"{m.group(1)}{url}?v={stamp_of(path)}{m.group(3)}"
    return pattern.sub(one, text)


def modules():
    """The wrapper's own modules (not vendored GUN): their relative imports get stamped."""
    for folder, dirs, files in os.walk(MODULES):
        dirs.sort()
        for name in sorted(files):
            path = os.path.join(folder, name)
            if name.endswith(".js") and IMPORT.search(open(path, encoding="utf-8").read()):
                yield path


def targets():
    for folder, dirs, files in os.walk(PUBLIC):
        dirs[:] = sorted(d for d in dirs if d != "cdn")  # cdn/ is vendored code, not ours
        for name in sorted(files):
            if name.endswith(".html"):
                yield os.path.join(folder, name), folder
    yield os.path.join(ROOT, "service", "pages_service.py"), PUBLIC


def main(check):
    stale = []

    def visit(path, base, pattern):
        path = os.path.normpath(path)
        if path in PENDING:
            text = PENDING[path]
        else:
            with open(path, encoding="utf-8", newline="") as f:
                text = f.read()
        new = stamped(text, base, pattern)
        if new == text:
            return False
        PENDING[path] = new
        if os.path.relpath(path, ROOT) not in stale:
            stale.append(os.path.relpath(path, ROOT))
        return True

    # Modules first, again until nothing moves (each import's stamp depends on the file it
    # names, which may itself have just been stamped), then the pages that link them.
    mods = list(modules())
    for _ in range(10):
        if not any([visit(m, os.path.dirname(m), IMPORT) for m in mods]):
            break
    for path, base in targets():
        visit(path, base, LINK)
    if not check:
        for path, text in PENDING.items():
            with open(path, "w", encoding="utf-8", newline="") as f:
                f.write(text)
    if check and stale:
        print("stale asset stamps (run python3 tools/stamp_assets.py and commit):", *stale, sep="\n  ")
        return 1
    for name in stale:
        print("stamped", name)
    return 0


if __name__ == "__main__":
    sys.exit(main("--check" in sys.argv[1:]))
