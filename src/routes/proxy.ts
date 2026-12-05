import { ServerRoute } from "@hapi/hapi";
import { httpClient } from "@/utils/httpClient";
import http from "http";
import { logger } from "@/utils/logger";
import { assertSafeHttpUrl } from "@/utils/urlGuard";

export function getProxiedUrl(url: string, referer?: string): string {
  const b64url = Buffer.from(url).toString("base64");
  if (referer) {
    const b64ref = Buffer.from(referer).toString("base64");
    return `/api/proxy/stream?url=${b64url}&ref=${b64ref}`;
  }
  return `/api/proxy/stream?url=${b64url}`;
}

export async function handleProxyStream(
  request: any,
  h: any,
  decodedUrl: string,
  referer?: string,
) {
  await assertSafeHttpUrl(decodedUrl);
  const requestHeaders: Record<string, string | undefined> = {
    Referer: referer,
    "User-Agent": "VLC/3.0.16 LibVLC/3.0.16",
    Accept: "*/*",
  };
  if (request.headers.range) {
    requestHeaders["Range"] = request.headers.range;
  }

  const response = await httpClient.get(decodedUrl, {
    responseType: "stream",
    headers: requestHeaders,
    timeout: 0,
    validateStatus: () => true,
    skipRetry: true,
  } as any);

  const stream = response.data as http.IncomingMessage;

  // Clean up upstream connection if client aborts/disconnects
  request.raw.req.on("close", () => {
    if (stream && !stream.destroyed) {
      stream.destroy();
    }
  });

  const hapiResponse = h.response(stream).code(response.status);

  const headersToCopy = [
    "content-type",
    "content-length",
    "accept-ranges",
    "content-range",
    "date",
    "last-modified",
    "etag",
  ];

  for (const [key, value] of Object.entries(response.headers)) {
    if (value && headersToCopy.includes(key.toLowerCase())) {
      hapiResponse.header(key, value.toString());
    }
  }

  hapiResponse.header("Access-Control-Allow-Origin", "*");
  hapiResponse.header("Access-Control-Allow-Methods", "GET, OPTIONS");
  hapiResponse.header("Access-Control-Allow-Headers", "Content-Type, Range");
  hapiResponse.header("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length");
  hapiResponse.header("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  hapiResponse.header("Pragma", "no-cache");
  hapiResponse.header("Expires", "0");

  return hapiResponse;
}

export const proxy: ServerRoute[] = [
  {
    method: "GET",
    path: "/api/proxy/stream",
    handler: async (request, h) => {
      const { url, ref } = request.query as Record<string, string | undefined>;
      if (!url) {
        return h.response({ error: "No URL provided" }).code(400);
      }

      try {
        const decodedUrl = Buffer.from(url, "base64").toString("utf-8");
        const referer = ref
          ? Buffer.from(ref, "base64").toString("utf-8")
          : undefined;

        return await handleProxyStream(request, h, decodedUrl, referer);
      } catch (error: any) {
        console.error("[/proxy/stream] error:", error.message || error);
        if (error.response) {
          return h
            .response({ error: "Failed to fetch upstream content" })
            .code(error.response.status);
        }
        return h.response({ error: error?.message || "Internal Server Error", message: error?.message || "Internal Server Error" }).code(500);
      }
    },
  },

  {
    method: "GET",
    path: "/api/proxy",
    handler: async (request, h) => {
      try {
        const { url, ref } = request.query as Record<
          string,
          string | undefined
        >;
        if (!url) return h.response({ error: "No URL provided" }).code(400);

        const decodedUrl = Buffer.from(url, "base64").toString("utf-8");
        const referer = ref
          ? Buffer.from(ref, "base64").toString("utf-8")
          : undefined;

        const playlistUrl = (await assertSafeHttpUrl(decodedUrl)).href;
        logger.info(`[SmartProxy] Proxying URL: ${playlistUrl} (ref: ${referer || "none"})`);

        const u = new URL(playlistUrl);
        const pathLower = u.pathname.toLowerCase();
        const isBinaryExt = [
          ".mp4",
          ".mkv",
          ".ts",
          ".avi",
          ".mov",
          ".flv",
          ".wmv",
          ".m4v",
          ".3gp",
          ".mpg",
          ".mpeg",
          ".m2ts",
          ".mp3",
          ".aac",
          ".m4a",
        ].some((ext) => pathLower.endsWith(ext));

        if (isBinaryExt) {
          return await handleProxyStream(request, h, playlistUrl, referer);
        }

        const headers: Record<string, string> = {
          "User-Agent": "VLC/3.0.18",
          Accept: "*/*",
        };
        if (referer) headers["Referer"] = referer;
        if (request.headers.range) headers["Range"] = request.headers.range;

        let resp: any;
        let lastErr: any;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            resp = await httpClient.get(playlistUrl, {
              responseType: "stream",
              headers,
              timeout: 15000,
              validateStatus: () => true,
            });
            const ct = (resp?.headers?.["content-type"] || "").toLowerCase();
            if (
              resp &&
              resp.status >= 200 &&
              resp.status < 300 &&
              (ct.includes("video/") || ct.includes("application/octet-stream"))
            ) {
              const stream = resp.data as http.IncomingMessage;
              request.raw.req.on("close", () => {
                if (stream && !stream.destroyed) stream.destroy();
              });
              const hapiResp = h.response(stream).code(resp.status);
              for (const [key, value] of Object.entries(resp.headers)) {
                if (
                  value &&
                  [
                    "content-type",
                    "content-length",
                    "accept-ranges",
                    "content-range",
                    "date",
                    "last-modified",
                    "etag",
                  ].includes(key.toLowerCase())
                ) {
                  hapiResp.header(key, String(value));
                }
              }
              hapiResp.header("Access-Control-Allow-Origin", "*");
              hapiResp.header("Access-Control-Allow-Methods", "GET, OPTIONS");
              hapiResp.header("Access-Control-Allow-Headers", "Content-Type, Range");
              hapiResp.header("Access-Control-Expose-Headers", "Content-Range, Accept-Ranges, Content-Length");
              return hapiResp;
            }
            if (resp && resp.status >= 200 && resp.status < 300) {
              const chunks: Buffer[] = [];
              for await (const chunk of resp.data) {
                chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
              }
              resp.data = Buffer.concat(chunks).toString("utf-8");
              break;
            }
            if (resp?.data && typeof resp.data.destroy === "function") {
              resp.data.destroy();
            }
            if (resp && resp.status === 404 && attempt < 2) {
              console.warn(
                `[SmartProxy] 404 on attempt ${attempt + 1} for ${playlistUrl}, retrying in 500ms...`
              );
              await new Promise((r) => setTimeout(r, 500));
              continue;
            }
            if (resp && resp.status === 403 && attempt === 0) {
              console.warn(
                `[SmartProxy] 403 Forbidden for ${playlistUrl} with Referer=${referer || "none"}. Retrying with direct headers...`
              );
              resp = await httpClient.get<string>(playlistUrl, {
                responseType: "text",
                headers: { "User-Agent": "VLC/3.0.18" },
                timeout: 15000,
              });
              if (resp && resp.status >= 200 && resp.status < 300) {
                break;
              }
            }
          } catch (err: any) {
            lastErr = err;
            if (err?.response?.status === 403 && attempt === 0) {
              console.warn(
                `[SmartProxy] Upstream 403 on ${playlistUrl}. Retrying without referer...`
              );
              try {
                resp = await httpClient.get<string>(playlistUrl, {
                  responseType: "text",
                  headers: { "User-Agent": "VLC/3.0.18" },
                  timeout: 15000,
                });
                if (resp && resp.status >= 200 && resp.status < 300) {
                  break;
                }
              } catch (retryErr: any) {
                lastErr = retryErr;
              }
            }
            if (attempt < 2) {
              console.warn(
                `[SmartProxy] Attempt ${attempt + 1} failed (${err.message}), retrying in 500ms...`
              );
              await new Promise((r) => setTimeout(r, 500));
            }
          }
        }

        if (!resp || resp.status < 200 || resp.status >= 300) {
          const status = resp?.status || lastErr?.response?.status || 500;
          console.error(`[SmartProxy] Failed fetching ${playlistUrl}: status=${status}`, lastErr?.message || "");
          return h
            .response({ error: "Failed to fetch stream" })
            .code(status);
        }

        let body = resp.data || "";

        const finalUrl = resp.request?.res?.responseUrl || playlistUrl;

        if (!body.trim().startsWith("#EXTM3U")) {
          if (body.includes("#EXTINF") || body.includes("#EXT-X-STREAM-INF")) {
            // Missing opening tag, prepend #EXTM3U
            body = "#EXTM3U\n" + body;
          } else {
            console.warn(`[/proxy] Upstream response missing #EXTM3U header for ${playlistUrl}`);
            return h.response({ error: "Invalid playlist: missing #EXTM3U" }).code(502);
          }
        }

        const protocol = (request.headers["x-forwarded-proto"] as string) || request.server.info.protocol || "http";
        const host = (request.headers["x-forwarded-host"] as string) || request.headers["host"] || request.info.host;
        const origin = `${protocol}://${host}`;

        const urlRegex = /(URI="([^"]+)")|((^[^#\n\r].*)$)/gm;

        const rewritten = body.replace(
          urlRegex,
          (match: string, uriAttribute?: string, uriValue?: string, segmentUrl?: string) => {
            const urlToRewrite = uriValue || segmentUrl;
            if (!urlToRewrite) return match;

            const absolute = new URL(urlToRewrite, finalUrl).href;
            const b64url = Buffer.from(absolute).toString("base64");
            const b64ref = referer
              ? Buffer.from(referer).toString("base64")
              : undefined;

            let proxiedUrl: string;

            if (
              urlToRewrite.endsWith(".m3u8") ||
              urlToRewrite.includes(".m3u8?")
            ) {
              proxiedUrl =
                `${origin}/api/proxy?url=${b64url}` + (b64ref ? `&ref=${b64ref}` : "");
            } else {
              proxiedUrl = `${origin}${getProxiedUrl(absolute, referer)}`;
            }

            if (uriValue) {
              return `URI="${proxiedUrl}"`;
            } else {
              return proxiedUrl;
            }
          },
        );

        return h
          .response(rewritten)
          .type("application/x-mpegurl")
          .header("Content-Type", "application/x-mpegurl; charset=utf-8")
          .header("Access-Control-Allow-Origin", "*")
          .header("Access-Control-Allow-Headers", "*")
          .header("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate")
          .header("Pragma", "no-cache")
          .header("Expires", "0");
      } catch (err: any) {
        console.error("[/proxy] error:", err?.message || err);
        return h.response({ error: "Failed to proxy playlist" }).code(500);
      }
    },
  },
];
