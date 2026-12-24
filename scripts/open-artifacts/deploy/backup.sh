#!/bin/sh
# Daily copy of every artifact, comment and version; keeps 14 days. Run by cron on prod.
# Restore: stop the stack, unpack into ~/open-artifacts, start it again.
set -eu
umask 077
cd "$HOME/open-artifacts"
out="$HOME/open-artifacts-backups"
mkdir -p -m 700 "$out"
rm -rf data/snapshot
mkdir -m 700 data/snapshot
# Databases through SQLite, so a write in progress is not cut in half.
python3 - <<'PY'
import sqlite3
for source, copy in (("data/site/host.db", "host.db"), ("data/bridge/bridge.db", "bridge.db")):
    with sqlite3.connect(source) as db, sqlite3.connect(f"data/snapshot/{copy}") as to:
        db.backup(to)
PY
tar -czf "$out/.partial.tgz" --exclude='data/site/host.db*' --exclude='data/bridge/bridge.db*' \
  --transform='s,^data/snapshot/host.db,data/site/host.db,' \
  --transform='s,^data/snapshot/bridge.db,data/bridge/bridge.db,' \
  data .env
mv "$out/.partial.tgz" "$out/open-artifacts-$(date -u +%Y%m%d).tgz"
rm -rf data/snapshot
find "$out" -name 'open-artifacts-*.tgz' -mtime +14 -delete
