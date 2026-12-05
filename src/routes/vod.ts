import { ServerRoute } from "@hapi/hapi";
import { serverManager } from "@/serverManager";
import { logger } from "@/utils/logger";
import { handleProxyStream } from "@/routes/proxy";

export const vodRoutes: ServerRoute[] = [
  {
    method: "GET",
    path: "/api/vod/play",
    handler: async (request, h) => {
      const { cmd, url } = request.query as {
        cmd: string;
        url?: string;
      };

      if (!cmd) {
        return h.response({ error: "Missing cmd parameter" }).code(400);
      }

      let streamUrl = url;
      if (!streamUrl) {
        try {
          const linkResult = await serverManager
            .getProvider()
            .getChannelLink(cmd);
          streamUrl = linkResult?.js?.cmd;
        } catch (e) {
          logger.error(`Error resolving stream URL: ${e}`);
        }
      }

      if (!streamUrl) {
        return h.response({ error: "Could not resolve stream URL" }).code(404);
      }

      logger.info(`[VOD Proxy] Streaming: ${streamUrl}`);

      try {
        return await handleProxyStream(request, h, streamUrl, streamUrl);
      } catch (error: any) {
        logger.error(`[VOD Proxy] Error: ${error.message}`);
        return h.response({ error: "Stream proxy failed" }).code(502);
      }
    },
  },
];
