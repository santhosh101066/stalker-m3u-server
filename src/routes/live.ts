import { cmdPlayerV2 } from "@/utils/cmdPlayer";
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

const httpAgent = new http.Agent({ keepAlive: true });
const httpsAgent = new https.Agent({ keepAlive: true });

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
}

const cache = new NodeCache({ stdTTL: 30, checkperiod: 10 });

const pendingCommands = new Map<string, Promise<void>>();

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
      timeout: 8000,
    });

    const finalUrl = (masterRes as any)?.request?.res?.responseUrl || masterUrl;
    const baseUrl = finalUrl.substring(0, finalUrl.lastIndexOf("/") + 1);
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
        timeout: 8000,
      });
      playlistData = mediaRes.data;
      finalBaseUrl = subUrl.substring(0, subUrl.lastIndexOf("/") + 1);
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
    cache.set(cmd, { baseUrl: finalBaseUrl, segments, subpath } as CacheRecord);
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
      let res = await axios.get(url, { headers, timeout: 8000, validateStatus: () => true });

      if (!isSubpath && [301, 302, 403].includes(res.status)) {
        const newMasterUrl = await cmdPlayerV2(cmd);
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
          res = await axios.get(newMasterUrl, { headers, timeout: 8000, validateStatus: () => true });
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
      const newMasterUrl = await cmdPlayerV2(cmd);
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
          const channel = id
            ? await Channel.findOne({ where: { id: String(id) } })
            : await Channel.findOne({ where: { cmd: String(cmd) } });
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
        const segmentUrl = new URL(segmentPath, effectiveSegmentBaseUrl).href;

        try {
          return await new Promise((resolve, reject) => {
            const parsedUrl = new URL(segmentUrl);
            const isHttps = parsedUrl.protocol === "https:";
            const client = isHttps ? https : http;

            const agent = isHttps ? httpsAgent : httpAgent;

            const headers: Record<string, string> = {
              "User-Agent": "VLC/3.0.18",
              Referer: segmentUrl,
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
            };

            const req = client.request(options, (res) => {
              if (![200, 206].includes(res.statusCode || 0)) {
                res.resume();
                return reject(
                  new Error(
                    `Failed to fetch segment: Upstream ${res.statusCode}`,
                  ),
                );
              }

              const response = h
                .response(res)
                .code(res.statusCode || 200)
                .type(
                  res.headers["content-type"] || "application/octet-stream",
                );

              ["content-length", "accept-ranges", "content-range"].forEach(
                (header) => {
                  if (res.headers[header]) {
                    response.header(header, res.headers[header] as string);
                  }
                },
              );

              resolve(response);
            });

            req.setTimeout(10000, () => {
              req.destroy();
              reject(new Error("Stream request timeout"));
            });

            req.on("error", (err) => {
              logger.error(`[Player] HTTP stream error: ${err}`);
              reject(new Error("Stream connection failed"));
            });

            req.end();
          });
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
