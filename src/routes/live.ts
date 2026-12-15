import { cmdPlayerV2, invalidateStreamLink } from "@/utils/cmdPlayer";
import axios, { AxiosError, AxiosResponse } from "axios";
import { ServerRoute } from "@hapi/hapi";
import { http, https } from "follow-redirects";
import { RequestOptions } from "https";
import NodeCache from "node-cache";
import { appConfig, initialConfig } from "@/config/server";
import { ReqRefDefaults, ResponseToolkit } from "@hapi/hapi/lib/types";
import { stalkerApi } from "@/utils/stalker";
import { logger } from "@/utils/logger";

const SECRET_KEY = appConfig.proxy.secretKey;
const sequenceRegex = /#EXT-X-MEDIA-SEQUENCE:(\d+)/;

const httpAgent = new http.Agent({ keepAlive: true, maxSockets: 100, timeout: 30000 });
const httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 100, timeout: 30000 });

function generateSignedUrl(resourceId: string): string {
  const sig = require("crypto")
    .createHmac("sha256", SECRET_KEY)
    .update(resourceId)
    .digest("hex");
  return `/player/${encodeURIComponent(resourceId)}.ts?sig=${sig}`;
}

function verifySignedUrl(resourceId: string, sig: string): boolean {
  const expectedSig = require("crypto")
    .createHmac("sha256", SECRET_KEY)
    .update(resourceId)
    .digest("hex");
  return sig === expectedSig;
}

interface CacheRecord {
  baseUrl: string;
  variantBaseUrl?: string;
  segments: Map<number, string>;
  segmentBaseUrls?: Map<number, string>;
  subpath?: string;
  activeQuery?: string; // Latest query parameters (e.g. "?token=...") from the upstream CDN
}

const cache = new NodeCache({ stdTTL: 300, checkperiod: 30 });

const pendingCommands = new Map<string, Promise<void>>();
const pendingTokenRefreshes = new Map<string, Promise<string | null>>();

/**
 * Refreshes only the CDN token (?token=...) without wiping the existing cached segments window.
 * This prevents stream discontinuity / freezes on the client when tokens expire.
 */
async function refreshStreamTokenOnly(cmd: string): Promise<string | null> {
  if (pendingTokenRefreshes.has(cmd)) {
    return pendingTokenRefreshes.get(cmd)!;
  }

  const promise = (async () => {
    try {
      logger.info(`[TokenRefresh] Refreshing token only for ${cmd}...`);
      invalidateStreamLink(cmd);
      const newMasterUrl = await cmdPlayerV2(cmd, undefined, undefined, true);
      if (!newMasterUrl) return null;

      const parsed = new URL(newMasterUrl);
      const newQuery = parsed.search; // e.g. "?token=6465e943..."
      if (newQuery) {
        const record = cache.get<CacheRecord>(cmd);
        if (record) {
          record.activeQuery = newQuery;
          // Also update base URL in case edge IP shifted slightly while retaining segment map
          const newBase = newMasterUrl.substring(0, newMasterUrl.lastIndexOf("/") + 1);
          record.baseUrl = newBase;
          cache.set(cmd, record);
          logger.info(`[TokenRefresh] Successfully updated token for ${cmd} in-place: ${newQuery}`);
        }
      }
      return newQuery;
    } catch (err: any) {
      logger.error(`[TokenRefresh] Failed to refresh token for ${cmd}: ${err.message || err}`);
      return null;
    } finally {
      pendingTokenRefreshes.delete(cmd);
    }
  })();

  pendingTokenRefreshes.set(cmd, promise);
  return promise;
}

async function populateCache(cmd: string): Promise<void> {
  if (pendingCommands.has(cmd)) {
    await pendingCommands.get(cmd);
    return;
  }

  const initCache = async () => {
    const masterUrl = await cmdPlayerV2(cmd);
    if (!masterUrl) throw new Error("Stream Not Found");

    logger.info(`[populateCache] Fetching master playlist for ${cmd}: ${masterUrl}`);
    const masterRes = await axios.get(masterUrl, {
      headers: { "User-Agent": "VLC/3.0.18" },
      timeout: 15000,
    });

    const finalUrl = (masterRes as any)?.request?.res?.responseUrl || masterUrl;
    const baseUrl = finalUrl.substring(0, finalUrl.lastIndexOf("/") + 1);
    const parsedFinal = new URL(finalUrl);
    let activeQuery = parsedFinal.search;
    const rawLines = typeof masterRes.data === "string" ? masterRes.data.split("\n") : [];

    let subpath = rawLines.find(
      (l: string) => l.trim().includes(".m3u8") && !l.trim().startsWith("#"),
    )?.trim();

    let playlistData = masterRes.data;
    let finalBaseUrl = baseUrl;

    if (subpath) {
      const subUrl = new URL(subpath, baseUrl).href;
      logger.info(`[populateCache] Found sub-playlist ${subpath}, fetching: ${subUrl}`);
      const mediaRes = await axios.get(subUrl, {
        headers: { "User-Agent": "VLC/3.0.18" },
        timeout: 15000,
      });
      playlistData = mediaRes.data;
      finalBaseUrl = subUrl.substring(0, subUrl.lastIndexOf("/") + 1);
      const parsedSub = new URL(subUrl);
      if (parsedSub.search) {
        activeQuery = parsedSub.search;
      }
    } else {
      logger.info(`[populateCache] No subpath found; treating master as direct media playlist.`);
    }

    const seqMatch = typeof playlistData === "string" ? playlistData.match(sequenceRegex) : null;
    let currentSeq = seqMatch ? parseInt(seqMatch[1], 10) : 0;

    const segments = new Map<number, string>();
    const lines = typeof playlistData === "string" ? playlistData.split("\n") : [];
    lines.forEach((line: string) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) return;

      segments.set(currentSeq, trimmed);
      currentSeq++;
    });

    logger.info(
      `[populateCache] Successfully cached ${segments.size} segments for ${cmd}. Start Seq: ${seqMatch ? seqMatch[1] : 0}`,
    );
    const existing = cache.get<CacheRecord>(cmd);
    const mergedSegments = existing ? existing.segments : new Map<number, string>();
    const mergedBaseUrls = existing?.segmentBaseUrls || new Map<number, string>();
    segments.forEach((val, key) => {
      mergedSegments.set(key, val);
      mergedBaseUrls.set(key, finalBaseUrl);
    });
    // Keep at most 60 segments in memory to avoid uncontrolled growth
    if (mergedSegments.size > 60) {
      const keys = Array.from(mergedSegments.keys()).sort((a, b) => a - b);
      const toRemove = keys.slice(0, keys.length - 60);
      toRemove.forEach((k) => {
        mergedSegments.delete(k);
        mergedBaseUrls.delete(k);
      });
    }
    cache.set(cmd, {
      baseUrl: finalBaseUrl,
      segments: mergedSegments,
      segmentBaseUrls: mergedBaseUrls,
      subpath: subpath || existing?.subpath,
      activeQuery: activeQuery || existing?.activeQuery,
    } as CacheRecord);
  };

  const promise = initCache().finally(() => {
    pendingCommands.delete(cmd);
  });

  pendingCommands.set(cmd, promise);
  await promise;
}

async function handleNonProxy(cmd: string, h: ResponseToolkit<ReqRefDefaults>) {
  try {
    const redirectedUrl = await cmdPlayerV2(cmd);
    if (redirectedUrl) {
      return h.redirect(redirectedUrl).code(302);
    }
    return h
      .response({ error: "Unable to fetch stream [Non Proxy]" })
      .code(400);
  } catch (err) {
    logger.error(`Non-proxy error: ${err}`);
    return h.response({ error: "Stream fetch failed" }).code(500);
  }
}

async function handleProxy(cmd: string, play: string | undefined, h: any, subpathQuery?: string, request?: any) {
  try {
    const protocol = request ? ((request.headers["x-forwarded-proto"] as string) || request.server?.info?.protocol || "http") : "http";
    const host = request ? ((request.headers["x-forwarded-host"] as string) || request.headers["host"] || request.info?.host) : "";
    const origin = host ? `${protocol}://${host}` : "";

    if (!cache.get(cmd)) {
      await populateCache(cmd);
    }
    const record: CacheRecord | undefined = cache.get(cmd);
    if (!record) {
      return h.response("Stream Not Found").code(404);
    }

    const fetchPlaylist = async (url: string, isSubpath: boolean = false) => {
      const headers = { "User-Agent": "VLC/3.0.18" };
      let res: any;
      try {
        res = await axios.get(url, { headers, timeout: 15000, validateStatus: () => true });
      } catch (networkErr: any) {
        logger.warn(`[live.m3u8] Fetch playlist failed (${networkErr.message || networkErr}). Refreshing master URL...`);
        res = { status: 502, data: null };
      }

      if (!isSubpath && [301, 302, 403, 502].includes(res.status)) {
        invalidateStreamLink(cmd);
        const newMasterUrl = await cmdPlayerV2(cmd, undefined, undefined, true);
        logger.info(`Refreshed Master URL: ${newMasterUrl}`);

        if (newMasterUrl) {
          const newBaseUrl = newMasterUrl.substring(
            0,
            newMasterUrl.lastIndexOf("/") + 1,
          );
          if (record) {
            record.baseUrl = newBaseUrl;
            cache.set(cmd, record as CacheRecord);
          }
          try {
            res = await axios.get(newMasterUrl, { headers, timeout: 15000, validateStatus: () => true });
          } catch (retryErr: any) {
            logger.error(`[live.m3u8] Retry fetching master URL failed: ${retryErr.message || retryErr}`);
            return h.response({ error: "Upstream connection error" }).code(502);
          }
        }
      }
      return res;
    };

    let targetUrl: string;
    let isSubpathRequest = false;

    const effectiveSubpath = subpathQuery || (play === "1" ? record.subpath : undefined);
    if (effectiveSubpath) {
      targetUrl = new URL(effectiveSubpath, record.baseUrl).href;
      isSubpathRequest = true;
    } else {
      const masterUrl = await cmdPlayerV2(cmd);
      if (!masterUrl) return h.response({ error: "Stream Not Found" }).code(404);
      targetUrl = masterUrl;
    }

    let res = await fetchPlaylist(targetUrl, isSubpathRequest);
    if ((res as any).isBoom || !(res as any).data) return res;

    // If initial fetch fails or is unauthorized, refresh master URL once
    if (res.status === 403 || res.status >= 400) {
      invalidateStreamLink(cmd);
      const newMasterUrl = await cmdPlayerV2(cmd, undefined, undefined, true);
      if (!newMasterUrl) return h.response({ error: "Stream Not Found" }).code(404);

      const newBaseUrl = newMasterUrl.substring(0, newMasterUrl.lastIndexOf("/") + 1);
      const refreshedRes = await axios.get(newMasterUrl, {
        headers: { "User-Agent": "VLC/3.0.18" },
        validateStatus: () => true,
      });

      if (refreshedRes.status < 200 || refreshedRes.status >= 300 || !refreshedRes.data) {
        return h.response({ error: `Upstream Error ${refreshedRes.status}` }).code(refreshedRes.status);
      }

      record.baseUrl = newBaseUrl;
      const sub = (refreshedRes as AxiosResponse).data
        .split("\n")
        .find((line: string) => line.trim().includes(".m3u8") && !line.trim().startsWith("#"))
        ?.trim();

      record.subpath = sub;
      if (sub) {
        targetUrl = new URL(sub, newBaseUrl).href;
        res = await fetchPlaylist(targetUrl, true);
        if ((res as any).isBoom || !(res as any).data) return res;
      } else {
        res = refreshedRes;
      }
      cache.set(cmd, record as CacheRecord);
    }

    const playlistText = typeof res.data === "string" ? res.data : "";
    if (!playlistText.trim().startsWith("#EXTM3U") && !playlistText.includes("#EXTINF") && !playlistText.includes("#EXT-X-STREAM-INF")) {
      logger.error(`[live.m3u8] Upstream returned non-playlist body for cmd="${cmd}": ${playlistText.slice(0, 150)}`);
      return h.response({ error: "Upstream returned non-playlist content" }).code(502);
    }

    const seqMatch = playlistText.match(sequenceRegex);
    let currentSeq = seqMatch ? parseInt(seqMatch[1], 10) : 0;

    const currentBaseUrl = isSubpathRequest ? targetUrl.substring(0, targetUrl.lastIndexOf("/") + 1) : record.baseUrl;
    if (!record.segmentBaseUrls) {
      record.segmentBaseUrls = new Map();
    }

    try {
      const parsedTarget = new URL(targetUrl);
      if (parsedTarget.search) {
        record.activeQuery = parsedTarget.search;
      }
    } catch (_) {}

    const lines = playlistText.split("\n");
    const modifiedLines = lines.map((line: string) => {
      let currentLine = line;

      // Rewrite URI="..." attributes (e.g., #EXT-X-MEDIA:TYPE=SUBTITLES,URI="tracks-t1/mono.m3u8")
      if (currentLine.includes('URI="')) {
        currentLine = currentLine.replace(/URI="([^"]+)"/g, (_, uriValue) => {
          if (uriValue.includes(".m3u8")) {
            return `URI="${origin}/live.m3u8?cmd=${encodeURIComponent(cmd)}&play=1&subpath=${encodeURIComponent(uriValue)}"`;
          }
          return `URI="${uriValue}"`;
        });
      }

      const trimmed = currentLine.trim();
      if (trimmed.startsWith("#") || trimmed === "") return currentLine;

      if (trimmed.includes(".m3u8")) {
        record.subpath = trimmed;
        cache.set(cmd, record as CacheRecord);
        return `${origin}/live.m3u8?cmd=${encodeURIComponent(cmd)}&play=1&subpath=${encodeURIComponent(trimmed)}`;
      }

      const resourceId = `${cmd}<_>${currentSeq}`;
      record.segments.set(currentSeq, trimmed);
      record.segmentBaseUrls!.set(currentSeq, currentBaseUrl);
      currentSeq++;

      return `${origin}${generateSignedUrl(resourceId)}`;
    });

    if (modifiedLines.length > 0 && !modifiedLines[0].trim().startsWith("#EXTM3U")) {
      modifiedLines.unshift("#EXTM3U");
    }

    if (record.segments.size > 60) {
      const keys = Array.from(record.segments.keys()).sort((a, b) => a - b);
      const toRemove = keys.slice(0, keys.length - 60);
      toRemove.forEach((k) => {
        record.segments.delete(k);
        record.segmentBaseUrls?.delete(k);
      });
    }
    cache.set(cmd, record as CacheRecord);
    return h
      .response(modifiedLines.join("\n"))
      .type("application/x-mpegurl")
      .header("Content-Type", "application/x-mpegurl; charset=utf-8")
      .header("Access-Control-Allow-Origin", "*")
      .header("Access-Control-Allow-Headers", "*");
  } catch (error: any) {
    const message = error.message || String(error);
    logger.error(
      {
        stack: (error as Error)?.stack,
        cmd,
        play,
      },
      `[live.m3u8] Error generating live stream for cmd="${cmd}": ${message}`
    );

    if (axios.isAxiosError(error) && error.response) {
      return h
        .response({ error: `Upstream Error: ${error.response.status} ${error.response.statusText || ""}`.trim() })
        .code(error.response.status);
    }

    if (message.includes("Stream Not Found") || message.includes("404")) {
      return h.response({ error: "Stream Not Found" }).code(404);
    }

    return h.response({ error: message || "Failed to generate URL" }).code(500);
  }
}

export const liveRoutes: ServerRoute[] = [
  {
    method: "GET",
    path: "/live.m3u8",
    handler: async (request, h) => {
      const { cmd, play, id, start_time, end_time, proxy: proxyParam, subpath } = request.query as {
        cmd?: string;
        play?: string;
        id?: string;
        start_time?: string;
        end_time?: string;
        proxy?: string;
        subpath?: string;
      };
      if (!cmd) return h.response({ error: "Missing cmd parameter" }).code(400);

      // Verify adult playback permission for user
      try {
        const { Channel } = await import("@/models/Channel");
        const { authCheck } = await import("@/utils/jwt");
        const { User } = await import("@/models/User");
        const userPayload = authCheck(request);

        let allowAdult = false;
        if (userPayload?.userId) {
          const user = await User.findByPk(userPayload.userId);
          if (user && user.preferences?.allowAdult === true) {
            allowAdult = true;
          }
        }

        if (!allowAdult) {
          let channel: any = id
            ? await Channel.findOne({ where: { id: String(id) } })
            : await Channel.findOne({ where: { cmd: String(cmd) } });
          if (!channel && id) {
            const { searchEngineService } = await import("@/services/SearchEngineService");
            channel = await searchEngineService.findChannel(String(id));
          }
          if (channel && String(channel.censored) === "1") {
            return h
              .response({
                error: "Access to 18+ Adult content is disabled for your account.",
              })
              .code(403);
          }
        }
      } catch (e) {
        logger.error(`Adult check error in live stream: ${e}`);
      }

      if (id && initialConfig.providerType !== "xtream") {
        stalkerApi.setActiveChannel(id);
        stalkerApi.startWatchdog(25).catch((err) => {
          logger.warn(`[Watchdog] Failed to start watchdog for channel ${id}: ${err.message || err}`);
        });
      }

      if (initialConfig.providerType === "xtream") {
        const useProxy = initialConfig.proxy && proxyParam !== "0";
        if (useProxy) {
          const { liveStreamService } = await import("@/services/LiveStreamService");
          const { subpath } = request.query as { subpath?: string };
          const result = await liveStreamService.getPlaylist(cmd, play, subpath);
          if (typeof result === "string") {
            return h.response(result).type("application/vnd.apple.mpegurl");
          } else {
            return h.response({ error: result.error }).code(result.code);
          }
        } else {
          try {
            const { serverManager } = await import("@/serverManager");
            const redirectedUrl = await serverManager
              .getProvider()
              .getChannelLink(cmd)
              .then((res) => res.js.cmd);
            if (redirectedUrl) {
              return h.redirect(redirectedUrl).code(302);
            }
            return h
              .response({ error: "Unable to fetch stream [Non Proxy]" })
              .code(400);
          } catch (err: any) {
            logger.error(`Non-proxy error: ${err.message || err}`);
            return h.response({ error: "Stream fetch failed" }).code(500);
          }
        }
      }

      if (start_time && end_time) {
        try {
          const redirectedUrl = await cmdPlayerV2(cmd, Number(start_time), Number(end_time));
          if (redirectedUrl) {
            return h.redirect(redirectedUrl).code(302);
          }
          return h.response({ error: "Unable to fetch catchup stream" }).code(400);
        } catch (err) {
          logger.error(`Catchup stream error: ${err}`);
          return h.response({ error: "Catchup stream fetch failed" }).code(500);
        }
      }

      const useProxy = initialConfig.proxy && proxyParam !== "0";
      if (useProxy) return handleProxy(cmd, play, h, subpath, request);
      return handleNonProxy(cmd, h);
    },
  },
  {
    method: "GET",
    path: "/player/{resourceId}",
    handler: async (request, h) => {
      try {
        let { resourceId } = request.params as { resourceId: string };
        const { sig } = request.query as { sig?: string; exp?: string };

        if (!resourceId || !sig) {
          return h.response("Missing signature parameters").code(400);
        }

        if (resourceId.endsWith(".ts")) {
          resourceId = resourceId.slice(0, -3);
        }

        if (initialConfig.providerType === "xtream") {
          const { liveStreamService } = await import("@/services/LiveStreamService");
          try {
            const streamResponse = await liveStreamService.getSegment(resourceId, sig, request.headers);
            const response = h
              .response(streamResponse.data)
              .code(streamResponse.status)
              .type(streamResponse.headers["content-type"] || "application/octet-stream");

            ["content-length", "accept-ranges", "content-range"].forEach(
              (header) => {
                if (streamResponse.headers[header]) {
                  response.header(header, streamResponse.headers[header]);
                }
              },
            );
            return response;
          } catch (err: any) {
            logger.error(`[Player] Xtream Segment fetch error: ${err.message || err}`);
            return h.response(err.message || "Segment fetch failed").code(err.response?.status || 502);
          }
        }

        if (!verifySignedUrl(resourceId, sig)) {
          return h.response("Invalid or expired signature").code(403);
        }

        const parts = resourceId.split("<_>");
        if (parts.length !== 2) {
          return h.response("Invalid resource ID format").code(400);
        }
        const seqStr = parts.pop();
        const cmd = parts.join("<_>");
        const seqId = Number(seqStr);

        if (isNaN(seqId)) {
          return h.response("Invalid sequence ID").code(400);
        }

        let record: CacheRecord | undefined = cache.get(cmd);

        if (!record || !record.segments.has(seqId)) {
          try {
            logger.info(
              `Segment ${seqId} missing in cache for ${cmd}. Refreshing...`,
            );
            await populateCache(cmd);
            record = cache.get(cmd);
          } catch (err) {
            logger.error(`Failed to refresh cache for ${cmd}: ${err}`);
          }
        }

        if (!record || !record.segments.has(seqId)) {
          const keys = record ? Array.from(record.segments.keys()) : [];
          const min = keys.length ? Math.min(...keys) : 0;
          const max = keys.length ? Math.max(...keys) : 0;

          logger.warn(
            `Sequence Out of Range: Requested ${seqId}, Available ${min} to ${max}`,
          );
          return h.response("Segment not found").code(404);
        }

        const segmentPath = record.segments.get(seqId);
        if (!segmentPath) return h.response("Segment path invalid").code(404);

        const effectiveSegmentBaseUrl = record.segmentBaseUrls?.get(seqId) || record.variantBaseUrl || record.baseUrl;
        let segmentUrl = new URL(segmentPath, effectiveSegmentBaseUrl).href;

        // Ensure older buffered segments always use the latest valid upstream token
        if (record.activeQuery) {
          try {
            const parsedSeg = new URL(segmentUrl);
            const activeParams = new URLSearchParams(record.activeQuery);
            if (activeParams.has("token")) {
              parsedSeg.searchParams.set("token", activeParams.get("token")!);
              segmentUrl = parsedSeg.href;
            }
          } catch (_) {}
        }

        logger.info(`[Player] Fetching segment ${seqId} from: ${segmentUrl}`);

        const fetchSegmentStream = (urlStr: string): Promise<any> => {
          return new Promise((resolve, reject) => {
            const parsedUrl = new URL(urlStr);
            const isHttps = parsedUrl.protocol === "https:";
            const client = isHttps ? https : http;
            const agent = isHttps ? httpsAgent : httpAgent;

            const headers: Record<string, string> = {
              "User-Agent": "VLC/3.0.18",
              Referer: urlStr,
            };

            ["range", "accept", "accept-encoding"].forEach((header) => {
              if (request.headers[header]) {
                headers[header] = request.headers[header] as string;
              }
            });

            const options: RequestOptions = {
              method: "GET",
              hostname: parsedUrl.hostname,
              port: parsedUrl.port || (isHttps ? "443" : "80"),
              path: parsedUrl.pathname + parsedUrl.search,
              headers,
              agent,
              timeout: 15000,
            };

            const req = client.request(options, (res) => {
              if (![200, 206].includes(res.statusCode || 0)) {
                res.resume();
                return reject(
                  new Error(`Failed to fetch segment: Upstream ${res.statusCode}`)
                );
              }

              const response = h
                .response(res)
                .code(res.statusCode || 200)
                .type(res.headers["content-type"] || "application/octet-stream");

              ["content-length", "accept-ranges", "content-range"].forEach((header) => {
                if (res.headers[header]) {
                  response.header(header, res.headers[header] as string);
                }
              });

              resolve(response);
            });

            req.on("timeout", () => {
              req.destroy();
              reject(new Error("Stream request timeout"));
            });

            req.on("error", (err) => {
              logger.error(`[Player] HTTP stream error: ${err}`);
              reject(new Error(`Stream connection failed: ${err.message || err}`));
            });

            req.end();
          });
        };

        try {
          try {
            return await fetchSegmentStream(segmentUrl);
          } catch (initialErr: any) {
            // If upstream returned 404, 403, or connection error (e.g. socket hang up/reset due to CDN token change), refresh token in-place first
            const errMsg = initialErr.message || "";
            const isRetriable =
              errMsg.includes("Upstream 404") ||
              errMsg.includes("Upstream 403") ||
              errMsg.includes("Stream connection failed") ||
              errMsg.includes("Stream request timeout");

            if (isRetriable) {
              logger.warn(`[Player] Segment ${seqId} failed with ${errMsg}. Attempting fast in-place token renewal...`);
              const newTokenQuery = await refreshStreamTokenOnly(cmd);
              let retrySuccess = false;

              if (newTokenQuery) {
                const refreshedRecord = cache.get<CacheRecord>(cmd);
                const segPath = refreshedRecord?.segments.get(seqId) || segmentPath;
                const effBase = refreshedRecord?.segmentBaseUrls?.get(seqId) || refreshedRecord?.variantBaseUrl || refreshedRecord?.baseUrl || effectiveSegmentBaseUrl;
                let fastRetryUrl = new URL(segPath, effBase).href;
                try {
                  const parsedFast = new URL(fastRetryUrl);
                  const activeParams = new URLSearchParams(newTokenQuery);
                  if (activeParams.has("token")) {
                    parsedFast.searchParams.set("token", activeParams.get("token")!);
                    fastRetryUrl = parsedFast.href;
                  }
                } catch (_) {}

                try {
                  logger.info(`[Player] Retrying segment ${seqId} with renewed token: ${fastRetryUrl}`);
                  const res = await fetchSegmentStream(fastRetryUrl);
                  retrySuccess = true;
                  return res;
                } catch (retryTokenErr: any) {
                  logger.warn(`[Player] Retry with renewed token failed (${retryTokenErr.message || retryTokenErr}). Falling back to full cache refresh...`);
                }
              }

              if (!retrySuccess) {
                await populateCache(cmd);
                const refreshedRecord = cache.get<CacheRecord>(cmd);
                const refreshedPath = refreshedRecord?.segments.get(seqId);
                if (refreshedPath) {
                  const refreshedBaseUrl = refreshedRecord?.segmentBaseUrls?.get(seqId) || refreshedRecord?.variantBaseUrl || refreshedRecord?.baseUrl;
                  let retryUrl = new URL(refreshedPath, refreshedBaseUrl).href;
                  if (refreshedRecord?.activeQuery) {
                    try {
                      const parsedRetry = new URL(retryUrl);
                      const activeParams = new URLSearchParams(refreshedRecord.activeQuery);
                      if (activeParams.has("token")) {
                        parsedRetry.searchParams.set("token", activeParams.get("token")!);
                        retryUrl = parsedRetry.href;
                      }
                    } catch (_) {}
                  }
                  return await fetchSegmentStream(retryUrl);
                }
              }
            }
            throw initialErr;
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          logger.error(`[Player] Error fetching segment: ${message}`);
          return h
            .response(`[Player] Error fetching segment: ${message}`)
            .code(502);
        }
      } catch (err: any) {
        console.error("[Player] Detailed Error:", err);
        logger.error(`[Player] Error fetching segment: ${err.message || err}`);

        return h
          .response({
            error: "Internal Server Error",
            details: err.message || "Unknown error occurred",
          })
          .code(500);
      }
    },
  },
];
