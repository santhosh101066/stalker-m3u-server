import axios from "axios";
import { Op } from "sequelize";
import { CatalogItem } from "@/models/CatalogItem";
import { searchEngineService } from "@/services/SearchEngineService";
import { Genre } from "@/models/Genre";
import { SystemConfig } from "@/models/SystemConfig";
import { User } from "@/models/User";
import { UserProgress } from "@/models/UserProgress";
import { serverManager } from "@/serverManager";
import { catalogSyncService } from "@/services/CatalogSyncService";
import { logger } from "@/utils/logger";

const NVIDIA_API_URL = "https://integrate.api.nvidia.com/v1/chat/completions";
const DEFAULT_CHAT_MODEL = "nvidia/nemotron-3.5-lightning-30b-a3b";

const CAM_PATTERN =
  /\b(cam|hdcam|camrip|hd-ts|hdts|telesync|telecine|tsrip|screener|dvdscr|r5|workprint|pre-?dvd|line\s?audio)\b/i;

export interface CarouselSlideItem {
  id: string;
  title: string;
  description: string;
  imageUrl: string;
  mobileImageUrl?: string;
  tabletImageUrl?: string;
  actionType: "none" | "play" | "details";
  mediaType: "movie" | "series" | "tv";
  mediaId: string;
  order: number;
  badge?: string;
  progressPercent?: number;
  isAuto?: boolean;
  mediaItem?: Record<string, any>;
}

function resolvePosterUrl(uri?: string): string {
  if (!uri) return "";
  if (uri.startsWith("http://") || uri.startsWith("https://")) return uri;
  return `/api/images${uri.startsWith("/") ? "" : "/"}${uri}`;
}

function cleanTitleForSearch(title: string): string {
  return title
    .replace(/\([^)]*\)/g, " ")
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function decodeHtmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

async function fetchDuckDuckGoLiteSnippet(
  title: string,
  year?: string
): Promise<string | null> {
  try {
    const clean = cleanTitleForSearch(title);
    if (!clean) return null;
    const q = `${clean} ${year || ""} movie plot synopsis`.trim();
    const res = await axios.get("https://lite.duckduckgo.com/lite/", {
      params: { q },
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
        Accept: "text/html",
      },
      timeout: 5000,
    });

    const html = typeof res.data === "string" ? res.data : "";
    const snippetMatches = Array.from(
      html.matchAll(/class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/gi)
    );
    for (const m of snippetMatches) {
      const text = decodeHtmlEntities(m[1] || "");
      if (text.length >= 45 && !/wikipedia|imdb|rotten tomatoes/i.test(text.slice(0, 20))) {
        return text.slice(0, 220);
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function validateBackdropWithVision(
  imageUrl: string,
  title: string
): Promise<boolean> {
  const apiKey = process.env.NVIDIA_API_KEY;
  if (!apiKey) return true;
  try {
    const resp = await axios.post(
      NVIDIA_API_URL,
      {
        model: "meta/llama-3.2-11b-vision-instruct",
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: `Is this a clean, high-quality widescreen landscape movie/series scene or promotional banner for "${title}" (not blurry, not a portrait poster with giant cut-off text, no heavy watermarks)? Reply ONLY "YES" or "NO".`,
              },
              {
                type: "image_url",
                image_url: { url: imageUrl },
              },
            ],
          },
        ],
        temperature: 0.1,
        max_tokens: 8,
      },
      {
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        timeout: 8000,
      }
    );
    const ans = String(resp.data?.choices?.[0]?.message?.content || "").trim().toUpperCase();
    return ans.startsWith("YES");
  } catch {
    return true;
  }
}

const backdropMemoryCache = new Map<string, string>();

async function fetchWidescreenBackdrop(
  title: string,
  year?: string
): Promise<string | null> {
  const clean = cleanTitleForSearch(title);
  if (!clean) return null;
  const cacheKey = `${clean.toLowerCase()}:${year || ""}`;
  if (backdropMemoryCache.has(cacheKey)) {
    return backdropMemoryCache.get(cacheKey) || null;
  }

  try {
    const q = `${clean} ${year || ""} movie backdrop wallpaper 1920x1080`.trim();
    const headers = {
      "User-Agent":
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36",
    };

    const pageResp = await axios.get("https://duckduckgo.com/", {
      params: { q },
      headers,
      timeout: 5000,
    });
    const html = typeof pageResp.data === "string" ? pageResp.data : "";
    const vqdMatch = html.match(/vqd=["']([^"']+)["']/i) || html.match(/vqd=([0-9-]+)/i);
    if (vqdMatch?.[1]) {
      const imgResp = await axios.get("https://duckduckgo.com/i.js", {
        params: {
          l: "us-en",
          o: "json",
          q,
          vqd: vqdMatch[1],
          f: ",,,size:Large,layout:Wide",
          p: "1",
        },
        headers: {
          ...headers,
          Referer: "https://duckduckgo.com/",
        },
        timeout: 5000,
      });

      const results: any[] = Array.isArray(imgResp.data?.results)
        ? imgResp.data.results
        : [];
      const candidates: string[] = [];
      for (const r of results) {
        const w = Number(r?.width || 0);
        const h = Number(r?.height || 0);
        const url = String(r?.image || "");
        if (
          url.startsWith("https://") &&
          w >= 1200 &&
          h > 0 &&
          w / h >= 1.45 &&
          !/youtube|ytimg|tiktok|facebook|instagram/i.test(url)
        ) {
          candidates.push(url);
          if (candidates.length >= 3) break;
        }
      }

      for (const candidateUrl of candidates) {
        const valid = await validateBackdropWithVision(candidateUrl, clean);
        if (valid) {
          backdropMemoryCache.set(cacheKey, candidateUrl);
          return candidateUrl;
        }
      }
      if (candidates[0]) {
        backdropMemoryCache.set(cacheKey, candidates[0]);
        return candidates[0];
      }
    }
    return null;
  } catch {
    return null;
  }
}

class CarouselService {
  private isRefreshing = false;

  public async getAutoSlides(language?: string): Promise<CarouselSlideItem[]> {
    const langKey = String(language || "").trim().toLowerCase();
    if (langKey) {
      const langRec = await SystemConfig.findByPk(`carousel_auto_slides_${langKey}`);
      if (Array.isArray(langRec?.value) && langRec.value.length > 0) {
        return langRec.value;
      }
    }
    const rec = await SystemConfig.findByPk("carousel_auto_slides");
    return Array.isArray(rec?.value) ? rec.value : [];
  }

  public async getContinueWatchingSlides(
    userId: number,
    profileId: number
  ): Promise<CarouselSlideItem[]> {
    const fourteenDaysAgo = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    const rows = await UserProgress.findAll({
      where: {
        userId,
        profileId,
        completed: false,
        progress: { [Op.gt]: 30 },
        updatedAt: { [Op.gte]: fourteenDaysAgo },
      },
      order: [["updatedAt", "DESC"]],
      limit: 5,
    });

    const slides: CarouselSlideItem[] = [];
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const meta = (r.meta || {}) as Record<string, any>;
      const rawTitle = String(meta.title || meta.name || "").trim();
      const title = rawTitle
        .replace(/(?:\s*[-–—:]\s*(?:S\d+\s*)?(?:E|Ep|Episode)\s*\d+)+\s*$/i, "")
        .trim();
      if (!title || CAM_PATTERN.test(title)) continue;

      const poster = resolvePosterUrl(meta.screenshot_uri);
      if (!poster) continue;

      const isSeries =
        meta.is_series == 1 ||
        meta.is_series === true ||
        meta.type === "series" ||
        meta.is_episode == 1;
      const duration = Number(meta.duration || meta.runtime || 0);
      const position = Number(r.progress || 0);
      const progressPercent =
        duration > 0 ? Math.min(99, Math.max(1, Math.round((position / duration) * 100))) : undefined;

      const remainingMins =
        duration > position ? Math.max(1, Math.round((duration - position) / 60)) : null;

      const epLabel =
        meta.season_number && meta.episode_number
          ? `S${meta.season_number} E${meta.episode_number}`
          : meta.series_number
            ? `Episode ${meta.series_number}`
            : "";

      const descParts = [
        epLabel,
        remainingMins ? `${remainingMins}m remaining` : "Resume watching",
      ].filter(Boolean);

      const cleanCw = cleanTitleForSearch(title).toLowerCase();
      const cachedBackdrop =
        backdropMemoryCache.get(`${cleanCw}:${meta.year || ""}`) ||
        backdropMemoryCache.get(`${cleanCw}:`) ||
        "";

      if (!cachedBackdrop) {
        // Warm 16:9 backdrop in background for next carousel load
        fetchWidescreenBackdrop(title, meta.year ? String(meta.year) : undefined).catch(() => {});
      }

      slides.push({
        id: `cw-${r.mediaId}`,
        title,
        description: descParts.join(" · "),
        imageUrl: cachedBackdrop || poster,
        mobileImageUrl: poster,
        tabletImageUrl: cachedBackdrop || poster,
        actionType: "play",
        mediaType: isSeries ? "series" : "movie",
        mediaId: String(meta.series_id || meta.mediaId || r.mediaId),
        order: 0,
        badge: "Continue Watching",
        progressPercent,
        isAuto: true,
        mediaItem: {
          ...meta,
          id: String(meta.id || meta.itemId || meta.mediaId || r.mediaId),
          mediaId: String(meta.mediaId || r.mediaId),
          title,
          name: title,
          screenshot_uri: meta.screenshot_uri,
          is_series: isSeries ? 1 : 0,
          is_continue_watching: true,
          currentTime: position,
          duration,
          progressPercent,
        },
      });
      // Keep only the single latest Continue Watching item in the hero carousel
      break;
    }

    return slides;
  }

  public async getMergedCarouselForUser(userId?: number): Promise<CarouselSlideItem[]> {
    const profileId = await catalogSyncService.getActiveProfileId();
    const user = userId ? await User.findByPk(userId) : null;
    const preferredLanguage = String(user?.preferences?.preferredLanguage || "").trim();

    const [manualRec, autoSlides, cwSlides] = await Promise.all([
      SystemConfig.findByPk("carousel_slides"),
      this.getAutoSlides(preferredLanguage),
      userId ? this.getContinueWatchingSlides(userId, profileId) : Promise.resolve([]),
    ]);

    const manualSlides: CarouselSlideItem[] = Array.isArray(manualRec?.value)
      ? manualRec.value
      : [];

    const combined = [...cwSlides, ...manualSlides, ...autoSlides];
    const seen = new Set<string>();
    const deduped: CarouselSlideItem[] = [];

    for (const s of combined) {
      const key = s.mediaId ? `${s.mediaType || "movie"}:${s.mediaId}` : s.id || s.title;
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      deduped.push({ ...s, order: deduped.length });
    }

    return deduped;
  }

  public async refreshAutoSlides(force = false): Promise<CarouselSlideItem[]> {
    if (this.isRefreshing) {
      return this.getAutoSlides();
    }
    if (!force && (catalogSyncService.isSyncRunning() || !catalogSyncService.isUserIdle(20_000))) {
      return this.getAutoSlides();
    }

    this.isRefreshing = true;
    try {
      // Skip scheduled AI curation if no users have been active in the last 7 days (saves AI tokens)
      const sevenDaysAgoMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
      const allUsers = await User.findAll({ attributes: ["preferences", "updatedAt"] });
      const activeUsers = allUsers.filter((u) => {
        const lastActive = Number((u.preferences as any)?.lastActiveAt || 0);
        const updatedMs = u.updatedAt ? new Date(u.updatedAt).getTime() : 0;
        return Math.max(lastActive, updatedMs) >= sevenDaysAgoMs;
      });
      if (!force && allUsers.length > 0 && activeUsers.length === 0) {
        logger.info("[CarouselService] No users active in last 7 days — skipping AI carousel refresh to save tokens.");
        return this.getAutoSlides();
      }

      const profileId = await catalogSyncService.getActiveProfileId();
      const genres = await Genre.findAll({ where: { profileId } });

      // Identify priority categories: Web Series, Latest Movies, UHD/4K, and HD releases
      const PRIORITY_CAT_PATTERN =
        /\b(web\s*series|webseries|series|latest|new|4k|uhd|hdr|netflix|prime|hotstar|aha|sony|zee5|hd)\b/i;
      const rawGenreId = (id: string) => {
        const str = String(id || "");
        const idx = str.lastIndexOf("_");
        return idx >= 0 ? str.slice(idx + 1) : str;
      };
      const priorityGenres = genres.filter(
        (g) => g.type !== "channel" && PRIORITY_CAT_PATTERN.test(String(g.title || ""))
      );
      const priorityGenreIds = Array.from(
        new Set(priorityGenres.map((g) => rawGenreId(String(g.id))))
      );

      // If priority categories have few local items, pull page 1 from top 3 priority categories live
      if (priorityGenreIds.length > 0) {
        const localPriorityCount = await CatalogItem.count({
          where: { profileId, isAdult: false, categoryId: { [Op.in]: priorityGenreIds } },
        });
        if (localPriorityCount < 15) {
          const provider = serverManager.getProvider();
          for (const g of priorityGenres.slice(0, 3)) {
            const catId = rawGenreId(String(g.id));
            try {
              const isSer = g.type === "series";
              const res = isSer
                ? await provider.getSeries({ category: catId, page: 1, movieId: 0, seasonId: 0, episodeId: 0, search: "" })
                : await provider.getMovies({ category: catId, page: 1, movieId: 0, seasonId: 0, episodeId: 0, search: "" });
              const list: any[] = res?.js?.data || [];
              if (list.length > 0) {
                await catalogSyncService.upsertCatalogItems(
                  profileId,
                  isSer ? "series" : "movie",
                  list,
                  1,
                  list.length,
                  catId
                );
              }
            } catch {
              // Skip failing category
            }
          }
        }
      }

      let [priorityRows, recentRows] = await Promise.all([
        priorityGenreIds.length > 0
          ? CatalogItem.findAll({
              where: {
                profileId,
                isAdult: false,
                categoryId: { [Op.in]: priorityGenreIds },
              },
              order: [["addedOrder", "DESC"]],
              limit: 80,
            })
          : Promise.resolve([]),
        CatalogItem.findAll({
          where: {
            profileId,
            isAdult: false,
          },
          order: [["addedOrder", "DESC"]],
          limit: 80,
        }),
      ]);

      if (priorityRows.length === 0 && priorityGenreIds.length > 0) {
        priorityRows = (await searchEngineService.findCatalogRowsLike({
          profileId,
          categoryIds: priorityGenreIds,
          allowAdult: false,
          limit: 80,
        })) as any[];
      }
      if (recentRows.length === 0) {
        recentRows = (await searchEngineService.findCatalogRowsLike({
          profileId,
          allowAdult: false,
          limit: 80,
        })) as any[];
      }

      const rowMap = new Map<string, CatalogItem>();
      for (const r of [...priorityRows, ...recentRows]) {
        rowMap.set(`${r.mediaType}:${r.externalId}`, r);
      }
      const rows = Array.from(rowMap.values());

      const genreMap = new Map<string, string>();
      for (const g of genres) {
        if (g.type === "channel") continue;
        const title = String(g.title || "");
        const rawId = rawGenreId(String(g.id));
        genreMap.set(`${g.type}:${rawId}`, title);
        if (!genreMap.has(rawId)) genreMap.set(rawId, title);
        genreMap.set(String(g.id), title);
      }

      // Filter out CAM/low-quality prints and items without posters
      const toCleanCandidate = (r: CatalogItem) => {
        const d = (r.data && typeof r.data === "object" ? r.data : {}) as Record<string, any>;
        const title = String(d.title || d.name || r.title || "").trim();
        const poster = resolvePosterUrl(d.screenshot_uri);
        const rating = Number(d.rating_imdb || 0);
        const year = String(d.year || "");
        const isSeries =
          r.mediaType === "series" ||
          d.is_series == 1 ||
          d.is_series === "1" ||
          d.is_series === true;
        const mediaKey = isSeries ? "series" : "movie";
        const catName =
          genreMap.get(`${mediaKey}:${String(r.categoryId)}`) ||
          genreMap.get(String(r.categoryId)) ||
          String(d.category_name || "");
        const isPriorityCat = PRIORITY_CAT_PATTERN.test(catName);
        const isLatestOrWebSeries =
          isSeries || /\b(latest|new|web\s*series|webseries)\b/i.test(catName);
        return {
          externalId: String(d.id || r.externalId),
          mediaType: mediaKey as "movie" | "series",
          title,
          poster,
          rating: Number.isNaN(rating) ? 0 : rating,
          year,
          addedOrder: Number(r.addedOrder || 0),
          categoryName: catName,
          isPriorityCat,
          isLatestOrWebSeries,
          genres: String(d.genres_str || catName || ""),
          description: String(d.description || "").trim(),
          rawData: {
            ...d,
            id: String(d.id || r.externalId),
            title,
            name: d.name || title,
            is_series: isSeries ? 1 : 0,
            category_id: d.category_id ?? r.categoryId,
            category_name: catName || d.category_name || "",
          },
        };
      };

      const cleanCandidates = rows
        .map(toCleanCandidate)
        .filter(
          (c) =>
            c.title &&
            c.poster &&
            !CAM_PATTERN.test(c.title) &&
            !CAM_PATTERN.test(c.description) &&
            !/^TV-CATCHUP\b/i.test(c.title) &&
            !/\bTV SERIES\b/i.test(c.categoryName)
        );

      if (cleanCandidates.length === 0) {
        return [];
      }

      // Deduplicate by normalized base title
      const uniqueMap = new Map<string, typeof cleanCandidates[number]>();
      for (const c of cleanCandidates) {
        const key = cleanTitleForSearch(c.title).toLowerCase();
        if (!uniqueMap.has(key)) {
          uniqueMap.set(key, c);
        }
      }

      const currentYear = new Date().getFullYear();
      const allCandidates = Array.from(uniqueMap.values()).sort((a, b) => {
        const score = (c: typeof a) => {
          const y = parseInt(String(c.year || "").slice(0, 4), 10) || 0;
          let s = c.rating * 0.5;
          if (y >= currentYear) s += 14;
          else if (y === currentYear - 1) s += 10;
          else if (y > 0 && y < currentYear - 2) s -= 6;
          if (c.isLatestOrWebSeries) s += 6;
          if (c.isPriorityCat) s += 3;
          return s;
        };
        const diff = score(b) - score(a);
        return diff !== 0 ? diff : b.addedOrder - a.addedOrder;
      });

      const curatePool = async (
        pool: typeof allCandidates,
        badgeLabel: string
      ): Promise<CarouselSlideItem[]> => {
        const latestMovies = pool.filter((c) => c.mediaType === "movie").slice(0, 15);
        const latestSeries = pool.filter((c) => c.mediaType === "series").slice(0, 15);
        const slicedPool = [...latestMovies, ...latestSeries].slice(0, 30);
        let chosenIds: string[] = [];
        let aiTaglines: Record<string, string> = {};
        const snippetCache = new Map<string, string>();
        const backdropCache = new Map<string, string>();

        const apiKey = process.env.NVIDIA_API_KEY;
        if (apiKey && slicedPool.length > 0) {
          try {
            const compactList = slicedPool.map((c) => ({
              id: c.externalId,
              title: c.title,
              type: c.mediaType,
              year: c.year,
              rating: c.rating,
              genres: c.genres,
            }));

            const carouselTools = [
              {
                type: "function",
                function: {
                  name: "search_web_info",
                  description:
                    "Fetch a short web synopsis/reception snippet via DuckDuckGo Lite for a candidate title to craft a better banner hook.",
                  parameters: {
                    type: "object",
                    properties: {
                      title: { type: "string" },
                      year: { type: "string" },
                    },
                    required: ["title"],
                  },
                },
              },
              {
                type: "function",
                function: {
                  name: "find_widescreen_backdrop",
                  description:
                    "Search and vision-validate a 16:9 widescreen backdrop image URL for a candidate title.",
                  parameters: {
                    type: "object",
                    properties: {
                      title: { type: "string" },
                      year: { type: "string" },
                    },
                    required: ["title"],
                  },
                },
              },
            ];

            const messages: any[] = [
              {
                role: "system",
                content:
                  `You curate 10 hero banner picks for an IPTV home carousel, focusing strictly on the LATEST movies (${currentYear - 1}-${currentYear}) and new/trending web series (include a balanced mix of both movies and series). Avoid old catalog titles and CAM rips. You may call \`search_web_info\` or \`find_widescreen_backdrop\` to verify top candidates before finalizing. Return ONLY raw JSON at the end: {"picks":[{"id":"...","tagline":"short 1-sentence hook"}]}.`,
              },
              {
                role: "user",
                content: JSON.stringify(compactList),
              },
            ];

            for (let round = 0; round < 4; round++) {
              const aiResp = await axios.post(
                NVIDIA_API_URL,
                {
                  model: process.env.NVIDIA_CHAT_MODEL || DEFAULT_CHAT_MODEL,
                  messages,
                  tools: carouselTools,
                  tool_choice: "auto",
                  temperature: 0.4,
                  max_tokens: 2048,
                },
                {
                  headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${apiKey}`,
                  },
                  timeout: 25000,
                }
              );

              const msg = aiResp.data?.choices?.[0]?.message;
              if (!msg) break;
              const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

              if (toolCalls.length === 0) {
                let raw = String(msg.content || "")
                  .replace(/<think>[\s\S]*?<\/think>/gi, "")
                  .trim();
                raw = raw
                  .replace(/^```json\s*/i, "")
                  .replace(/^```\s*/i, "")
                  .replace(/```\s*$/i, "")
                  .trim();
                const jsonMatch = raw.match(/\{[\s\S]*\}/);
                if (!jsonMatch) {
                  throw new Error("No JSON object in AI response");
                }
                const parsed = JSON.parse(jsonMatch[0]);
                if (Array.isArray(parsed?.picks)) {
                  for (const p of parsed.picks) {
                    if (p?.id) {
                      chosenIds.push(String(p.id));
                      if (p.tagline) aiTaglines[String(p.id)] = String(p.tagline);
                    }
                  }
                }
                break;
              }

              messages.push({
                role: "assistant",
                content: msg.content ?? null,
                tool_calls: toolCalls,
              });

              for (const tc of toolCalls) {
                const fnName = tc.function?.name;
                let args: any = {};
                try {
                  args = tc.function?.arguments ? JSON.parse(tc.function.arguments) : {};
                } catch {
                  args = {};
                }
                const tTitle = String(args.title || "").trim();
                const tYear = String(args.year || "").trim();
                const cacheKey = `${tTitle.toLowerCase()}:${tYear}`;
                let toolResult: any = {};

                if (fnName === "search_web_info") {
                  const snippet =
                    snippetCache.get(cacheKey) ??
                    (await fetchDuckDuckGoLiteSnippet(tTitle, tYear));
                  if (snippet) snippetCache.set(cacheKey, snippet);
                  toolResult = { snippet: snippet || "No snippet found" };
                } else if (fnName === "find_widescreen_backdrop") {
                  const backdrop =
                    backdropCache.get(cacheKey) ??
                    (await fetchWidescreenBackdrop(tTitle, tYear));
                  if (backdrop) backdropCache.set(cacheKey, backdrop);
                  toolResult = { found: Boolean(backdrop), backdropUrl: backdrop || null };
                } else {
                  toolResult = { error: `Unknown tool ${fnName}` };
                }

                messages.push({
                  role: "tool",
                  tool_call_id: tc.id,
                  content: JSON.stringify(toolResult),
                });
              }
            }
          } catch (err: any) {
            logger.warn(
              `[CarouselService] AI curation fallback to deterministic picks: ${err?.message || err}`
            );
          }
        }

        const selected =
          chosenIds.length > 0
            ? chosenIds
                .map((id) => slicedPool.find((c) => c.externalId === id))
                .filter((c): c is NonNullable<typeof c> => Boolean(c))
            : slicedPool.slice(0, 10);

        const finalSelected = (selected.length > 0 ? selected : slicedPool).slice(0, 10);

        const slides: CarouselSlideItem[] = [];
        for (let i = 0; i < finalSelected.length; i++) {
          const item = finalSelected[i];
          const cacheKey = `${item.title.toLowerCase()}:${item.year}`;
          let desc = aiTaglines[item.externalId] || item.description;

          if (!desc || desc.length < 40) {
            const ddg =
              snippetCache.get(cacheKey) ??
              (await fetchDuckDuckGoLiteSnippet(item.title, item.year));
            if (ddg) desc = ddg;
            await new Promise((r) => setTimeout(r, 350));
          }

          if (!desc) {
            desc = [item.year, item.genres, item.rating > 0 ? `IMDb ${item.rating}` : ""]
              .filter(Boolean)
              .join(" · ");
          }

          // Reuse tool-fetched 16:9 backdrop or scrape one now
          const backdrop =
            backdropCache.get(cacheKey) ??
            (await fetchWidescreenBackdrop(item.title, item.year));
          if (!backdropCache.has(cacheKey)) {
            await new Promise((r) => setTimeout(r, 300));
          }

          slides.push({
            id: `ai-${item.mediaType}-${item.externalId}`,
            title: item.title,
            description: desc.slice(0, 220),
            imageUrl: backdrop || item.poster,
            mobileImageUrl: item.poster,
            tabletImageUrl: backdrop || item.poster,
            actionType: "details",
            mediaType: item.mediaType,
            mediaId: item.externalId,
            order: i,
            badge: badgeLabel,
            isAuto: true,
            mediaItem: item.rawData,
          });
        }
        return slides;
      };

      const autoSlides = await curatePool(allCandidates, "AI Spotlight");
      await SystemConfig.upsert({
        key: "carousel_auto_slides",
        value: autoSlides,
      });

      // Also build language-specific spotlights only for languages with active users in the last 7 days
      const usersForLangs = force ? allUsers : activeUsers;
      const langs = Array.from(
        new Set(
          usersForLangs
            .map((u) => String(u.preferences?.preferredLanguage || "").trim())
            .filter(Boolean)
        )
      );

      for (const lang of langs) {
        const langLower = lang.toLowerCase();
        let langPool = allCandidates.filter((c) =>
          `${c.title} ${c.categoryName} ${c.genres}`.toLowerCase().includes(langLower)
        );
        if (langPool.length < 5) {
          const langGenreIds = Array.from(
            new Set(
              genres
                .filter((g) => g.type !== "channel" && String(g.title || "").toLowerCase().includes(langLower))
                .map((g) => rawGenreId(String(g.id)))
            )
          );
          if (langGenreIds.length > 0) {
            let extraRows: any[] = await CatalogItem.findAll({
              where: { profileId, isAdult: false, categoryId: { [Op.in]: langGenreIds } },
              order: [["addedOrder", "DESC"]],
              limit: 60,
            });
            if (extraRows.length === 0) {
              extraRows = await searchEngineService.findCatalogRowsLike({
                profileId,
                categoryIds: langGenreIds,
                allowAdult: false,
                limit: 60,
              });
            }
            const extraClean = extraRows
              .map(toCleanCandidate)
              .filter(
                (c) =>
                  c.title &&
                  c.poster &&
                  !CAM_PATTERN.test(c.title) &&
                  !CAM_PATTERN.test(c.description) &&
                  !/^TV-CATCHUP\b/i.test(c.title) &&
                  !/\bTV SERIES\b/i.test(c.categoryName)
              );
            const seenLang = new Set(langPool.map((c) => `${c.mediaType}:${c.externalId}`));
            for (const c of extraClean) {
              const key = `${c.mediaType}:${c.externalId}`;
              if (!seenLang.has(key)) {
                seenLang.add(key);
                langPool.push(c);
              }
            }
          }
        }
        if (langPool.length === 0) {
          continue;
        }
        const langSlides = await curatePool(langPool, `${lang} Spotlight`);
        await SystemConfig.upsert({
          key: `carousel_auto_slides_${langLower}`,
          value: langSlides,
        });
      }

      logger.info(
        `[CarouselService] Updated automated AI carousel (${autoSlides.length} global + ${langs.length} language pools)`
      );
      return autoSlides;
    } finally {
      this.isRefreshing = false;
    }
  }
}
export const carouselService = new CarouselService();
