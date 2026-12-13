import { ServerRoute } from "@hapi/hapi";
import { Op } from "sequelize";
import { initialConfig } from "@/config/server";
import { serverManager } from "@/serverManager";
import axios from "axios";
import { httpClient } from "@/utils/httpClient";
import {
  readGenres,
  writeGenres,
  readChannels,
  writeChannels,
} from "@/utils/storage";
import { ConfigProfile } from "@/models/ConfigProfile";
import { CatalogItem } from "@/models/CatalogItem";
import { CatalogEpisode } from "@/models/CatalogEpisode";
import { catalogSyncService } from "@/services/CatalogSyncService";
import { searchEngineService } from "@/services/SearchEngineService";
import { stalkerApi } from "@/utils/stalker";
import { Readable, PassThrough } from "stream";
import { spawn } from "child_process";
import crypto from "crypto";
import { getEpgCache, getOrFetchChannelsEpg } from "@/utils/epg";
import { User } from "@/models/User";
import { authCheck } from "@/utils/jwt";
import { getProxiedUrl } from "@/routes/proxy";
import { writeFileSync, createReadStream, statSync, existsSync } from "fs";
import { downloadQueueService } from "@/services/DownloadQueueService";

const CACHE_DURATION_MS = 4 * 60 * 60 * 1000; // Exact 4 Hours Configuration Window

const resolveStalkerUrl = (stalker: any, urlPath: string): string => {
  if (!urlPath) return "";
  
  let cleanedPath = urlPath.trim();
  const httpMatch = cleanedPath.match(/(https?:\/\/[^\s"']+)/);
  if (httpMatch) {
    cleanedPath = httpMatch[1];
  } else {
    const spaceIndex = cleanedPath.indexOf(" ");
    if (spaceIndex !== -1) {
      const parts = cleanedPath.split(/\s+/);
      const pathPart = parts.find(p => p.startsWith("/") || p.includes("."));
      if (pathPart) {
        cleanedPath = pathPart;
      }
    }
  }

  if (cleanedPath.startsWith("http://") || cleanedPath.startsWith("https://")) {
    return cleanedPath;
  }
  
  const baseHost = `http://${initialConfig.hostname}:${initialConfig.port}`;
  const context = initialConfig.contextPath ? `/${initialConfig.contextPath}` : "";
  const normalizedPath = cleanedPath.startsWith("/") ? cleanedPath : `/${cleanedPath}`;
  
  if (context && normalizedPath.startsWith(context)) {
    return `${baseHost}${normalizedPath}`;
  }
  return `${stalker.getBaseUrl()}${normalizedPath}`;
};

const getActiveProfileId = async () => {
  const activeProfile = await ConfigProfile.findOne({
    where: { isActive: true },
  });
  return activeProfile?.id;
};

const isAdultGroup = (group: any): boolean => {
  if (!group) return false;
  if (group.censored == 1 || String(group.censored) === "1") return true;
  const title = (group.title || group.name || "").toString().toLowerCase();
  return (
    title.includes("adult") ||
    title.includes("18+") ||
    title.includes("xxx") ||
    title.includes("porn") ||
    title.includes("erotic")
  );
};

interface UserAccess {
  allowedGroups: string[] | null;
  allowAdult: boolean;
}

const getUserAccess = async (request: any): Promise<UserAccess> => {
  if (request?.plugins?._userAccess) {
    return request.plugins._userAccess as UserAccess;
  }

  let access: UserAccess = { allowedGroups: null, allowAdult: false };
  try {
    const userPayload = request?.plugins?.user || authCheck(request);
    if (userPayload && userPayload.userId) {
      const user = await User.findByPk(userPayload.userId);
      if (user) {
        access = {
          allowedGroups: Array.isArray(user.preferences?.groups)
            ? user.preferences.groups
            : null,
          allowAdult: user.preferences?.allowAdult === true,
        };
      }
    }
  } catch (error) {
    console.error("Error in getUserAccess:", error);
  }

  if (request?.plugins) {
    request.plugins._userAccess = access;
  }
  return access;
};

const getAllowedGroupsForUser = async (request: any): Promise<string[] | null> => {
  const { allowedGroups } = await getUserAccess(request);
  return allowedGroups;
};

const getUserAdultAccess = async (request: any): Promise<boolean> => {
  const { allowAdult } = await getUserAccess(request);
  if (allowAdult) return true;
  try {
    const activeProfile = await ConfigProfile.findOne({
      where: { isActive: true },
    });
    if (activeProfile?.config?.playCensored !== undefined) {
      return !!activeProfile.config.playCensored;
    }
  } catch (e) {
    console.error("Error checking active profile playCensored:", e);
  }
  return initialConfig.playCensored;
};
// Generates dynamic deterministic keys for parameters
const generateCacheKey = (type: string, queryParams: any): string => {
  const sortedString = JSON.stringify(
    queryParams,
    Object.keys(queryParams).sort(),
  );
  return `${type}_${crypto.createHash("md5").update(sortedString).digest("hex")}`;
};

const mapChannel = (channel: any) => {
  let cmdUrl = channel.cmd;
  if (initialConfig.providerType === "stalker") {
    cmdUrl = `/live.m3u8?cmd=${encodeURIComponent(channel.cmd)}&id=${channel.id}&proxy=1`;
  }
  const rawImage = channel.logo || "";
  let formattedImage = rawImage;
  if (formattedImage && !formattedImage.startsWith("http") && !formattedImage.startsWith("/")) {
    formattedImage = `/${formattedImage}`;
  }
  return {
    ...channel,
    cmd: cmdUrl,
    screenshot_uri: formattedImage,
    isPortal: initialConfig.providerType === "stalker",
  };
};

export const stalkerV2: ServerRoute[] = [
  {
    method: "GET",
    path: "/api/images/{slug*}",
    handler: async (request, h) => {
      try {
        const { slug } = request.params;
        if (!slug) {
          return h.response({ success: false, message: "Missing image path" }).code(400);
        }

        const candidateUrls: string[] = [];

        // 1. Direct resolveStalkerUrl attempt
        candidateUrls.push(resolveStalkerUrl(stalkerApi, slug));

        // 2. Common portal image subpaths for relative image IDs (e.g., "1018.png" -> "/stalker_portal/misc/logos/320/1018.png" or "/stalker_portal/misc/logos/1018.png")
        if (!slug.startsWith("http://") && !slug.startsWith("https://")) {
          const rawSlug = slug.startsWith("/") ? slug : `/${slug}`;
          const baseHost = `http://${initialConfig.hostname}:${initialConfig.port}`;
          const contextPath = initialConfig.contextPath ? `/${initialConfig.contextPath.replace(/^\/+|\/+$/g, '')}` : "";
          
          if (contextPath) {
            candidateUrls.push(`${baseHost}${contextPath}/misc/logos/320${rawSlug}`);
            candidateUrls.push(`${baseHost}${contextPath}/misc/logos${rawSlug}`);
            candidateUrls.push(`${baseHost}${contextPath}${rawSlug}`);
          }
          candidateUrls.push(`${baseHost}/misc/logos/320${rawSlug}`);
          candidateUrls.push(`${baseHost}${rawSlug}`);
        }

        let response: any = null;
        for (const targetUrl of Array.from(new Set(candidateUrls))) {
          try {
            const res = await httpClient.get(targetUrl, {
              responseType: "stream",
              validateStatus: (status) => status === 200,
            });
            if (res && res.data) {
              response = res;
              break;
            }
          } catch (e) {
            // try next candidate URL
          }
        }

        if (!response || !response.data) {
          return h
            .response({ success: false, message: "Image not found" })
            .code(404);
        }

        const contentType =
          response.headers["content-type"] || "image/jpeg";

        return h
          .response(response.data)
          .type(contentType)
          .header("cache-control", "max-age=86400");
      } catch (err: any) {
        console.error("Image proxy fetch error:", err?.message || err);
        return h
          .response({ success: false, error: "An unexpected error occurred." })
          .code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/refresh-groups",
    handler: async (request, h) => {
      try {
        const profileId = (await getActiveProfileId()) ?? 0;
        const category = await serverManager.getProvider().getChannelGroups();
        await writeGenres(category.js, "channel", profileId);
        const allowAdult = await getUserAdultAccess(request);
        const filteredCategory = category.js.filter(
          (group: any) => allowAdult || !isAdultGroup(group),
        );
        return filteredCategory;
      } catch (err: any) {
        console.error(err);
        return h
          .response({
            success: false,
            error: err?.message || "Failed to refresh groups.",
            trace: err?.stack || String(err),
          })
          .code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/groups",
    handler: async (request, h) => {
      try {
        const profileId = await getActiveProfileId();
        const { all } = request.query as { all?: string };
        const groups = await readGenres("channel", profileId);

        if (groups.length === 0) {
          return h.redirect("/api/v2/refresh-groups");
        }

        const allowAdult = await getUserAdultAccess(request);
        let availableGroups = groups;
        if (!allowAdult) {
          availableGroups = groups.filter((g: any) => !isAdultGroup(g));
        }

        if (all === "true") {
          return availableGroups;
        }

        const allowedGroups = await getAllowedGroupsForUser(request) ?? initialConfig.groups;
        const filteredGroups = availableGroups.filter(
          (group) =>
            allowedGroups.length === 0 ||
            allowedGroups.includes(group.title),
        );
        return filteredGroups;
      } catch (err) {
        console.error(err);
        return h
          .response({ success: false, error: "Failed to retrieve groups." })
          .code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/refresh-channels",
    handler: async (request, h) => {
      try {
        const profileId = await getActiveProfileId();
        const channels = await serverManager.getProvider().getChannels();
        
        const allChannels = channels.js.data || [];
        await writeChannels(allChannels, profileId);

        const allowAdult = await getUserAdultAccess(request);
        const filteredChannels = allChannels.filter(
          (channel: any) => allowAdult || String(channel.censored) !== "1",
        );

        const mappedChannels = filteredChannels.map(mapChannel);
        const genres = await readGenres("channel", profileId);
        if (genres.length === 0) {
          return mappedChannels ?? [];
        }
        const allowedGroups = await getAllowedGroupsForUser(request) ?? initialConfig.groups;
        return (mappedChannels ?? []).filter((channel) => {
          const genre = genres.find(
            (r) => r.id === String(channel.tv_genre_id),
          );
          return (
            genre &&
            (allowedGroups.length === 0 ||
              allowedGroups.includes(genre.title))
          );
        });
      } catch (err) {
        console.error(err);
        return h
          .response({ success: false, error: "Failed to refresh channels." })
          .code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/channels",
    handler: async (request, h) => {
      try {
        const profileId = await getActiveProfileId();
        const channels = await readChannels(profileId);
        if (channels.length === 0) {
          return h.redirect("/api/v2/refresh-channels");
        }
        const genres = await readGenres("channel", profileId);
        const allowAdult = await getUserAdultAccess(request);
        const filtered = (channels ?? []).filter(
          (c: any) => allowAdult || String(c.censored) !== "1",
        );
        const mapped = filtered.map(mapChannel);
        if (genres.length === 0) {
          return mapped.sort((a, b) => a.name.localeCompare(b.name));
        }
        const allowedGroups = await getAllowedGroupsForUser(request) ?? initialConfig.groups;
        return mapped
          .filter((channel) => {
            const genre = genres.find((r) => r.id === channel.tv_genre_id);
            return (
              genre &&
              (allowedGroups.length === 0 ||
                allowedGroups.includes(genre.title))
            );
          })
          .sort((a, b) => a.name.localeCompare(b.name));
      } catch (err) {
        console.error(err);
        return h
          .response({ success: false, error: "Failed to retrieve channels." })
          .code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/refresh-movie-groups",
    handler: async (request, h) => {
      try {
        const profileId = await getActiveProfileId();
        const groups = await serverManager.getProvider().getMoviesGroups();
        const allGroups = groups.js || [];
        await writeGenres(allGroups, "movie", profileId);
        const allowAdult = await getUserAdultAccess(request);
        const filteredChannels = allGroups.filter(
          (channel: any) => allowAdult || channel.censored != 1,
        );
        return filteredChannels;
      } catch (err: any) {
        console.error(err);
        return h
          .response({
            success: false,
            error: err?.message || "Failed to refresh movie groups.",
            trace: err?.stack || String(err),
          })
          .code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/movie-groups",
    handler: async (request, h) => {
      try {
        const profileId = await getActiveProfileId();
        const channels = await readGenres("movie", profileId);
        if (channels.length === 0) {
          return h.redirect("/api/v2/refresh-movie-groups");
        }
        const allowAdult = await getUserAdultAccess(request);
        const filtered = channels.filter(
          (c: any) => allowAdult || !isAdultGroup(c),
        );
        return {
          success: true,
          page: Number(1),
          pageAtaTime: Number(1),
          total_items: filtered.length,
          actual_length: filtered.length,
          total_loaded: filtered.length,
          data: filtered.sort((a, b) => a.title.localeCompare(b.title)),
          errors: false,
          isPortal: initialConfig.providerType === "stalker",
        };
      } catch (err: any) {
        console.error(err);
        return h
          .response({
            success: false,
            error: err?.message || "Failed to retrieve movie groups.",
            trace: err?.stack || String(err),
          })
          .code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/reset-movies",
    handler: async (request, h) => {
      try {
        const groups = await serverManager.getProvider().getMoviesGroups();
        const allowAdult = await getUserAdultAccess(request);
        const filteredChannels = (groups.js || []).filter(
          (channel: any) => allowAdult || channel.censored != 1,
        );
        return { success: true, data: filteredChannels };
      } catch (err: any) {
        console.error(err);
        return h
          .response({
            success: false,
            error: err?.message || "Failed to reset movies.",
            trace: err?.stack || String(err),
          })
          .code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/movies",
    handler: async (request, h) => {
      try {
        const profileId = (await getActiveProfileId()) || 0;
        const query = request.query as any;
        const {
          category = 0,
          movieId = 0,
          seasonId = 0,
          episodeId = 0,
          page = 1,
          search = "",
        } = query;

        if (category == 0 && movieId == 0) {
          return h.redirect("/api/v2/movie-groups");
        }

        const allowAdult = await getUserAdultAccess(request);
        if (!allowAdult && category && category !== "*" && category !== "0") {
          const genres = await readGenres("movie", profileId);
          const currentCategoryObj = genres.find((g: any) => String(g.id) === String(category));
          if (currentCategoryObj && isAdultGroup(currentCategoryObj)) {
            return h.response({ error: "Access to 18+ Adult content is disabled for your account." }).code(403);
          }
        }

        const isLive = query.live === "true" || query.live === "1" || query.refresh === "true";
        const itemsPerApiPage = 14;

        // Serve local search or synced pages from Meilisearch whenever available
        if (!isLive && !movieId && !seasonId && !episodeId) {
          const totalCatalogMovies = await searchEngineService.getCatalogCount(profileId, "movie");
          if (totalCatalogMovies > 0) {
            const backfillState = await catalogSyncService.getBackfillState(profileId);
            const localResult = await searchEngineService.searchCatalog({
              profileId,
              mediaType: "movie",
              categoryId: category && category !== "*" && category !== "0" ? String(category) : undefined,
              allowAdult,
              search: search ? String(search) : undefined,
              sort: query.sort,
              page: Number(page),
              limit: itemsPerApiPage,
            });

            const canServeLocal =
              Boolean(search) ||
              localResult.items.length > 0 ||
              (Boolean(backfillState?.movieDone) && (!category || category === "*"));

            if (canServeLocal) {
              return {
                success: true,
                page: Number(page),
                pageAtaTime: 1,
                total_items: localResult.total,
                actual_length: itemsPerApiPage,
                total_loaded: localResult.items.length,
                data: localResult.items,
                errors: false,
                source: localResult.engine,
                isPortal: initialConfig.providerType === "stalker",
              };
            }
          }
        }

        // Serve cached episodes when VOD item is a series (supports all pages)
        if (!isLive && movieId && seasonId && !episodeId) {
          const pageNum = Math.max(1, Number(page) || 1);
          const cachedEps = await CatalogEpisode.findAll({
            where: {
              profileId,
              seriesId: String(movieId),
              seasonId: String(seasonId),
            },
            order: [["seriesNumber", "ASC"]],
          });
          if (cachedEps.length > 0) {
            const start = (pageNum - 1) * itemsPerApiPage;
            const pageSlice = cachedEps.slice(start, start + itemsPerApiPage).map((e) => e.data);
            if (pageSlice.length > 0) {
              return {
                success: true,
                page: pageNum,
                pageAtaTime: 1,
                total_items: cachedEps.length,
                actual_length: itemsPerApiPage,
                total_loaded: pageSlice.length,
                data: pageSlice,
                errors: false,
                source: "local",
                isPortal: initialConfig.providerType === "stalker",
              };
            }
          }
        }

        // Generate custom parameter key hash
        const cacheKey = generateCacheKey("movies", query);

        // Serve volatile page cache from bounded in-memory LRU (avoids SQLite write contention/bloat)
        if (!isLive && !search) {
          const memCached = searchEngineService.getCachedPage(`${profileId}:${cacheKey}`);
          if (memCached) {
            return memCached;
          }
        }

        let sortParam = query.sort === "alphabetic" ? "name" : "added";

        const res = await serverManager.getProvider().getMovies({
          category,
          page: Number(page),
          movieId,
          seasonId,
          episodeId,
          search,
          token: query.token,
          sort: sortParam,
        });
        if (res && res.js && Array.isArray(res.js.data)) {
          const isEpisodeContext = !!movieId && !!seasonId && !episodeId;
          const isSeriesContext = !!movieId && !seasonId && !episodeId;
          res.js.data = res.js.data.map((item: any) => {
            const isFile = item.is_file === true || Boolean(item.cmd);
            const isEpisode =
              isEpisodeContext || !!item.series_number || Boolean(item.is_episode);
            const isSeason =
              isSeriesContext &&
              !isEpisode &&
              !isFile &&
              (item.is_season === true || !item.cmd);
            return {
              ...item,
              is_episode: isEpisode ? 1 : item.is_episode,
              ...(isSeason && { is_season: true }),
            };
          });
        }
        let firstPageData =
          res && res.js && Array.isArray(res.js.data) ? res.js.data : [];
        const actualTotalItems =
          (res && res.js && Number(res.js.total_items)) ?? 0;

        if (!movieId && !seasonId && !episodeId && !search && firstPageData.length > 0) {
          const fallbackCat = category && category !== "*" && category !== "0" ? String(category) : undefined;
          catalogSyncService
            .upsertCatalogItems(profileId, "movie", firstPageData, Number(page), actualTotalItems, fallbackCat)
            .catch(() => {});
        } else if (movieId && seasonId && !episodeId && firstPageData.length > 0) {
          catalogSyncService
            .upsertEpisodes(profileId, String(movieId), String(seasonId), firstPageData)
            .catch(() => {});
        }

        const responsePayload = {
          success: true,
          page: Number(page),
          pageAtaTime: 1,
          total_items: actualTotalItems,
          actual_length: itemsPerApiPage,
          total_loaded: firstPageData.length,
          data: firstPageData,
          errors: false,
          source: "live",
          isPortal: initialConfig.providerType === "stalker",
        };

        // Write payload to bounded in-memory LRU cache if not a volatile search operation and data is not empty
        if (!search && res && res.js && firstPageData.length > 0) {
          const isSeasonList = Boolean(movieId) && !seasonId && !episodeId;
          const ttlSeconds = isSeasonList ? 1800 : 300;
          searchEngineService.setCachedPage(`${profileId}:${cacheKey}`, responsePayload, ttlSeconds);
        }

        return responsePayload;
      } catch (err) {
        console.error(err);
        return h
          .response({ success: false, error: "Failed to retrieve movies." })
          .code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/series",
    handler: async (request, h) => {
      try {
        const profileId = (await getActiveProfileId()) || 0;
        const query = request.query as any;
        const {
          category = 0,
          movieId = 0,
          seasonId = 0,
          episodeId = 0,
          page = 1,
          search = "",
          sort,
          ...others
        } = query;

        if (category == 0 && movieId == 0) {
          return h.redirect("/api/v2/series-groups");
        }

        const allowAdult = await getUserAdultAccess(request);
        if (!allowAdult && category && category !== "*" && category !== "0") {
          const genres = await readGenres("series", profileId);
          const currentCategoryObj = genres.find((g: any) => String(g.id) === String(category));
          if (currentCategoryObj && isAdultGroup(currentCategoryObj)) {
            return h.response({ error: "Access to 18+ Adult content is disabled for your account." }).code(403);
          }
        }

        const isLive = query.live === "true" || query.live === "1" || query.refresh === "true";
        const itemsPerApiPage = 14;

        // Serve local search or synced pages from Meilisearch whenever available
        if (!isLive && !movieId && !seasonId && !episodeId) {
          const totalCatalogSeries = await searchEngineService.getCatalogCount(profileId, "series");
          if (totalCatalogSeries > 0) {
            const backfillState = await catalogSyncService.getBackfillState(profileId);
            const localResult = await searchEngineService.searchCatalog({
              profileId,
              mediaType: "series",
              categoryId: category && category !== "*" && category !== "0" ? String(category) : undefined,
              allowAdult,
              search: search ? String(search) : undefined,
              sort,
              page: Number(page),
              limit: itemsPerApiPage,
            });

            const canServeLocal =
              Boolean(search) ||
              localResult.items.length > 0 ||
              (Boolean(backfillState?.seriesDone) && (!category || category === "*"));

            if (canServeLocal) {
              return {
                success: true,
                page: Number(page),
                pageAtaTime: 1,
                total_items: localResult.total,
                actual_length: itemsPerApiPage,
                total_loaded: localResult.items.length,
                data: localResult.items,
                errors: false,
                source: localResult.engine,
                isPortal: initialConfig.providerType === "stalker",
              };
            }
          }
        }

        // Serve cached episodes when available and not forced live (supports all pages)
        if (!isLive && movieId && seasonId && !episodeId) {
          const pageNum = Math.max(1, Number(page) || 1);
          const cachedEps = await CatalogEpisode.findAll({
            where: {
              profileId,
              seriesId: String(movieId),
              seasonId: String(seasonId),
            },
            order: [["seriesNumber", "ASC"]],
          });
          if (cachedEps.length > 0) {
            const start = (pageNum - 1) * itemsPerApiPage;
            const pageSlice = cachedEps.slice(start, start + itemsPerApiPage).map((e) => e.data);
            if (pageSlice.length > 0) {
              return {
                success: true,
                page: pageNum,
                pageAtaTime: 1,
                total_items: cachedEps.length,
                actual_length: itemsPerApiPage,
                total_loaded: pageSlice.length,
                data: pageSlice,
                errors: false,
                source: "local",
                isPortal: initialConfig.providerType === "stalker",
              };
            }
          }
        }

        const cacheKey = generateCacheKey("series", query);

        if (!isLive && !search) {
          const memCached = searchEngineService.getCachedPage(`${profileId}:${cacheKey}`);
          if (memCached) {
            return memCached;
          }
        }

        let sortParam = sort === "alphabetic" ? "name" : "added";

        const res = await serverManager.getProvider().getSeries({
          category,
          page: Number(page),
          movieId,
          seasonId,
          episodeId,
          search,
          token: query.token,
          sort: sortParam,
          ...others,
        });

        if (res && res.js && Array.isArray(res.js.data)) {
          const isTopLevelSeriesList = !movieId && !seasonId && !episodeId;
          let list = res.js.data;
          if (isTopLevelSeriesList) {
            list = list.filter(
              (item: any) =>
                item.is_series == 1 ||
                item.is_series === "1" ||
                item.is_series === true ||
                (Array.isArray(item.series) && item.series.length > 0)
            );
          }
          res.js.data = list.map((item: any) => {
            const isEpisode =
              !!seasonId || !!item.series_number || item.is_episode;
            return {
              ...item,
              is_episode: isEpisode ? 1 : item.is_episode,
            };
          });
        }

        let firstPageData =
          res && res.js && Array.isArray(res.js.data) ? res.js.data : [];
        const actualTotalItems =
          (res && res.js && Number(res.js.total_items)) ?? 0;

        if (!movieId && !seasonId && !episodeId && !search && firstPageData.length > 0) {
          const fallbackCat = category && category !== "*" && category !== "0" ? String(category) : undefined;
          catalogSyncService
            .upsertCatalogItems(profileId, "series", firstPageData, Number(page), actualTotalItems, fallbackCat)
            .catch(() => {});
        } else if (movieId && seasonId && !episodeId && firstPageData.length > 0) {
          catalogSyncService
            .upsertEpisodes(profileId, String(movieId), String(seasonId), firstPageData)
            .catch(() => {});
        }

        const responsePayload = {
          success: true,
          page: Number(page),
          pageAtaTime: 1,
          total_items: actualTotalItems,
          actual_length: itemsPerApiPage,
          total_loaded: firstPageData.length,
          data: firstPageData,
          errors: false,
          source: "live",
          isPortal: initialConfig.providerType === "stalker",
        };

        if (!search && res && res.js && firstPageData.length > 0) {
          const isSeasonList = Boolean(movieId) && !seasonId && !episodeId;
          const ttlSeconds = isSeasonList ? 1800 : 300;
          searchEngineService.setCachedPage(`${profileId}:${cacheKey}`, responsePayload, ttlSeconds);
        }

        return responsePayload;
      } catch (err) {
        console.error(err);
        return h
          .response({ success: false, error: "Failed to retrieve series." })
          .code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/movie-link",
    handler: async (request, h) => {
      try {
        const allowAdult = await getUserAdultAccess(request);
        if (!allowAdult) {
          const { category_id, censored } = request.query as any;
          if (censored == 1 || censored === "1") {
            return h.response({ error: "Access to 18+ Adult content is disabled for your account." }).code(403);
          }
        }

        const {
          series = "",
          id = "",
          download = 0,
          token,
          cmd,
        } = request.query as any;

        const explicitCmd = typeof cmd === "string" ? cmd.trim() : "";
        const numericId = Number(id);
        if (!explicitCmd && (!Number.isFinite(numericId) || numericId <= 0)) {
          return h
            .response({ success: false, error: "Valid id or cmd is required." })
            .code(400);
        }

        const isSeries =
          series && series !== "0" && series !== "false" && series !== "";
        let movieLink: any;
        if (isSeries) {
          movieLink = await serverManager.getProvider().getSeriesLink({
            series: series as string,
            id: numericId,
            download: Number(download),
            cmd: explicitCmd || undefined,
          });
        } else {
          movieLink = await serverManager.getProvider().getMovieLink({
            series: series as string,
            id: numericId,
            download: Number(download),
            cmd: explicitCmd || undefined,
          });
        }

        const resolvedCmd = movieLink?.js?.cmd || movieLink?.cmd;
        if (
          !resolvedCmd ||
          typeof resolvedCmd !== "string" ||
          !resolvedCmd.trim() ||
          movieLink?.js?.error === "nothing_to_play"
        ) {
          return h
            .response({
              success: false,
              error: movieLink?.js?.error || "Stream URL not found.",
            })
            .code(404);
        }

        if (movieLink && (download == 1 || download === "1")) {
          const rawUrl = movieLink?.js?.cmd || movieLink?.cmd;
          if (
            typeof rawUrl === "string" &&
            (rawUrl.startsWith("/") || rawUrl.includes("get_download_link.php"))
          ) {
            const proxiedDownloadUrl = `/api/v2/download?path=${encodeURIComponent(rawUrl)}`;
            if (movieLink.js) {
              movieLink.js.cmd = proxiedDownloadUrl;
            } else {
              movieLink.cmd = proxiedDownloadUrl;
            }
          }
        }

        return h
          .response(movieLink)
          .code(200)
          .header("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate")
          .header("Pragma", "no-cache")
          .header("Expires", "0");
      } catch (err: any) {
        console.error("[/api/v2/movie-link] Failed to retrieve movie link:", err?.stack || err?.message || err);
        return h
          .response({
            success: false,
            error: "Failed to retrieve movie link.",
            reason: err?.message || String(err),
            stack: err?.stack,
          })
          .code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/refresh-series-groups",
    handler: async (request, h) => {
      try {
        const profileId = await getActiveProfileId();
        const groups = await serverManager.getProvider().getSeriesGroups();
        const allGroups = groups.js || [];
        await writeGenres(allGroups, "series", profileId);
        const allowAdult = await getUserAdultAccess(request);
        const filteredChannels = allGroups.filter(
          (channel: any) => allowAdult || channel.censored != 1,
        );
        return filteredChannels;
      } catch (err) {
        console.error(err);
        return h
          .response({
            success: false,
            error: "Failed to refresh series groups.",
          })
          .code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/series-groups",
    handler: async (request, h) => {
      try {
        const profileId = await getActiveProfileId();
        const channels = await readGenres("series", profileId);
        if (channels.length === 0) {
          return h.redirect("/api/v2/refresh-series-groups");
        }
        const allowAdult = await getUserAdultAccess(request);
        const filtered = channels.filter(
          (c: any) => allowAdult || !isAdultGroup(c),
        );
        return {
          success: true,
          page: Number(1),
          pageAtaTime: Number(1),
          total_items: filtered.length,
          actual_length: filtered.length,
          total_loaded: filtered.length,
          data: filtered.sort((a, b) => a.title.localeCompare(b.title)),
          errors: false,
          isPortal: initialConfig.providerType === "stalker",
        };
      } catch (err) {
        console.error(err);
        return h
          .response({
            success: false,
            error: "Failed to retrieve series groups.",
          })
          .code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/channel-link",
    handler: async (request, h) => {
      try {
        const channelLink = await serverManager
          .getProvider()
          .getChannelLink(request.query.cmd as any);
        return h
          .response(channelLink)
          .header("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate")
          .header("Pragma", "no-cache")
          .header("Expires", "0");
      } catch (err) {
        console.error(err);
        return h
          .response({
            success: false,
            error: "Failed to retrieve channel link.",
          })
          .code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/epg",
    handler: async (request, h) => {
      try {
        const query = request.query as any;
        const channelIdsParam = query?.channelIds || query?.channelId || query?.channels;

        if (channelIdsParam) {
          const ids: string[] = Array.isArray(channelIdsParam)
            ? channelIdsParam.map(String)
            : String(channelIdsParam)
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean);

          if (ids.length > 0) {
            const data = await getOrFetchChannelsEpg(ids);
            return { timestamp: new Date(), data };
          }
        }

        const cache = await getEpgCache();
        if (cache) return cache;
        return { timestamp: new Date(), data: {} };
      } catch (err) {
        console.error(err);
        return h
          .response({ success: false, error: "Failed to retrieve EPG." })
          .code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/expiry",
    handler: async (request, h) => {
      try {
        const expiry = await serverManager.getProvider().getExpiry();
        return { success: true, expiry };
      } catch (err) {
        console.error(err);
        return h
          .response({
            success: false,
            error: "Failed to retrieve expiry date.",
          })
          .code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/get-token",
    handler: async (request, h) => {
      try {
        const tokenResponse = await stalkerApi.fetchNewToken();
        if (tokenResponse && tokenResponse.token) {
          stalkerApi.addToken(tokenResponse.token);
          const activeProfile = await ConfigProfile.findOne({
            where: { isActive: true },
          });
          if (activeProfile) {
            activeProfile.config.tokens = initialConfig.tokens;
            activeProfile.changed("config", true);
            await activeProfile.save();
          }
          return { success: true, token: tokenResponse.token };
        }
        return h
          .response({ success: false, error: "Failed to fetch token" })
          .code(500);
      } catch (err) {
        console.error("Error fetching new token:", err);
        return h
          .response({ success: false, error: "Failed to fetch new token." })
          .code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/v2/clear-tokens",
    handler: async (request, h) => {
      try {
        initialConfig.tokens = [];
        const activeProfile = await ConfigProfile.findOne({
          where: { isActive: true },
        });
        if (activeProfile) {
          activeProfile.config.tokens = [];
          activeProfile.changed("config", true);
          await activeProfile.save();
        }
        return { success: true, message: "All tokens cleared." };
      } catch (err) {
        console.error("Error clearing tokens:", err);
        return h
          .response({ success: false, error: "Failed to clear tokens." })
          .code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/download",
    handler: async (request, h) => {
      try {
        const { path, id, series, isSeries, cmd, title } = request.query as {
          path?: string;
          id?: string;
          series?: string;
          isSeries?: string;
          cmd?: string;
          title?: string;
        };

        const sanitizeFilename = (raw: string) =>
          raw
            .replace(/[<>:"/\\|?*\x00-\x1F]/g, " ")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 120) || `media_${id || "download"}`;

        const baseFilename = sanitizeFilename(title || `media_${id || "download"}`);
        const pickExt = (url: string) => {
          const clean = url.split("?")[0].toLowerCase();
          if (clean.endsWith(".mkv")) return ".mkv";
          if (clean.endsWith(".avi")) return ".avi";
          if (clean.endsWith(".ts")) return ".ts";
          return ".mp4";
        };

        const streamDirectOrHls = async (
          targetUrl: string,
          headers: Record<string, string>
        ) => {
          const isHls =
            targetUrl.toLowerCase().includes(".m3u8") ||
            targetUrl.toLowerCase().includes("index.m3u8");

          const streamHeaders: Record<string, string> = {
            "User-Agent": "VLC/3.0.16 LibVLC/3.0.16",
            Accept: "*/*",
            ...headers,
          };

          if (isHls) {
            // Verify the m3u8 playlist is reachable (tiny text response) before spawning ffmpeg
            try {
              const m3u8Check = await httpClient.get(targetUrl, {
                headers: streamHeaders,
                responseType: "text",
                timeout: 8000,
                validateStatus: () => true,
                skipRetry: true,
              } as any);
              if (
                m3u8Check.status >= 400 ||
                typeof m3u8Check.data !== "string" ||
                !m3u8Check.data.includes("#EXTM3U")
              ) {
                console.warn(`[Download] HLS playlist check failed (${m3u8Check.status}) for ${targetUrl}`);
                return h.response({ error: `Upstream returned ${m3u8Check.status}` }).code(m3u8Check.status >= 400 ? m3u8Check.status : 502);
              }
            } catch (err: any) {
              console.warn(`[Download] HLS playlist check error for ${targetUrl}: ${err?.message}`);
              return h.response({ error: "HLS playlist unreachable" }).code(502);
            }

            const passThrough = new PassThrough();
            const headerLines = Object.entries(streamHeaders)
              .map(([k, v]) => `${k}: ${v}`)
              .join("\r\n");
            const ffArgs = [
              "-y",
              "-loglevel",
              "warning",
              "-user_agent",
              streamHeaders["User-Agent"] || "VLC/3.0.16 LibVLC/3.0.16",
              "-headers",
              `${headerLines}\r\n`,
              "-i",
              targetUrl,
              "-map",
              "0:v:0",
              "-map",
              "0:a?",
              "-c",
              "copy",
              "-bsf:a",
              "aac_adtstoasc",
              "-movflags",
              "frag_keyframe+empty_moov",
              "-f",
              "mp4",
              "pipe:1",
            ];
            const ff = spawn("ffmpeg", ffArgs);
            ff.stdout.pipe(passThrough);
            ff.stderr.on("data", (d) => {
              console.warn("[Download ffmpeg]", d.toString().trim());
            });
            ff.on("error", (err) => {
              passThrough.destroy(err);
            });
            ff.on("close", (code) => {
              if (code !== 0 && !passThrough.destroyed) {
                passThrough.end();
              }
            });
            request.raw.req.on("close", () => {
              if (!ff.killed) ff.kill("SIGKILL");
            });

            return h
              .response(passThrough)
              .header("Content-Type", "video/mp4")
              .header("Content-Disposition", `attachment; filename="${baseFilename}.mp4"`)
              .code(200);
          }

          if (request.headers.range) {
            streamHeaders["Range"] = String(request.headers.range);
          }

          const response = await httpClient.get(targetUrl, {
            headers: streamHeaders,
            responseType: "stream",
            maxRedirects: 5,
            timeout: 0,
            validateStatus: () => true,
            skipRetry: true,
          } as any);

          if (response.status >= 400) {
            response.data?.destroy?.();
            console.warn(`[Download] Upstream returned ${response.status} for ${targetUrl}`);
            return h.response({ error: `Upstream returned ${response.status}` }).code(response.status);
          }

          request.raw.req.on("close", () => {
            response.data?.destroy?.();
          });

          const proxyResponse = h.response(response.data);
          const headersToCopy = [
            "content-type",
            "content-length",
            "accept-ranges",
            "content-range",
          ];
          for (const [key, value] of Object.entries(response.headers)) {
            if (value && headersToCopy.includes(key.toLowerCase())) {
              proxyResponse.header(key, value.toString());
            }
          }
          const ext = pickExt(targetUrl);
          proxyResponse.header(
            "Content-Disposition",
            `attachment; filename="${baseFilename}${ext}"`
          );
          proxyResponse.code(response.status);
          return proxyResponse;
        };

        const provider = serverManager.getProvider();

        // If direct resolution parameters are provided
        if (id) {
          if (initialConfig.providerType === "stalker") {
            const stalker = provider as any;
            let token = stalker.cache.get("auth_token");
            if (!token) {
              token = await stalker.getToken(false);
            }

            const isSeriesBool = isSeries === "1" || isSeries === "true";
            let resolvedLinkParams = {
              series: series || "0",
              id: Number(id),
              cmd,
            };

            const tryResolveWith = async (
              lp: { series: string; id: number; cmd?: string },
              downloadFlag: number
            ) => {
              if (isSeriesBool) {
                const sRes = await stalker
                  .getSeriesLink({ ...lp, download: downloadFlag })
                  .catch(() => null);
                const sUrl = sRes?.js?.cmd || sRes?.cmd;
                if (sUrl && !String(sUrl).includes("nothing_to_play") && sRes?.js?.error !== "nothing_to_play") {
                  return resolveStalkerUrl(stalker, sUrl);
                }
              }
              const mRes = await stalker
                .getMovieLink({ ...lp, download: downloadFlag })
                .catch(() => null);
              const mUrl = mRes?.js?.cmd || mRes?.cmd;
              if (mUrl && !String(mUrl).includes("nothing_to_play") && mRes?.js?.error !== "nothing_to_play") {
                return resolveStalkerUrl(stalker, mUrl);
              }
              return "";
            };

            const portalConfig = stalker._getAxiosRequestConfig({}, token || "");
            const isPortalUrl = (u: string) =>
              u.startsWith(stalker.getBaseUrl()) || u.includes("get_download_link.php");

            const attemptDownloadOrPlay = async (lp: { series: string; id: number; cmd?: string }) => {
              const downloadUrl = await tryResolveWith(lp, 1);
              if (downloadUrl) {
                console.log(`[Download] Trying download=1 URL for id=${lp.id}: ${downloadUrl}`);
                const res = await streamDirectOrHls(
                  downloadUrl,
                  isPortalUrl(downloadUrl) ? (portalConfig.headers as Record<string, string>) : {}
                );
                if (res && (res as any).statusCode < 400) {
                  return res;
                }
              }

              const playUrl = await tryResolveWith(lp, 0);
              if (playUrl) {
                console.log(`[Download] Trying download=0 URL for id=${lp.id}: ${playUrl}`);
                const res = await streamDirectOrHls(
                  playUrl,
                  isPortalUrl(playUrl) ? (portalConfig.headers as Record<string, string>) : {}
                );
                if (res && (res as any).statusCode < 400) {
                  return res;
                }
              }
              return null;
            };

            // First try with the provided id/cmd
            const directResult = await attemptDownloadOrPlay(resolvedLinkParams);
            if (directResult) return directResult;

            // If that failed (e.g. id was the movie/episode card ID rather than the playable file ID),
            // drill down via getMovies({ movieId: id }) to resolve the child playable file item
            try {
              const childRes = await stalker.getMovies({
                category: "*",
                page: 1,
                movieId: Number(id),
                seasonId: 0,
                episodeId: 0,
                search: "",
              });
              const childItem = childRes?.js?.data?.[0];
              if (childItem?.id && String(childItem.id) !== String(id)) {
                resolvedLinkParams = {
                  series: series || "0",
                  id: Number(childItem.id),
                  cmd: childItem.cmd || cmd,
                };
                const childResult = await attemptDownloadOrPlay(resolvedLinkParams);
                if (childResult) return childResult;
              }
            } catch {
              // Ignore drilldown failure
            }

            return h.response({ error: "Failed to resolve stream link for download" }).code(404);
          } else {
            // For Xtream and others
            let playUrl = "";
            if (path && path.startsWith("/")) {
              playUrl = `http://${initialConfig.hostname}:${initialConfig.port}${path}`;
            } else if (path) {
              playUrl = path;
            } else if (cmd) {
              playUrl = cmd;
            } else {
              const isSeriesBool = isSeries === "1" || isSeries === "true";
              const linkRes = isSeriesBool
                ? await provider.getSeriesLink({ series: series || "0", id: Number(id), download: 1, cmd }).catch(() => null)
                : await provider.getMovieLink({ series: series || "0", id: Number(id), download: 1, cmd }).catch(() => null);
              playUrl = linkRes?.js?.cmd || linkRes?.cmd || "";
            }
            if (playUrl) {
              return await streamDirectOrHls(playUrl, {
                "User-Agent": "VLC/3.0.16 LibVLC/3.0.16",
              });
            }
            return h.response({ error: "Failed to resolve playUrl" }).code(404);
          }
        }

        // Old path parameter fallback
        if (!path) {
          return h.response({ error: "Missing path or id parameter" }).code(400);
        }

        let targetUrl = path;
        let headers: Record<string, string> = {};

        if (initialConfig.providerType === "stalker") {
          const stalker = provider as any;
          let token = stalker.cache.get("auth_token");
          if (!token) {
            token = await stalker.getToken(false);
          }
          targetUrl = resolveStalkerUrl(stalker, path);
          if (targetUrl.startsWith(stalker.getBaseUrl())) {
            const config = stalker._getAxiosRequestConfig({}, token || "");
            headers = (config.headers as Record<string, string>) || {};
          }
        } else {
          if (path.startsWith("/")) {
            targetUrl = `http://${initialConfig.hostname}:${initialConfig.port}${path}`;
          }
          headers = {
            "User-Agent": "VLC/3.0.16 LibVLC/3.0.16",
          };
        }

        return await streamDirectOrHls(targetUrl, headers);
      } catch (error: any) {
        console.error("Download proxy error:", error.message);
        return h.response({ error: "Failed to proxy download" }).code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/catalog/status",
    handler: async (_request, h) => {
      try {
        const status = await catalogSyncService.getStatus();
        return h.response({ success: true, ...status });
      } catch (err: any) {
        return h.response({ success: false, error: err?.message || "Failed" }).code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/v2/catalog/sync",
    handler: async (request, h) => {
      try {
        const body = (request.payload as any) || {};
        const mode = body.mode === "full" ? "full" : "incremental";
        if (mode === "full") {
          catalogSyncService.runSync("full", true).catch(() => {});
          return h.response({ success: true, started: true, mode: "full" });
        }
        const result = await catalogSyncService.runSync("incremental", true);
        return h.response({ success: true, ...result });
      } catch (err: any) {
        return h.response({ success: false, error: err?.message || "Sync failed" }).code(500);
      }
    },
  },
  {
    method: "POST",
    path: "/api/v2/downloads",
    handler: async (request, h) => {
      try {
        const user = (request.plugins as any).user as { userId?: number; email?: string } | undefined;
        const body = (request.payload as any) || {};
        const { id, isSeries, series, cmd, title, path: pathParam } = body;

        if (!id && !pathParam && !cmd) {
          return h.response({ error: "Missing media id, cmd, or path" }).code(400);
        }

        const proto = String(request.headers["x-forwarded-proto"] || request.server.info.protocol || "http").split(",")[0].trim();
        const host = String(request.headers["x-forwarded-host"] || request.headers.host || request.info.host || "").split(",")[0].trim();
        const publicOrigin = host ? `${proto}://${host}` : null;

        let userEmail = user?.email || null;
        if (!userEmail && user?.userId) {
          const dbUser = await User.findByPk(user.userId).catch(() => null);
          userEmail = dbUser?.email || null;
        }

        const result = await downloadQueueService.enqueue({
          userId: user?.userId ?? null,
          userEmail,
          title: String(title || `media_${id || "download"}`),
          mediaId: id !== undefined && id !== null ? String(id) : null,
          isSeries: isSeries === 1 || isSeries === "1" || isSeries === true || isSeries === "true",
          series: series !== undefined && series !== null ? String(series) : null,
          cmd: cmd ? String(cmd) : null,
          pathParam: pathParam ? String(pathParam) : null,
          publicOrigin,
        });

        return h.response({ success: true, ...result }).code(result.deduplicated ? 200 : 201);
      } catch (err: any) {
        return h.response({ error: err?.message || "Failed to enqueue download" }).code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/downloads",
    handler: async (request, h) => {
      try {
        const user = (request.plugins as any).user as { userId?: number; role?: string } | undefined;
        const isAdmin = user?.role === "admin";
        const jobs = await downloadQueueService.listJobs(user?.userId ?? null, isAdmin);
        return h.response({ success: true, jobs });
      } catch (err: any) {
        return h.response({ error: err?.message || "Failed to list downloads" }).code(500);
      }
    },
  },
  {
    method: "DELETE",
    path: "/api/v2/downloads/{jobId}",
    handler: async (request, h) => {
      try {
        const user = (request.plugins as any).user as { userId?: number; role?: string } | undefined;
        const { jobId } = request.params as { jobId: string };
        const isAdmin = user?.role === "admin";
        const removed = await downloadQueueService.cancelOrDeleteJob(
          jobId,
          user?.userId ?? null,
          isAdmin
        );
        if (!removed) {
          return h.response({ error: "Download job not found" }).code(404);
        }
        return h.response({ success: true });
      } catch (err: any) {
        return h.response({ error: err?.message || "Failed to delete download" }).code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/downloads/{jobId}/file",
    handler: async (request, h) => {
      try {
        const { jobId } = request.params as { jobId: string };
        const { token } = request.query as { token?: string };

        if (!token || !downloadQueueService.verifyDownloadToken(jobId, String(token))) {
          return h.response({ error: "Invalid or expired download token" }).code(403);
        }

        const job = await downloadQueueService.getJob(jobId);
        if (!job || job.status !== "ready" || !job.filePath || !existsSync(job.filePath)) {
          return h.response({ error: "Download file expired or unavailable" }).code(410);
        }

        const stat = statSync(job.filePath);
        const total = stat.size;
        const fileName = (job.fileName || `media_${jobId}.mp4`).replace(/"/g, "");
        const ext = fileName.toLowerCase();
        const contentType = ext.endsWith(".mkv")
          ? "video/x-matroska"
          : ext.endsWith(".avi")
          ? "video/x-msvideo"
          : ext.endsWith(".ts")
          ? "video/mp2t"
          : "video/mp4";

        const rangeHeader = request.headers.range;
        if (rangeHeader) {
          const match = String(rangeHeader).match(/^bytes=(\d*)-(\d*)$/);
          if (!match) {
            return h
              .response({ error: "Invalid Range header" })
              .header("Content-Range", `bytes */${total}`)
              .code(416);
          }
          const start = match[1] ? parseInt(match[1], 10) : 0;
          const end = match[2] ? parseInt(match[2], 10) : total - 1;
          if (
            Number.isNaN(start) ||
            Number.isNaN(end) ||
            start < 0 ||
            end >= total ||
            start > end
          ) {
            return h
              .response({ error: "Range Not Satisfiable" })
              .header("Content-Range", `bytes */${total}`)
              .code(416);
          }

          const chunkSize = end - start + 1;
          const stream = createReadStream(job.filePath, { start, end });
          request.raw.req.on("close", () => stream.destroy());

          return h
            .response(stream)
            .code(206)
            .header("Content-Range", `bytes ${start}-${end}/${total}`)
            .header("Accept-Ranges", "bytes")
            .header("Content-Length", String(chunkSize))
            .header("Content-Type", contentType)
            .header("Content-Disposition", `attachment; filename="${fileName}"`);
        }

        const stream = createReadStream(job.filePath);
        request.raw.req.on("close", () => stream.destroy());
        return h
          .response(stream)
          .code(200)
          .header("Accept-Ranges", "bytes")
          .header("Content-Length", String(total))
          .header("Content-Type", contentType)
          .header("Content-Disposition", `attachment; filename="${fileName}"`);
      } catch (err: any) {
        return h.response({ error: err?.message || "Failed to serve download" }).code(500);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/search/quick",
    handler: async (request, h) => {
      if (!authCheck(request)) {
        return h.response({ error: "Unauthorized" }).code(401);
      }
      try {
        const query = request.query as { q?: string; limit?: string };
        const q = String(query.q || "").trim();
        if (q.length < 2) {
          return { success: true, query: q, items: [], processingTimeMs: 0, engine: "meilisearch" };
        }
        const profileId = await getActiveProfileId();
        const allowAdult = await getUserAdultAccess(request);
        const allowedChannelGroups = (await getAllowedGroupsForUser(request)) ?? initialConfig.groups;
        const limit = query.limit ? Math.min(Math.max(1, Number(query.limit) || 12), 30) : 12;

        const result = await searchEngineService.quickSearch({
          profileId: profileId ?? 0,
          q,
          allowAdult,
          allowedChannelGroups,
          limit,
        });

        const mappedItems = result.items.map((item) =>
          item.mediaType === "tv"
            ? { ...item, rawData: mapChannel(item.rawData) }
            : item
        );

        return {
          success: true,
          query: q,
          items: mappedItems,
          processingTimeMs: result.processingTimeMs,
          engine: result.engine,
        };
      } catch (err: any) {
        console.error("Error in /api/v2/search/quick:", err);
        return h.response({ success: false, error: "Quick search failed" }).code(500);
      }
    },
  },
];
