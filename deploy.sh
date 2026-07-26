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

# --- Helper Functions ---
function build_and_push() {
  # 1. Pull remote DB changes first to avoid data loss
  echo "🔄 Syncing database from remote containers before build..."
  if [ "$USE_SUDO" = "sudo" ]; then
    bash ./pull-db.sh --sudo
  else
    bash ./pull-db.sh
  fi

  # Inga thaan namba check panrom
  if [ -n "$PLATFORM_FLAG" ]; then
    echo "📦 Building Docker image with $PLATFORM_FLAG..."
  else
    echo "📦 Building Docker image (Default Architecture)..."
  fi

  docker build $PLATFORM_FLAG -t "$IMAGE_NAME" .

  echo "💾 Saving image to $TAR_NAME..."
  rm -f "$TAR_NAME"
  docker save "$IMAGE_NAME" > "$TAR_NAME"

  echo "🚚 Copying to $REMOTE_HOST..."
  ssh "$REMOTE_HOST" "mkdir -p $REMOTE_DIR"
  scp "$TAR_NAME" "$REMOTE_HOST:$REMOTE_DIR"
  
  rm "$TAR_NAME"
}

function deploy_remote() {
  echo "🚀 Deploying on $REMOTE_HOST (Sudo Mode: ${USE_SUDO:-Off})..."
  
  # Ensure remote directories exist and database is copied
  echo "📂 Creating remote volume directory and copying database..."
  ssh "$REMOTE_HOST" "sudo mkdir -p ~/stalker-data/$IMAGE_NAME/uploads && sudo chmod -R 777 ~/stalker-data/$IMAGE_NAME || true"
  scp ./database.sqlite "$REMOTE_HOST:~/stalker-data/$IMAGE_NAME/database.sqlite"
  if [ -d ./uploads ]; then
    echo "📤 Syncing local uploads to remote..."
    scp -r ./uploads/. "$REMOTE_HOST:~/stalker-data/$IMAGE_NAME/uploads/"
  fi
  ssh "$REMOTE_HOST" "sudo chmod -R 777 ~/stalker-data/$IMAGE_NAME"

  ssh "$REMOTE_HOST" << EOF
    cd "$REMOTE_DIR" || exit
    
    echo "🛑 Stopping old container..."
    $USE_SUDO docker stop "$IMAGE_NAME" || true
    $USE_SUDO docker rm "$IMAGE_NAME" || true

    echo "📦 Loading new image..."
    $USE_SUDO docker load < "$TAR_NAME"
    rm "$TAR_NAME"

    echo "🚀 Starting container with persistent volume..."
    $USE_SUDO docker run -d --restart=always \
      -p $PORT:3000 \
      -v ~/stalker-data/$IMAGE_NAME:/app/data \
      -e DATABASE_PATH=/app/data/database.sqlite \
      --name "$IMAGE_NAME" "$IMAGE_NAME"
    
    echo "🧹 Cleaning up old images..."
    $USE_SUDO docker image prune -f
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
  "restart")
    restart_remote
    echo "✅ Restart complete!"
    ;;
  "logs")
    show_logs
    ;;
  *)
    echo "Usage: ./deploy.sh [deploy|restart|logs] [--sudo] [--arch=linux/arm64]"
    echo "Running default: deploy"
    build_and_push
    deploy_remote
    echo "✅ Deployment complete!"
    ;;
esac