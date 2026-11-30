#!/usr/bin/env bash
# GroupSkope API — deploy the latest code on the EC2 server.
#   bash ~/groupskope-backend/deploy/update.sh
# Pulls main, installs, builds, reloads PM2 and checks /health. (No database migrations.)
# WhatsApp sessions reconnect automatically after the reload (stored in /var/lib/groupskope).
set -euo pipefail
cd "$(dirname "$0")/.."

step() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
die()  { printf '\n\033[1;31mx  %s\033[0m\n' "$*" >&2; exit 1; }

step "Pull latest code"
BEFORE="$(git rev-parse --short HEAD)"
git pull --ff-only
AFTER="$(git rev-parse --short HEAD)"
echo "$BEFORE → $AFTER"

step "Install + build"
npm ci --no-audit --no-fund
npm run build

# No migrations here — schema changes are run from your Mac (npm run db:migrate:prod).

step "Reload API"
pm2 reload groupskope-api --update-env || pm2 startOrReload ecosystem.config.js
pm2 save >/dev/null
for _ in $(seq 1 30); do curl -fsS http://127.0.0.1:4000/health >/dev/null 2>&1 && break; sleep 1; done
curl -fsS http://127.0.0.1:4000/health || die "API isn't healthy — see: pm2 logs groupskope-api --lines 50"
echo
step "Deployed $AFTER"
