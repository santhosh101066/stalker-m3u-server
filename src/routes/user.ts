import { ServerRoute } from "@hapi/hapi";
import { User } from "../models/User";
import { UserProgress } from "../models/UserProgress";
import { ConfigProfile } from "../models/ConfigProfile";
import { ErrorReport } from "../models/ErrorReport";
import { authCheck } from "../utils/jwt";
import { sequelize } from "../db";
import { Op, Sequelize } from "sequelize";
import fs from "fs/promises";
import path from "path";

import { sendErrorReportEmail, sendFeedbackEmail } from "../utils/email";

// Store uploads in the same persistent volume as the database so they survive redeployments
const dataDir = process.env.DATABASE_PATH
  ? path.dirname(process.env.DATABASE_PATH)
  : path.join(process.cwd(), "data");
const uploadDir = path.join(dataDir, "uploads");

const stripEpisodeSuffix = (raw: string): string =>
  String(raw || "")
    .replace(/(?:\s*[-–—:]\s*(?:S\d+\s*)?(?:E|Ep|Episode)\s*\d+)+\s*$/i, "")
    .trim();

const getActiveProfileId = async () => {
  const activeProfile = await ConfigProfile.findOne({
    where: { isActive: true },
  });
  return activeProfile?.id || 1;
};

export const userRoutes: ServerRoute[] = [
  {
    method: "GET",
    path: "/api/user/profile",
    handler: async (request, h) => {
      const userPayload = authCheck(request);
      if (!userPayload) {
        return h.response({ error: "Unauthorized" }).code(401);
      }

      try {
        const user = await User.findByPk(userPayload.userId);
        if (!user || !user.isActive) {
          return h.response({ error: "User inactive or not found" }).code(401);
        }

        return {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          avatarUrl: user.avatarUrl,
          preferences: user.preferences || {}
        };
      } catch (error: any) {
        console.error("Error fetching user profile:", error);
        return h.response({ error: error?.message || "Internal Server Error", message: error?.message || "Internal Server Error" }).code(500);
      }
    },
  },
  {
    method: "PUT",
    path: "/api/user/preferences",
    handler: async (request, h) => {
      const userPayload = authCheck(request);
      if (!userPayload) {
        return h.response({ error: "Unauthorized" }).code(401);
      }

      try {
        const user = await User.findByPk(userPayload.userId);
        if (!user || !user.isActive) {
          return h.response({ error: "User inactive or not found" }).code(401);
        }

        const payload = request.payload as any;

        // Merge incoming preferences with current preferences
        const currentPrefs = user.preferences || {};
        
        // Prevent generic user preference syncs (favorites/fitMode/etc) from overriding admin-controlled allowAdult
        const updatedPrefs = {
          ...currentPrefs,
          ...payload,
        };
        if (currentPrefs.allowAdult !== undefined) {
          updatedPrefs.allowAdult = currentPrefs.allowAdult;
        }

        user.preferences = updatedPrefs;
        // Sequelize requires us to set changed flag for JSON columns
        user.changed("preferences", true);
        await user.save();

        return { success: true, preferences: user.preferences };
      } catch (error: any) {
        console.error("Error updating user preferences:", error);
        return h.response({ error: error?.message || "Internal Server Error", message: error?.message || "Internal Server Error" }).code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/user/progress",
    handler: async (request, h) => {
      const userPayload = authCheck(request);
      if (!userPayload) {
        return h.response({ error: "Unauthorized" }).code(401);
      }

      try {
        const profileId = await getActiveProfileId();
        const progressRecords = await UserProgress.findAll({
          where: { userId: userPayload.userId, profileId },
          order: [["updatedAt", "DESC"]],
        });
        const mapped = progressRecords.map((r) => {
          const json: any = r.toJSON ? r.toJSON() : r;
          if (typeof json.meta === "string") {
            try {
              json.meta = JSON.parse(json.meta);
            } catch {
              json.meta = {};
            }
          }
          return json;
        });
        return mapped;
      } catch (error: any) {
        console.error("Error fetching user progress:", error);
        return h.response({ error: error?.message || "Internal Server Error", message: error?.message || "Internal Server Error" }).code(500);
      }
    },
  },
  {
    method: "PUT",
    path: "/api/user/progress",
    handler: async (request, h) => {
      const userPayload = authCheck(request);
      if (!userPayload) {
        return h.response({ error: "Unauthorized" }).code(401);
      }

      try {
        const payload = request.payload as any;
        const { mediaId, progress, completed, meta } = payload;

        if (!mediaId) {
          return h.response({ error: "Missing mediaId" }).code(400);
        }

        const profileId = await getActiveProfileId();
        let parsedMeta = meta;
        if (typeof parsedMeta === "string") {
          try {
            parsedMeta = JSON.parse(parsedMeta);
          } catch {
            parsedMeta = {};
          }
        }

        const m = (parsedMeta && typeof parsedMeta === "object" ? parsedMeta : {}) as Record<string, any>;
        const isSeries =
          m.is_series == 1 ||
          m.is_series === true ||
          m.type === "series" ||
          m.series_number !== undefined ||
          m.is_episode == 1 ||
          Boolean(m.series_id);
        const mediaType = isSeries ? "series" : m.type === "tv" ? "tv" : "movie";
        const seriesId = isSeries
          ? String(
              m.series_id ||
                m.movieId ||
                (m.mediaId && String(m.mediaId) !== String(mediaId) ? m.mediaId : "") ||
                ""
            ) || null
          : null;
        const cleanTitle = stripEpisodeSuffix(m.title || m.name || "");
        const episodeId = m.episodeId || m.episodeCardId || m.itemId || String(mediaId);
        const playbackFileId = m.playbackFileId || String(mediaId);
        const normalizedMeta = isSeries
          ? {
              ...m,
              is_series: 1,
              type: "series",
              ...(cleanTitle ? { title: cleanTitle, name: cleanTitle } : {}),
              ...(seriesId ? { series_id: seriesId, movieId: seriesId } : {}),
              ...(m.seasonId !== undefined && m.seasonId !== null ? { seasonId: String(m.seasonId) } : {}),
              episodeId: String(episodeId),
              playbackFileId: String(playbackFileId),
            }
          : {
              ...m,
              ...(cleanTitle ? { title: cleanTitle, name: cleanTitle } : {}),
              movieId: String(m.movieId || mediaId),
              playbackFileId: String(playbackFileId),
            };

        if (isSeries && seriesId && !completed) {
          // Keep one canonical in-progress Continue Watching row per series (latest episode)
          await UserProgress.destroy({
            where: {
              userId: userPayload.userId,
              profileId,
              seriesId,
              completed: false,
              mediaId: { [Op.ne]: String(mediaId) },
            },
          });
        }

        await UserProgress.upsert({
          userId: userPayload.userId,
          profileId,
          mediaId: String(mediaId),
          progress: Number(progress || 0),
          completed: !!completed,
          mediaType,
          seriesId,
          seasonId: m.seasonId !== undefined && m.seasonId !== null ? String(m.seasonId) : null,
          episodeNumber: m.series_number !== undefined ? Number(m.series_number) || null : null,
          duration: m.duration !== undefined ? Number(m.duration) || null : null,
          title: cleanTitle || null,
          posterUrl: m.screenshot_uri ? String(m.screenshot_uri) : null,
          meta: normalizedMeta,
        });

        return { success: true };
      } catch (error: any) {
        console.error("Error updating progress:", error);
        return h.response({ error: error?.message || "Internal Server Error", message: error?.message || "Internal Server Error" }).code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/user/clear-history",
    handler: async (request, h) => {
      const userPayload = authCheck(request);
      if (!userPayload) {
        return h.response({ error: "Unauthorized" }).code(401);
      }

      try {
        const profileId = await getActiveProfileId();
        // Delete all progress for this profile
        await UserProgress.destroy({
          where: { userId: userPayload.userId, profileId }
        });

        // Clear recents
        const user = await User.findByPk(userPayload.userId);
        if (user) {
          user.preferences = {
            ...(user.preferences || {}),
            recentChannels: []
          };
          user.changed("preferences", true);
          await user.save();
        }

        return { success: true };
      } catch (error: any) {
        console.error("Error clearing history:", error);
        return h.response({ error: error?.message || "Internal Server Error", message: error?.message || "Internal Server Error" }).code(500);
      }
    },
  },
  {
    method: "DELETE",
    path: "/api/user/progress/{mediaId}",
    handler: async (request, h) => {
      const userPayload = authCheck(request);
      if (!userPayload) {
        return h.response({ error: "Unauthorized" }).code(401);
      }

      try {
        const { mediaId } = request.params;
        const targetId = String(mediaId);
        const profileId = await getActiveProfileId();
        const escaped = sequelize.escape(targetId);

        await UserProgress.destroy({
          where: {
            userId: userPayload.userId,
            profileId,
            [Op.or]: [
              { mediaId: targetId },
              Sequelize.literal(`json_extract(\`meta\`, '$.mediaId') = ${escaped}`),
              Sequelize.literal(`json_extract(\`meta\`, '$.id') = ${escaped}`),
              Sequelize.literal(`json_extract(\`meta\`, '$.itemId') = ${escaped}`),
              Sequelize.literal(`json_extract(\`meta\`, '$.playbackFileId') = ${escaped}`),
            ],
          },
        });
        return { success: true };
      } catch (error: any) {
        console.error("Error deleting progress:", error);
        return h.response({ error: error?.message || "Internal Server Error", message: error?.message || "Internal Server Error" }).code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/user/avatar",
    options: {
      payload: {
        maxBytes: 5 * 1024 * 1024,
        output: "data",
        parse: true,
        multipart: true,
      },
    },
    handler: async (request, h) => {
      const userPayload = authCheck(request);
      if (!userPayload) {
        return h.response({ error: "Unauthorized" }).code(401);
      }

      try {
        const user = await User.findByPk(userPayload.userId);
        if (!user || !user.isActive) {
          return h.response({ error: "User inactive or not found" }).code(401);
        }

        const payload = request.payload as any;
        const file = payload?.file;
        if (!file) {
          return h.response({ error: "No file provided" }).code(400);
        }

        const filename = file.hapi?.filename || `avatar-${Date.now()}`;
        const cleanFilename = filename.replace(/[^a-zA-Z0-9.\-_]/g, "_");
        const uniqueFilename = `${Date.now()}-${cleanFilename}`;

        await fs.mkdir(uploadDir, { recursive: true });
        const filePath = path.join(uploadDir, uniqueFilename);
        await fs.writeFile(filePath, file);

        const urlPath = `/uploads/${uniqueFilename}`;
        user.avatarUrl = urlPath;
        await user.save();

        return { success: true, avatarUrl: urlPath };
      } catch (error: any) {
        console.error("Error uploading avatar:", error);
        return h.response({ error: error?.message || "Internal Server Error", message: error?.message || "Internal Server Error" }).code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/user/report-error",
    handler: async (request, h) => {
      try {
        const userPayload = authCheck(request);
        let userDetails = null;

        if (userPayload?.userId) {
          const user = await User.findByPk(userPayload.userId);
          if (user) {
            userDetails = {
              id: user.id,
              name: user.name,
              email: user.email,
            };
          }
        }

        const payload = (request.payload || {}) as any;
        const { errorTitle, errorMessage, userComments, mediaInfo, deviceInfo } = payload;
        const finalErrorTitle = errorTitle || "User Playback Error";
        const finalErrorMessage = errorMessage || "No error message provided";
        const finalComments = userComments || "";

        // Persist to database so it shows up in Admin dashboard
        const createdReport = await ErrorReport.create({
          userId: userDetails?.id,
          userEmail: userDetails?.email,
          userName: userDetails?.name,
          errorTitle: finalErrorTitle,
          errorMessage: finalErrorMessage,
          userComments: finalComments,
          mediaInfo: mediaInfo || {},
          deviceInfo: {
            userAgent: request.headers["user-agent"] || deviceInfo?.userAgent || "Unknown",
            platform: deviceInfo?.platform || "Web",
            isTizen: !!deviceInfo?.isTizen,
            appUrl: deviceInfo?.appUrl || request.info?.referrer || "",
          },
          status: "open",
        });

        const sent = await sendErrorReportEmail({
          user: userDetails,
          errorTitle: finalErrorTitle,
          errorMessage: finalErrorMessage,
          userComments: finalComments,
          mediaInfo: mediaInfo || {},
          deviceInfo: {
            userAgent: request.headers["user-agent"] || deviceInfo?.userAgent || "Unknown",
            platform: deviceInfo?.platform || "Web",
            isTizen: !!deviceInfo?.isTizen,
            appUrl: deviceInfo?.appUrl || request.info?.referrer || "",
          },
        });

        return {
          success: true,
          reportId: createdReport.id,
          emailSent: sent,
          message: sent
            ? "Error report sent to admin successfully."
            : "Report logged in database.",
        };
      } catch (error: any) {
        console.error("Error submitting error report:", error);
        return h
          .response({
            error: "Failed to submit error report",
            details: error?.message,
          })
          .code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/user/feedback",
    handler: async (request, h) => {
      try {
        const userPayload = authCheck(request);
        let userDetails = null;

        if (userPayload?.userId) {
          const user = await User.findByPk(userPayload.userId);
          if (user) {
            userDetails = {
              id: user.id,
              name: user.name,
              email: user.email,
            };
          }
        }

        const payload = (request.payload || {}) as any;
        const { type, rating, subject, message, deviceInfo } = payload;

        if (!message || !message.trim()) {
          return h.response({ error: "Message is required" }).code(400);
        }

        // Send email asynchronously in the background so the user gets an instant response
        sendFeedbackEmail({
          user: userDetails,
          type: type || "feedback",
          rating: Number(rating) || undefined,
          subject: subject || "User Feedback / Feature Idea",
          message: message.trim(),
          deviceInfo: {
            userAgent: request.headers["user-agent"] || deviceInfo?.userAgent || "Unknown",
            platform: deviceInfo?.platform || "Web",
            isTizen: !!deviceInfo?.isTizen,
            appUrl: deviceInfo?.appUrl || request.info?.referrer || "",
          },
        }).catch((err) => {
          console.error("Background feedback email dispatch error:", err);
        });

        return {
          success: true,
          message: "Thank you! Your feedback has been received.",
        };
      } catch (error: any) {
        console.error("Error submitting feedback:", error);
        return h
          .response({
            error: "Failed to submit feedback",
            details: error?.message,
          })
          .code(500);
      }
    },
  },
];
