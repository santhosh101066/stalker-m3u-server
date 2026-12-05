import dotenv from "dotenv";
import path from "path";

// Load default local .env first
dotenv.config();

// If DATABASE_PATH is set (such as inside Docker mounted volume /app/data/database.sqlite),
// also load .env from that mounted volume directory if present, allowing persistent env overrides.
if (process.env.DATABASE_PATH) {
  const customEnvPath = path.join(path.dirname(process.env.DATABASE_PATH), ".env");
  dotenv.config({ path: customEnvPath });
}
import { initialConfig, serverConfig } from "@/config/server";
import { playlistRoutes } from "./routes/playlist";
import { liveRoutes } from "./routes/live";
import { configRoutes } from "./routes/config";
import { profileRoutes } from "./routes/profiles";
import Hapi from "@hapi/hapi";
import Inert from "@hapi/inert";
import { serverManager } from "./serverManager";
import { stalkerV2 } from "./routes/stalkerV2";
import { proxy } from "./routes/proxy";
import { stalkerApi } from "./utils/stalker";
import { portalProxy } from "./routes/portalProxy";
import { xtreamRoutes } from "./routes/xtream";
import { hlsRoutes } from "./routes/hls";
import { vodRoutes } from "./routes/vod";
import { authRoutes } from "./routes/auth";
import { userRoutes } from "./routes/user";
import { userManagementRoutes } from "./routes/userManagement";
import { notificationRoutes } from "./routes/notifications";
import { aiChatRoutes } from "./routes/aiChat";
import { socketService } from "./services/SocketService";
import { catalogSyncService } from "./services/CatalogSyncService";

import { initDB } from "./db";
import { migrateToProfiles, loadActiveProfileFromDB } from "./config/server";
import { logger } from "./utils/logger";
import { authCheck } from "./utils/jwt";

// Resolve upload directory — must match the logic in routes/config.ts and routes/user.ts
// so that the catch-all handler can serve uploads from the Docker persistent volume.
const dataDir = process.env.DATABASE_PATH
  ? path.dirname(process.env.DATABASE_PATH)
  : path.join(process.cwd(), "data");
const uploadDir = path.join(dataDir, "uploads");

const init = async () => {
  await initDB();

  await migrateToProfiles();

  await loadActiveProfileFromDB();
  
  // Explicitly initialize provider after loading the active profile from DB,
  // since serverManager initialized itself with default config at import time.
  serverManager.initProvider();

  const server = Hapi.server({
    ...serverConfig,
  });

  serverManager.setServer(server);

  server.route({
    method: "GET",
    path: "/",
    handler: (request, h) => {
      return h
        .file(path.join(process.cwd(), "public", "index.html"))
        .header(
          "Content-Security-Policy",
          "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:;",
        );
    },
  });

  socketService.init(server.listener);

  await server.register(Inert);
  server.route(playlistRoutes);
  server.route(liveRoutes);
  server.route(configRoutes);
  server.route(profileRoutes);
  server.route(stalkerV2);
  server.route(proxy);
  server.route(portalProxy);
  server.route(xtreamRoutes);
  server.route(hlsRoutes);
  server.route(vodRoutes);
  server.route(authRoutes);
  server.route(userRoutes);
  server.route(userManagementRoutes);
  server.route(notificationRoutes);
  server.route(aiChatRoutes);

  // Global Auth Interceptor for Hapi endpoints
  server.ext("onPreHandler", (request, h) => {
    const path = request.path;

    if (
      path.startsWith("/api/v2/media") ||
      path.startsWith("/api/v2/genres") ||
      path.startsWith("/api/live") ||
      path.startsWith("/live/") ||
      path.startsWith("/movie/") ||
      path.startsWith("/series/")
    ) {
      catalogSyncService.markUserTraffic();
    }
    
    // Skip auth for static pages, media streams, image proxies, video stream proxies, and authorization endpoints
    if (
      (!path.startsWith("/api/") && !path.startsWith("/v2/")) ||
      path.startsWith("/api/auth/") ||
      path.startsWith("/api/images/") ||
      path.startsWith("/api/proxy") ||
      path.startsWith("/api/media/") ||
      path.startsWith("/api/vod/") ||
      path.startsWith("/api/user/report-error") ||
      path.startsWith("/api/clear-cache") ||
      path.startsWith("/api/v2/download") ||
      path.startsWith("/live.m3u8") ||
      path.startsWith("/player/") ||
      path.startsWith("/live/") ||
      path.startsWith("/movie/") ||
      path.startsWith("/series/") ||
      path.startsWith("/portal/proxy")
    ) {
      return h.continue;
    }

    const user = authCheck(request);
    if (!user) {
      return h.response({ error: "Unauthorized" }).code(401).takeover();
    }

    // Attach user metadata to plugins state so handlers can access it
    (request.plugins as any).user = user;
    return h.continue;
  });

  server.route({
    method: "GET",
    path: "/{param*}",
    handler: (request, h) => {
      const param = request.params.param || "";

      // Serve uploads from the persistent data volume so that images/screenshots
      // uploaded via the app are accessible in Docker (where public/ != data/uploads/).
      if (param.startsWith("uploads/")) {
        const uploadFile = param.slice("uploads/".length);
        const resolvedUploadDir = path.resolve(uploadDir);
        const targetPath = path.resolve(resolvedUploadDir, uploadFile);
        if (!targetPath.startsWith(resolvedUploadDir + path.sep)) {
          return h.response({ error: "Forbidden" }).code(403);
        }
        return h.file(targetPath);
      }

      const filePath = path.join(
        process.cwd(),
        "public",
        param,
      );

      if (
        !filePath.endsWith(".js") &&
        !filePath.endsWith(".css") &&
        !filePath.endsWith(".png") &&
        !filePath.endsWith(".jpg") &&
        !filePath.endsWith(".jpeg") &&
        !filePath.endsWith(".webp") &&
        !filePath.endsWith(".gif") &&
        !filePath.endsWith(".ico") &&
        !filePath.endsWith(".svg") &&
        !filePath.endsWith(".webmanifest")
      ) {
        return h
          .file(path.join(process.cwd(), "public", "index.html"))
          .header(
            "Content-Security-Policy",
            "default-src * 'unsafe-inline' 'unsafe-eval' data: blob:;",
          );
      }

      return h.file(filePath);
    },
  });

  server.events.on("response", function (request) {
    logger.info(
      request.info.remoteAddress +
        ": " +
        request.method.toUpperCase() +
        " " +
        request.path +
        " --> " +
        (request.response &&
        typeof (request.response as any).statusCode === "number"
          ? (request.response as any).statusCode
          : request.response &&
            (request.response as any).output &&
            (request.response as any).output.statusCode),
    );
  });

  await server.start();

  const { backgroundJobService } =
    await import("./services/BackgroundJobService");
  backgroundJobService.start();

  logger.info(`Server running at: ${server.info.uri}`);
};

process.on("unhandledRejection", (err) => {
  logger.error(`Unhandled rejection: ${err}`);
  process.exit(1);
});

init();
