# Stage 1: Optional Plug-and-Play UI Builder
FROM node:20-alpine AS ui-builder

ARG BUILD_UI=true
ARG UI_REPO=https://github.com/santhosh101066/stalker-ui.git
ARG UI_BRANCH=main

WORKDIR /ui

RUN if [ "$BUILD_UI" = "true" ]; then \
      apk add --no-cache git && \
      git clone --depth 1 --branch "$UI_BRANCH" "$UI_REPO" . && \
      npm ci && \
      VITE_API_HOST=/ npm run build -- --mode production; \
    else \
      mkdir -p /ui/dist; \
    fi

# Stage 2: Server Runtime
FROM node:20-alpine

# Set working directory
WORKDIR /app

# Install system dependencies & build tools for native modules (sqlite3) & media processing
RUN apk add --no-cache tzdata ffmpeg python3 py3-setuptools make g++

# Set Timezone to IST
ENV TZ=Asia/Kolkata

# Copy package files and install dependencies
COPY package*.json ./
RUN npm ci

# Copy source code and build backend
COPY . .
RUN npm run build

# Overlay plug-and-play UI build into /app/public (preserves any local public assets)
COPY --from=ui-builder /ui/dist ./public

# Ensure persistent data directories exist
RUN mkdir -p /app/data/uploads /app/data/downloads

# Persist SQLite DB, uploads, downloads, and .env overrides
VOLUME ["/app/data"]

# Expose port
EXPOSE 3000

# Set environment variables
ENV NODE_ENV=production \
    DATABASE_PATH=/app/data/database.sqlite

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/ >/dev/null 2>&1 || exit 1

# Start the application
CMD ["npm", "start"]
