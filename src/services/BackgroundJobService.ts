import { fetchAndCacheEpg, getEpgCache } from "@/utils/epg";
import { serverManager } from "@/serverManager";
import { catalogSyncService } from "@/services/CatalogSyncService";
import { carouselService } from "@/services/CarouselService";
import { downloadQueueService } from "@/services/DownloadQueueService";
import { searchEngineService } from "@/services/SearchEngineService";
import { logger } from "@/utils/logger";

const EPG_UPDATE_INTERVAL_MS = 6 * 60 * 60 * 1000;
const CATALOG_SYNC_INTERVAL_MS = 30 * 60 * 1000;
const BACKFILL_SYNC_INTERVAL_MS = 5 * 60 * 1000;
const MAX_IDLE_BACKFILL_BATCHES_PER_TICK = 5;
const CAROUSEL_UPDATE_INTERVAL_MS = 2 * 60 * 60 * 1000;
const IDLE_THRESHOLD_MS = 30 * 1000;
const CHECK_INTERVAL_MS = 5 * 60 * 1000;

class BackgroundJobService {
  private interval: NodeJS.Timeout | null = null;
  private isUpdatingEpg = false;
  private lastCatalogSyncMs = 0;
  private lastCarouselRefreshMs = 0;

  start() {
    if (this.interval) return;

    logger.info(
      `[BackgroundJobService] Starting background job service (check every ${CHECK_INTERVAL_MS / 60000}m, catalog sync every ${CATALOG_SYNC_INTERVAL_MS / 60000}m, EPG every ${EPG_UPDATE_INTERVAL_MS / 3600000}h)...`
    );

    // Kick off a gentle initial Meilisearch index sync 15s after startup if idle
    setTimeout(() => {
      if (catalogSyncService.isUserIdle(15_000) && serverManager.getProvider().isIdle(15_000)) {
        searchEngineService
          .syncFromSqliteInBackground(
            () => catalogSyncService.isUserIdle(15_000) && serverManager.getProvider().isIdle(15_000)
          )
          .catch(() => {});
      }
    }, 15_000);

    // Kick off a gentle initial check 30s after startup if catalog is empty
    setTimeout(() => {
      this.checkInitialCatalogSync();
    }, 30_000);

    // Kick off initial AI carousel check 90s after startup if empty
    setTimeout(() => {
      this.checkAndRefreshCarousel(true);
    }, 90_000);

    this.interval = setInterval(() => {
      this.runJobs();
    }, CHECK_INTERVAL_MS);
  }

  stop() {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = null;
    }
  }

  private async checkInitialCatalogSync() {
    if (!catalogSyncService.isUserIdle(30_000) || !serverManager.getProvider().isIdle(30_000)) {
      logger.info("[BackgroundJobService] Startup catalog check deferred — user traffic active.");
      return;
    }
    logger.info("[BackgroundJobService] Running startup catalog check...");
    try {
      const status = await catalogSyncService.getStatus();
      const needsBackfill =
        !status.backfill?.movieDone || !status.backfill?.seriesDone;
      if (
        (status.counts.movies === 0 && status.counts.series === 0) ||
        needsBackfill
      ) {
        logger.info(
          `[BackgroundJobService] Starting startup catalog sync & backfill (movies=${status.counts.movies}, series=${status.counts.series}, moviePage=${status.backfill?.moviePage}, seriesPage=${status.backfill?.seriesPage})...`
        );
        const res = await catalogSyncService.runSync("incremental");
        this.lastCatalogSyncMs = Date.now();
        logger.info(`[BackgroundJobService] Initial catalog sync completed: ${JSON.stringify(res)}`);
      } else {
        logger.info(
          `[BackgroundJobService] Local catalog already synced (movies=${status.counts.movies}, series=${status.counts.series}, episodes=${status.counts.episodes}).`
        );
      }
    } catch (err) {
      logger.warn(`[BackgroundJobService] Initial catalog sync skipped: ${err}`);
    }
  }

  private async runJobs() {
    const memory = process.memoryUsage().heapUsed / 1024 / 1024;
    logger.info(`[BackgroundJobService] Scheduled job tick started (RAM: ${Math.round(memory)}MB)`);
    try {
      await this.checkAndUpdateEpg();
      await this.checkAndSyncCatalog();
      if (catalogSyncService.isUserIdle(15_000) && serverManager.getProvider().isIdle(15_000)) {
        await searchEngineService.syncFromSqliteInBackground(
          () => catalogSyncService.isUserIdle(15_000) && serverManager.getProvider().isIdle(15_000)
        );
      }
      await this.checkAndRefreshCarousel();
      await downloadQueueService.cleanupExpiredAndDiskSpace();
      logger.info("[BackgroundJobService] Scheduled job tick completed.");
    } catch (err) {
      logger.error(`[BackgroundJobService] Error running jobs: ${err}`);
    }
  }

  private async checkAndSyncCatalog() {
    const now = Date.now();
    const status = await catalogSyncService.getStatus().catch(() => null);
    const needsBackfill = Boolean(
      status && (!status.backfill?.movieDone || !status.backfill?.seriesDone)
    );
    const requiredInterval = needsBackfill
      ? BACKFILL_SYNC_INTERVAL_MS
      : CATALOG_SYNC_INTERVAL_MS;
    if (now - this.lastCatalogSyncMs < requiredInterval) return;
    if (
      !catalogSyncService.isUserIdle(IDLE_THRESHOLD_MS) ||
      !serverManager.getProvider().isIdle(IDLE_THRESHOLD_MS)
    ) {
      logger.debug("[BackgroundJobService] Catalog sync deferred — server or user busy");
      return;
    }

    logger.info("[BackgroundJobService] Starting scheduled catalog sync...");
    try {
      let res = await catalogSyncService.runSync("incremental");
      this.lastCatalogSyncMs = Date.now();
      logger.info(`[BackgroundJobService] Scheduled catalog sync completed: ${JSON.stringify(res)}`);

      // When the server remains idle and backfill is still pending, drain additional bounded batches
      let extraBatches = 0;
      while (
        extraBatches < MAX_IDLE_BACKFILL_BATCHES_PER_TICK &&
        !catalogSyncService.isSyncRunning() &&
        catalogSyncService.isUserIdle(IDLE_THRESHOLD_MS) &&
        serverManager.getProvider().isIdle(IDLE_THRESHOLD_MS)
      ) {
        const nextStatus = await catalogSyncService.getStatus().catch(() => null);
        const stillNeedsBackfill = Boolean(
          nextStatus && (!nextStatus.backfill?.movieDone || !nextStatus.backfill?.seriesDone)
        );
        if (!stillNeedsBackfill) break;

        extraBatches++;
        logger.info(
          `[BackgroundJobService] Server idle — running follow-up backfill batch #${extraBatches}/${MAX_IDLE_BACKFILL_BATCHES_PER_TICK}...`
        );
        res = await catalogSyncService.runSync("incremental");
        this.lastCatalogSyncMs = Date.now();
        logger.info(`[BackgroundJobService] Follow-up catalog sync #${extraBatches} completed: ${JSON.stringify(res)}`);
      }
    } catch (err) {
      logger.error(`[BackgroundJobService] Catalog sync error: ${err}`);
    }
  }

  private async checkAndRefreshCarousel(initialOnlyIfEmpty = false) {
    const now = Date.now();
    if (!initialOnlyIfEmpty && now - this.lastCarouselRefreshMs < CAROUSEL_UPDATE_INTERVAL_MS) {
      return;
    }
    if (catalogSyncService.isSyncRunning() || !catalogSyncService.isUserIdle(IDLE_THRESHOLD_MS)) {
      return;
    }
    try {
      if (initialOnlyIfEmpty) {
        const existing = await carouselService.getAutoSlides();
        if (existing.length > 0) {
          this.lastCarouselRefreshMs = now;
          return;
        }
      }
      const slides = await carouselService.refreshAutoSlides();
      this.lastCarouselRefreshMs = Date.now();
      logger.info(`[BackgroundJobService] Automated AI carousel refreshed (${slides.length} slides).`);
    } catch (err) {
      logger.warn(`[BackgroundJobService] Automated AI carousel refresh skipped: ${err}`);
    }
  }

  private async checkAndUpdateEpg() {
    if (this.isUpdatingEpg) {
      logger.warn("[BackgroundJobService] Previous EPG fetch still in progress. Skipping...");
      return;
    }

    const cache = await getEpgCache();
    const now = Date.now();

    const needsUpdate =
      !cache ||
      now - new Date(cache.timestamp).getTime() > EPG_UPDATE_INTERVAL_MS;

    if (needsUpdate) {
      if (serverManager.getProvider().isIdle(IDLE_THRESHOLD_MS)) {
        logger.info(
          "[BackgroundJobService] Server is idle and EPG needs update. Starting EPG fetch...",
        );
        this.isUpdatingEpg = true;
        try {
          await fetchAndCacheEpg();
          logger.info(
            "[BackgroundJobService] EPG update completed successfully.",
          );
        } catch (err) {
          logger.error(`[BackgroundJobService] Failed to update EPG: ${err}`);
        } finally {
          this.isUpdatingEpg = false;
        }
      } else {
        logger.debug(
          "[BackgroundJobService] EPG needs update but server is busy. Skipping for now.",
        );
      }
    }
  }
}

export const backgroundJobService = new BackgroundJobService();
