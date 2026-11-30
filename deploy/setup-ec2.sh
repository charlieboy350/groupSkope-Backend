#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
#  GroupSkope API — one-time setup on a fresh Ubuntu 24.04 EC2 instance.
#
#  From your Mac (backend folder), copy this script and your production env up:
#    scp -i ~/path/key.pem deploy/setup-ec2.sh .env.production ubuntu@<server-ip>:~/
#  Then on the server:
#    bash ~/setup-ec2.sh api.yourdomain.com you@yourdomain.com
#
#  Safe to re-run: every step checks what's already done.
#  What it does: packages, Node 22 + PM2, 2 GB swap, data folders, Amazon RDS certificate,
#  GitHub deploy key, clone + build, database migrations, PM2 (auto-start on reboot),
#  Nginx reverse proxy, and HTTPS (Let's Encrypt) once your domain points at the server.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

DOMAIN="${1:-}"
EMAIL="${2:-}"
REPO_SSH="git@github.com:charlieboy350/groupSkope-Backend.git"
REPO_PAGE="https://github.com/charlieboy350/groupSkope-Backend/settings/keys/new"
APP_DIR="$HOME/groupskope-backend"
ENV_UPLOADED="$HOME/.env.production"
DATA_DIR="/var/lib/groupskope"
RDS_CA="/etc/ssl/certs/rds-global-bundle.pem"
DEPLOY_KEY="$HOME/.ssh/groupskope_deploy"

step() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m!  %s\033[0m\n' "$*"; }
die()  { printf '\n\033[1;31mx  %s\033[0m\n' "$*" >&2; exit 1; }

# ── preflight ────────────────────────────────────────────────────────────────
[ -n "$DOMAIN" ] && [ -n "$EMAIL" ] || die "Usage: bash setup-ec2.sh api.yourdomain.com you@yourdomain.com"
[ "$(id -u)" -ne 0 ] || die "Run this as the normal 'ubuntu' user, not root (it uses sudo where needed)."
if [ ! -f "$ENV_UPLOADED" ] && [ ! -f "$APP_DIR/.env.production" ]; then
  die "No .env.production found. From your Mac run:  scp -i key.pem .env.production ubuntu@<server-ip>:~/"
fi
ENV_FILE="$ENV_UPLOADED"; [ -f "$ENV_FILE" ] || ENV_FILE="$APP_DIR/.env.production"
if grep -Eq "^DB_PASSWORD=(''|\"\"|)$" "$ENV_FILE"; then
  die "DB_PASSWORD is empty in .env.production — paste your RDS password on your Mac, then scp the file again."
fi

# ── packages ─────────────────────────────────────────────────────────────────
step "System packages"
sudo apt-get update -y
sudo DEBIAN_FRONTEND=noninteractive apt-get install -y git curl nginx certbot python3-certbot-nginx dnsutils

step "Node.js 22 + PM2"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 20 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
node -v
command -v pm2 >/dev/null || sudo npm install -g pm2

step "Swap file (2 GB — keeps builds from running out of memory)"
if ! swapon --show | grep -q '/swapfile'; then
  sudo fallocate -l 2G /swapfile
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi
free -h | sed -n '1,3p'

# ── data + certificate ───────────────────────────────────────────────────────
step "WhatsApp data folders ($DATA_DIR) + Amazon RDS certificate"
sudo mkdir -p "$DATA_DIR/wa-auth" "$DATA_DIR/wa-media"
sudo chown -R "$USER:$USER" "$DATA_DIR"
chmod 700 "$DATA_DIR/wa-auth"
sudo curl -fsSL https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem -o "$RDS_CA"

# ── GitHub access ────────────────────────────────────────────────────────────
step "GitHub access (read-only deploy key)"
mkdir -p "$HOME/.ssh" && chmod 700 "$HOME/.ssh"
[ -f "$DEPLOY_KEY" ] || ssh-keygen -q -t ed25519 -N "" -C "groupskope-ec2" -f "$DEPLOY_KEY"
if ! grep -q "IdentityFile $DEPLOY_KEY" "$HOME/.ssh/config" 2>/dev/null; then
  printf 'Host github.com\n  IdentityFile %s\n  IdentitiesOnly yes\n' "$DEPLOY_KEY" >> "$HOME/.ssh/config"
  chmod 600 "$HOME/.ssh/config"
fi
grep -q '^github.com ' "$HOME/.ssh/known_hosts" 2>/dev/null || ssh-keyscan -t ed25519 github.com >> "$HOME/.ssh/known_hosts" 2>/dev/null
github_ok() { ssh -T -o BatchMode=yes git@github.com 2>&1 | grep -q "successfully authenticated"; }
if ! github_ok; then
  echo
  echo "Add this key to GitHub so the server can download the code:"
  echo "  1. Open $REPO_PAGE"
  echo "  2. Title: groupskope-ec2   (leave 'Allow write access' OFF)"
  echo "  3. Paste this key and click 'Add key':"
  echo
  cat "$DEPLOY_KEY.pub"
  echo
  read -rp "Press Enter after you've added the key... " _
  github_ok || die "GitHub still refuses the key. Check you added it to the groupSkope-Backend repo, then re-run this script."
fi
echo "GitHub access OK"

# ── code ─────────────────────────────────────────────────────────────────────
step "Code"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" pull --ff-only
else
  git clone "$REPO_SSH" "$APP_DIR"
fi
if [ -f "$ENV_UPLOADED" ]; then mv -f "$ENV_UPLOADED" "$APP_DIR/.env.production"; fi
chmod 600 "$APP_DIR/.env.production"
cd "$APP_DIR"

step "Install + build"
npm ci --no-audit --no-fund
npm run build

step "Database migrations (AWS RDS)"
if ! npm run db:migrate:prod; then
  die "Couldn't set up the database. Check: (1) RDS → your database → 'Set up EC2 connection' with this instance, (2) DB_PASSWORD / DB_HOST in .env.production, (3) RDS and EC2 are in the same region/VPC."
fi

# ── run ──────────────────────────────────────────────────────────────────────
step "Start the API with PM2 (auto-starts on reboot)"
mkdir -p logs
pm2 startOrReload ecosystem.config.js
pm2 save
sudo env PATH="$PATH:/usr/bin" pm2 startup systemd -u "$USER" --hp "$HOME" >/dev/null
pm2 describe pm2-logrotate >/dev/null 2>&1 || pm2 install pm2-logrotate >/dev/null
for _ in $(seq 1 30); do curl -fsS http://127.0.0.1:4000/health >/dev/null 2>&1 && break; sleep 1; done
curl -fsS http://127.0.0.1:4000/health || die "API didn't start — see: pm2 logs groupskope-api --lines 50"
echo

# ── nginx + https ────────────────────────────────────────────────────────────
step "Nginx → API (http://$DOMAIN)"
sudo tee /etc/nginx/sites-available/groupskope >/dev/null <<NGINX
server {
    listen 80;
    server_name $DOMAIN;
    client_max_body_size 5m;
    location / {
        proxy_pass http://127.0.0.1:4000;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 120s;
    }
}
NGINX
sudo ln -sf /etc/nginx/sites-available/groupskope /etc/nginx/sites-enabled/groupskope
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx

step "HTTPS certificate for $DOMAIN"
PUBLIC_IP="$(curl -fsS https://checkip.amazonaws.com | tr -d '[:space:]')"
DNS_IP="$(dig +short A "$DOMAIN" | tail -n1)"
if [ "$DNS_IP" = "$PUBLIC_IP" ]; then
  sudo certbot --nginx -d "$DOMAIN" -m "$EMAIL" --agree-tos --non-interactive --redirect
  HTTPS_OK=yes
else
  HTTPS_OK=no
  warn "$DOMAIN points to '${DNS_IP:-nothing}', but this server is $PUBLIC_IP."
  warn "Add a DNS A record:  $DOMAIN  →  $PUBLIC_IP  (use an Elastic IP so it never changes), wait a few minutes, then run:"
  warn "  sudo certbot --nginx -d $DOMAIN -m $EMAIL --agree-tos --redirect"
fi

# ── summary ──────────────────────────────────────────────────────────────────
step "Done"
echo "API:            $([ "$HTTPS_OK" = yes ] && echo "https://$DOMAIN/health" || echo "http://$PUBLIC_IP/health  (HTTPS pending DNS)")"
echo "Logs:           pm2 logs groupskope-api"
echo "Restart:        pm2 restart groupskope-api"
echo "Update later:   bash ~/groupskope-backend/deploy/update.sh"
echo
echo "Next:"
echo "  • Frontend: NEXT_PUBLIC_API_URL=https://$DOMAIN in frontend/.env.production, and add your Vercel URL to CORS_ORIGIN here."
echo "  • WhatsApp: link the number again from the live app (sessions are stored on this server in $DATA_DIR)."
echo "  • Back up $DATA_DIR (EBS snapshots) — losing it means every customer re-scans the QR."
