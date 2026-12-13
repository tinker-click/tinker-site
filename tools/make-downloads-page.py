#!/usr/bin/env python3
"""Write index.html for the installers folder (tinker.click/downloads/).

Lists every installer in the folder with its platform, version, size, date and
SHA-256. Run it again after uploading or removing an installer:

    python3 tools/make-downloads-page.py /srv/tinker/media/downloads

The page wears the look every tinker.click page shares: /site.css and /fonts/, then its own
/downloads.css, /downloads.js and /platform-logos.svg (all in public/). One card per system,
with a row for each of its installers.
"""
import datetime
import hashlib
import html
import os
import re
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from stamp_assets import stamped  # noqa: E402  (links that change with their files)

# The systems, in the order the page shows them: (key, name, logo in /platform-logos.svg, requirements)
SYSTEMS = [
    ("windows", "Windows", "windows", "Windows 10 or 11, 64-bit"),
    ("macos", "macOS", "apple", "Apple silicon and Intel"),
    ("linux", "Linux", "linux", "64-bit (x86_64). Pick the format your system likes."),
]
# (filename suffix, system, what it is, how to install; {name} is the file's name)
KINDS = [
    (".exe", "windows", "Installer", "Run it. If SmartScreen warns about it, choose <em>More info</em>, then <em>Run anyway</em>."),
    (".msi", "windows", "MSI installer", "For installing with your organisation's tools."),
    (".dmg", "macos", "Universal disk image", "Open the disk image and drag Tinker.click into Applications."),
    (".deb", "linux", "Ubuntu, Debian, Mint", "<code>sudo apt install ./{name}</code>"),
    (".rpm", "linux", "Fedora, openSUSE", "<code>sudo dnf install ./{name}</code>"),
    (".flatpak", "linux", "Flatpak", "Any distribution. <code>flatpak install --user ./{name}</code>"),
    (".appimage", "linux", "AppImage", "Any distribution. <code>chmod +x {name}</code>, then run it."),
]
VERSION = re.compile(r"(\d+\.\d+\.\d+)")
PE_VERSION = "ProductVersion".encode("utf-16-le")
ARROW = ('<svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" '
         'stroke-width="1.8" aria-hidden="true"><path d="M8 2v9M4.5 7.5 8 11l3.5-3.5M3 14h10"/></svg>')
PLUS = ('<svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" '
        'stroke-linecap="round" aria-hidden="true"><path d="M7 1.5v11M1.5 7h11"/></svg>')
DMG_VERSION = re.compile(rb"Tinker\.click_(\d+\.\d+\.\d+)")


def version_of(path, name):
    m = VERSION.search(name)
    if m:
        return m.group(1)
    if name.lower().endswith(".exe"):
        # The version resource: "ProductVersion", padding, then the value, all UTF-16.
        with open(path, "rb") as f:
            data = f.read()
        i = data.rfind(PE_VERSION)
        if i >= 0:
            tail = data[i + len(PE_VERSION):i + len(PE_VERSION) + 80].decode("utf-16-le", "ignore")
            m = VERSION.search(tail)
            if m:
                return m.group(1)
    if name.lower().endswith(".deb"):
        try:
            out = subprocess.run(["dpkg-deb", "-f", path, "Version"],
                                 capture_output=True, text=True, timeout=30).stdout
            m = VERSION.search(out)
            if m:
                return m.group(1)
        except (OSError, subprocess.SubprocessError):
            pass
    if name.lower().endswith(".dmg"):
        # The volume name, kept uncompressed: "Tinker.click_0.9.0_universal".
        with open(path, "rb") as f:
            m = DMG_VERSION.search(f.read())
        if m:
            return m.group(1).decode()
    return ""


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for block in iter(lambda: f.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def size(n):
    return f"{n / 1_000_000:.0f} MB" if n >= 1_000_000 else f"{n / 1000:.0f} KB"


def newest(versions):
    """The highest version, compared number by number."""
    found = [v for v in versions if v]
    return max(found, key=lambda v: tuple(int(x) for x in v.split("."))) if found else ""


def main(folder):
    year = datetime.date.today().year
    rows = []
    for name in sorted(os.listdir(folder)):
        kind = next((k for k in KINDS if name.lower().endswith(k[0])), None)
        path = os.path.join(folder, name)
        if not kind or not os.path.isfile(path):
            continue
        st = os.stat(path)
        rows.append((KINDS.index(kind), name, kind, version_of(path, name), st.st_size,
                     datetime.date.fromtimestamp(st.st_mtime), sha256(path)))
    rows.sort()

    cards = []
    for key, system, logo, req in SYSTEMS:
        files = []
        for _, name, (suffix, of, what, how), ver, n, date, digest in rows:
            if of != key:
                continue
            q = html.escape(name)
            meta = " · ".join(x for x in ("Version " + ver if ver else "", size(n), f"{date.day} {date:%B %Y}") if x)
            files.append(f"""            <li data-kind="{suffix[1:]}">
              <div class="what"><strong>{html.escape(what)}</strong><span>{meta}</span></div>
              <a class="btn btn-primary" href="{q}" download>Download {ARROW}</a>
              <p class="how">{how.format(name=q)}</p>
              <details class="sum"><summary>SHA-256</summary><code>{digest}</code></details>
            </li>""")
        if files:
            cards.append((key, system, logo, req, files))

    # Cards with one file sit two to a row; a card with several, or one left on its own, spans the row.
    narrow = [c for c in cards if len(c[4]) == 1]
    html_cards = []
    for key, system, logo, req, files in cards:
        wide = len(files) > 1 or len(narrow) == 1
        html_cards.append(f"""        <article class="card{" wide" if wide else ""}" id="{key}" data-os="{key}">
          <header>
            <svg class="ico" aria-hidden="true"><use href="/platform-logos.svg#logo-{logo}"/></svg>
            <h3>{system}</h3>
            <p class="req">{req}</p>
          </header>
          <ul class="files">
{chr(10).join(files)}
          </ul>
        </article>""")
    body = "\n".join(html_cards) or (
        '        <article class="card wide"><p class="req">No installers are available right now. '
        'Please check back soon.</p></article>')
    latest = newest(r[3] for r in rows)
    version = f"<br>Version {latest}" if latest else ""

    page = f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Download Tinker.click for Windows, macOS and Linux</title>
  <meta name="description" content="Download Tinker.click for Windows, macOS and Linux.">
  <meta name="color-scheme" content="light dark">
  <meta name="theme-color" content="#eee9e2" media="(prefers-color-scheme: light)">
  <meta name="theme-color" content="#0e0e0f" media="(prefers-color-scheme: dark)">
  <meta property="og:title" content="Download Tinker.click">
  <meta property="og:url" content="https://tinker.click/downloads/">
  <link rel="canonical" href="https://tinker.click/downloads/">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="preload" href="/fonts/Anton-Regular.ttf" as="font" type="font/ttf" crossorigin>
  <link rel="stylesheet" href="/site.css">
  <link rel="stylesheet" href="/downloads.css">
</head>
<body>
  <header class="site-header">
    <div class="container">
      <a class="header-logo" href="/" aria-label="Tinker Click home">
        <img src="/tinker-mark.svg" alt="" width="40" height="40">
        <span>Tinker <b>Click</b></span>
      </a>
      <nav class="header-nav" aria-label="Site">
        <a class="header-link" href="/privacy/">Privacy</a>
        <a class="btn btn-primary header-cta" href="/#signup">Join waitlist {PLUS}</a>
      </nav>
    </div>
  </header>

  <main>
    <section class="hero container">
      <h1 class="display hero-word">Download <span class="text-accent">free</span></h1>
      <hr class="rule">
      <div class="hero-grid">
        <p class="hero-meta">Desktop app{version}</p>
        <div class="hero-statement">
          <p class="hero-title">Get <span class="text-orange">Tinker.click</span> on your desktop.</p>
          <p class="hero-lede">Ask for a tool, get a tool. Free to download, and it runs right on your computer: Windows, macOS or Linux.</p>
          <p id="detected" class="detected" hidden></p>
        </div>
      </div>
    </section>

    <section class="container section" aria-labelledby="pick">
      <div class="section-head">
        <span class="index-num">01</span>
        <h2 id="pick" class="section-title">Pick your system.</h2>
      </div>
      <div class="platforms">
{body}
      </div>
    </section>

    <section class="container section" aria-labelledby="know">
      <div class="section-head">
        <span class="index-num">02</span>
        <h2 id="know" class="section-title">Before you install.</h2>
      </div>
      <dl class="facts">
        <div>
          <dt>The terms</dt>
          <dd>By installing and using Tinker.click you agree to the <a href="/tos/">Terms of Service</a>. See also the <a href="/privacy/">privacy notice</a>.</dd>
        </div>
        <div>
          <dt>Check your download</dt>
          <dd>Each file's SHA-256 is under <em>SHA-256</em>. Compare it with <code>sha256sum</code> (Linux), <code>shasum -a 256</code> (macOS) or <code>Get-FileHash</code> (Windows).</dd>
        </div>
        <div>
          <dt>Need a hand?</dt>
          <dd>Write to <a href="mailto:tinkerclick@gepsoft.com">tinkerclick@gepsoft.com</a>.</dd>
        </div>
      </dl>
    </section>
  </main>

  <footer class="site-footer">
    <div class="container">
      <div class="footer-statement">
        <p class="footer-headline">Built to tinker.<br><span class="text-accent">Made to share.</span></p>
        <span class="footer-orb" aria-hidden="true"><img src="/tinker-mark.svg" alt=""></span>
      </div>
      <div class="footer-bottom">
        <span>&copy; {year} Gepsoft, Lda</span>
        <span class="footer-legal">
          <a href="/">tinker.click</a>
          <a href="/privacy/">Privacy</a>
          <a href="/tos/">Terms</a>
        </span>
      </div>
    </div>
  </footer>

  <script src="/downloads.js" defer></script>
</body>
</html>
"""
    out = os.path.join(folder, "index.html")
    with open(out + ".tmp", "w", encoding="utf-8") as f:
        f.write(stamped(page))
    os.chmod(out + ".tmp", 0o644)
    os.replace(out + ".tmp", out)
    print(f"wrote {out} with {len(rows)} installer(s)")


if __name__ == "__main__":
    main(sys.argv[1] if len(sys.argv) > 1 else "/srv/tinker/media/downloads")
