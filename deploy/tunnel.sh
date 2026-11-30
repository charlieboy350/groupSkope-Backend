#!/usr/bin/env bash
# Opens a private tunnel from your Mac to the LIVE database (RDS stays closed to the internet):
#   localhost:<DB_PORT from .env.live>  →  EC2 server  →  RDS:5432
# Usage (backend folder):  npm run db:tunnel     then, in another terminal:  npm run dev:live
# Settings come from .env.live: TUNNEL_HOST, TUNNEL_SSH_KEY, TUNNEL_USER, DB_PORT, DB_SSL_SERVERNAME.
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f .env.live ] || { echo "Missing backend/.env.live"; exit 1; }

get() { grep -E "^$1=" .env.live | tail -n1 | cut -d= -f2- | sed -e "s/^['\"]//" -e "s/['\"]\$//"; }
HOST="$(get TUNNEL_HOST)"; KEY="$(get TUNNEL_SSH_KEY)"; USER_NAME="$(get TUNNEL_USER)"
LOCAL_PORT="$(get DB_PORT)"; RDS_HOST="$(get DB_SSL_SERVERNAME)"
KEY="${KEY/#\~/$HOME}"; USER_NAME="${USER_NAME:-ubuntu}"; LOCAL_PORT="${LOCAL_PORT:-5433}"

[ -n "$HOST" ] || { echo "Set TUNNEL_HOST (your EC2 Elastic IP) in backend/.env.live"; exit 1; }
[ -n "$RDS_HOST" ] || { echo "Set DB_SSL_SERVERNAME (your RDS endpoint) in backend/.env.live"; exit 1; }
[ -f "$KEY" ] || { echo "SSH key not found: $KEY — set TUNNEL_SSH_KEY in backend/.env.live to your .pem file"; exit 1; }
chmod 600 "$KEY" 2>/dev/null || true

# Amazon's RDS certificate bundle (public), used to verify the database's TLS certificate.
if [ ! -s certs/rds-global-bundle.pem ]; then
  mkdir -p certs
  curl -fsSL https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem -o certs/rds-global-bundle.pem
fi

if lsof -nP -iTCP:"$LOCAL_PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "Port $LOCAL_PORT is already in use — is the tunnel already open?"; exit 1
fi
echo "Tunnel open: localhost:$LOCAL_PORT → $RDS_HOST:5432 (via $USER_NAME@$HOST). Leave this running; Ctrl-C to close."
exec ssh -i "$KEY" -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -L "127.0.0.1:$LOCAL_PORT:$RDS_HOST:5432" "$USER_NAME@$HOST"
