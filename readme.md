<p align="center">
  <img src="public/stalker-logo.svg" alt="Stalker Server Logo" width="200" />
</p>

<h1 align="center">Stalker Middleware Server</h1>

<p align="center">
  A self-hosted Node.js & TypeScript backend for proxying Stalker and Xtream Codes portals, caching catalogs in SQLite, streaming live/VOD media, and powering the Stalker UI ecosystem.
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Node.js-20-green?style=for-the-badge&logo=nodedotjs" />
  <img src="https://img.shields.io/badge/Docker-Enabled-blue?style=for-the-badge&logo=docker" />
  <img src="https://img.shields.io/badge/TypeScript-5-blue?style=for-the-badge&logo=typescript" />
  <img src="https://img.shields.io/badge/SQLite-Sequelize-lightgrey?style=for-the-badge&logo=sqlite" />
  <img src="https://img.shields.io/badge/License-MIT-green?style=for-the-badge" />
</p>

---

## ✨ Features

- 🔄 **Multi-Provider Proxy**: Supports both **Stalker Middleware** and **Xtream Codes** portals with multi-profile management and upstream credential isolation.
- 🎬 **Live TV, VOD & Series**: Proxies live channels, movies, and series with FFmpeg-backed HLS remuxing/transcoding, audio/subtitle track handling, and resume progress tracking.
- 🗄️ **SQLite Catalog Sync**: Background sync service caches channels, genres, and VOD/series metadata locally with scheduled refreshes and traffic-aware throttling.
- 📥 **Background Download Queue**: Queues media downloads with configurable TTL cleanup (`DOWNLOAD_TTL_HOURS`) and disk usage limits (`MAX_DOWNLOADS_DISK_GB`).
- 📋 **M3U & EPG Generation**: Dynamically generates M3U playlists and serves Electronic Program Guides (EPG) for live channels.
- 🤖 **AI Media Assistant**: Built-in AI chat endpoint with optional SearXNG web search integration for content discovery.
- 🔐 **Auth & User Management**: JWT authentication, Google OAuth sign-in, admin approval workflows, and SMTP email notifications.
- 🔌 **Real-time Signaling**: Socket.io server for live sync, notifications, and device casting/remote control.
- 🧩 **Plug-and-Play UI**: Docker builds and local setup automatically pull and bundle the companion [Stalker UI](https://github.com/santhosh101066/stalker-ui) without committing compiled frontend assets to this repo.

## 📋 Prerequisites

- **Docker** & **Docker Compose** (recommended for single-command plug-and-play setup)
- **Node.js v20+** and **FFmpeg** (only required if running locally outside Docker)

## 🚀 Quick Start (Plug-and-Play)

### Option 1: Docker Compose (Single Install)

```bash
git clone https://github.com/santhosh101066/stalker-m3u-server.git
cd stalker-m3u-server
cp .env.example .env
docker compose up -d --build
```

The Docker build automatically clones and builds the companion UI into `/app/public`, compiles the backend, and persists your SQLite database, uploads, and downloads in `./data`.

> **Custom UI or pre-built `public/`**: Pass `--build-arg BUILD_UI=false` (or set `UI_REPO` / `UI_BRANCH` in `docker-compose.yml`) to skip or override the UI build.

### Option 2: Local Node.js Setup

1. **Clone & install dependencies**
   ```bash
   git clone https://github.com/santhosh101066/stalker-m3u-server.git
   cd stalker-m3u-server
   npm install
   ```

2. **Configure environment**
   ```bash
   cp .env.example .env
   ```
   Update `.env` with your secrets and optional integrations (`JWT_SECRET`, `PROXY_SECRET`, `ADMIN_PASSWORD`, `GOOGLE_CLIENT_ID`, `SMTP_*`, `NVIDIA_API_KEY`, `SEARXNG_URL`, `PUBLIC_URL`).

3. **Pull & build the UI**
   ```bash
   npm run ui:sync
   ```

4. **Start the server**
   ```bash
   npm run dev      # Development with hot reload
   # or
   npm run build && npm start
   ```

## 🛠️ Remote Deployment (`deploy.sh`)

`deploy.sh` builds the Docker image locally, streams it over SSH to your target host (e.g., Raspberry Pi), runs a health check, and auto-rolls back if unhealthy.

```bash
./deploy.sh                        # Build, push, and deploy
./deploy.sh --arch=linux/arm64     # Cross-build for Raspberry Pi / ARM64
./deploy.sh --beta                 # Deploy beta container on port 3001
./deploy.sh rollback               # Roll back to previous image
./deploy.sh restart                # Restart remote container
./deploy.sh logs                   # Tail remote container logs
```

## 📡 API Overview

- `GET /api/playlist/m3u` — Generate M3U playlist for authenticated user
- `GET /api/epg` — Retrieve EPG data
- `GET /api/v2/*` — Catalog, search, genres, and media metadata endpoints
- `GET /live/*`, `/movie/*`, `/series/*`, `/api/hls/*` — Proxied & transcoded media streams
- `POST /api/auth/*`, `/api/user/*`, `/api/admin/*` — Authentication, profiles, and user management
- `POST /api/ai/*` — AI assistant chat endpoints

## ⚠️ Disclaimer

This server acts as a **middleware proxy only**. It does not host, provide, or distribute any media content or playlists. It is designed to interface with existing, user-provided Stalker or Xtream Codes portals. Users are solely responsible for ensuring they have the legal right to access the content they configure.

## 📄 License

Distributed under the MIT License. See `LICENSE` for more information.
