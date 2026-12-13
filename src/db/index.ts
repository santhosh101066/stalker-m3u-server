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
import { ErrorReport } from "../models/ErrorReport";
import { CatalogItem } from "../models/CatalogItem";
import { CatalogEpisode } from "../models/CatalogEpisode";
import { Notification } from "../models/Notification";
import { DownloadJob } from "../models/DownloadJob";

export const sequelize = new Sequelize({
  dialect: "sqlite",
  storage: process.env.DATABASE_PATH || path.join(process.cwd(), "database.sqlite"),
  models: [Token, SystemConfig, ConfigProfile, Channel, Genre, EpgCache, User, DeviceCode, UserProgress, ErrorReport, CatalogItem, CatalogEpisode, Notification, DownloadJob],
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
    await sequelize.query("PRAGMA cache_size = -16000;");
    await sequelize.query("PRAGMA mmap_size = 67108864;");
    console.log("Database connection has been established successfully.");

    // Drop legacy content_cache table (volatile page cache now lives in NodeCache + Meilisearch)
    try {
      await sequelize.query("DROP TABLE IF EXISTS `content_cache`;");
    } catch {
      // Ignore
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

    // Ensure SQLite FTS5 virtual table + triggers for fast zero-LIKE fallback search
    try {
      await sequelize.query(
        "CREATE VIRTUAL TABLE IF NOT EXISTS `catalog_fts` USING fts5(title, content='catalog_items', content_rowid='id');"
      );
      await sequelize.query(`
        CREATE TRIGGER IF NOT EXISTS catalog_items_ai AFTER INSERT ON catalog_items BEGIN
          INSERT INTO catalog_fts(rowid, title) VALUES (new.id, new.title);
        END;
      `);
      await sequelize.query(`
        CREATE TRIGGER IF NOT EXISTS catalog_items_ad AFTER DELETE ON catalog_items BEGIN
          INSERT INTO catalog_fts(catalog_fts, rowid, title) VALUES('delete', old.id, old.title);
        END;
      `);
      await sequelize.query(`
        CREATE TRIGGER IF NOT EXISTS catalog_items_au AFTER UPDATE ON catalog_items BEGIN
          INSERT INTO catalog_fts(catalog_fts, rowid, title) VALUES('delete', old.id, old.title);
          INSERT INTO catalog_fts(rowid, title) VALUES (new.id, new.title);
        END;
      `);
      const [ftsCheck] = (await sequelize.query(
        "SELECT (SELECT COUNT(*) FROM catalog_items) AS itemsCount, (SELECT COUNT(*) FROM catalog_fts) AS ftsCount;"
      )) as any;
      if (ftsCheck?.[0]?.itemsCount > 0 && ftsCheck?.[0]?.ftsCount === 0) {
        console.log("Building SQLite FTS5 index for catalog_items...");
        await sequelize.query("INSERT INTO catalog_fts(catalog_fts) VALUES('rebuild');");
        console.log("SQLite FTS5 index build complete.");
      }
    } catch (ftsErr) {
      console.warn("FTS5 setup skipped:", ftsErr);
    }

  } catch (error) {
    console.error("Unable to connect to the database:", error);
  }
}