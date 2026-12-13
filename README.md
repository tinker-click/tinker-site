# tinker.click

Landing page for [tinker.click](https://tinker.click), the future home of Tinker.
It's one page with one form: visitors leave their email, and it goes into a Mautic form.

## Layout

```
public/               ← everything that goes on the server, in sites/tinker.click
  index.html          the page
  site.css            the look every page shares (tokens, header, buttons, footer; light/dark follows the OS)
  style.css           the home page's own styling, on top of site.css
  fonts/              Anton and Geist (OFL), served from here so no request leaves tinker.click
  app.js              submits the form via fetch; the page still works without JS
  favicon.svg
  downloads.css       the downloads page's styling, with downloads.js and platform-logos.svg; the page is the
                      index.html that tools/make-downloads-page.py writes into the installers folder
                      (/srv/tinker/media/downloads, served by nginx at /downloads/, not in git)
  legal.css           the privacy notice and the terms (/privacy/, /tos/), on top of site.css
  .htaccess           security headers (Apache only)
service/              ← the signup endpoint (Python, standard library only); not uploaded
  subscribe_service.py          receives the email and forwards it to Mautic
  tinker-subscribe.service      systemd unit
  tinker-subscribe.env.example  copy to /etc/tinker-subscribe.env and fill in
  nginx-location.conf           the nginx block that proxies /subscribe.php to it
  nginx-missing.conf            the 404 page and the old addresses' redirects, for the tinker.click server {}
  _tinker/            the wrapper page's script and style for published apps
service/pages_service.py      serves published apps at /<handle>/<name> (see below)
service/runtime/              copy of the desktop app's runtime files (kept in step by TenKts' scripts/sync-site-runtime.sh)
deploy/               ← how the server pulls this repo (installed by hand; see "Auto-deploy")
tools/                ← scripts; not served
  make-downloads-page.py  writes /downloads/index.html from the installers folder
  stamp_assets.py         stamps every .css/.js link with its file's hash (/site.css?v=…), so browsers
                          fetch a changed file instead of a cached one: run it after changing one, and commit
communications/       ← emails and other outreach copy; not uploaded
  welcome-email.md    draft welcome email for form signups
```

## Published apps

People publish apps from the Tinker desktop app; they live on the Tinker server
(`tenkts-server`, table `published`) and are served here at
`https://tinker.click/<handle>/<name>`.

```
browser --> nginx --> service/pages_service.py (127.0.0.1:8792) --> GET {TENKTS_API_URL}/v1/site/<handle>/<name>
```

* `/<handle>/<name>` is a small wrapper page: the app inside an `<iframe sandbox>` **without**
  `allow-same-origin`, so it runs on an opaque origin and cannot touch tinker.click or read
  cookies. `/<handle>/<name>/raw` is the app itself with Tinker's runtime in front, and it carries
  `Content-Security-Policy: sandbox ...`, so opening it directly is sandboxed too.
* **The badge.** The wrapper puts the Tinker tile in the top left (`#corner`, linking to `/`).
  It leaves it out when the page from the server says `"badge": false`, which the server does
  while its `badge` capability is off (`tinker-cli capabilities off badge`). A page without the
  field keeps it. The change shows once the page's cached copy expires (`PAGE_CACHE_SECONDS`).
* `public/_tinker/host.js` answers what an app asks its host for. `tinker.storage`
  works (kept in the visitor's own browser, per app), and so do `tinker.shared` (below) and the
  pictures. `tinker.ask`, files, `run`, connectors
  and the rest are refused with a clear message.
* **Pictures.** An app that shows stored pictures reads them by id (`tinker.files.read`). The
  desktop's Publish dialog lets the owner tick the pictures to include; they are cleaned of
  metadata and written at the end of the page as one `<script type="application/json"
  id="tinker-files">` block. The service cuts that block out, checks it again (only PNG, JPEG,
  GIF and WebP, valid base64; written back with `<`, `>`, `&` escaped, so nothing in it can end
  the block), and puts it in the wrapper, which answers `tinker.files.list / info / read` from it.
  Descriptions, tags and sources are never part of it; `save`, `open`, `export` and `delete`
  are refused. A page may be up to 8 MB, so the cache is bounded by size as well as by count.
* **Shared data.** A page can take answers from its visitors (bookings, sign-ups, votes;
  `tinker.shared` in the app, declared in a `tinker-shared` block). `host.js` sends
  `shared_list` / `shared_op` to `/<handle>/<name>/shared` here (GET reads, POST sends JSON), and
  the service passes them to `{TENKTS_API_URL}/v1/site/<handle>/<name>/shared`, never cached, with
  only the `X-Tinker-Visitor` and `X-Tinker-Code` headers. The visitor token is random, one per page,
  kept in the wrapper's storage, never seen by the app. When the server answers `{"error": "code"}`
  the wrapper asks for the page's access code in a dialog of its own. A POST must be JSON, carry the
  visitor header (so another site cannot send one without CORS, which is never answered) and be at
  most 16 KB; nginx limits reading and, more strictly, sending per address (`nginx-pages.conf`).
  The wrapper's CSP allows `connect-src 'self'` for this.
* Pages are cached for `PAGE_CACHE_SECONDS` (30), so an unpublished app can stay visible that long.
* Names that do not look like a handle and a page name never reach the Tinker server.

Install (next to the signup service): copy `pages_service.py` and `runtime/` to
`/opt/tinker-subscribe/`, `tinker-pages.service` to `/etc/systemd/system/`,
`tinker-pages.env.example` to `/etc/tinker-pages.env`, add `nginx-pages.conf` to the
tinker.click server block, then `systemctl enable --now tinker-pages`.
`public/_tinker/` goes up with the rest of `public/`.
On tinker.click's server, `tinker-deploy` copies changed `service/*.py` and
`service/runtime/` files to `/opt/tinker-subscribe/` after each pull and restarts
the service they belong to (see "Auto-deploy"). Unit files, env files and nginx
changes are still installed by hand.

Local try-out, with a Tinker server on hand:

```bash
TENKTS_API_URL=http://127.0.0.1:8787 STATIC_DIR=public python3 service/pages_service.py
# open http://127.0.0.1:8792/<handle>/<name>
```

Tests: `python service/test_pages.py` (the service) and `node service/test_host.js` (the
wrapper's answers to an app, public/_tinker/host.js).

## How the signup works

1. The browser POSTs `email` (plus a hidden honeypot field) to `/subscribe.php`.
2. `service/subscribe_service.py` validates the address, rate-limits per IP, and posts it to
   Mautic's public form endpoint (`{mautic_url}/form/submit?formId=N`) from the server.
3. Mautic runs whatever form actions you've set up: add to a segment, send a
   confirmation / double opt-in email, tag the contact, and so on.

The Mautic URL and form ID stay on the server, and nothing has to change on the
Mautic side for CORS.

## Account deletion requests

The form on `/delete-account/` posts `email` and `password` to `/delete-request`.
`subscribe_service.py` checks them by signing in to the Tinker server (`TENKTS_API_URL`),
signs out again, and records the address and date in
`/var/lib/tinker-subscribe/deletion-requests.db`. The password is never stored. Accounts
are deleted by hand from that list, within one month:

```bash
sudo sqlite3 /var/lib/tinker-subscribe/deletion-requests.db 'SELECT * FROM deletion_requests'
```

To turn it on, run `sudo ./deploy_site.sh` (the unit gained a `StateDirectory`) and add the
`/delete-request` block of `service/nginx-location.conf` to nginx by hand.

## Mautic setup

1. In Mautic, go to **Components → Forms → New → Standalone form**.
2. Add an **Email** field with alias `email`, marked as required. Leave the default submit button.
3. Under **Actions**, add what you need, e.g. *Modify contact's segments* → "Tinker waitlist",
   and optionally *Send email to contact* for a confirmation.
4. Save, then note the form's **ID** (in the URL / forms list) and **alias**.
5. Optional: to record each visitor's IP instead of your web server's, add your web
   server's IP to Mautic's trusted proxies (`trusted_proxies` in Mautic's local config).

## Deploying

Requirements: Python 3.9+ (standard library only) and nginx.

1. Put `public/` in the web root.
2. Copy `service/subscribe_service.py` to `/opt/tinker-subscribe/` and
   `service/tinker-subscribe.env.example` to `/etc/tinker-subscribe.env`; set
   `MAUTIC_URL`, `MAUTIC_FORM_ID` and `MAUTIC_FORM_NAME`. Keep the file private.
3. Install `service/tinker-subscribe.service` and run
   `systemctl enable --now tinker-subscribe`.
4. Add the block from `service/nginx-location.conf` to the server, then reload nginx.
5. Open https://tinker.click and sign up with a test address. It should appear as
   a contact in Mautic.

The service listens on `127.0.0.1:8791` and trusts the `X-Real-IP` header that nginx
sets, so the rate limit and Mautic see the real visitor IP.

## Auto-deploy

The server keeps `/srv/tinker/site` (nginx serves its `public/`) in step with
`origin/main`. The files in `deploy/` are copies of what is installed there; changing
them here changes nothing until they are installed again by hand:

```
deploy/tinker-deploy               → /usr/local/bin/                  fetch, then reset --hard to origin/main
deploy/tinker-install-services     → /usr/local/bin/                  copy changed service files to /opt, restart
deploy/tinker-deploy.service       → /etc/systemd/system/             runs tinker-deploy as user tinkersite
deploy/tinker-deploy-install.conf  → /etc/systemd/system/tinker-deploy.service.d/install.conf
deploy/tinker-deploy.timer         → /etc/systemd/system/             every 2 minutes
```

`install.conf` runs `tinker-install-services` as root after each pull
(`ExecStartPost=+`). It copies only named files and never runs anything from the
checkout. Install both scripts with `sudo install -m 755`, make the checkout belong to
`tinkersite`, then run `sudo systemctl daemon-reload && sudo systemctl enable --now tinker-deploy.timer`.

`deploy/nginx-change/` adds `service/nginx-missing.conf` (the 404 page, `/terms` and `/cookies`)
to the server's nginx with no downtime. `build.py` prints a script that tests the whole new config
in a copy, reloads (never restarts), asks 23 addresses before and after, and puts the old file
back on any answer it did not expect. Run `check` first; it changes nothing and prints the hash
`apply` needs:

```
python3 deploy/nginx-change/build.py | ssh tinker-click 'sudo -n sh -s -- check'
python3 deploy/nginx-change/build.py | ssh tinker-click 'sudo -n sh -s -- apply SHA256'
```

## Local development

```bash
python3 service/test_service.py        # runs the service against a fake Mautic
python3 -m http.server 8000 -d public  # the page only; signups need the service + nginx
```

## License

[AGPL-3.0-only](LICENSE), with an additional permission for application stores in [NOTICE](NOTICE).
The copies of the widget kit and the bridge runtime in `service/runtime/` are under the [MIT License](LICENSE-MIT). NOTICE lists those files.
Copyright (C) 2026 Gepsoft, Lda and contributors.

To contribute, see [CONTRIBUTING.md](CONTRIBUTING.md). To report a security problem, see [SECURITY.md](SECURITY.md).
