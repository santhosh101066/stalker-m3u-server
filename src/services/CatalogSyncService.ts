import { Op } from "sequelize";
import { CatalogItem } from "@/models/CatalogItem";
import { CatalogEpisode } from "@/models/CatalogEpisode";
import { ConfigProfile } from "@/models/ConfigProfile";
import { UserProgress } from "@/models/UserProgress";
import { serverManager } from "@/serverManager";
import { notificationService } from "@/services/NotificationService";
import { logger } from "@/utils/logger";

const PAGE_DELAY_MS = 350;
const MAX_INCREMENTAL_PAGES = 10;
const MAX_FULL_PAGES_PER_TYPE = 250;

function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseAddedOrder(item: any, fallbackOrder: number): number {
  if (item.added) {
    const ts = Date.parse(item.added);
    if (!Number.isNaN(ts)) return Math.floor(ts / 1000);
    const num = Number(item.added);
    if (!Number.isNaN(num) && num > 0) return num;
  }
  const idNum = Number(item.id);
  if (!Number.isNaN(idNum) && idNum > 0) return idNum;
  return fallbackOrder;
}

class CatalogSyncService {
  private isSyncing = false;
  private lastSyncedAt: Date | null = null;
  private lastError: string | null = null;

  public async getActiveProfileId(): Promise<number> {
    const active = await ConfigProfile.findOne({ where: { isActive: true } });
    return active?.id ?? 0;
  }

  public async getStatus(profileId?: number) {
    const pid = profileId ?? (await this.getActiveProfileId());
    const [movies, series, episodes] = await Promise.all([
      CatalogItem.count({ where: { profileId: pid, mediaType: "movie" } }),
      CatalogItem.count({ where: { profileId: pid, mediaType: "series" } }),
      CatalogEpisode.count({ where: { profileId: pid } }),
    ]);
    return {
      isSyncing: this.isSyncing,
      lastSyncedAt: this.lastSyncedAt,
      lastError: this.lastError,
      counts: { movies, series, episodes },
    };
  }

  public async upsertCatalogItems(
    profileId: number,
    mediaType: "movie" | "series",
    items: any[],
    page = 1,
    totalItems = 0
  ): Promise<number> {
    if (!items || items.length === 0) return 0;

    const externalIds = items.map((i) => String(i.id)).filter(Boolean);
    const existing = await CatalogItem.findAll({
      where: {
        profileId,
        mediaType,
        externalId: { [Op.in]: externalIds },
      },
      attributes: ["externalId"],
    });
    const existingSet = new Set(existing.map((e) => e.externalId));

    let newCount = 0;
    const baseFallback = Math.max(1, (totalItems || 100000) - (page - 1) * 14);

    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      if (!item?.id) continue;
      const extId = String(item.id);
      if (!existingSet.has(extId)) newCount++;

      const categoryId = String(item.category_id ?? item.cat_id ?? "*");
      const title = String(item.name || item.title || "").trim();
      const addedOrder = parseAddedOrder(item, baseFallback - idx);
      const isAdult = item.censored == 1 || String(item.censored) === "1";

      await CatalogItem.upsert({
        profileId,
        mediaType,
        externalId: extId,
        categoryId,
        title,
        addedOrder,
        isAdult,
        data: item,
      });
    }

    return newCount;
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
  ): Promise<{ pagesFetched: number; newItems: number }> {
    const provider = serverManager.getProvider();
    let pagesFetched = 0;
    let newItems = 0;
    const maxPages =
      mode === "incremental" ? MAX_INCREMENTAL_PAGES : MAX_FULL_PAGES_PER_TYPE;

    logger.info(`[CatalogSync] [${mediaType}] Starting ${mode} sync (profile=${profileId}, maxPages=${maxPages})...`);

    for (let page = 1; page <= maxPages; page++) {
      if (!force && !provider.isIdle(20_000)) {
        logger.info(
          `[CatalogSync] Pausing ${mediaType} ${mode} sync — server is handling user traffic`
        );
        break;
      }

      const fetchFn =
        mediaType === "movie"
          ? provider.getMovies.bind(provider)
          : provider.getSeries.bind(provider);

      const res = await fetchFn({
        category: "*",
        page,
        movieId: 0,
        seasonId: 0,
        episodeId: 0,
        search: "",
        sort: "added",
      });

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

      const addedOnPage = await this.upsertCatalogItems(
        profileId,
        mediaType,
        list,
        page,
        totalItems
      );
      pagesFetched++;
      newItems += addedOnPage;

      // In incremental mode, stop once we reach already-known items
      if (mode === "incremental" && addedOnPage === 0) {
        logger.info(
          `[CatalogSync] Incremental ${mediaType} caught up at page ${page}`
        );
        break;
      }

      const pageSize = Number(res?.js?.max_page_items || 14);
      if (totalItems > 0 && page * pageSize >= totalItems) {
        break;
      }

      await sleep(PAGE_DELAY_MS);
    }

    logger.info(
      `[CatalogSync] [${mediaType}] Completed ${mode} sync: pagesFetched=${pagesFetched}, newItems=${newItems}`
    );
    return { pagesFetched, newItems };
  }

  public async syncWatchedEpisodes(profileId: number): Promise<number> {
    const provider = serverManager.getProvider();
    const progressRecords = await UserProgress.findAll({
      where: { profileId, completed: false },
    });

    const seriesIds = new Set<string>();
    for (const r of progressRecords) {
      const meta = r.meta as any;
      if (meta?.is_series == 1 || meta?.type === "series") {
        const sid = meta?.series_id || meta?.mediaId || r.mediaId;
        if (sid) seriesIds.add(String(sid));
      }
    }

    let updatedSeries = 0;
    logger.info(
      `[CatalogSync] [episodes] Starting watched-series episode sync for ${seriesIds.size} series (profile=${profileId})...`
    );

    for (const seriesId of seriesIds) {
      if (!provider.isIdle(15_000)) break;
      try {
        const seasonsRes = await provider.getSeries({
          category: "*",
          page: 1,
          movieId: (Number(seriesId) || seriesId) as number,
          seasonId: 0,
          episodeId: 0,
          search: "",
        });
        const seasons: any[] = seasonsRes?.js?.data || [];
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
          const epRes = await provider.getSeries({
            category: "*",
            page: 1,
            movieId: (Number(seriesId) || seriesId) as number,
            seasonId: (Number(seasonId) || seasonId) as number,
            episodeId: 0,
            search: "",
          });
          const eps: any[] = epRes?.js?.data || [];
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

  public async runSync(
    mode: "incremental" | "full" = "incremental",
    force = false
  ) {
    if (this.isSyncing) {
      return { skipped: true, reason: "Sync already in progress" };
    }

    this.isSyncing = true;
    this.lastError = null;
    try {
      const profileId = await this.getActiveProfileId();
      logger.info(`[CatalogSync] Starting ${mode} sync for profile ${profileId}`);

      const movieRes = await this.syncMediaType(profileId, "movie", mode, force);
      const seriesRes = await this.syncMediaType(profileId, "series", mode, force);
      const episodeSeriesCount = await this.syncWatchedEpisodes(profileId);

      this.lastSyncedAt = new Date();
      logger.info(
        `[CatalogSync] Finished ${mode} sync: movies(+${movieRes.newItems} across ${movieRes.pagesFetched}p), series(+${seriesRes.newItems} across ${seriesRes.pagesFetched}p), episodes(${episodeSeriesCount} watched series)`
      );

      if (movieRes.newItems > 0 || seriesRes.newItems > 0) {
        const parts: string[] = [];
        if (movieRes.newItems > 0) parts.push(`${movieRes.newItems} new movies`);
        if (seriesRes.newItems > 0) parts.push(`${seriesRes.newItems} new series`);
        notificationService
          .create({
            type: "new_content",
            title: "New Content Available",
            message: `Added ${parts.join(" and ")} to your catalog.`,
            meta: {
              newMovies: movieRes.newItems,
              newSeries: seriesRes.newItems,
            },
          })
          .catch(() => {});
      }

      return {
        skipped: false,
        mode,
        movies: movieRes,
        series: seriesRes,
        watchedSeriesEpisodesUpdated: episodeSeriesCount,
      };
    } catch (err: any) {
      this.lastError = err?.message || String(err);
      logger.error(`[CatalogSync] Error during ${mode} sync: ${this.lastError}`);
      throw err;
    } finally {
      this.isSyncing = false;
    }
  }
}

export const catalogSyncService = new CatalogSyncService();
