#!/usr/bin/env bash
# Runs on the server (as root, from deploy.ps1). Installs ~/clofit-api.tgz, restarts the API,
# and puts the previous version back if the new one does not pass its health check.
set -euo pipefail

ARCHIVE="${1:-/home/ubuntu/clofit-api.tgz}"
BASE=/opt/clofit
APP=$BASE/api
NEW=$BASE/api.new
PREV=$BASE/api.prev
PORT=$(grep -E '^PORT=' /etc/clofit/api.env | cut -d= -f2 || true)
PORT=${PORT:-3100}

for key in MONGODB_URI JWT_SECRET GEMINI_API_KEY; do
  if ! grep -qE "^$key=.+" /etc/clofit/api.env; then
    echo "$key is empty in /etc/clofit/api.env. Fill it in first (sudo nano /etc/clofit/api.env)."
    exit 1
  fi
done

echo "== Unpacking"
rm -rf "$NEW"
mkdir -p "$NEW"
# --no-same-permissions: folders packed on Windows/OneDrive can arrive read-only.
tar --warning=no-unknown-keyword --no-same-permissions --no-same-owner -xzf "$ARCHIVE" -C "$NEW"
chmod -R u+rwX,go+rX "$NEW"
test -f "$NEW/dist/server.js" || { echo "dist/server.js missing from the archive"; exit 1; }

echo "== Installing packages"
cd "$NEW"
npm ci --omit=dev --no-audit --no-fund --loglevel=error
chown -R clofit:clofit "$NEW"

echo "== Switching over"
rm -rf "$PREV"
if [ -d "$APP" ]; then mv "$APP" "$PREV"; fi
mv "$NEW" "$APP"
systemctl restart clofit-api

for _ in $(seq 1 30); do
  if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    echo "== Healthy on port $PORT"
    exit 0
  fi
  sleep 1
done

echo "== Health check failed. Last log lines:"
journalctl -u clofit-api -n 30 --no-pager || true
if [ -d "$PREV" ]; then
  echo "== Putting the previous version back"
  rm -rf "$APP"
  mv "$PREV" "$APP"
  systemctl restart clofit-api
fi
exit 1
