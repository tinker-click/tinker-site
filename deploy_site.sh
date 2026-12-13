#!/bin/sh
# Deploy tinker.click on its server: install the hand-installed pieces from this
# checkout (deploy scripts, systemd units, env files if missing), then pull
# origin/main into /srv/tinker/site and copy the services to /opt right away
# instead of waiting for the 2-minute timer. Safe to run again.
#
#   sudo ./deploy_site.sh
#
# nginx is only checked and reloaded: its config lives in
# /etc/nginx/sites-enabled/tinker-site and is edited by hand (see service/nginx-*.conf).
set -eu

[ "$(id -u)" -eq 0 ] || { echo "run with sudo" >&2; exit 1; }
REPO=$(cd "$(dirname "$0")" && pwd)
UNITS=/etc/systemd/system
reload=""
restart=""

# put <source> <destination> <mode>: install when different, say so
put() {
    cmp -s "$1" "$2" && return 1
    install -D -m "$3" -o root -g root "$1" "$2"
    echo "installed $2"
}

# Deploy machinery
put "$REPO/deploy/tinker-deploy" /usr/local/bin/tinker-deploy 755 || true
put "$REPO/deploy/tinker-install-services" /usr/local/bin/tinker-install-services 755 || true
put "$REPO/deploy/tinker-deploy.service" "$UNITS/tinker-deploy.service" 644 && reload=1
put "$REPO/deploy/tinker-deploy.timer" "$UNITS/tinker-deploy.timer" 644 && reload=1
put "$REPO/deploy/tinker-deploy-install.conf" "$UNITS/tinker-deploy.service.d/install.conf" 644 && reload=1

# Service units; a changed unit means a restart even if its code did not change
for svc in tinker-subscribe tinker-pages; do
    if put "$REPO/service/$svc.service" "$UNITS/$svc.service" 644; then
        reload=1
        restart="$restart $svc"
    fi
    if [ ! -e "/etc/$svc.env" ]; then
        install -m 600 -o root -g root "$REPO/service/$svc.env.example" "/etc/$svc.env"
        echo "created /etc/$svc.env from the example; fill it in, then: systemctl restart $svc" >&2
    fi
done

[ -n "$reload" ] && systemctl daemon-reload
systemctl enable -q --now tinker-deploy.timer tinker-subscribe tinker-pages

# Pull now; install.conf then runs tinker-install-services, which copies changed
# service files to /opt/tinker-subscribe and restarts their services.
since=$(date "+%Y-%m-%d %H:%M:%S")
systemctl start tinker-deploy.service
journalctl -u tinker-deploy.service --no-pager -o cat --since "$since" |
    grep -E "HEAD is now|updated" || true

for svc in $restart; do
    systemctl restart "$svc"
    echo "restarted $svc"
done

nginx -t -q && systemctl reload nginx

for svc in tinker-subscribe tinker-pages; do
    printf '%s: %s\n' "$svc" "$(systemctl is-active "$svc" || true)"
done
echo "site at $(git -C /srv/tinker/site -c safe.directory=/srv/tinker/site log --oneline -1)"

# The server deploys origin/main (pulled over ssh as tinkersite), not this checkout.
site=$(git -C /srv/tinker/site -c safe.directory=/srv/tinker/site rev-parse HEAD)
[ "$(git -C "$REPO" -c safe.directory="$REPO" rev-parse HEAD)" = "$site" ] ||
    echo "warning: this checkout is not what was deployed; push it to main first" >&2
