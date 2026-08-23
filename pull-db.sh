#!/bin/bash
set -e

# --- Configuration & Flags ---
if [ -f .env ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    # Skip comments and empty lines
    [[ "$line" =~ ^#.*$ ]] || [ -z "$line" ] && continue
    # Export securely with proper string handling
    export "$line"
  done < .env
fi

# Defaults
REMOTE_HOST="${REMOTE_HOST:-pi}"

# SSH host used ONLY for sync (pull-db / uploads).
# The remote instance is behind Cloudflare WARP/Tunnel, so a separate alias is
# needed that has `ProxyCommand cloudflared access ssh --hostname <host>` in
# ~/.ssh/config. Falls back to REMOTE_HOST if not explicitly set.
CF_SYNC_HOST="${CF_SYNC_HOST:-$REMOTE_HOST}"

USE_SUDO=""

# --- Argument Parsing ---
for arg in "$@"; do
  case $arg in
    --sudo)
      USE_SUDO="sudo"
      shift
      ;;
  esac
done

LIVE_CONTAINER="stalker-m3u-server"
BETA_CONTAINER="stalker-m3u-server-beta"

echo "🚚 Pulling databases from remote host '$CF_SYNC_HOST' (via Cloudflare)..."

# Create a local backup of the current local database before merging
if [ -f database.sqlite ]; then
  echo "💾 Backing up local database.sqlite to database.sqlite.bak..."
  cp database.sqlite database.sqlite.bak
fi

# 1. Pull Live DB
LIVE_PULLED=false
echo "📥 Attempting to pull live DB..."
if ssh "$CF_SYNC_HOST" "[ -f ~/stalker-data/${LIVE_CONTAINER}/database.sqlite ]" 2>/dev/null; then
  echo "  Found live DB on host path."
  scp "$CF_SYNC_HOST:~/stalker-data/${LIVE_CONTAINER}/database.sqlite" ./remote_live.sqlite 2>/dev/null && LIVE_PULLED=true
elif ssh "$CF_SYNC_HOST" "${USE_SUDO} docker ps -a -q -f name=^${LIVE_CONTAINER}$ | grep -q ." 2>/dev/null; then
  echo "  Found live DB inside container."
  if ssh "$CF_SYNC_HOST" "${USE_SUDO} docker cp ${LIVE_CONTAINER}:/app/database.sqlite /tmp/remote_live.sqlite" 2>/dev/null; then
    scp "$CF_SYNC_HOST:/tmp/remote_live.sqlite" ./remote_live.sqlite 2>/dev/null && LIVE_PULLED=true
    ssh "$CF_SYNC_HOST" "${USE_SUDO} rm -f /tmp/remote_live.sqlite"
  fi
fi

# 2. Pull Beta DB
BETA_PULLED=false
echo "📥 Attempting to pull beta DB..."
if ssh "$CF_SYNC_HOST" "[ -f ~/stalker-data/${BETA_CONTAINER}/database.sqlite ]" 2>/dev/null; then
  echo "  Found beta DB on host path."
  scp "$CF_SYNC_HOST:~/stalker-data/${BETA_CONTAINER}/database.sqlite" ./remote_beta.sqlite 2>/dev/null && BETA_PULLED=true
elif ssh "$CF_SYNC_HOST" "${USE_SUDO} docker ps -a -q -f name=^${BETA_CONTAINER}$ | grep -q ." 2>/dev/null; then
  echo "  Found beta DB inside container."
  if ssh "$CF_SYNC_HOST" "${USE_SUDO} docker cp ${BETA_CONTAINER}:/app/database.sqlite /tmp/remote_beta.sqlite" 2>/dev/null; then
    scp "$CF_SYNC_HOST:/tmp/remote_beta.sqlite" ./remote_beta.sqlite 2>/dev/null && BETA_PULLED=true
    ssh "$CF_SYNC_HOST" "${USE_SUDO} rm -f /tmp/remote_beta.sqlite"
  fi
fi

# 3. Merge Databases
if [ "$LIVE_PULLED" = "true" ]; then
  echo "🔄 Merging live DB changes..."
  npx ts-node -r tsconfig-paths/register src/utils/mergeDatabases.ts database.sqlite remote_live.sqlite
  rm -f remote_live.sqlite
else
  echo "⚠️ Live DB was not found on remote."
fi

if [ "$BETA_PULLED" = "true" ]; then
  echo "🔄 Merging beta DB changes..."
  npx ts-node -r tsconfig-paths/register src/utils/mergeDatabases.ts database.sqlite remote_beta.sqlite
  rm -f remote_beta.sqlite
else
  echo "⚠️ Beta DB was not found on remote."
fi

# 4. Sync uploads (images/screenshots) from remote Docker volume
# Uses CF_SYNC_HOST — the Cloudflare-tunneled SSH alias. Only sync goes through
# Cloudflare; deploy.sh uses the direct REMOTE_HOST connection.
echo "🖼️  Syncing uploads (images/screenshots) from remote (via Cloudflare)..."
mkdir -p ./uploads

UPLOADS_SYNCED=false

# Try syncing from the host-mounted volume path first (preferred — no Docker needed).
# rsync uses -e ssh so it inherits the same Cloudflare ProxyCommand from ~/.ssh/config.
if ssh "$CF_SYNC_HOST" "[ -d ~/stalker-data/${LIVE_CONTAINER}/uploads ]" 2>/dev/null; then
  echo "  Found uploads on host volume path. Syncing..."
  rsync -avz --ignore-existing \
    -e ssh \
    "$CF_SYNC_HOST:~/stalker-data/${LIVE_CONTAINER}/uploads/" \
    ./uploads/ 2>/dev/null && UPLOADS_SYNCED=true || true
fi

# Fallback: copy out of the running container if volume path not available
if [ "$UPLOADS_SYNCED" = "false" ]; then
  echo "  Trying to copy uploads from inside container..."
  if ssh "$CF_SYNC_HOST" "${USE_SUDO} docker ps -q -f name=^${LIVE_CONTAINER}$" 2>/dev/null | grep -q .; then
    ssh "$CF_SYNC_HOST" "${USE_SUDO} docker cp ${LIVE_CONTAINER}:/app/data/uploads /tmp/remote_uploads" 2>/dev/null || true
    if ssh "$CF_SYNC_HOST" "[ -d /tmp/remote_uploads ]" 2>/dev/null; then
      rsync -avz --ignore-existing \
        -e ssh \
        "$CF_SYNC_HOST:/tmp/remote_uploads/" \
        ./uploads/ 2>/dev/null && UPLOADS_SYNCED=true || true
      ssh "$CF_SYNC_HOST" "${USE_SUDO} rm -rf /tmp/remote_uploads"
    fi
  fi
fi

if [ "$UPLOADS_SYNCED" = "true" ]; then
  echo "✅ Uploads synced successfully."
else
  echo "⚠️  Could not sync uploads from remote (non-fatal). Local uploads preserved."
fi

echo "✨ Sync and merge complete!"
