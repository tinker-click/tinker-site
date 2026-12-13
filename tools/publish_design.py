#!/usr/bin/env python3
"""Publish the design repo's site into public/.

    python3 tools/publish_design.py ../../WEB-TINKER-CLICK
    python3 tools/publish_design.py ../../WEB-TINKER-CLICK --preview    # to look at unfinished work here

The design repo (Eleventy) holds the home page, the legal pages and their look. The server
serves public/ from this repo with no build step, so the built pages are committed here.
This script is the only way they get here. It builds the design repo, lays the result over
public/, stamps the asset links, and leaves the commit and the push to you.

What it will not do, each because it has gone wrong before or would go wrong quietly:

  * publish design work that is not committed and pushed. The commit it built from is written
    to public/assets/build.txt, so https://tinker.click/assets/build.txt says what is live.
    --preview builds anyway and marks the result; tools/check_public.py then refuses it.
  * delete or replace a file it did not write. The files it wrote are listed in
    tools/design-manifest.json; anything else in public/ (site.css, _tinker/, fonts/ ...)
    belongs to this repo. Taking over such a file needs --replace PATH, once.
  * overwrite a published file that was changed by hand here. Change the design repo instead.
  * write anything when the result would not fit the server: tools/check_public.py runs on a
    copy of the result first.
"""
import argparse
import hashlib
import json
import os
import shutil
import subprocess
import sys
import tempfile

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PUBLIC = os.path.join(ROOT, "public")
MANIFEST = os.path.join(ROOT, "tools", "design-manifest.json")
BUILD_NOTE = "assets/build.txt"


def stop(*lines):
    print("not published:", *lines, sep="\n  ", file=sys.stderr)
    sys.exit(1)


def git(repo, *args):
    return subprocess.run(["git", "-C", repo, *args], capture_output=True, text=True)


def sha256(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def tree(folder):
    """Every file under folder, as paths relative to it with forward slashes."""
    found = []
    for base, dirs, names in os.walk(folder):
        dirs.sort()
        for name in sorted(names):
            if name != ".DS_Store":
                found.append(os.path.relpath(os.path.join(base, name), folder).replace(os.sep, "/"))
    return found


def design_commit(design, preview):
    """The pushed commit the design repo is at; with preview, whatever it is at, marked."""
    head = git(design, "rev-parse", "HEAD")
    if head.returncode:
        stop(f"{design} is not a git checkout")
    commit = head.stdout.strip()
    reasons = []
    if git(design, "status", "--porcelain").stdout.strip():
        reasons.append("it has uncommitted changes (git status)")
    git(design, "fetch", "--quiet")
    upstream = git(design, "rev-parse", "@{upstream}")
    if upstream.returncode:
        reasons.append("its branch has no upstream")
    elif git(design, "merge-base", "--is-ancestor", commit, upstream.stdout.strip()).returncode:
        reasons.append("its commit is not pushed")
    if not reasons:
        return commit
    if preview:
        print("preview: the design repo is not publishable as it stands:", *reasons, sep="\n  ")
        return commit + "-dirty"
    stop(f"{design} cannot be rebuilt by anyone else:", *reasons, "commit and push there first, or pass --preview to look at the result here")


def build(design, out):
    env = {k: v for k, v in os.environ.items() if k != "CONCEPTS"}  # sketches are never published
    done = subprocess.run(["npx", "@11ty/eleventy", f"--output={out}"], cwd=design, env=env, capture_output=True, text=True)
    if done.returncode:
        stop("the design repo's build failed:", *(done.stdout + done.stderr).strip().splitlines()[-12:])


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("design", help="the design repo's checkout")
    parser.add_argument("--preview", action="store_true", help="build from work that is not pushed; the result cannot pass CI")
    parser.add_argument("--replace", action="append", default=[], metavar="PATH",
                        help="a file in public/ that this repo kept by hand and the design now takes over (repeat per file)")
    args = parser.parse_args()
    design = os.path.abspath(args.design)
    if not os.path.isfile(os.path.join(design, "eleventy.config.js")):
        stop(f"{design} has no eleventy.config.js; pass the design repo's checkout")

    commit = design_commit(design, args.preview)
    old = {}
    if os.path.isfile(MANIFEST):
        with open(MANIFEST, encoding="utf-8") as f:
            old = json.load(f)["files"]

    with tempfile.TemporaryDirectory() as tmp:
        out = os.path.join(tmp, "out")
        build(design, out)
        os.makedirs(os.path.join(out, os.path.dirname(BUILD_NOTE)), exist_ok=True)
        with open(os.path.join(out, BUILD_NOTE), "w", encoding="utf-8") as f:
            f.write(f"design {commit}\n")
        new = tree(out)

        # Nothing of this repo's is replaced unasked, and no hand edit is lost.
        takes = [rel for rel in new if rel not in old and os.path.exists(os.path.join(PUBLIC, rel)) and rel not in args.replace]
        if takes:
            stop("the design would replace files this repo keeps by hand:", *takes,
                 "if the design should own them from now on, pass --replace PATH for each")
        edited = [rel for rel, digest in sorted(old.items())
                  if os.path.isfile(os.path.join(PUBLIC, rel)) and sha256(os.path.join(PUBLIC, rel)) != digest]
        if edited:
            stop("these published files were changed by hand since the last publish:", *edited,
                 "move the change into the design repo, then: git checkout -- public")
        gone = sorted(set(old) - set(new))

        # Check a copy of the result before touching public/.
        merged = os.path.join(tmp, "public")
        shutil.copytree(PUBLIC, merged)
        for rel in gone:
            if os.path.isfile(os.path.join(merged, rel)):
                os.remove(os.path.join(merged, rel))
        shutil.copytree(out, merged, dirs_exist_ok=True)
        checked = subprocess.run([sys.executable, os.path.join(ROOT, "tools", "check_public.py"), merged], capture_output=True, text=True)
        if checked.returncode:
            stop("the result would not fit the server (public/ is untouched):", *checked.stdout.replace(merged + "/", "").strip().splitlines())

        for rel in gone:
            path = os.path.join(PUBLIC, rel)
            if os.path.isfile(path):
                os.remove(path)
                folder = os.path.dirname(path)
                while folder != PUBLIC and not os.listdir(folder):
                    os.rmdir(folder)
                    folder = os.path.dirname(folder)
        shutil.copytree(out, PUBLIC, dirs_exist_ok=True)

    # Stamp the links, then record the files as they now are.
    stamped = subprocess.run([sys.executable, os.path.join(ROOT, "tools", "stamp_assets.py")], capture_output=True, text=True)
    if stamped.returncode:
        stop("tools/stamp_assets.py failed:", *(stamped.stdout + stamped.stderr).strip().splitlines())
    origin = git(design, "remote", "get-url", "origin").stdout.strip()
    with open(MANIFEST, "w", encoding="utf-8") as f:
        json.dump({
            "note": "Written by tools/publish_design.py. The files in public/ that came from the design repo, as published.",
            "source": {"repo": origin, "commit": commit},
            "files": {rel: sha256(os.path.join(PUBLIC, rel)) for rel in new},
        }, f, indent=1, sort_keys=True)
        f.write("\n")

    print(f"published {len(new)} files from design {commit[:12]}" + (f", removed {len(gone)}" if gone else ""))
    if args.preview:
        print("this is a preview: look at it (python3 -m http.server -d public), then undo it with",
              "  git checkout -- public && git clean -fd public",
              "  git checkout -- tools/design-manifest.json || rm tools/design-manifest.json",
              "tools/check_public.py refuses a preview, so it cannot be pushed unnoticed.", sep="\n")
        return 0
    final = subprocess.run([sys.executable, os.path.join(ROOT, "tools", "check_public.py")], capture_output=True, text=True)
    if final.returncode:
        stop("public/ was written and does not pass tools/check_public.py:", *final.stdout.strip().splitlines())
    print(*(line for line in final.stdout.splitlines() if line.startswith("note:")), sep="\n")
    print("next: git status, look at the pages, commit, and push; a push to main is live in about two minutes.",
          "then: curl https://tinker.click/assets/build.txt  should answer  design " + commit, sep="\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
