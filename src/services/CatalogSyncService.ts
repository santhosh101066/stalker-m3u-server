import { Op } from "sequelize";
import { CatalogItem } from "@/models/CatalogItem";
import { CatalogEpisode } from "@/models/CatalogEpisode";
import { ConfigProfile } from "@/models/ConfigProfile";
import { Genre } from "@/models/Genre";
import { SystemConfig } from "@/models/SystemConfig";
import { User } from "@/models/User";
import { UserProgress } from "@/models/UserProgress";
import { serverManager } from "@/serverManager";
import { notificationService } from "@/services/NotificationService";
import { searchEngineService } from "@/services/SearchEngineService";
import { logger } from "@/utils/logger";

const PAGE_DELAY_MS = 200;
const MIN_BACKFILL_DELAY_MS = 140;
const MAX_BACKFILL_DELAY_MS = 2000;
const MAX_BACKFILL_CONCURRENCY = 3;
const MAX_INCREMENTAL_PAGES = 10;
const BACKFILL_PAGES_PER_RUN = 45;
const MAX_FULL_PAGES_PER_TYPE = 100_000;

export interface CatalogBackfillState {
  moviePage: number;
  seriesPage: number;
  movieDone: boolean;
  seriesDone: boolean;
  failedMoviePages?: number[];
  failedSeriesPages?: number[];
}

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function jitteredDelay(baseMs: number): number {
  const spread = baseMs * 0.25;
  return Math.max(40, Math.round(baseMs - spread + Math.random() * spread * 2));
}

function parseAddedOrder(item: any, page: number, idx: number): number {
  const tieBreaker = Math.max(0, 99 - Math.min(idx, 99));
  if (item.added) {
    const num = Number(item.added);
    if (!Number.isNaN(num) && num > 1_000_000_000) {
      return Math.floor(num) * 100 + tieBreaker;
    }
    const ts = Date.parse(item.added);
    if (!Number.isNaN(ts) && ts > 0) {
      return Math.floor(ts / 1000) * 100 + tieBreaker;
    }
  }
  // Keep fallback on the same epoch scale so items without `added` preserve portal (page, idx) order
  const nowSec = Math.floor(Date.now() / 1000);
  return (nowSec - ((page - 1) * 20 + idx)) * 100 + tieBreaker;
}

class CatalogSyncService {
  private isSyncing = false;
  private lastSyncedAtByProfile = new Map<number, Date>();
  private lastError: string | null = null;
  private lastUserTrafficMs = 0;
  private progress = {
    phase: null as "movie" | "series" | "episodes" | null,
    mode: null as "incremental" | "full" | null,
    currentPage: 0,
    totalPages: 0,
    pagesSyncedThisRun: 0,
    newItemsThisRun: 0,
    percent: 0,
  };

  public markUserTraffic() {
    this.lastUserTrafficMs = Date.now();
  }

  public isSyncRunning(): boolean {
    return this.isSyncing;
  }

  public isUserIdle(thresholdMs = 20_000): boolean {
    return Date.now() - this.lastUserTrafficMs > thresholdMs;
  }

  public async getActiveProfileId(): Promise<number> {
    const active = await ConfigProfile.findOne({ where: { isActive: true } });
    return active?.id ?? 0;
  }

  public async getBackfillState(profileId: number): Promise<CatalogBackfillState> {
    const key = `catalog_backfill_${profileId}`;
    const row = await SystemConfig.findByPk(key);
    const val = row?.value && typeof row.value === "object" ? row.value : {};
    return {
      moviePage: Math.max(1, Number(val.moviePage) || 1),
      seriesPage: Math.max(1, Number(val.seriesPage) || 1),
      movieDone: Boolean(val.movieDone),
      seriesDone: Boolean(val.seriesDone),
      failedMoviePages: Array.isArray(val.failedMoviePages)
        ? val.failedMoviePages.map(Number).filter((n: number) => Number.isFinite(n) && n >= 1)
        : [],
      failedSeriesPages: Array.isArray(val.failedSeriesPages)
        ? val.failedSeriesPages.map(Number).filter((n: number) => Number.isFinite(n) && n >= 1)
        : [],
    };
  }

  private async saveBackfillState(
    profileId: number,
    state: CatalogBackfillState
  ): Promise<void> {
    const key = `catalog_backfill_${profileId}`;
    await SystemConfig.upsert({ key, value: state });
  }

  public async getStatus(profileId?: number) {
    const pid = profileId ?? (await this.getActiveProfileId());
    const cachedSync = this.lastSyncedAtByProfile.get(pid) ?? null;
    const [movies, series, episodes, backfill, lastSyncRow] = await Promise.all([
      searchEngineService.getCatalogCount(pid, "movie"),
      searchEngineService.getCatalogCount(pid, "series"),
      CatalogEpisode.count({ where: { profileId: pid } }),
      this.getBackfillState(pid),
      cachedSync ? Promise.resolve(null) : SystemConfig.findByPk(`catalog_last_sync_${pid}`),
    ]);
    let lastSyncedAt = cachedSync;
    if (!lastSyncedAt && lastSyncRow?.value) {
      const parsed = new Date(String(lastSyncRow.value));
      if (!Number.isNaN(parsed.getTime())) {
        lastSyncedAt = parsed;
        this.lastSyncedAtByProfile.set(pid, parsed);
      }
    }
    return {
      isSyncing: this.isSyncing,
      lastSyncedAt,
      lastError: this.lastError,
      counts: { movies, series, episodes },
      backfill,
      progress: this.progress,
    };
  }

  public async upsertCatalogItemsDetailed(
    profileId: number,
    mediaType: "movie" | "series",
    items: any[],
    page = 1,
    _totalItems = 0,
    fallbackCategoryId?: string
  ): Promise<{
    newMovies: number;
    newSeries: number;
    totalNew: number;
    newSamples: Array<{
      externalId: string;
      mediaType: "movie" | "series";
      title: string;
      categoryId: string;
      data: any;
    }>;
  }> {
    if (!items || items.length === 0) {
      return { newMovies: 0, newSeries: 0, totalNew: 0, newSamples: [] };
    }

    const useMeili = await searchEngineService.isAvailable();
    const externalIds = items.map((i) => String(i.id)).filter(Boolean);
    let existingSet: Set<string>;
    if (useMeili) {
      existingSet = await searchEngineService.getExistingCatalogKeys(profileId, externalIds);
    } else {
      const existing = await CatalogItem.findAll({
        where: {
          profileId,
          externalId: { [Op.in]: externalIds },
        },
        attributes: ["externalId", "mediaType"],
      });
      existingSet = new Set(existing.map((e) => `${e.mediaType}:${e.externalId}`));
    }

    let newMovies = 0;
    let newSeries = 0;
    const newSamples: Array<{
      externalId: string;
      mediaType: "movie" | "series";
      title: string;
      categoryId: string;
      data: any;
    }> = [];

    const rowsToUpsertMap = new Map<string, any>();

    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      if (!item?.id) continue;
      const extId = String(item.id);
      const hasExplicitSeriesFlag =
        item.is_series !== undefined && item.is_series !== null;
      const isSeriesItem = hasExplicitSeriesFlag
        ? item.is_series == 1 ||
          item.is_series === "1" ||
          item.is_series === true ||
          (Array.isArray(item.series) && item.series.length > 0)
        : mediaType === "series" ||
          (Array.isArray(item.series) && item.series.length > 0);
      const resolvedMediaType: "movie" | "series" = isSeriesItem ? "series" : "movie";
      const key = `${resolvedMediaType}:${extId}`;
      const isNew = !existingSet.has(key) && !rowsToUpsertMap.has(key);
      if (isNew) {
        if (isSeriesItem) newSeries++;
        else newMovies++;
      }

      const categoryId = String(
        item.category_id ?? item.cat_id ?? fallbackCategoryId ?? "*"
      );
      const title = String(item.name || item.title || "").trim();
      const addedOrder = parseAddedOrder(item, page, idx);
      const isAdult = item.censored == 1 || String(item.censored) === "1";

      if (isNew && !isAdult && title && newSamples.length < 15) {
        newSamples.push({
          externalId: extId,
          mediaType: resolvedMediaType,
          title,
          categoryId,
          data: {
            ...item,
            id: extId,
            title,
            name: item.name || title,
            is_series: isSeriesItem ? 1 : 0,
            category_id: categoryId,
          },
        });
      }

      rowsToUpsertMap.set(key, {
        profileId,
        mediaType: resolvedMediaType,
        externalId: extId,
        categoryId,
        title,
        addedOrder,
        isAdult,
        data: item,
      });
    }

    const rowsToUpsert = Array.from(rowsToUpsertMap.values());
    if (rowsToUpsert.length > 0) {
      searchEngineService.invalidateCaches(profileId);
      if (useMeili) {
        await searchEngineService.upsertItems(rowsToUpsert);
      } else {
        await CatalogItem.bulkCreate(rowsToUpsert, {
          updateOnDuplicate: ["categoryId", "title", "addedOrder", "isAdult", "data"],
        });
      }
    }

    return { newMovies, newSeries, totalNew: newMovies + newSeries, newSamples };
  }

  public async upsertCatalogItems(
    profileId: number,
    mediaType: "movie" | "series",
    items: any[],
    page = 1,
    totalItems = 0,
    fallbackCategoryId?: string
  ): Promise<number> {
    const res = await this.upsertCatalogItemsDetailed(
      profileId,
      mediaType,
      items,
      page,
      totalItems,
      fallbackCategoryId
    );
    return res.totalNew;
  }

  public async upsertEpisodes(
    profileId: number,
    seriesId: string,
    seasonId: string,
    episodes: any[]
  ): Promise<void> {
    if (!episodes || episodes.length === 0) return;

    for (let idx = 0; idx < episodes.length; idx++) {
      const ep = episodes[idx];
      if (!ep?.id) continue;
      const episodeId = String(ep.id);
      const seriesNumber = Number(ep.series_number ?? idx + 1) || idx + 1;
      const title = String(ep.name || ep.title || `Episode ${seriesNumber}`);

      await CatalogEpisode.upsert({
        profileId,
        seriesId: String(seriesId),
        seasonId: String(seasonId || "1"),
        episodeId,
        seriesNumber,
        title,
        data: {
          ...ep,
          is_episode: 1,
        },
      });
    }
  }

  public async syncMediaType(
    profileId: number,
    mediaType: "movie" | "series",
    mode: "incremental" | "full",
    force = false
  ): Promise<{
    pagesFetched: number;
    newItems: number;
    newMovies: number;
    newSeries: number;
    newSamples: Array<{
      externalId: string;
      mediaType: "movie" | "series";
      title: string;
      categoryId: string;
      data: any;
    }>;
  }> {
    const provider = serverManager.getProvider();
    let pagesFetched = 0;
    let newItems = 0;
    let newMovies = 0;
    let newSeries = 0;
    const newSamples: Array<{
      externalId: string;
      mediaType: "movie" | "series";
      title: string;
      categoryId: string;
      data: any;
    }> = [];
    const maxPages =
      mode === "incremental" ? MAX_INCREMENTAL_PAGES : MAX_FULL_PAGES_PER_TYPE;

    logger.info(`[CatalogSync] [${mediaType}] Starting ${mode} sync (profile=${profileId}, maxPages=${maxPages})...`);
    let consecutiveErrors = 0;

    for (let page = 1; page <= maxPages; page++) {
      if (!force && (!this.isUserIdle(20_000) || !provider.isIdle(20_000))) {
        logger.info(
          `[CatalogSync] Pausing ${mediaType} ${mode} sync — server is handling user traffic`
        );
        break;
      }

      const fetchFn =
        mediaType === "movie"
          ? provider.getMovies.bind(provider)
          : provider.getSeries.bind(provider);

      let res: any;
      try {
        res = await fetchFn({
          category: "*",
          page,
          movieId: 0,
          seasonId: 0,
          episodeId: 0,
          search: "",
          sort: "added",
          priority: "background",
        });
        consecutiveErrors = 0;
      } catch (err: any) {
        consecutiveErrors++;
        logger.warn(
          `[CatalogSync] [${mediaType}] Page ${page} fetch failed (${consecutiveErrors}/3): ${err?.message || err}`
        );
        if (consecutiveErrors >= 3) {
          logger.warn(`[CatalogSync] [${mediaType}] Skipping remaining ${mode} sync due to repeated failures`);
          break;
        }
        await sleep(PAGE_DELAY_MS);
        continue;
      }

      let list: any[] = res?.js?.data || [];
      const totalItems = Number(res?.js?.total_items || 0);

      if (mediaType === "series") {
        list = list.filter(
          (item: any) =>
            item.is_series == 1 ||
            item.is_series === "1" ||
            item.is_series === true ||
            (Array.isArray(item.series) && item.series.length > 0)
        );
      }

      if (list.length === 0) break;

      const detailed = await this.upsertCatalogItemsDetailed(
        profileId,
        mediaType,
        list,
        page,
        totalItems
      );
      const addedOnPage = detailed.totalNew;
      pagesFetched++;
      newItems += addedOnPage;
      newMovies += detailed.newMovies;
      newSeries += detailed.newSeries;
      if (newSamples.length < 25 && detailed.newSamples.length > 0) {
        newSamples.push(...detailed.newSamples.slice(0, 25 - newSamples.length));
      }

      const pageSize = Number(res?.js?.max_page_items || 14);
      const estTotalPages =
        totalItems > 0 ? Math.max(page, Math.ceil(totalItems / pageSize)) : maxPages;
      this.progress = {
        ...this.progress,
        phase: mediaType,
        mode,
        currentPage: page,
        totalPages: estTotalPages,
        pagesSyncedThisRun: this.progress.pagesSyncedThisRun + 1,
        newItemsThisRun: this.progress.newItemsThisRun + addedOnPage,
        percent: Math.min(100, Math.round((page / Math.max(1, estTotalPages)) * 100)),
      };

      // In incremental mode, stop once we reach already-known items
      if (mode === "incremental" && addedOnPage === 0) {
        logger.info(
          `[CatalogSync] Incremental ${mediaType} caught up at page ${page}`
        );
        break;
      }

      if (totalItems > 0 && page * pageSize >= totalItems) {
        break;
      }

      await sleep(PAGE_DELAY_MS);
    }

    logger.info(
      `[CatalogSync] [${mediaType}] Completed ${mode} sync: pagesFetched=${pagesFetched}, newItems=${newItems}`
    );
    return { pagesFetched, newItems, newMovies, newSeries, newSamples };
  }

  public async syncWatchedEpisodes(profileId: number): Promise<number> {
    const provider = serverManager.getProvider();
    const progressRecords = await UserProgress.findAll({
      where: { profileId, completed: false },
    });

    const seriesIds = new Set<string>();
    for (const r of progressRecords) {
      const meta = r.meta as any;
      if (r.mediaType === "series" || meta?.is_series == 1 || meta?.type === "series") {
        const sid = r.seriesId || meta?.series_id || meta?.movieId || meta?.mediaId || r.mediaId;
        if (sid) seriesIds.add(String(sid));
      }
    }

    let updatedSeries = 0;
    logger.info(
      `[CatalogSync] [episodes] Starting watched-series episode sync for ${seriesIds.size} series (profile=${profileId})...`
    );

    for (const seriesId of seriesIds) {
      if (!this.isUserIdle(15_000)) break;
      try {
        let usedVod = false;
        let seasonsRes = await provider.getSeries({
          category: "*",
          page: 1,
          movieId: (Number(seriesId) || seriesId) as number,
          seasonId: 0,
          episodeId: 0,
          search: "",
        }).catch(() => null);
        let seasons: any[] = seasonsRes?.js?.data || [];
        if (seasons.length === 0) {
          usedVod = true;
          seasonsRes = await provider.getMovies({
            category: "*",
            page: 1,
            movieId: (Number(seriesId) || seriesId) as number,
            seasonId: 0,
            episodeId: 0,
            search: "",
          }).catch(() => null);
          seasons = seasonsRes?.js?.data || [];
        }
        if (seasons.length === 0) continue;

        // If seasons returned episodes directly (no separate season objects)
        const hasDirectEpisodes = seasons.some(
          (s) => s.is_episode || s.series_number !== undefined
        );
        if (hasDirectEpisodes) {
          await this.upsertEpisodes(profileId, seriesId, "1", seasons);
          updatedSeries++;
        } else {
          // Fetch latest season (first or last depending on portal order)
          const latestSeason = seasons[0];
          const seasonId = String(latestSeason.id || "1");
          await sleep(PAGE_DELAY_MS);
          const epParams = {
            category: "*",
            page: 1,
            movieId: (Number(seriesId) || seriesId) as number,
            seasonId: (Number(seasonId) || seasonId) as number,
            episodeId: 0,
            search: "",
          };
          let epRes = usedVod
            ? await provider.getMovies(epParams).catch(() => null)
            : await provider.getSeries(epParams).catch(() => null);
          let eps: any[] = epRes?.js?.data || [];
          if (eps.length === 0 && !usedVod) {
            epRes = await provider.getMovies(epParams).catch(() => null);
            eps = epRes?.js?.data || [];
          }
          if (eps.length > 0) {
            await this.upsertEpisodes(profileId, seriesId, seasonId, eps);
            updatedSeries++;
          }
        }
        await sleep(PAGE_DELAY_MS);
      } catch (err: any) {
        logger.warn(
          `[CatalogSync] Episode sync failed for series ${seriesId}: ${err?.message || err}`
        );
      }
    }
    logger.info(
      `[CatalogSync] [episodes] Completed watched-series episode sync: updatedSeries=${updatedSeries}/${seriesIds.size}`
    );
    return updatedSeries;
  }

  public async syncBackfillBatch(
    profileId: number,
    mediaType: "movie" | "series",
    startPage: number,
    batchPages = BACKFILL_PAGES_PER_RUN,
    force = false,
    priorFailedPages: number[] = []
  ): Promise<{
    pagesFetched: number;
    newItems: number;
    nextPage: number;
    done: boolean;
    failedPages: number[];
  }> {
    const provider = serverManager.getProvider();
    let pagesFetched = 0;
    let newItems = 0;
    let watermark = Math.max(1, startPage);
    let done = false;

    const retrySeed = Array.from(
      new Set(priorFailedPages.filter((p) => Number.isFinite(p) && p >= 1 && p < watermark))
    ).sort((a, b) => a - b);
    const remainingBudget = Math.max(0, batchPages - retrySeed.length);
    const endPage = remainingBudget > 0
      ? Math.min(watermark + remainingBudget - 1, MAX_FULL_PAGES_PER_TYPE)
      : watermark - 1;

    const candidatePages: number[] = [...retrySeed];
    for (let p = watermark; p <= endPage; p++) {
      candidatePages.push(p);
    }

    if (candidatePages.length === 0) {
      return { pagesFetched: 0, newItems: 0, nextPage: watermark, done: watermark > MAX_FULL_PAGES_PER_TYPE, failedPages: [] };
    }

    logger.info(
      `[CatalogSync] [${mediaType}] Starting adaptive backfill batch (profile=${profileId}, pages=${candidatePages[0]}..${candidatePages[candidatePages.length - 1]}, count=${candidatePages.length}${retrySeed.length > 0 ? `, retries=${retrySeed.length}` : ""})...`
    );

    const fetchFn =
      mediaType === "movie"
        ? provider.getMovies.bind(provider)
        : provider.getSeries.bind(provider);

    // Warm up / verify auth token once before dispatching bounded worker chunks
    if (typeof (provider as any).getToken === "function") {
      await (provider as any).getToken(false).catch(() => {});
    }

    let concurrency = 2;
    let delayMs = 240;
    let consecutiveChunkFailures = 0;
    let reachedEnd = false;
    let maxKnownTotalPages = 0;
    const completedPages = new Set<number>();
    const retryCountByPage = new Map<number, number>();
    const pendingQueue: number[] = [...candidatePages];

    while (pendingQueue.length > 0 && !reachedEnd) {
      if (!force && (!this.isUserIdle(20_000) || !provider.isIdle(20_000))) {
        logger.info(
          `[CatalogSync] Pausing ${mediaType} backfill at watermark=${watermark} — server is handling user traffic`
        );
        break;
      }

      const chunk = pendingQueue.splice(0, concurrency);
      let chunkHadThrottleOrAuth = false;
      let chunkHadError = false;
      let chunkSuccessCount = 0;

      const results = await Promise.all(
        chunk.map(async (page, workerIdx) => {
          if (workerIdx > 0) {
            await sleep(jitteredDelay(Math.round(delayMs / 2)));
          }
          try {
            const res = await fetchFn({
              category: "*",
              page,
              movieId: 0,
              seasonId: 0,
              episodeId: 0,
              search: "",
              sort: "added",
              priority: "background",
            });
            return { page, ok: true as const, res, err: null };
          } catch (err: any) {
            return { page, ok: false as const, res: null, err };
          }
        })
      );

      for (const r of results) {
        if (!r.ok) {
          chunkHadError = true;
          const msg = String(r.err?.message || r.err || "");
          if (
            msg.includes("429") ||
            msg.includes("503") ||
            msg.includes("Authorization") ||
            msg.includes("401") ||
            msg.includes("403")
          ) {
            chunkHadThrottleOrAuth = true;
          }
          const tries = (retryCountByPage.get(r.page) || 0) + 1;
          retryCountByPage.set(r.page, tries);
          if (tries <= 2) {
            pendingQueue.push(r.page);
          }
          logger.warn(
            `[CatalogSync] [${mediaType}] Backfill page ${r.page} failed (attempt ${tries}/2): ${msg}`
          );
          continue;
        }

        const rawList: any[] = r.res?.js?.data || [];
        const totalItems = Number(r.res?.js?.total_items || 0);
        const pageSize = Number(r.res?.js?.max_page_items || 14);
        if (totalItems > 0) {
          const estPages = Math.ceil(totalItems / pageSize);
          if (estPages > maxKnownTotalPages) maxKnownTotalPages = estPages;
        }

        let list = rawList;
        if (mediaType === "series") {
          list = rawList.filter(
            (item: any) =>
              item.is_series == 1 ||
              item.is_series === "1" ||
              item.is_series === true ||
              (Array.isArray(item.series) && item.series.length > 0)
          );
        }

        if (rawList.length === 0 || list.length === 0) {
          if (totalItems === 0 || (maxKnownTotalPages > 0 && r.page >= maxKnownTotalPages)) {
            reachedEnd = true;
            done = true;
            completedPages.add(r.page);
            continue;
          }
          // Portal returned transient empty list before totalItems end — treat as throttle/empty & retry once
          chunkHadThrottleOrAuth = true;
          const tries = (retryCountByPage.get(r.page) || 0) + 1;
          retryCountByPage.set(r.page, tries);
          if (tries <= 2) {
            pendingQueue.push(r.page);
          }
          continue;
        }

        const detailed = await this.upsertCatalogItemsDetailed(
          profileId,
          mediaType,
          list,
          r.page,
          totalItems
        );
        const addedOnPage = detailed.totalNew;
        pagesFetched++;
        newItems += addedOnPage;
        chunkSuccessCount++;
        completedPages.add(r.page);

        const estTotalPages = maxKnownTotalPages > 0 ? Math.max(r.page, maxKnownTotalPages) : endPage;
        this.progress = {
          ...this.progress,
          phase: mediaType,
          mode: "incremental",
          currentPage: r.page,
          totalPages: estTotalPages,
          pagesSyncedThisRun: this.progress.pagesSyncedThisRun + 1,
          newItemsThisRun: this.progress.newItemsThisRun + addedOnPage,
          percent: Math.min(100, Math.round((r.page / Math.max(1, estTotalPages)) * 100)),
        };

        if (
          (totalItems > 0 && r.page * pageSize >= totalItems) ||
          r.page >= MAX_FULL_PAGES_PER_TYPE
        ) {
          reachedEnd = true;
          done = true;
        }
      }

      // AIMD congestion control: back off on errors/throttling, gently ramp up on clean chunks
      if (chunkHadThrottleOrAuth || chunkHadError) {
        concurrency = 1;
        delayMs = Math.min(MAX_BACKFILL_DELAY_MS, delayMs * 2);
        if (chunkSuccessCount === 0) {
          consecutiveChunkFailures++;
        } else {
          consecutiveChunkFailures = 0;
        }
        if (consecutiveChunkFailures >= 3) {
          if (mediaType === "series" && pagesFetched === 0 && startPage === 1) {
            logger.warn(
              `[CatalogSync] [series] Portal series endpoint unavailable on page 1; marking series backfill done`
            );
            done = true;
          } else {
            logger.warn(
              `[CatalogSync] [${mediaType}] Skipping remaining backfill batch due to repeated failures`
            );
          }
          break;
        }
        if (chunkHadThrottleOrAuth && typeof (provider as any).getToken === "function") {
          await (provider as any).getToken(false).catch(() => {});
        }
        await sleep(jitteredDelay(delayMs));
      } else {
        consecutiveChunkFailures = 0;
        concurrency = Math.min(MAX_BACKFILL_CONCURRENCY, concurrency + 1);
        delayMs = Math.max(MIN_BACKFILL_DELAY_MS, Math.round(delayMs * 0.85));
        if (pendingQueue.length > 0 && !reachedEnd) {
          await sleep(jitteredDelay(delayMs));
        }
      }
    }

    // Advance contiguous watermark so out-of-order completions never skip failed pages
    while (completedPages.has(watermark)) {
      watermark++;
    }

    // Persist any uncompleted pages below watermark (or attempted beyond watermark) for next tick retry
    const failedPages = Array.from(retryCountByPage.keys())
      .filter((p) => !completedPages.has(p) && p < watermark)
      .sort((a, b) => a - b);

    logger.info(
      `[CatalogSync] [${mediaType}] Completed adaptive backfill batch: pagesFetched=${pagesFetched}, newItems=${newItems}, nextPage=${watermark}, failedQueued=${failedPages.length}, done=${done}`
    );
    return { pagesFetched, newItems, nextPage: watermark, done, failedPages };
  }

  public async runSync(
    mode: "incremental" | "full" = "incremental",
    force = false
  ) {
    if (this.isSyncing) {
      return { skipped: true, reason: "Sync already in progress" };
    }

    this.isSyncing = true;
    this.lastError = null;
    this.progress = {
      phase: "movie",
      mode,
      currentPage: 1,
      totalPages: 0,
      pagesSyncedThisRun: 0,
      newItemsThisRun: 0,
      percent: 0,
    };
    try {
      const profileId = await this.getActiveProfileId();
      logger.info(`[CatalogSync] Starting ${mode} sync for profile ${profileId}`);

      const movieRes = await this.syncMediaType(profileId, "movie", mode, force).catch((err) => {
        logger.warn(`[CatalogSync] Movie ${mode} sync skipped after error: ${err?.message || err}`);
        return { pagesFetched: 0, newItems: 0, newMovies: 0, newSeries: 0, newSamples: [] };
      });
      const seriesRes = await this.syncMediaType(profileId, "series", mode, force).catch((err) => {
        logger.warn(`[CatalogSync] Series ${mode} sync skipped after error: ${err?.message || err}`);
        return { pagesFetched: 0, newItems: 0, newMovies: 0, newSeries: 0, newSamples: [] };
      });

      let backfillState = await this.getBackfillState(profileId);
      let backfillMovies = { pagesFetched: 0, newItems: 0 };
      let backfillSeries = { pagesFetched: 0, newItems: 0 };

      if (mode === "full") {
        backfillState = {
          moviePage: 1,
          seriesPage: 1,
          movieDone: true,
          seriesDone: true,
          failedMoviePages: [],
          failedSeriesPages: [],
        };
        await this.saveBackfillState(profileId, backfillState);
      } else {
        // Resumable backfill of older catalog pages so incremental sync gradually indexes the full library
        if (!backfillState.movieDone) {
          const bf = await this.syncBackfillBatch(
            profileId,
            "movie",
            Math.max(backfillState.moviePage, movieRes.pagesFetched + 1),
            BACKFILL_PAGES_PER_RUN,
            force,
            backfillState.failedMoviePages || []
          );
          backfillMovies = { pagesFetched: bf.pagesFetched, newItems: bf.newItems };
          backfillState.moviePage = bf.nextPage;
          backfillState.movieDone = bf.done;
          backfillState.failedMoviePages = bf.failedPages;
          await this.saveBackfillState(profileId, backfillState);
        }
        if (!backfillState.seriesDone) {
          const bf = await this.syncBackfillBatch(
            profileId,
            "series",
            Math.max(backfillState.seriesPage, seriesRes.pagesFetched + 1),
            BACKFILL_PAGES_PER_RUN,
            force,
            backfillState.failedSeriesPages || []
          );
          backfillSeries = { pagesFetched: bf.pagesFetched, newItems: bf.newItems };
          backfillState.seriesPage = bf.nextPage;
          backfillState.seriesDone = bf.done;
          backfillState.failedSeriesPages = bf.failedPages;
          await this.saveBackfillState(profileId, backfillState);
        }
      }

      const episodeSeriesCount = await this.syncWatchedEpisodes(profileId);

      const syncedAt = new Date();
      this.lastSyncedAtByProfile.set(profileId, syncedAt);
      await SystemConfig.upsert({
        key: `catalog_last_sync_${profileId}`,
        value: syncedAt.toISOString(),
      }).catch(() => {});
      logger.info(
        `[CatalogSync] Finished ${mode} sync: movies(+${movieRes.newItems} inc / +${backfillMovies.newItems} backfill), series(+${seriesRes.newItems} inc / +${backfillSeries.newItems} backfill), episodes(${episodeSeriesCount} watched series), backfillDone=(m:${backfillState.movieDone}, s:${backfillState.seriesDone})`
      );

      const totalNewMovies = movieRes.newMovies + seriesRes.newMovies;
      const totalNewSeries = movieRes.newSeries + seriesRes.newSeries;
      const allNewSamples = [...movieRes.newSamples, ...seriesRes.newSamples];
      if (totalNewMovies > 0 || totalNewSeries > 0) {
        const genres = await Genre.findAll({ where: { profileId } }).catch(() => []);
        const genreMap = new Map<string, string>();
        for (const g of genres) {
          if (g.type === "channel") continue;
          const title = String(g.title || "");
          const idStr = String(g.id);
          const idx = idStr.lastIndexOf("_");
          const rawId = idx >= 0 ? idStr.slice(idx + 1) : idStr;
          genreMap.set(`${g.type}:${rawId}`, title);
          if (!genreMap.has(rawId)) genreMap.set(rawId, title);
          genreMap.set(idStr, title);
        }
        const activeUsers = await User.findAll({ where: { isActive: true } }).catch(() => []);

        const buildPayload = (
          samples: typeof allNewSamples,
          langLabel?: string,
          movieCountOverride?: number,
          seriesCountOverride?: number
        ) => {
          const mCount = movieCountOverride ?? samples.filter((s) => s.mediaType === "movie").length;
          const sCount = seriesCountOverride ?? samples.filter((s) => s.mediaType === "series").length;
          const first = samples[0];
          const prefix = langLabel ? `${langLabel} ` : "";
          if (samples.length === 1 && first) {
            const typeLabel = first.mediaType === "series" ? "Series" : "Movie";
            return {
              title: `New ${prefix}${typeLabel}: ${first.title}`,
              message: "Just added to your library — tap to view.",
              meta: {
                mediaId: first.externalId,
                mediaType: first.mediaType,
                title: first.title,
                categoryId: first.categoryId,
                rawData: first.data,
                language: langLabel || null,
              },
            };
          }
          const parts: string[] = [];
          if (mCount > 0) parts.push(`${mCount} new ${prefix}movie${mCount > 1 ? "s" : ""}`);
          if (sCount > 0) parts.push(`${sCount} new ${prefix}series`);
          return {
            title: langLabel ? `New ${langLabel} Additions` : "New Content Available",
            message: first
              ? `Added ${parts.join(" and ")} including ${first.title}.`
              : `Added ${parts.join(" and ")} to your library.`,
            meta: {
              newMovies: mCount,
              newSeries: sCount,
              ...(first
                ? {
                    mediaId: first.externalId,
                    mediaType: first.mediaType,
                    title: first.title,
                    categoryId: first.categoryId,
                    rawData: first.data,
                  }
                : {}),
              language: langLabel || null,
            },
          };
        };

        if (activeUsers.length === 0) {
          const p = buildPayload(allNewSamples, undefined, totalNewMovies, totalNewSeries);
          notificationService
            .create({ type: "new_content", ...p })
            .catch(() => {});
        } else {
          for (const u of activeUsers) {
            const prefLang = String((u.preferences as any)?.preferredLanguage || "").trim();
            if (prefLang) {
              const langLower = prefLang.toLowerCase();
              const matched = allNewSamples.filter((s) => {
                const cat =
                  genreMap.get(`${s.mediaType}:${String(s.categoryId)}`) ||
                  genreMap.get(String(s.categoryId)) ||
                  String((s.data as any)?.category_name || "");
                return `${s.title} ${cat}`.toLowerCase().includes(langLower);
              });
              if (matched.length === 0) continue;
              const p = buildPayload(matched, prefLang);
              notificationService
                .create({ userId: u.id, type: "new_content", ...p })
                .catch(() => {});
            } else {
              const p = buildPayload(allNewSamples, undefined, totalNewMovies, totalNewSeries);
              notificationService
                .create({ userId: u.id, type: "new_content", ...p })
                .catch(() => {});
            }
          }
        }
      }

      // Clear SQLite catalog_items and channels once Meilisearch is populated
      searchEngineService.clearSqliteCacheTablesIfSynced().catch(() => {});

      return {
        skipped: false,
        mode,
        movies: movieRes,
        series: seriesRes,
        backfill: {
          movies: backfillMovies,
          series: backfillSeries,
          state: backfillState,
        },
        watchedSeriesEpisodesUpdated: episodeSeriesCount,
      };
    } catch (err: any) {
      this.lastError = err?.message || String(err);
      logger.error(`[CatalogSync] Error during ${mode} sync: ${this.lastError}`);
      throw err;
    } finally {
      this.isSyncing = false;
      this.progress = {
        ...this.progress,
        phase: null,
        percent: 100,
      };
    }
  }
}

export const catalogSyncService = new CatalogSyncService();
