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
REMOTE_DIR="/tmp/docker-deploy"
IMAGE_NAME="${IMAGE_NAME:-stalker-m3u-server}"
USE_SUDO=""
PLATFORM_FLAG="" # Default architecture
IS_BETA=false
PORT="3000"

PROXY_URL="${PROXY_URL:-${HTTP_PROXY:-}}"

# --- Argument Parsing ---
for arg in "$@"; do
  case $arg in
    --beta)
      IS_BETA=true
      ;;
    --sudo)
      USE_SUDO="sudo"
      ;;
    --arch=*)
      ARCH="${arg#*=}"
      PLATFORM_FLAG="--platform $ARCH"
      ;;
    --proxy=*)
      PROXY_URL="${arg#*=}"
      ;;
    deploy|restart|logs)
      COMMAND="$arg"
      ;;
  esac
done

if [ "$IS_BETA" = true ]; then
  IMAGE_NAME="stalker-m3u-server-beta"
  PORT="3001"
  echo "⚠️ Running in BETA mode (Port: $PORT, Container: $IMAGE_NAME)"
fi
TAR_NAME="$IMAGE_NAME.tar"

COMMAND="${COMMAND:-deploy}"

# Auto-detect whether remote host requires sudo for Docker
if [ -z "$USE_SUDO" ]; then
  if ! ssh "$REMOTE_HOST" "docker info" >/dev/null 2>&1; then
    if ssh "$REMOTE_HOST" "sudo docker info" >/dev/null 2>&1; then
      USE_SUDO="sudo"
      echo "🔒 Auto-detected sudo requirement on $REMOTE_HOST (Enabling USE_SUDO=sudo)"
    fi
  fi
fi

# --- Helper Functions ---
function build_and_push() {
  # Skip pulling/merging remote DB to preserve server database as-is
  echo "⏩ Skipping remote DB pull to preserve server database as-is..."

  # Pre-flight check: Run TypeScript and build validation before building container
  echo "🧪 Running pre-deployment build verification and type check..."
  if ! npm run build; then
    echo "❌ Pre-deployment build failed! Aborting deployment to prevent deploying broken code."
    exit 1
  fi
  echo "✅ Pre-deployment check passed!"

  # Inga thaan namba check panrom
  if [ -n "$PLATFORM_FLAG" ]; then
    echo "📦 Building Docker image with $PLATFORM_FLAG..."
  else
    echo "📦 Building Docker image (Default Architecture)..."
  fi

  docker build $PLATFORM_FLAG -t "$IMAGE_NAME" .

  # Stream the compressed image with fast level 1 compression and live progress directly to remote docker load
  echo "🚀 Streaming compressed Docker image directly to $REMOTE_HOST..."
  
  docker save "$IMAGE_NAME" | gzip -1 | python3 -u -c '
import sys, time

chunk_size = 131072
total_bytes = 0
start_time = time.time()
last_print = 0

while True:
    chunk = sys.stdin.buffer.read(chunk_size)
    if not chunk:
        break
    sys.stdout.buffer.write(chunk)
    total_bytes += len(chunk)
    now = time.time()
    if now - last_print > 0.3:
        mb = total_bytes / (1024 * 1024)
        elapsed = now - start_time
        speed = mb / elapsed if elapsed > 0 else 0
        sys.stderr.write(f"\r📦 Uploading image: {mb:.1f} MB [{speed:.1f} MB/s]...")
        sys.stderr.flush()
        last_print = now

elapsed = time.time() - start_time
mb = total_bytes / (1024 * 1024)
speed = mb / elapsed if elapsed > 0 else 0
sys.stderr.write(f"\r📦 Uploaded: {mb:.1f} MB in {elapsed:.1f}s ({speed:.1f} MB/s) — Finalizing on host...\n")
sys.stderr.flush()
' | ssh "$REMOTE_HOST" "$USE_SUDO docker load"
}

function deploy_remote() {
  echo "🚀 Deploying on $REMOTE_HOST (Sudo Mode: ${USE_SUDO:-Off})..."
  
  # Ensure remote directories exist (preserving remote database as-is)
  echo "📂 Ensuring remote volume directory exists..."
  REMOTE_USER_HOME=$(ssh "$REMOTE_HOST" "echo \$HOME")
  REMOTE_DATA_DIR="${REMOTE_USER_HOME}/stalker-data/${IMAGE_NAME}"

  ssh "$REMOTE_HOST" "sudo mkdir -p ${REMOTE_DATA_DIR}/uploads ${REMOTE_DATA_DIR}/downloads && sudo chmod -R 777 ${REMOTE_DATA_DIR} || true"
  if [ -d ./uploads ]; then
    echo "📤 Syncing local uploads to remote..."
    scp -r ./uploads/. "$REMOTE_HOST:${REMOTE_DATA_DIR}/uploads/" || true
  fi
  if [ -f .env ]; then
    echo "🔐 Syncing environment configurations (.env) to remote..."
    scp .env "$REMOTE_HOST:${REMOTE_DATA_DIR}/.env" || true
  fi
  ssh "$REMOTE_HOST" "sudo chmod -R 777 ${REMOTE_DATA_DIR}"

  PROXY_FLAGS=""
  if [ -n "$PROXY_URL" ]; then
    echo "🌐 Setting proxy environment variables ($PROXY_URL) for container runtime..."
    PROXY_FLAGS="-e OUTBOUND_PROXY=$PROXY_URL -e HTTP_PROXY=$PROXY_URL -e HTTPS_PROXY=$PROXY_URL"
  fi

  ssh "$REMOTE_HOST" << EOF
    set -e
    # 1. Tag currently running image as :previous for instant zero-downtime rollback
    if $USE_SUDO docker image inspect "$IMAGE_NAME:latest" >/dev/null 2>&1; then
      echo "🏷️ Backing up current running image as $IMAGE_NAME:previous..."
      $USE_SUDO docker tag "$IMAGE_NAME:latest" "$IMAGE_NAME:previous" || true
    fi

    echo "🛑 Stopping old container..."
    $USE_SUDO docker stop "$IMAGE_NAME" 2>/dev/null || true
    $USE_SUDO docker rm "$IMAGE_NAME" 2>/dev/null || true

    ENV_FILE_FLAG=""
    if [ -f "${REMOTE_DATA_DIR}/.env" ]; then
      ENV_FILE_FLAG="--env-file ${REMOTE_DATA_DIR}/.env"
    fi

    if [ -n "$PROXY_URL" ]; then
      echo "🚀 Starting new container with persistent volume and proxy ($PROXY_URL)..."
    else
      echo "🚀 Starting new container with persistent volume..."
    fi

    $USE_SUDO docker run -d --restart=always \
      -p $PORT:3000 \
      -v "${REMOTE_DATA_DIR}:/app/data" \
      -e DATABASE_PATH=/app/data/database.sqlite \
      \$ENV_FILE_FLAG \
      $PROXY_FLAGS \
      --name "$IMAGE_NAME" "$IMAGE_NAME:latest"

    # 2. Automated Health Check (15s probe)
    echo "🩺 Verifying container health..."
    HEALTHY=false
    for i in \$(seq 1 6); do
      sleep 2.5
      if curl -s -f "http://127.0.0.1:$PORT/api/v2/channels" >/dev/null 2>&1 || curl -s -f "http://127.0.0.1:$PORT/" >/dev/null 2>&1; then
        HEALTHY=true
        break
      fi
      # Also verify container has not exited prematurely
      STATUS=\$($USE_SUDO docker inspect -f '{{.State.Status}}' "$IMAGE_NAME" 2>/dev/null || echo "dead")
      if [ "\$STATUS" != "running" ]; then
        echo "❌ Container crashed with status: \$STATUS"
        break
      fi
    done

    if [ "\$HEALTHY" = true ]; then
      echo "✅ Health check passed! Container is running normally."
    else
      echo "⚠️ Health check warning: Container did not respond on port $PORT within 15 seconds."
      if $USE_SUDO docker image inspect "$IMAGE_NAME:previous" >/dev/null 2>&1; then
        echo "🚨 Auto-rolling back to $IMAGE_NAME:previous..."
        $USE_SUDO docker stop "$IMAGE_NAME" 2>/dev/null || true
        $USE_SUDO docker rm "$IMAGE_NAME" 2>/dev/null || true
        $USE_SUDO docker run -d --restart=always \
          -p $PORT:3000 \
          -v "${REMOTE_DATA_DIR}:/app/data" \
          -e DATABASE_PATH=/app/data/database.sqlite \
          \$ENV_FILE_FLAG \
          $PROXY_FLAGS \
          --name "$IMAGE_NAME" "$IMAGE_NAME:previous"
        echo "⏪ Successfully rolled back to previous version!"
        exit 1
      fi
    fi
EOF
}

function rollback_remote() {
  echo "⏪ Rolling back $IMAGE_NAME on $REMOTE_HOST to previous image..."
  REMOTE_USER_HOME=$(ssh "$REMOTE_HOST" "echo \$HOME")
  REMOTE_DATA_DIR="${REMOTE_USER_HOME}/stalker-data/${IMAGE_NAME}"
  
  ssh "$REMOTE_HOST" << EOF
    if ! $USE_SUDO docker image inspect "$IMAGE_NAME:previous" >/dev/null 2>&1; then
      echo "❌ No previous image ($IMAGE_NAME:previous) found to rollback to."
      exit 1
    fi

    echo "🛑 Stopping failing container..."
    $USE_SUDO docker stop "$IMAGE_NAME" || true
    $USE_SUDO docker rm "$IMAGE_NAME" || true

    ENV_FILE_FLAG=""
    if [ -f "${REMOTE_DATA_DIR}/.env" ]; then
      ENV_FILE_FLAG="--env-file ${REMOTE_DATA_DIR}/.env"
    fi

    echo "🚀 Starting container with $IMAGE_NAME:previous..."
    $USE_SUDO docker run -d --restart=always \
      -p $PORT:3000 \
      -v "${REMOTE_DATA_DIR}:/app/data" \
      -e DATABASE_PATH=/app/data/database.sqlite \
      \$ENV_FILE_FLAG \
      --name "$IMAGE_NAME" "$IMAGE_NAME:previous"

    echo "✅ Rollback complete! Container restored to previous build."
EOF
}

function restart_remote() {
  echo "🔄 Restarting $IMAGE_NAME on $REMOTE_HOST..."
  ssh "$REMOTE_HOST" "$USE_SUDO docker restart $IMAGE_NAME"
}

function show_logs() {
  echo "📄 Tailing logs for $IMAGE_NAME on $REMOTE_HOST..."
  ssh "$REMOTE_HOST" "$USE_SUDO docker logs --follow --tail 50 $IMAGE_NAME"
}

# --- Main Logic ---
case "$COMMAND" in
  "deploy")
    build_and_push
    deploy_remote
    echo "✅ Deployment complete!"
    ;;
  "rollback")
    rollback_remote
    ;;
  "restart")
    restart_remote
    echo "✅ Restart complete!"
    ;;
  "logs")
    show_logs
    ;;
  *)
    echo "Usage: ./deploy.sh [deploy|rollback|restart|logs] [--sudo] [--arch=linux/arm64]"
    echo "Running default: deploy"
    build_and_push
    deploy_remote
    echo "✅ Deployment complete!"
    ;;
esac