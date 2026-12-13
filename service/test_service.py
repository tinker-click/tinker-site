import json, os, subprocess, sys, threading, time, urllib.request, urllib.error
from http.server import BaseHTTPRequestHandler, HTTPServer
seen = []
class M(BaseHTTPRequestHandler):
    def do_POST(self):
        seen.append((self.path, self.rfile.read(int(self.headers["Content-Length"])).decode(), self.headers.get("X-Forwarded-For")))
        b = b'{"success":1}'; self.send_response(200); self.send_header("Content-Length", str(len(b))); self.end_headers(); self.wfile.write(b)
    def log_message(self,*a): pass
threading.Thread(target=HTTPServer(("127.0.0.1",18900),M).serve_forever,daemon=True).start()
env = dict(os.environ, MAUTIC_URL="http://127.0.0.1:18900", MAUTIC_FORM_ID="8", MAUTIC_FORM_NAME="f", LISTEN_PORT="18901", RATE_LIMIT_PER_HOUR="3")
p = subprocess.Popen([sys.executable, "-I", os.path.join(os.path.dirname(__file__), "subscribe_service.py")], env=env, stderr=subprocess.DEVNULL)
time.sleep(1)
class NR(urllib.request.HTTPRedirectHandler):
    def redirect_request(self,*a,**k): return None
op = urllib.request.build_opener(NR)
def post(data, json_=True, ip="1.2.3.4", multipart=False):
    h = {"X-Real-IP": ip}
    if multipart:
        b = "XBOUNDARYX"
        body = "".join(f'--{b}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{v}\r\n' for k, v in data) + f"--{b}--\r\n"
        h["Content-Type"] = "multipart/form-data; boundary=" + b
        data = body
    else:
        data = data
    if json_: h["Accept"] = "application/json"
    r = urllib.request.Request("http://127.0.0.1:18901/subscribe.php", data=data.encode(), headers=h)
    try:
        x = op.open(r); return x.status, x.read().decode(), x.headers.get("Location")
    except urllib.error.HTTPError as e: return e.code, e.read().decode(), e.headers.get("Location")
try:
    print("multipart ok ", post([("email","m@x.co"),("website","")], multipart=True, ip="3.3.3.3"), seen[-1][1][:40])
    print("multipart bad ", post([("email","nope"),("website","")], multipart=True, ip="3.3.3.3"))
    print("multipart hp  ", post([("email","m@x.co"),("website","bot")], multipart=True, ip="3.3.3.3"), len(seen))
    print("ok      ", post("email=a%40b.co"), seen[-1])
    print("bad     ", post("email=nope"))
    print("honeypot", post("email=a%40b.co&website=x", ip="9.9.9.9"), len(seen))
    print("nojs ok ", post("email=c%40d.co", json_=False, ip="5.5.5.5"))
    print("nojs bad", post("email=x", json_=False, ip="5.5.5.5"))
    print("limit   ", [post("email=e%40f.co", ip="7.7.7.7")[0] for _ in range(4)])
    print("GET     ", urllib.request.build_opener().open.__self__ and "skip")
finally:
    p.terminate()
