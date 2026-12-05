import { ServerRoute } from "@hapi/hapi";
import * as fs from "fs/promises";
import * as path from "path";
import axios from "axios";
import { serverManager } from "../serverManager";
import { initialConfig } from "@/config/server";
import { stalkerApi } from "@/utils/stalker";
import { ConfigProfile } from "@/models/ConfigProfile";
import crypto from "crypto";
import { socketService } from "@/services/SocketService";
import { createJWT, authCheck } from "@/utils/jwt";
import { SystemConfig } from "../models/SystemConfig";
import { Channel } from "@/models/Channel";
import { Genre } from "@/models/Genre";
import { EpgCache } from "@/models/EpgCache";
import { ContentCache } from "@/models/ContentCache";
import { CatalogItem } from "@/models/CatalogItem";
import { CatalogEpisode } from "@/models/CatalogEpisode";
import { carouselService } from "@/services/CarouselService";

// Store uploads in the same persistent volume as the database so they survive redeployments
const dataDir = process.env.DATABASE_PATH
  ? path.dirname(process.env.DATABASE_PATH)
  : path.join(process.cwd(), "data");
const uploadDir = path.join(dataDir, "uploads");

export const configRoutes: ServerRoute[] = [
  {
    method: "GET",
    path: "/api/config",
    handler: async (request, h) => {
      if (!authCheck(request)) return h.response({ error: "Unauthorized" }).code(401);
      return initialConfig;
    },
  },
  {
    method: "POST",
    path: "/api/config",
    handler: async (request, h) => {
      if (!authCheck(request)) return h.response({ error: "Unauthorized" }).code(401);
      try {
        const newConfig = request.payload as any;
        const activeProfile = await ConfigProfile.findOne({ where: { isActive: true } });
        let finalConfig = activeProfile ? { ...activeProfile.config } : newConfig;

        if (activeProfile) {
          const updatedConfig = { ...activeProfile.config, ...newConfig };
          if (!newConfig.tokens) updatedConfig.tokens = activeProfile.config.tokens;

          activeProfile.config = updatedConfig;
          finalConfig = updatedConfig;
          await activeProfile.save();

          const profileId = activeProfile.id;
          await Channel.destroy({ where: { profileId } });
          await Genre.destroy({ where: { profileId } });
          await EpgCache.destroy({ where: { profileId } });
          await ContentCache.destroy({ where: { profileId } }); // Flush ContentCache as configuration profile changes
          console.log(`Cleared cached database and content records for profile: ${activeProfile.name}`);
        } else {
          return h.response({ error: "No active profile found to update." }).code(404);
        }

        try {
          await serverManager.reloadConfig();
          stalkerApi.clearCache();
          const hash = crypto.createHash("md5").update(JSON.stringify(finalConfig)).digest("hex");
          socketService.broadcastConfigChange(hash);

          return { message: "Configuration updated and reloaded successfully.", hash };
        } catch (error) {
          console.error("Error reloading server config:", error);
          return h.response({ error: "Configuration updated but server reload failed", details: error }).code(500);
        }
      } catch (error) {
        console.error("Error updating config:", error);
        return h.response({ error: "Failed to update configuration" }).code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/auth/admin",
    handler: async (request, h) => {
      try {
        const payload = request.payload as any;
        const providedPassword = payload?.password;
        const expectedPassword = process.env.ADMIN_PASSWORD || "admin";

        if (providedPassword === expectedPassword) {
          const token = createJWT({ role: "admin" });
          return { success: true, token };
        } else {
          return h.response({ error: "Invalid password" }).code(401);
        }
      } catch (error) {
        console.error("Error during admin authentication:", error);
        return h.response({ error: "Authentication failed" }).code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/clear-cache",
    handler: async (request, h) => {
      if (!authCheck(request)) return h.response({ error: "Unauthorized" }).code(401);
      try {
        serverManager.getProvider().clearCache();
        const activeProfile = await ConfigProfile.findOne({ where: { isActive: true } });
        const profileId = activeProfile?.id ?? 0;
        const [channels, genres, epg, contentCache, catalogItems, catalogEpisodes] =
          await Promise.all([
            Channel.destroy({ where: { profileId } }),
            Genre.destroy({ where: { profileId } }),
            EpgCache.destroy({ where: { profileId } }),
            ContentCache.destroy({ where: { profileId } }),
            CatalogItem.destroy({ where: { profileId } }),
            CatalogEpisode.destroy({ where: { profileId } }),
          ]);
        await SystemConfig.destroy({ where: { key: `catalog_backfill_${profileId}` } });
        console.log(
          `Cleared cache for profile ${activeProfile?.name || profileId}: channels=${channels}, genres=${genres}, epg=${epg}, content=${contentCache}, catalog=${catalogItems}, episodes=${catalogEpisodes}`
        );
        return {
          success: true,
          message: "Cache cleared successfully.",
          cleared: { channels, genres, epg, contentCache, catalogItems, catalogEpisodes },
        };
      } catch (error: any) {
        console.error("Error clearing cache:", error);
        return h.response({ success: false, error: error.message }).code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/carousel",
    handler: async (request, h) => {
      try {
        const user = (request.plugins as any).user;
        return await carouselService.getMergedCarouselForUser(user?.userId);
      } catch (error) {
        console.error("Error fetching carousel config:", error);
        return h.response({ error: "Failed to fetch carousel configuration" }).code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/admin/carousel/refresh",
    handler: async (request, h) => {
      const user = authCheck(request);
      if (!user || user.role !== "admin") {
        return h.response({ error: "Forbidden" }).code(403);
      }
      carouselService.refreshAutoSlides(true).catch((err) => {
        console.error("Background AI carousel refresh failed:", err?.message || err);
      });
      return {
        success: true,
        started: true,
        message: "AI carousel refresh started in background.",
      };
    },
  },
  {
    method: "POST",
    path: "/api/carousel",
    handler: async (request, h) => {
      if (!authCheck(request)) return h.response({ error: "Unauthorized" }).code(401);
      try {
        const payload = request.payload;
        await SystemConfig.upsert({ key: "carousel_slides", value: payload });
        return { success: true, message: "Carousel configuration updated successfully." };
      } catch (error) {
        console.error("Error updating carousel config:", error);
        return h.response({ error: "Failed to update carousel configuration" }).code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/upload",
    options: {
      payload: {
        output: "data",
        parse: true,
        multipart: true,
        maxBytes: 10 * 1024 * 1024,
      },
    },
    handler: async (request, h) => {
      if (!authCheck(request)) return h.response({ error: "Unauthorized" }).code(401);
      try {
        const payload = request.payload as any;
        const file = payload?.file;
        if (!file) return h.response({ error: "No file provided" }).code(400);

        const filename = file.hapi?.filename || `upload-${Date.now()}`;
        const cleanFilename = filename.replace(/[^a-zA-Z0-9.\-_]/g, "_");
        const uniqueFilename = `${Date.now()}-${cleanFilename}`;
        
        await fs.mkdir(uploadDir, { recursive: true });
        const filePath = path.join(uploadDir, uniqueFilename);
        await fs.writeFile(filePath, file);

        return { success: true, url: `/uploads/${uniqueFilename}` };
      } catch (error) {
        console.error("Error during file upload:", error);
        return h.response({ error: "Failed to upload file" }).code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/config/ai-parse",
    handler: async (request, h) => {
      if (!authCheck(request)) return h.response({ error: "Unauthorized" }).code(401);
      try {
        const payload = request.payload as any;
        const text = payload?.text;
        const apiKey = payload?.apiKey || process.env.NVIDIA_API_KEY;

        if (!text || typeof text !== "string") {
          return h.response({ error: "No text provided for AI parsing" }).code(400);
        }

        if (!apiKey) {
          return h.response({
            error: "NVIDIA API key not configured on server. Please provide apiKey in payload or set NVIDIA_API_KEY in server environment.",
          }).code(400);
        }

        const prompt = `You are a specialized parser for IPTV/Stalker/Xtream configuration details.
Given raw text or configuration dump, extract and return a strict JSON object with only the matching fields among:
- "providerType": "stalker" or "xtream" (if mac is present usually stalker, if username/password present usually xtream)
- "hostname": string (e.g. "portal.example.com")
- "port": string (e.g. "80", "8080", "8000" - default to "80" if none specified in URL)
- "contextPath": string (e.g. "stalker_portal" or "c" or "" without trailing slashes. For /stalker_portal/c/ return "stalker_portal", for /c/ return "c", for root return "")
- "mac": string (e.g. "00:1A:79:XX:XX:XX")
- "username": string
- "password": string
- "serialNumber": string
- "deviceId1": string
- "deviceId2": string
- "stbType": string (e.g. "MAG250", "MAG254")

Return ONLY the raw JSON object without markdown formatting or code blocks or explanations.

Input text:
${text}`;

        const response = await axios.post(
          "https://integrate.api.nvidia.com/v1/chat/completions",
          {
            model: "meta/llama-3.2-11b-vision-instruct",
            messages: [
              {
                role: "user",
                content: prompt,
              },
            ],
            temperature: 0.1,
            max_tokens: 512,
          },
          {
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${apiKey}`,
            },
            timeout: 30000,
          }
        );

        let content = response.data?.choices?.[0]?.message?.content?.trim() || "";

        content = content.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
        if (content.startsWith("```json")) {
          content = content.replace(/^```json\s*/i, "").replace(/```\s*$/i, "").trim();
        } else if (content.startsWith("```")) {
          content = content.replace(/^```\s*/i, "").replace(/```\s*$/i, "").trim();
        }

        const parsedJson = JSON.parse(content);
        if (parsedJson.port !== undefined && parsedJson.port !== null) {
          parsedJson.port = String(parsedJson.port);
        } else if (parsedJson.hostname) {
          parsedJson.port = "80";
        }

        if (typeof parsedJson.contextPath === "string") {
          let cp = parsedJson.contextPath.trim();
          // Remove leading and trailing slashes
          cp = cp.replace(/^\/+|\/+$/g, "");
          // If ends with /c or is stalker_portal/c, normalize to stalker_portal
          if (cp === "stalker_portal/c" || cp.startsWith("stalker_portal")) {
            cp = "stalker_portal";
          } else if (cp === "c") {
            cp = "c";
          }
          parsedJson.contextPath = cp;
        }

        return { success: true, config: parsedJson };
      } catch (error: any) {
        console.error("AI Parse error:", error?.response?.data || error?.message || error);
        return h.response({
          error: "Failed to parse text with AI",
          details: error?.response?.data?.message || error?.message || "Unknown error",
        }).code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/uploads/{param*}",
    handler: {
      directory: {
        path: uploadDir,
        redirectToSlash: true,
        index: false,
      },
    },
  },
];