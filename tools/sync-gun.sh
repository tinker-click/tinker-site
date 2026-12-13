#!/bin/sh
# Copy what the wrapper needs for shared data on GUN from the Tinker repository into
# public/_tinker/gun/: GUN's browser files as Tinker pins them (ui/vendor/gun) and the data
# host with its rules (ui/js/data/gun-host.js, shared-rules.js), the same code the desktop
# and the super node run, then stamps them (tools/stamp_assets.py: the module imports too, so
# browsers never keep an old copy). Commit what changed.
#
#   tools/sync-gun.sh [path to the tinker checkout]   (default ../tinker)
set -eu
site=$(cd "$(dirname "$0")/.." && pwd)
tinker=${1:-"$site/../tinker"}
dst="$site/public/_tinker/gun"
[ -f "$tinker/ui/vendor/gun/gun.js" ] || { echo "no ui/vendor/gun in $tinker" >&2; exit 1; }
mkdir -p "$dst"
for f in gun.js sea.js radix.js radisk.js store.js rindexed.js LICENSE.md VERSION; do
  cp "$tinker/ui/vendor/gun/$f" "$dst/$f"
done
cp "$tinker/ui/js/data/gun-host.js" "$tinker/ui/js/data/shared-rules.js" "$dst/"
python3 "$site/tools/stamp_assets.py" || python "$site/tools/stamp_assets.py"
echo "public/_tinker/gun: $(cat "$dst/VERSION")"
