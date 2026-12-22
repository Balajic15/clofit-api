#!/usr/bin/env bash
# One-time setup of the CloFit API on an Ubuntu 24.04 AWS Lightsail instance.
# Safe to run on a box that already serves other sites through Caddy: it only adds its own block.
#
#   scp -i KEY deploy/aws/* ubuntu@HOST:~/clofit-setup/
#   ssh -i KEY ubuntu@HOST 'bash ~/clofit-setup/setup.sh clofit.duckdns.org'
#
# Then put the secrets in /etc/clofit/api.env (sudo nano /etc/clofit/api.env) and run deploy.ps1.
set -euo pipefail

# The HTTPS address. Leave it out to set up everything else now and add HTTPS later.
DOMAIN="${1:-}"
PORT=3100
HERE="$(cd "$(dirname "$0")" && pwd)"

echo "== Node.js 22"
if ! node -v 2>/dev/null | grep -qE '^v(2[2-9]|[3-9][0-9])\.'; then
  sudo install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | sudo gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_22.x nodistro main" | sudo tee /etc/apt/sources.list.d/nodesource.list >/dev/null
  sudo apt-get update -y
  sudo apt-get install -y nodejs
fi
node -v

echo "== Caddy (HTTPS)"
command -v caddy >/dev/null || sudo apt-get install -y caddy

echo "== App user and folders"
id clofit >/dev/null 2>&1 || sudo useradd --system --home-dir /opt/clofit --shell /usr/sbin/nologin clofit
sudo install -d -o clofit -g clofit -m 0755 /opt/clofit
sudo install -m 0755 "$HERE/remote-update.sh" /opt/clofit/remote-update.sh

echo "== Secrets file"
sudo install -d -m 0750 /etc/clofit
if [ ! -f /etc/clofit/api.env ]; then
  sudo tee /etc/clofit/api.env >/dev/null <<EOF
# CloFit API settings. Use the SAME values as on Render, especially JWT_SECRET,
# so a login made on one server works on the other.
PORT=$PORT
TRUST_PROXY=true
MONGODB_URI=
MONGODB_DB=clofit
JWT_SECRET=
GEMINI_API_KEY=
GEMINI_MODEL=gemini-flash-latest
WEB_ORIGINS=https://clofit-web.onrender.com
CONSENT_VERSION=2026-12-19
EOF
  sudo chmod 600 /etc/clofit/api.env
  echo "Created /etc/clofit/api.env: fill it in before the first deploy."
else
  echo "/etc/clofit/api.env already exists: left as it is."
fi

echo "== Service"
sudo install -m 0644 "$HERE/clofit-api.service" /etc/systemd/system/clofit-api.service
sudo systemctl daemon-reload
sudo systemctl enable clofit-api >/dev/null
sudo install -m 0644 "$HERE/clofit-dispatch.service" /etc/systemd/system/clofit-dispatch.service
sudo systemctl daemon-reload
sudo systemctl enable clofit-dispatch >/dev/null

CADDYFILE=/etc/caddy/Caddyfile
if [ -z "$DOMAIN" ]; then
  echo "== No domain given: skipping HTTPS. Run again with the domain to add it."
elif sudo grep -q '# clofit-api' "$CADDYFILE"; then
  echo "Caddy already has the clofit-api block: left as it is."
else
  echo "== Caddy site for $DOMAIN"
  sudo cp "$CADDYFILE" "$CADDYFILE.before-clofit"
  sudo tee -a "$CADDYFILE" >/dev/null <<EOF

# clofit-api (added by CloFit deploy/aws/setup.sh)
$DOMAIN {
	encode gzip
	request_body {
		max_size 4MB
	}
	reverse_proxy 127.0.0.1:$PORT {
		# Send the helper's streamed reply as it comes.
		flush_interval -1
	}
}
EOF
  if sudo caddy validate --config "$CADDYFILE" --adapter caddyfile >/dev/null 2>&1; then
    sudo systemctl reload caddy
  else
    echo "The new Caddy config did not validate; putting the old one back."
    sudo cp "$CADDYFILE.before-clofit" "$CADDYFILE"
    exit 1
  fi
fi

cat <<EOF

Done. Next:
  1. Point $DOMAIN at this server's static IP (DuckDNS, or an A record at your DNS host).
  2. Make sure the Lightsail firewall allows HTTP (80) and HTTPS (443).
  3. sudo nano /etc/clofit/api.env   and fill in MONGODB_URI, JWT_SECRET, GEMINI_API_KEY.
  4. In MongoDB Atlas > Network Access, allow this server's static IP.
  5. From your PC: powershell -ExecutionPolicy Bypass -File deploy\\aws\\deploy.ps1 -Server <static IP>
EOF
