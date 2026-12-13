#!/usr/bin/env python3
"""Print the script that adds service/nginx-missing.conf to tinker.click's nginx.

    python3 deploy/nginx-change/build.py | ssh tinker-click 'sudo -n sh -s -- check'

The script is made fresh from the snippet each time, so it cannot fall behind it. What the script
checks, and how it undoes itself, is at the top of tinker-missing.sh.in.
"""
import hashlib
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SNIPPET = os.path.join(HERE, "..", "..", "service", "nginx-missing.conf")

with open(SNIPPET, encoding="utf-8") as f:
    body = f.read()
if not body.endswith("\n") or "SNIPPET_EOF" in body:
    sys.exit("build.py: service/nginx-missing.conf must end with a newline and not contain SNIPPET_EOF")
with open(os.path.join(HERE, "tinker-missing.sh.in"), encoding="utf-8") as f:
    template = f.read()
sys.stdout.write(template.replace("@SNIPPET_SHA@", hashlib.sha256(body.encode()).hexdigest())
                 .replace("@SNIPPET_BODY@", body[:-1]))
