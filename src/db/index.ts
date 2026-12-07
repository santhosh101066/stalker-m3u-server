import { Sequelize } from "sequelize-typescript";
import path from "path";
import { Token } from "../models/Token";
import { SystemConfig } from "../models/SystemConfig";
import { ConfigProfile } from "../models/ConfigProfile";
import { Channel } from "../models/Channel";
import { Genre } from "../models/Genre";
import { EpgCache } from "../models/EpgCache";
import { User } from "../models/User";
import { DeviceCode } from "../models/DeviceCode";
import { UserProgress } from "../models/UserProgress";
import { ContentCache } from "../models/ContentCache";
import { ErrorReport } from "../models/ErrorReport";
import { CatalogItem } from "../models/CatalogItem";
import { CatalogEpisode } from "../models/CatalogEpisode";
import { Notification } from "../models/Notification";
import { DownloadJob } from "../models/DownloadJob";

export const sequelize = new Sequelize({
  dialect: "sqlite",
  storage: process.env.DATABASE_PATH || path.join(process.cwd(), "database.sqlite"),
  models: [Token, SystemConfig, ConfigProfile, Channel, Genre, EpgCache, User, DeviceCode, UserProgress, ContentCache, ErrorReport, CatalogItem, CatalogEpisode, Notification, DownloadJob],
  logging: false,
  pool: {
    max: 5,
    min: 0,
    acquire: 30000,
    idle: 10000,
  },
});

export async function initDB() {
  try {
    await sequelize.authenticate();
    await sequelize.query("PRAGMA journal_mode = WAL;");
    await sequelize.query("PRAGMA synchronous = NORMAL;");
    await sequelize.query("PRAGMA temp_store = MEMORY;");
    await sequelize.query("PRAGMA busy_timeout = 10000;");
    console.log("Database connection has been established successfully.");

    // Migrate content_cache: drop old table if it has the wrong PK (auto-increment id instead of cacheKey)
    try {
      const [columns] = await sequelize.query("PRAGMA table_info('content_cache');") as any;
      if (columns && columns.length > 0) {
        const pkColumn = columns.find((c: any) => c.pk === 1);
        if (pkColumn && pkColumn.name !== "cacheKey") {
          console.log("Migration: Recreating content_cache table with cacheKey as primary key...");
          await sequelize.query("DROP TABLE `content_cache`;");
        }
      }
    } catch {
      // Table may not exist yet, sync() will create it
    }

    // Migrate user_progress: drop old table if it lacks profileId, or add missing structured columns BEFORE sync()
    // (sequelize.sync() creates indexes like user_progress_series_id and fails if columns don't exist yet)
    try {
      const [columns] = await sequelize.query("PRAGMA table_info('user_progress');") as any;
      if (columns && columns.length > 0) {
        const existingCols = new Set(columns.map((c: any) => c.name));
        if (!existingCols.has("profileId")) {
          console.log("Migration: Recreating user_progress table to include profileId...");
          await sequelize.query("DROP TABLE `user_progress`;");
        } else {
          const requiredUserProgressCols: Array<[string, string]> = [
            ["mediaType", "TEXT"],
            ["seriesId", "TEXT"],
            ["seasonId", "TEXT"],
            ["episodeNumber", "INTEGER"],
            ["duration", "REAL"],
            ["title", "TEXT"],
            ["posterUrl", "TEXT"],
          ];
          for (const [colName, colType] of requiredUserProgressCols) {
            if (!existingCols.has(colName)) {
              await sequelize.query(`ALTER TABLE \`user_progress\` ADD COLUMN \`${colName}\` ${colType};`);
              console.log(`Migration: Added ${colName} column to user_progress table.`);
            }
          }
        }
      }
    } catch (err) {
      console.error("Migration check error for user_progress:", err);
    }

    await sequelize.sync();
    console.log("Database models synced.");

    // Auto-migrate schema: Add passwordHash and salt columns if they do not exist
    try {
      await sequelize.query("ALTER TABLE `users` ADD COLUMN `passwordHash` TEXT;");
      console.log("Migration: Added passwordHash column to users table.");
    } catch {
      // Ignore if the column already exists
    }
    try {
      await sequelize.query("ALTER TABLE `users` ADD COLUMN `salt` TEXT;");
      console.log("Migration: Added salt column to users table.");
    } catch {
      // Ignore if the column already exists
    }
    try {
      await sequelize.query("ALTER TABLE `users` ADD COLUMN `avatarUrl` TEXT;");
      console.log("Migration: Added avatarUrl column to users table.");
    } catch {
      // Ignore if the column already exists
    }
    try {
      await sequelize.query("ALTER TABLE `users` ADD COLUMN `resetToken` TEXT;");
      console.log("Migration: Added resetToken column to users table.");
    } catch {
      // Ignore if the column already exists
    }
    try {
      await sequelize.query("ALTER TABLE `users` ADD COLUMN `resetTokenExpires` DATETIME;");
      console.log("Migration: Added resetTokenExpires column to users table.");
    } catch {
      // Ignore if the column already exists
    }
    try {
      await sequelize.query("ALTER TABLE `notifications` ADD COLUMN `dismissedBy` JSON DEFAULT '[]';");
      console.log("Migration: Added dismissedBy column to notifications table.");
    } catch {
      // Ignore if the column already exists
    }

    // Backfill structured user_progress columns from legacy meta JSON
    try {
      const legacyRows = await UserProgress.findAll({
        where: { mediaType: null },
      });
      for (const row of legacyRows) {
        const m = (row.meta && typeof row.meta === "object" ? row.meta : {}) as Record<string, any>;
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
                (m.mediaId && String(m.mediaId) !== String(row.mediaId) ? m.mediaId : "") ||
                ""
            ) || null
          : null;
        await row.update({
          mediaType,
          seriesId,
          seasonId: m.seasonId !== undefined && m.seasonId !== null ? String(m.seasonId) : null,
          episodeNumber: m.series_number !== undefined ? Number(m.series_number) || null : null,
          duration: m.duration !== undefined ? Number(m.duration) || null : null,
          title: m.title || m.name ? String(m.title || m.name).trim() : null,
          posterUrl: m.screenshot_uri ? String(m.screenshot_uri) : null,
          meta: isSeries ? { ...m, is_series: 1, type: "series", ...(seriesId ? { series_id: seriesId } : {}) } : m,
        });
      }
      if (legacyRows.length > 0) {
        console.log(`Migration: Backfilled structured columns for ${legacyRows.length} user_progress rows.`);
      }
    } catch {
      // Ignore backfill errors on empty/fresh DB
    }

    // Ensure hot composite indexes exist on pre-existing SQLite tables
    const compositeIndexes = [
      "CREATE INDEX IF NOT EXISTS `catalog_items_profile_adult_added` ON `catalog_items` (`profileId`, `isAdult`, `addedOrder`);",
      "CREATE INDEX IF NOT EXISTS `catalog_items_profile_adult_cat_added` ON `catalog_items` (`profileId`, `isAdult`, `categoryId`, `addedOrder`);",
      "CREATE INDEX IF NOT EXISTS `content_cache_profile_expires` ON `content_cache` (`profileId`, `expiresAt`);",
      "CREATE INDEX IF NOT EXISTS `content_cache_expires` ON `content_cache` (`expiresAt`);",
      "CREATE INDEX IF NOT EXISTS `user_progress_user_profile_updated` ON `user_progress` (`userId`, `profileId`, `updatedAt`);",
      "CREATE INDEX IF NOT EXISTS `channels_profile_genre` ON `channels` (`profileId`, `tv_genre_id`);",
      "CREATE INDEX IF NOT EXISTS `channels_profile_censored` ON `channels` (`profileId`, `censored`);",
      "CREATE INDEX IF NOT EXISTS `genres_profile_type` ON `genres` (`profileId`, `type`);",
      "CREATE INDEX IF NOT EXISTS `download_jobs_status_created` ON `download_jobs` (`status`, `createdAt`);",
      "CREATE INDEX IF NOT EXISTS `download_jobs_user_created` ON `download_jobs` (`userId`, `createdAt`);",
    ];
    for (const sql of compositeIndexes) {
      try {
        await sequelize.query(sql);
      } catch {
        // Ignore if table/column is missing during initial bootstrap
      }
    }

    // Prune expired content_cache rows on startup to keep database size bounded
    try {
      await sequelize.query("DELETE FROM `content_cache` WHERE `expiresAt` < datetime('now');");
    } catch {
      // Ignore on fresh DB
    }

  } catch (error) {
    console.error("Unable to connect to the database:", error);
  }
}