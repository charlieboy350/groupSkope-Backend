#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
#  GroupSkope API — one-time setup on a fresh EC2 instance: Ubuntu 24.04 or Amazon Linux 2023.
#
#  On the server, from the cloned repo (no files to copy, nothing to edit):
#    cd ~/groupSkope-Backend && git pull && bash deploy/setup-ec2.sh api.yourdomain.com you@yourdomain.com
#  If there's no .env yet, the script creates it (database host, Bedrock, WhatsApp, fresh secrets)
#  and asks for the database password once (typed hidden). Domain/email are asked for if you leave them out.
#  (Or copy your Mac's backend/.env into the repo folder (or ~/) first — the script uses it as is.)
#
#  Safe to re-run: every step checks what's already done.
#  What it does: packages, Node 22 + PM2, 2 GB swap, data folders,
#  GitHub deploy key, clone + build, database migrations, PM2 (auto-start on reboot),
#  Nginx reverse proxy, and HTTPS (Let's Encrypt) once your domain points at the server.
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

DOMAIN="${1:-}"
EMAIL="${2:-}"
REPO_SSH="git@github.com:charlieboy350/groupSkope-Backend.git"
REPO_HTTPS="https://github.com/charlieboy350/groupSkope-Backend.git"
REPO_PAGE="https://github.com/charlieboy350/groupSkope-Backend/settings/keys/new"
# Run from inside a clone → use that clone; otherwise clone into ~/groupskope-backend.
SCRIPT_REPO="$(cd "$(dirname "$0")/.." 2>/dev/null && pwd)"
if [ -d "$SCRIPT_REPO/.git" ]; then APP_DIR="$SCRIPT_REPO"; else APP_DIR="$HOME/groupskope-backend"; fi
ENV_UPLOADED="$HOME/.env"
# Production database (AWS RDS, ap-southeast-2) — the password is asked for, never stored in the repo.
RDS_HOST_DEFAULT="groupskope.cx6kokwcogfl.ap-southeast-2.rds.amazonaws.com"
DATA_DIR="/var/lib/groupskope"
DEPLOY_KEY="$HOME/.ssh/groupskope_deploy"

step() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
warn() { printf '\033[1;33m!  %s\033[0m\n' "$*"; }
die()  { printf '\n\033[1;31mx  %s\033[0m\n' "$*" >&2; exit 1; }

# ── preflight ────────────────────────────────────────────────────────────────
[ "$(id -u)" -ne 0 ] || die "Run this as the normal login user (ubuntu / ec2-user), not root (it uses sudo where needed)."
# Ubuntu/Debian → apt; Amazon Linux 2023 → dnf.
if command -v apt-get >/dev/null 2>&1; then OS=debian; elif command -v dnf >/dev/null 2>&1; then OS=amazon; else die "Unsupported OS — use Ubuntu 24.04 or Amazon Linux 2023."; fi
[ -n "$DOMAIN" ] || read -rp "API domain (e.g. api.groupskope.com): " DOMAIN
[ -n "$EMAIL" ] || read -rp "Email for the HTTPS certificate (Let's Encrypt notices): " EMAIL
[ -n "$DOMAIN" ] && [ -n "$EMAIL" ] || die "Need both: bash deploy/setup-ec2.sh api.yourdomain.com you@yourdomain.com"

# Writes KEY=VALUE into an env file safely (any characters in the value; single-quoted for dotenv).
set_env() { # file key value
  python3 - "$1" "$2" "$3" <<'PY'
import sys, re
path, key, val = sys.argv[1], sys.argv[2], sys.argv[3]
if "'" in val or "\n" in val: sys.exit("value can't contain ' or a newline")
line = key + "='" + val + "'"
try: lines = open(path).read().splitlines()
except FileNotFoundError: lines = []
for i, l in enumerate(lines):
    if re.match(r"^" + re.escape(key) + r"=", l): lines[i] = line; break
else: lines.append(line)
open(path, "w").write("\n".join(lines) + "\n")
PY
}

# Find or create .env: in the clone if we're in one, else in ~/ (moved into the clone after cloning).
if [ -d "$APP_DIR/.git" ]; then
  ENV_FILE="$APP_DIR/.env"
  if [ -f "$ENV_UPLOADED" ] && [ ! -f "$ENV_FILE" ]; then mv -f "$ENV_UPLOADED" "$ENV_FILE"; fi
else
  ENV_FILE="$ENV_UPLOADED"
fi
if [ ! -f "$ENV_FILE" ]; then
  step "Creating .env"
  cat > "$ENV_FILE" <<ENV
# GroupSkope API — production. Created by deploy/setup-ec2.sh on $(date -u +%Y-%m-%d). Not in git.
PORT=4000
JWT_SECRET=$(openssl rand -hex 32)
# Your frontend URL(s), comma-separated, e.g. https://groupskope.vercel.app,https://app.groupskope.com
CORS_ORIGIN=
DB_HOST=$RDS_HOST_DEFAULT
DB_PORT=5432
DB_USER=postgres
DB_PASSWORD=''
DB_NAME=postgres
SUPERADMIN_EMAILS=$EMAIL
WHATSAPP_PROVIDER=baileys
WA_AUTH_DIR=$DATA_DIR/wa-auth
WA_MEDIA_DIR=$DATA_DIR/wa-media
LLM_PROVIDER=bedrock
AWS_REGION=ap-southeast-2
# Bedrock API key (empty = use the EC2 instance role)
AWS_BEARER_TOKEN_BEDROCK=
LLM_MODEL=
LLM_PRICE_INPUT_PER_MTOK=4
LLM_PRICE_OUTPUT_PER_MTOK=20
LLM_PRICE_CACHE_READ_PER_MTOK=0.2
LLM_PRICE_CACHE_WRITE_PER_MTOK=5
INTEGRATIONS_SECRET=$(openssl rand -hex 32)
AI_MARKUP_PERCENT=1
PADDLE_FEE_PERCENT=5
PADDLE_FEE_FIXED_USD=0.50
WALLET_MIN_BALANCE_USD=0.05
STT_PRICE_PER_MINUTE_USD=0.006
PADDLE_ENV=sandbox
PADDLE_API_KEY=
PADDLE_CLIENT_TOKEN=
PADDLE_WEBHOOK_SECRET=
PADDLE_PRICE_CORE=
PADDLE_PRICE_PRO=
PADDLE_TOPUP_PRICES=
STT_API_KEY=
STT_BASE_URL=https://api.openai.com/v1
STT_MODEL=whisper-1
ENV
fi
chmod 600 "$ENV_FILE"
if grep -Eq "^DB_PASSWORD=(''|\"\"|)$" "$ENV_FILE" || ! grep -q "^DB_PASSWORD=" "$ENV_FILE"; then
  echo
  read -rsp "RDS database password (master password for user postgres — hidden, press Enter when done): " DBPW; echo
  [ -n "$DBPW" ] || die "No password entered."
  set_env "$ENV_FILE" DB_PASSWORD "$DBPW"; unset DBPW
  echo "Saved to $ENV_FILE (readable only by you)."
fi

# ── packages ─────────────────────────────────────────────────────────────────
step "System packages"
if [ "$OS" = debian ]; then
  sudo apt-get update -y
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y git curl nginx certbot python3-certbot-nginx dnsutils
else
  # Amazon Linux 2023 ships curl-minimal (enough); dig comes from bind-utils.
  sudo dnf install -y git nginx bind-utils python3 tar
  if ! command -v certbot >/dev/null 2>&1; then
    # Not in every AL2023 repo — fall back to Certbot's official pip install in its own venv.
    sudo dnf install -y certbot python3-certbot-nginx 2>/dev/null || {
      sudo dnf install -y python3-pip augeas-libs
      sudo python3 -m venv /opt/certbot
      sudo /opt/certbot/bin/pip install --quiet --upgrade pip certbot certbot-nginx
      sudo ln -sf /opt/certbot/bin/certbot /usr/bin/certbot
    }
  fi
fi

step "Node.js 22 + PM2"
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)"
if [ "$NODE_MAJOR" -lt 20 ]; then
  if [ "$OS" = debian ]; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
    sudo apt-get install -y nodejs
  else
    curl -fsSL https://rpm.nodesource.com/setup_22.x | sudo bash -
    sudo dnf install -y nodejs
  fi
fi
node -v
command -v pm2 >/dev/null || sudo npm install -g pm2

step "Swap file (2 GB — keeps builds from running out of memory)"
if ! swapon --show | grep -q '/swapfile'; then
  sudo dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  sudo chmod 600 /swapfile
  sudo mkswap /swapfile >/dev/null
  sudo swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi
free -h | sed -n '1,3p'

# ── data folders ────────────────────────────────────────────────────────────
step "WhatsApp data folders ($DATA_DIR)"
sudo mkdir -p "$DATA_DIR/wa-auth" "$DATA_DIR/wa-media"
sudo chown -R "$USER:$USER" "$DATA_DIR"
chmod 700 "$DATA_DIR/wa-auth"

# ── GitHub access ────────────────────────────────────────────────────────────
step "GitHub access"
if git ls-remote "$REPO_HTTPS" >/dev/null 2>&1; then
  REPO_URL="$REPO_HTTPS"; echo "Repository is public — no deploy key needed"
else
REPO_URL="$REPO_SSH"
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
fi
echo "GitHub access OK"

# ── code ─────────────────────────────────────────────────────────────────────
step "Code"
if [ -d "$APP_DIR/.git" ]; then
  git -C "$APP_DIR" remote set-url origin "$REPO_URL"   # update.sh pulls without passwords
  git -C "$APP_DIR" pull --ff-only
else
  git clone "$REPO_URL" "$APP_DIR"
fi
if [ -f "$ENV_UPLOADED" ]; then mv -f "$ENV_UPLOADED" "$APP_DIR/.env"; fi
chmod 600 "$APP_DIR/.env"
cd "$APP_DIR"

step "Install + build"
npm ci --no-audit --no-fund
npm run build

step "Database migrations (AWS RDS)"
if ! npm run db:migrate:prod; then
  die "Couldn't set up the database. Check: (1) RDS → your database → 'Set up EC2 connection' with this instance, (2) DB_PASSWORD / DB_HOST in .env, (3) RDS and EC2 are in the same region/VPC."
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
if [ -d /etc/nginx/sites-available ]; then NGINX_CONF=/etc/nginx/sites-available/groupskope; else NGINX_CONF=/etc/nginx/conf.d/groupskope.conf; fi
sudo tee "$NGINX_CONF" >/dev/null <<NGINX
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
if [ -d /etc/nginx/sites-enabled ]; then
  sudo ln -sf "$NGINX_CONF" /etc/nginx/sites-enabled/groupskope
  sudo rm -f /etc/nginx/sites-enabled/default
fi
sudo nginx -t
sudo systemctl enable --now nginx >/dev/null 2>&1 || true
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
