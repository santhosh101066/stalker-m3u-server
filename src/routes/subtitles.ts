import { ServerRoute } from "@hapi/hapi";
import axios from "axios";
import NodeCache from "node-cache";
import zlib from "zlib";
import { logger } from "../utils/logger";

const searchCache = new NodeCache({ stdTTL: 600, checkperiod: 120 });
const vttCache = new NodeCache({ stdTTL: 3600, checkperiod: 300 });

const ALLOWED_SUBTITLE_HOSTS = new Set([
  "dl.subdl.com",
  "subdl.com",
  "www.subdl.com",
]);

function assertAllowedSubdlUrl(rawUrl: string): URL {
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Unsupported subtitle URL protocol");
  }
  if (!ALLOWED_SUBTITLE_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error("Subtitle URL host is not allowed");
  }
  return parsed;
}

/**
 * Minimal ZIP extractor using Node's built-in zlib (no external deps).
 * Extracts the first .srt or .vtt file found in the archive.
 */
function extractSubtitleFromZip(buf: Buffer): { name: string; text: string } | null {
  let offset = 0;
  let fallback: { name: string; text: string } | null = null;

  while (offset + 30 <= buf.length) {
    const sig = buf.readUInt32LE(offset);
    if (sig !== 0x04034b50) break; // Local file header signature

    const flags = buf.readUInt16LE(offset + 6);
    const method = buf.readUInt16LE(offset + 8);
    let compressedSize = buf.readUInt32LE(offset + 18);
    const nameLen = buf.readUInt16LE(offset + 26);
    const extraLen = buf.readUInt16LE(offset + 28);

    const nameStart = offset + 30;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > buf.length) break;

    const fileName = buf.subarray(nameStart, nameEnd).toString("utf-8");
    const dataStart = nameEnd + extraLen;

    // Handle data descriptor (bit 3) by finding next local/central header if size is 0
    if ((flags & 0x0008) !== 0 && compressedSize === 0) {
      let scan = dataStart;
      while (scan + 4 <= buf.length) {
        const nextSig = buf.readUInt32LE(scan);
        if (nextSig === 0x08074b50 || nextSig === 0x04034b50 || nextSig === 0x02014b50) {
          compressedSize = scan - dataStart;
          break;
        }
        scan++;
      }
    }

    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) break;

    const lower = fileName.toLowerCase();
    if ((lower.endsWith(".srt") || lower.endsWith(".vtt")) && !lower.includes("__macosx")) {
      const compData = buf.subarray(dataStart, dataEnd);
      try {
        let raw: Buffer | null = null;
        if (method === 0) {
          raw = compData;
        } else if (method === 8) {
          raw = zlib.inflateRawSync(compData);
        }
        if (raw) {
          const text = raw.toString("utf-8");
          const entry = { name: fileName, text };
          if (lower.endsWith(".vtt")) return entry;
          if (!fallback) fallback = entry;
        }
      } catch {
        /* try next entry */
      }
    }

    offset = dataEnd;
    if ((flags & 0x0008) !== 0 && offset + 16 <= buf.length && buf.readUInt32LE(offset) === 0x08074b50) {
      offset += 16;
    }
  }

  return fallback;
}

function srtToWebVtt(raw: string): string {
  const cleaned = raw
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .trim();

  if (cleaned.startsWith("WEBVTT")) {
    return `${cleaned}\n`;
  }

  // Convert SRT cue timestamps (00:01:02,345 --> 00:01:05,678) to WebVTT (dot separator)
  const converted = cleaned.replace(
    /(\d{2}:\d{2}:\d{2}),(\d{3})(\s*-->\s*)(\d{2}:\d{2}:\d{2}),(\d{3})/g,
    "$1.$2$3$4.$5"
  );

  return `WEBVTT\n\n${converted}\n`;
}

function parseVttTime(ts: string): number {
  const m = ts.trim().match(/^(?:(\d+):)?(\d{2}):(\d{2})\.(\d{3})$/);
  if (!m) return NaN;
  const hrs = m[1] ? Number(m[1]) : 0;
  const mins = Number(m[2]);
  const secs = Number(m[3]);
  const ms = Number(m[4]);
  return hrs * 3600 + mins * 60 + secs + ms / 1000;
}

function formatVttTime(totalSec: number): string {
  const clamped = Math.max(0, totalSec);
  const totalMs = Math.round(clamped * 1000);
  const hrs = Math.floor(totalMs / 3600000);
  const mins = Math.floor((totalMs % 3600000) / 60000);
  const secs = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

export function applyWebVttOffset(vttText: string, offsetSeconds: number): string {
  if (!offsetSeconds || !Number.isFinite(offsetSeconds)) return vttText;

  const lines = vttText.split("\n");
  const out: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = line.match(
      /^((?:\d+:)?\d{2}:\d{2}\.\d{3})(\s*-->\s*)((?:\d+:)?\d{2}:\d{2}\.\d{3})(.*)$/
    );
    if (!match) {
      out.push(line);
      continue;
    }

    const start = parseVttTime(match[1]);
    const end = parseVttTime(match[3]);
    if (Number.isNaN(start) || Number.isNaN(end)) {
      out.push(line);
      continue;
    }

    const shiftedEnd = end + offsetSeconds;
    const shiftedStart = start + offsetSeconds;
    if (shiftedEnd <= 0) {
      out.push(
        `00:00:00.000${match[2]}00:00:00.001${match[4]}`
      );
      continue;
    }

    out.push(
      `${formatVttTime(shiftedStart)}${match[2]}${formatVttTime(shiftedEnd)}${match[4]}`
    );
  }

  return out.join("\n");
}

function cleanSearchTitle(raw: string): string {
  return String(raw || "")
    .replace(/\(\d{4}\)/g, "")
    .replace(/(?:\s*[-–—:]\s*(?:S\d+\s*)?(?:E|Ep|Episode)\s*\d+)+\s*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

export const subtitleRoutes: ServerRoute[] = [
  {
    method: "GET",
    path: "/api/v2/subtitles/search",
    handler: async (request, h) => {
      const apiKey = (process.env.SUBDL_API_KEY || "").trim();
      if (!apiKey) {
        return h
          .response({ error: "SUBDL_API_KEY is not configured on the server." })
          .code(503);
      }

      const query = request.query as {
        title?: string;
        type?: string;
        season?: string;
        episode?: string;
        year?: string;
        language?: string;
      };

      const filmName = cleanSearchTitle(query.title || "");
      if (!filmName) {
        return h.response({ error: "Missing title parameter." }).code(400);
      }

      const normalizedType =
        query.type === "series" || query.type === "tv" ? "tv" : query.type === "movie" ? "movie" : undefined;
      const lang = (query.language || "EN").trim().toUpperCase();
      const season = query.season ? parseInt(query.season, 10) : undefined;
      const episode = query.episode ? parseInt(query.episode, 10) : undefined;
      const year = query.year ? parseInt(query.year, 10) : undefined;

      const cacheKey = JSON.stringify({ filmName, normalizedType, lang, season, episode, year });
      const cached = searchCache.get(cacheKey);
      if (cached) {
        return h.response(cached).code(200);
      }

      try {
        const params: Record<string, string | number> = {
          api_key: apiKey,
          film_name: filmName,
          subs_per_page: 20,
        };
        if (normalizedType) params.type = normalizedType;
        if (lang && lang !== "ALL") params.languages = lang;
        if (season && Number.isFinite(season) && season > 0) params.season_number = season;
        if (episode && Number.isFinite(episode) && episode > 0) params.episode_number = episode;
        if (year && Number.isFinite(year) && year > 1900) params.year = year;

        const resp = await axios.get("https://api.subdl.com/api/v1/subtitles", {
          params,
          timeout: 12000,
        });

        const data = resp.data || {};
        const rawSubs: any[] = Array.isArray(data.subtitles) ? data.subtitles : [];
        const results = rawSubs.slice(0, 25).map((sub: any, idx: number) => {
          const rawUrl = String(sub.url || "");
          const fullUrl = rawUrl.startsWith("http")
            ? rawUrl
            : `https://dl.subdl.com${rawUrl.startsWith("/") ? "" : "/"}${rawUrl}`;
          const encoded = Buffer.from(fullUrl, "utf-8").toString("base64url");
          return {
            id: `subdl-${idx}-${sub.sd_id || sub.n_id || idx}`,
            name: String(sub.release_name || sub.name || filmName),
            releaseName: String(sub.release_name || sub.name || ""),
            language: String(sub.lang || lang || "EN"),
            author: sub.author ? String(sub.author) : undefined,
            comment: sub.comment ? String(sub.comment) : undefined,
            hearingImpaired: Boolean(sub.hi),
            season: sub.season ?? undefined,
            episode: sub.episode ?? undefined,
            vttUrl: `/api/v2/subtitles/vtt?url=${encodeURIComponent(encoded)}`,
          };
        });

        const payload = {
          query: filmName,
          results,
          total: results.length,
        };
        searchCache.set(cacheKey, payload);
        return h.response(payload).code(200);
      } catch (err: any) {
        logger.error(`[SubDL] search error for "${filmName}": ${err?.message || err}`);
        return h
          .response({
            error: "Failed to search SubDL subtitles.",
            detail: err?.response?.data?.error || err?.message || "Unknown error",
          })
          .code(502);
      }
    },
  },
  {
    method: "GET",
    path: "/api/v2/subtitles/vtt",
    handler: async (request, h) => {
      const { url, offset } = request.query as { url?: string; offset?: string };
      if (!url) {
        return h.response("Missing url parameter").code(400);
      }

      const parsedOffset = offset !== undefined ? Number(offset) : 0;
      const safeOffset = Number.isFinite(parsedOffset)
        ? Math.max(-600, Math.min(600, parsedOffset))
        : 0;

      let targetUrl: string;
      try {
        targetUrl = Buffer.from(url, "base64url").toString("utf-8");
        assertAllowedSubdlUrl(targetUrl);
      } catch (err: any) {
        return h.response(err?.message || "Invalid subtitle URL").code(400);
      }

      try {
        let baseVtt = vttCache.get<string>(targetUrl);
        if (!baseVtt) {
          const resp = await axios.get<ArrayBuffer>(targetUrl, {
            responseType: "arraybuffer",
            timeout: 15000,
            maxContentLength: 5 * 1024 * 1024,
          });
          const buf = Buffer.from(resp.data);

          let rawText: string;
          if (buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50) {
            const extracted = extractSubtitleFromZip(buf);
            if (!extracted) {
              return h.response("No .srt or .vtt file found in subtitle archive").code(404);
            }
            rawText = extracted.text;
          } else {
            rawText = buf.toString("utf-8");
          }

          baseVtt = srtToWebVtt(rawText);
          vttCache.set(targetUrl, baseVtt);
        }

        const outputVtt = safeOffset !== 0 ? applyWebVttOffset(baseVtt, safeOffset) : baseVtt;
        return h
          .response(outputVtt)
          .type("text/vtt; charset=utf-8")
          .header("Access-Control-Allow-Origin", "*")
          .header("Cache-Control", "public, max-age=3600");
      } catch (err: any) {
        logger.error(`[SubDL] vtt fetch error: ${err?.message || err}`);
        return h.response("Failed to load subtitle file").code(502);
      }
    },
  },
];
