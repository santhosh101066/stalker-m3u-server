import NodeCache from "node-cache";
import { Op, QueryTypes } from "sequelize";
import { sequelize } from "@/db";
import { CatalogItem } from "@/models/CatalogItem";
import { Channel } from "@/models/Channel";
import { Genre } from "@/models/Genre";
import { SystemConfig } from "@/models/SystemConfig";
import { logger } from "@/utils/logger";

export interface CatalogSearchParams {
  profileId: number;
  mediaType?: "movie" | "series";
  categoryId?: string;
  allowAdult: boolean;
  search?: string;
  sort?: string;
  page: number;
  limit: number;
}

export interface CatalogSearchResult {
  items: any[];
  total: number;
  engine: "meilisearch" | "sqlite-fts5" | "sqlite";
}

export interface MeiliCatalogDoc {
  docId: string;
  profileId: number;
  mediaType: "movie" | "series";
  externalId: string;
  categoryId: string;
  categoryName?: string;
  title: string;
  addedOrder: number;
  isAdult: boolean;
  data: any;
}

const INDEX_PREFIX =
  process.env.MEILISEARCH_INDEX_PREFIX ||
  (process.env.NODE_ENV === "production" ? "prod_" : "dev_");
const INDEX_NAME = `${INDEX_PREFIX}catalog_items`;
const CHANNELS_INDEX_NAME = `${INDEX_PREFIX}channels`;
const CATALOG_SYNC_KEY = `${INDEX_PREFIX}meili_sync_last_id`;
const CHANNELS_SYNC_KEY = `${INDEX_PREFIX}meili_sync_channels_last_id`;

function extractQualityTag(title: string, categoryName?: string): string | null {
  const hay = `${title || ""} ${categoryName || ""}`;
  if (/\b(4K|2160p|UHD)\b/i.test(hay)) return "4K";
  if (/\b(1080p|FHD)\b/i.test(hay)) return "1080p";
  if (/\b(HEVC|x265|H\.?265)\b/i.test(hay)) return "HEVC";
  if (/\b(720p)\b/i.test(hay)) return "720p";
  if (/\b(HDR10\+?|HDR|Dolby\s*Vision)\b/i.test(hay)) return "HDR";
  if (/\b(480p|SD)\b/i.test(hay)) return "480p";
  if (/\b(HDCAM|CAMRip|CAM|HDTS|TSRip)\b/i.test(hay)) return "CAM";
  if (/\b(HD)\b/i.test(title || "")) return "HD";
  return null;
}

function sanitizeFtsQuery(raw: string): string {
  // Strip FTS5 special operators/quotes and turn words into prefix matches: "foo bar" -> "foo"* "bar"*
  const tokens = raw
    .trim()
    .replace(/["'*():^+\-]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .slice(0, 8);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"*`).join(" ");
}

class SearchEngineService {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private availableCache: { ok: boolean; checkedAt: number } = {
    ok: false,
    checkedAt: 0,
  };
  private indexConfigured = false;
  private isBackfillingMeili = false;
  private isBackfillingChannels = false;

  // Bounded in-memory LRU cache for volatile page responses (replaces SQLite content_cache bloat)
  private readonly pageCache = new NodeCache({
    stdTTL: 300, // 5 min
    checkperiod: 60,
    maxKeys: 1000,
    useClones: false,
  });

  // Short-lived in-memory count cache to avoid SELECT COUNT(*) on 100k-1M rows every page load
  private readonly countCache = new NodeCache({
    stdTTL: 60,
    checkperiod: 30,
    maxKeys: 200,
    useClones: false,
  });

  // Cached genre title map per profileId for categoryName resolution
  private readonly genreCache = new NodeCache({
    stdTTL: 300,
    checkperiod: 60,
    maxKeys: 50,
    useClones: false,
  });

  constructor() {
    this.baseUrl = (
      process.env.MEILISEARCH_URL || "http://127.0.0.1:7700"
    ).replace(/\/+$/, "");
    this.apiKey = process.env.MEILISEARCH_KEY || undefined;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (this.apiKey) h["Authorization"] = `Bearer ${this.apiKey}`;
    return h;
  }

  public getCachedPage<T = any>(key: string): T | undefined {
    return this.pageCache.get<T>(key);
  }

  public setCachedPage(key: string, value: any, ttlSeconds = 300): void {
    try {
      this.pageCache.set(key, value, ttlSeconds);
    } catch {
      // If maxKeys reached, flush oldest/all to keep memory bounded
      this.pageCache.flushAll();
      try {
        this.pageCache.set(key, value, ttlSeconds);
      } catch {
        // ignore
      }
    }
  }

  public invalidateCaches(profileId?: number): void {
    this.pageCache.flushAll();
    if (profileId !== undefined) {
      this.genreCache.del(`genres:${profileId}`);
      for (const k of this.countCache.keys()) {
        if (k.startsWith(`${profileId}:`)) {
          this.countCache.del(k);
        }
      }
    } else {
      this.countCache.flushAll();
      this.genreCache.flushAll();
    }
  }

  public async getGenreTitleMap(profileId: number): Promise<Map<string, string>> {
    const cacheKey = `genres:${profileId}`;
    const cached = this.genreCache.get<Map<string, string>>(cacheKey);
    if (cached) return cached;

    const map = new Map<string, string>();
    try {
      const genres = await Genre.findAll({
        where: { profileId },
        raw: true,
      });
      const prefix = `${profileId}_`;
      for (const g of genres as any[]) {
        const title = String(g.title || "").trim();
        if (!title) continue;
        const type = String(g.type || "");
        let rawId = String(g.id || "");
        if (prefix && rawId.startsWith(prefix)) rawId = rawId.slice(prefix.length);
        if (type && rawId.startsWith(`${type}_`)) rawId = rawId.slice(type.length + 1);
        map.set(`${type}:${rawId}`, title);
        if (!map.has(rawId)) map.set(rawId, title);
      }
      this.genreCache.set(cacheKey, map);
    } catch {
      // Ignore on fresh/uninitialized DB
    }
    return map;
  }

  public async getCatalogCount(
    profileId: number,
    mediaType: "movie" | "series",
    allowAdult = true
  ): Promise<number> {
    const key = `${profileId}:${mediaType}:${allowAdult ? "all" : "safe"}`;
    const cached = this.countCache.get<number>(key);
    if (cached !== undefined) return cached;

    if (await this.isAvailable()) {
      try {
        const filters = [`profileId = ${profileId}`, `mediaType = "${mediaType}"`];
        if (!allowAdult) filters.push("isAdult = false");
        const res = await fetch(`${this.baseUrl}/indexes/${INDEX_NAME}/search`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify({ q: "", filter: filters, limit: 0 }),
          signal: AbortSignal.timeout(1500),
        });
        if (res.ok) {
          const json: any = await res.json();
          const meiliCount = Number(json.estimatedTotalHits ?? json.totalHits ?? 0);
          if (meiliCount > 0) {
            this.countCache.set(key, meiliCount);
            return meiliCount;
          }
        }
      } catch {
        // Fallback to SQLite count
      }
    }

    const where: any = { profileId, mediaType };
    if (!allowAdult) where.isAdult = false;
    const count = await CatalogItem.count({ where });
    this.countCache.set(key, count);
    return count;
  }

  public async isAvailable(): Promise<boolean> {
    const now = Date.now();
    if (now - this.availableCache.checkedAt < 15_000) {
      return this.availableCache.ok;
    }
    try {
      const res = await fetch(`${this.baseUrl}/health`, {
        signal: AbortSignal.timeout(1200),
      });
      const ok = res.ok;
      this.availableCache = { ok, checkedAt: now };
      if (ok && !this.indexConfigured) {
        this.ensureIndexConfigured().catch(() => {});
      }
      return ok;
    } catch {
      this.availableCache = { ok: false, checkedAt: now };
      return false;
    }
  }

  public async ensureIndexConfigured(): Promise<void> {
    if (this.indexConfigured) return;
    try {
      // Create catalog index if missing
      await fetch(`${this.baseUrl}/indexes`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ uid: INDEX_NAME, primaryKey: "docId" }),
        signal: AbortSignal.timeout(3000),
      });

      await fetch(`${this.baseUrl}/indexes/${INDEX_NAME}/settings`, {
        method: "PATCH",
        headers: this.headers(),
        body: JSON.stringify({
          searchableAttributes: ["title", "categoryName"],
          filterableAttributes: ["profileId", "mediaType", "categoryId", "isAdult", "externalId"],
          sortableAttributes: ["addedOrder", "title"],
          pagination: { maxTotalHits: 1000000 },
        }),
        signal: AbortSignal.timeout(3000),
      });

      // Create channels index if missing
      await fetch(`${this.baseUrl}/indexes`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ uid: CHANNELS_INDEX_NAME, primaryKey: "docId" }),
        signal: AbortSignal.timeout(3000),
      });

      await fetch(`${this.baseUrl}/indexes/${CHANNELS_INDEX_NAME}/settings`, {
        method: "PATCH",
        headers: this.headers(),
        body: JSON.stringify({
          searchableAttributes: ["name", "categoryName"],
          filterableAttributes: ["profileId", "tv_genre_id", "censored", "id"],
          sortableAttributes: ["name", "number"],
          pagination: { maxTotalHits: 1000000 },
        }),
        signal: AbortSignal.timeout(3000),
      });

      this.indexConfigured = true;
      logger.info(
        `[SearchEngine] Meilisearch indexes configured (${INDEX_NAME}, ${CHANNELS_INDEX_NAME}).`
      );
    } catch (err) {
      logger.warn(`[SearchEngine] Failed to configure Meilisearch index: ${err}`);
    }
  }

  public async upsertItems(
    items: Array<{
      profileId: number;
      mediaType: "movie" | "series";
      externalId: string;
      categoryId: string;
      title: string;
      addedOrder: number;
      isAdult: boolean;
      data: any;
    }>
  ): Promise<void> {
    if (!items || items.length === 0) return;
    if (!(await this.isAvailable())) return;

    const genreMaps = new Map<number, Map<string, string>>();
    for (const pid of new Set(items.map((i) => i.profileId))) {
      genreMaps.set(pid, await this.getGenreTitleMap(pid));
    }

    const docs: MeiliCatalogDoc[] = items.map((item) => {
      const catId = String(item.categoryId);
      const gMap = genreMaps.get(item.profileId);
      const resolvedCatName =
        (item.data?.category_name ? String(item.data.category_name).trim() : "") ||
        gMap?.get(`${item.mediaType}:${catId}`) ||
        gMap?.get(catId) ||
        undefined;
      return {
        docId: `${item.profileId}_${item.mediaType}_${item.externalId}`,
        profileId: item.profileId,
        mediaType: item.mediaType,
        externalId: item.externalId,
        categoryId: catId,
        categoryName: resolvedCatName,
        title: item.title,
        addedOrder: Number(item.addedOrder) || 0,
        isAdult: Boolean(item.isAdult),
        data: item.data,
      };
    });

    const CHUNK = 1000;
    for (let i = 0; i < docs.length; i += CHUNK) {
      const slice = docs.slice(i, i + CHUNK);
      try {
        await fetch(`${this.baseUrl}/indexes/${INDEX_NAME}/documents`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify(slice),
          signal: AbortSignal.timeout(5000),
        });
      } catch (err) {
        logger.warn(`[SearchEngine] Meilisearch upsert failed: ${err}`);
        break;
      }
    }
  }

  public async upsertChannels(
    channels: Array<{
      id: string;
      name: string;
      cmd: string;
      logo?: string;
      tv_genre_id?: string;
      censored?: string;
      number?: number | null;
      profileId?: number | null;
    }>
  ): Promise<void> {
    if (!channels || channels.length === 0) return;
    if (!(await this.isAvailable())) return;
    await this.ensureIndexConfigured();

    const genreMaps = new Map<number, Map<string, string>>();
    for (const ch of channels) {
      const pid = ch.profileId !== undefined && ch.profileId !== null ? Number(ch.profileId) : 0;
      if (!genreMaps.has(pid)) {
        genreMaps.set(pid, await this.getGenreTitleMap(pid));
      }
    }

    const docs = channels.map((ch) => {
      const profileId = ch.profileId !== undefined && ch.profileId !== null ? Number(ch.profileId) : 0;
      const prefix = profileId > 0 ? `${profileId}_` : "";
      const rawId = prefix && String(ch.id).startsWith(prefix)
        ? String(ch.id).slice(prefix.length)
        : String(ch.id);
      const genreId = ch.tv_genre_id !== undefined && ch.tv_genre_id !== null ? String(ch.tv_genre_id) : "";
      const gMap = genreMaps.get(profileId);
      const categoryName = genreId
        ? gMap?.get(`channel:${genreId}`) || gMap?.get(genreId) || undefined
        : undefined;
      return {
        docId: `${profileId}_${rawId}`,
        id: rawId,
        profileId,
        name: String(ch.name || ""),
        cmd: String(ch.cmd || ""),
        logo: ch.logo ? String(ch.logo) : "",
        tv_genre_id: genreId,
        categoryName,
        censored: ch.censored !== undefined && ch.censored !== null ? String(ch.censored) : "0",
        number: ch.number !== undefined && ch.number !== null ? Number(ch.number) : 0,
      };
    });

    const CHUNK = 1000;
    for (let i = 0; i < docs.length; i += CHUNK) {
      const slice = docs.slice(i, i + CHUNK);
      try {
        await fetch(`${this.baseUrl}/indexes/${CHANNELS_INDEX_NAME}/documents`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify(slice),
          signal: AbortSignal.timeout(5000),
        });
      } catch (err) {
        logger.warn(`[SearchEngine] Meilisearch channels upsert failed: ${err}`);
        break;
      }
    }
  }

  public async deleteChannelsByProfile(profileId: number): Promise<void> {
    if (!(await this.isAvailable())) return;
    try {
      await fetch(`${this.baseUrl}/indexes/${CHANNELS_INDEX_NAME}/documents/delete`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ filter: `profileId = ${profileId}` }),
        signal: AbortSignal.timeout(3000),
      });
    } catch (err) {
      logger.warn(`[SearchEngine] Meilisearch deleteChannelsByProfile failed: ${err}`);
    }
  }

  public async deleteByProfile(profileId: number): Promise<void> {
    this.invalidateCaches(profileId);
    if (!(await this.isAvailable())) return;
    try {
      await fetch(`${this.baseUrl}/indexes/${INDEX_NAME}/documents/delete`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({ filter: `profileId = ${profileId}` }),
        signal: AbortSignal.timeout(3000),
      });
      await this.deleteChannelsByProfile(profileId);
    } catch (err) {
      logger.warn(`[SearchEngine] Meilisearch deleteByProfile failed: ${err}`);
    }
  }

  public async getStats(): Promise<{
    available: boolean;
    prefix: string;
    catalogIndex: string;
    channelsIndex: string;
    numberOfDocuments: number;
    numberOfChannels: number;
  }> {
    if (!(await this.isAvailable())) {
      return {
        available: false,
        prefix: INDEX_PREFIX,
        catalogIndex: INDEX_NAME,
        channelsIndex: CHANNELS_INDEX_NAME,
        numberOfDocuments: 0,
        numberOfChannels: 0,
      };
    }
    try {
      const [catRes, chRes] = await Promise.all([
        fetch(`${this.baseUrl}/indexes/${INDEX_NAME}/stats`, {
          headers: this.headers(),
          signal: AbortSignal.timeout(1500),
        }),
        fetch(`${this.baseUrl}/indexes/${CHANNELS_INDEX_NAME}/stats`, {
          headers: this.headers(),
          signal: AbortSignal.timeout(1500),
        }),
      ]);
      const catJson: any = catRes.ok ? await catRes.json() : {};
      const chJson: any = chRes.ok ? await chRes.json() : {};
      return {
        available: true,
        prefix: INDEX_PREFIX,
        catalogIndex: INDEX_NAME,
        channelsIndex: CHANNELS_INDEX_NAME,
        numberOfDocuments: Number(catJson?.numberOfDocuments || 0),
        numberOfChannels: Number(chJson?.numberOfDocuments || 0),
      };
    } catch {
      return {
        available: false,
        prefix: INDEX_PREFIX,
        catalogIndex: INDEX_NAME,
        channelsIndex: CHANNELS_INDEX_NAME,
        numberOfDocuments: 0,
        numberOfChannels: 0,
      };
    }
  }

  /**
   * Keyset-paginated background sync from SQLite catalog_items -> Meilisearch.
   * Yields immediately whenever user traffic is active.
   */
  public async syncFromSqliteInBackground(
    isIdleFn: () => boolean
  ): Promise<{ indexed: number; done: boolean }> {
    if (this.isBackfillingMeili) return { indexed: 0, done: false };
    if (!(await this.isAvailable())) return { indexed: 0, done: false };
    await this.ensureIndexConfigured();

    this.isBackfillingMeili = true;
    let indexed = 0;
    let done = false;

    try {
      const stateRow = await SystemConfig.findByPk(CATALOG_SYNC_KEY);
      let lastId = Number(stateRow?.value?.lastId || 0);
      const maxIdRow: any = await sequelize.query(
        "SELECT COALESCE(MAX(id), 0) AS maxId FROM catalog_items;",
        { type: QueryTypes.SELECT }
      );
      const maxId = Number(maxIdRow?.[0]?.maxId || 0);

      if (lastId >= maxId) {
        done = true;
      } else {
        const BATCH = 1000;
        let batchesThisRun = 0;
        const MAX_BATCHES_PER_RUN = 15; // ~15k docs per idle tick to keep RAM/CPU low

        while (lastId < maxId && batchesThisRun < MAX_BATCHES_PER_RUN) {
          if (!isIdleFn()) {
            logger.info("[SearchEngine] Pausing Meilisearch backfill — user traffic active");
            break;
          }

          const rows = await CatalogItem.findAll({
            where: { id: { [Op.gt]: lastId } },
            order: [["id", "ASC"]],
            limit: BATCH,
            raw: true,
          });

          if (rows.length === 0) {
            done = true;
            break;
          }

          const parsed = rows.map((r: any) => ({
            profileId: Number(r.profileId),
            mediaType: r.mediaType as "movie" | "series",
            externalId: String(r.externalId),
            categoryId: String(r.categoryId),
            title: String(r.title || ""),
            addedOrder: Number(r.addedOrder) || 0,
            isAdult: Boolean(r.isAdult),
            data: typeof r.data === "string" ? JSON.parse(r.data) : r.data,
          }));

          await this.upsertItems(parsed);
          lastId = Number((rows[rows.length - 1] as any).id);
          indexed += rows.length;
          batchesThisRun++;

          await SystemConfig.upsert({
            key: CATALOG_SYNC_KEY,
            value: { lastId },
          });

          if (lastId >= maxId) {
            done = true;
            break;
          }

          await new Promise((r) => setTimeout(r, 150));
        }

        if (indexed > 0) {
          logger.info(
            `[SearchEngine] Indexed ${indexed} catalog items into ${INDEX_NAME} (lastId=${lastId}/${maxId}, done=${done})`
          );
        }
      }

      // Also sync channels into Meilisearch if idle
      let channelsDone = false;
      if (isIdleFn()) {
        const chRes = await this.syncChannelsFromSqliteInBackground(isIdleFn);
        channelsDone = chRes.done;
      }

      if (done && channelsDone) {
        await this.clearSqliteCacheTablesIfSynced();
      }

      return { indexed, done };
    } catch (err) {
      logger.warn(`[SearchEngine] Meilisearch background sync error: ${err}`);
      return { indexed, done: false };
    } finally {
      this.isBackfillingMeili = false;
    }
  }

  public async syncChannelsFromSqliteInBackground(
    isIdleFn: () => boolean
  ): Promise<{ indexed: number; done: boolean }> {
    if (this.isBackfillingChannels) return { indexed: 0, done: false };
    if (!(await this.isAvailable())) return { indexed: 0, done: false };
    await this.ensureIndexConfigured();

    this.isBackfillingChannels = true;
    let indexed = 0;
    let done = false;

    try {
      const stateRow = await SystemConfig.findByPk(CHANNELS_SYNC_KEY);
      let lastId = stateRow?.value?.lastId ? String(stateRow.value.lastId) : "";
      const maxIdRow: any = await sequelize.query(
        "SELECT COALESCE(MAX(id), '') AS maxId FROM channels;",
        { type: QueryTypes.SELECT }
      );
      const maxId = String(maxIdRow?.[0]?.maxId || "");

      if (!maxId || (lastId && lastId >= maxId)) {
        return { indexed: 0, done: true };
      }

      const BATCH = 1000;
      let batchesThisRun = 0;
      const MAX_BATCHES_PER_RUN = 15;

      while (batchesThisRun < MAX_BATCHES_PER_RUN) {
        if (!isIdleFn()) {
          logger.info("[SearchEngine] Pausing Meilisearch channels backfill — user traffic active");
          break;
        }

        const rows = await Channel.findAll({
          where: lastId ? { id: { [Op.gt]: lastId } } : {},
          order: [["id", "ASC"]],
          limit: BATCH,
          raw: true,
        });

        if (rows.length === 0) {
          done = true;
          break;
        }

        await this.upsertChannels(rows as any[]);
        lastId = String((rows[rows.length - 1] as any).id);
        indexed += rows.length;
        batchesThisRun++;

        await SystemConfig.upsert({
          key: CHANNELS_SYNC_KEY,
          value: { lastId },
        });

        if (lastId >= maxId) {
          done = true;
          break;
        }

        await new Promise((r) => setTimeout(r, 150));
      }

      if (indexed > 0) {
        logger.info(
          `[SearchEngine] Indexed ${indexed} channels into ${CHANNELS_INDEX_NAME} (lastId=${lastId}, done=${done})`
        );
      }
      return { indexed, done };
    } catch (err) {
      logger.warn(`[SearchEngine] Meilisearch channels background sync error: ${err}`);
      return { indexed, done: false };
    } finally {
      this.isBackfillingChannels = false;
    }
  }

  public async searchChannels(params: {
    profileId: number;
    search?: string;
    genreId?: string;
    allowAdult?: boolean;
    page?: number;
    limit?: number;
  }): Promise<{ items: any[]; total: number; engine: "meilisearch" | "sqlite" }> {
    const {
      profileId,
      search = "",
      genreId,
      allowAdult = true,
      page = 1,
      limit = 500,
    } = params;

    const cleanSearch = String(search || "").trim();

    if (await this.isAvailable()) {
      try {
        const filters: string[] = [`profileId = ${profileId}`];
        if (!allowAdult) filters.push(`censored != "1"`);
        if (genreId && genreId !== "*" && genreId !== "0") {
          filters.push(`tv_genre_id = "${String(genreId).replace(/"/g, '\\"')}"`);
        }

        const res = await fetch(`${this.baseUrl}/indexes/${CHANNELS_INDEX_NAME}/search`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify({
            q: cleanSearch,
            filter: filters,
            sort: ["name:asc"],
            page: Math.max(1, page),
            hitsPerPage: limit,
          }),
          signal: AbortSignal.timeout(2000),
        });

        if (res.ok) {
          const json: any = await res.json();
          const total = Number(json.totalHits ?? json.estimatedTotalHits ?? 0);
          const hits = Array.isArray(json.hits) ? json.hits : [];
          if (total > 0 || cleanSearch.length > 0) {
            return { items: hits, total, engine: "meilisearch" };
          }
        }
      } catch (err) {
        logger.debug(`[SearchEngine] Meilisearch channels query fallback to SQLite: ${err}`);
      }
    }

    const where: any = { profileId };
    if (!allowAdult) where.censored = { [Op.ne]: "1" };
    if (genreId && genreId !== "*" && genreId !== "0") {
      where.tv_genre_id = String(genreId);
    }
    if (cleanSearch) {
      where.name = { [Op.like]: `%${cleanSearch}%` };
    }
    const offset = (Math.max(1, page) - 1) * limit;
    const { count, rows } = await Channel.findAndCountAll({
      where,
      order: [["name", "ASC"]],
      limit,
      offset,
      raw: true,
    });
    return { items: rows, total: count, engine: "sqlite" };
  }

  public async searchCatalog(params: CatalogSearchParams): Promise<CatalogSearchResult> {
    const {
      profileId,
      mediaType,
      categoryId,
      allowAdult,
      search,
      sort,
      page,
      limit,
    } = params;

    const cleanSearch = search ? String(search).trim() : "";

    // 1. Try Meilisearch first (sub-10ms, zero SQLite lock contention)
    if (await this.isAvailable()) {
      try {
        const filters: string[] = [`profileId = ${profileId}`];
        if (mediaType) filters.push(`mediaType = "${mediaType}"`);
        if (!allowAdult) filters.push(`isAdult = false`);
        if (categoryId && categoryId !== "*" && categoryId !== "0") {
          filters.push(`categoryId = "${String(categoryId).replace(/"/g, '\\"')}"`);
        }

        const sortArr =
          sort === "alphabetic"
            ? ["title:asc"]
            : sort === "oldest"
              ? ["addedOrder:asc"]
              : ["addedOrder:desc"];

        const body: any = {
          q: cleanSearch,
          filter: filters,
          sort: sortArr,
          page: Math.max(1, page),
          hitsPerPage: limit,
        };

        const res = await fetch(`${this.baseUrl}/indexes/${INDEX_NAME}/search`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(2000),
        });

        if (res.ok) {
          const json: any = await res.json();
          const total = Number(json.totalHits ?? json.estimatedTotalHits ?? 0);
          const hits = Array.isArray(json.hits) ? json.hits : [];
          // Only trust Meilisearch when it actually has documents for this query or index is populated
          if (total > 0 || cleanSearch.length > 0) {
            return {
              items: hits.map((h: any) => h.data),
              total,
              engine: "meilisearch",
            };
          }
        }
      } catch (err) {
        logger.debug(`[SearchEngine] Meilisearch query fallback to SQLite: ${err}`);
      }
    }

    // 2. SQLite FTS5 / Indexed Fallback
    const offset = (Math.max(1, page) - 1) * limit;
    const ftsQuery = cleanSearch ? sanitizeFtsQuery(cleanSearch) : "";

    if (ftsQuery) {
      try {
        const conditions: string[] = [
          "ci.profileId = :profileId",
          "ci.id IN (SELECT rowid FROM catalog_fts WHERE catalog_fts MATCH :ftsQuery)",
        ];
        const replacements: any = {
          profileId,
          ftsQuery,
          limit,
          offset,
        };
        if (mediaType) {
          conditions.push("ci.mediaType = :mediaType");
          replacements.mediaType = mediaType;
        }
        if (!allowAdult) {
          conditions.push("ci.isAdult = 0");
        }
        if (categoryId && categoryId !== "*" && categoryId !== "0") {
          conditions.push("ci.categoryId = :categoryId");
          replacements.categoryId = String(categoryId);
        }

        const whereSql = conditions.join(" AND ");
        const orderSql =
          sort === "alphabetic"
            ? "ci.title ASC"
            : sort === "oldest"
              ? "ci.addedOrder ASC"
              : "ci.addedOrder DESC";

        const [countRows, dataRows] = await Promise.all([
          sequelize.query<{ cnt: number }>(
            `SELECT COUNT(*) AS cnt FROM catalog_items ci WHERE ${whereSql};`,
            { replacements, type: QueryTypes.SELECT }
          ),
          sequelize.query<{ data: string }>(
            `SELECT ci.data FROM catalog_items ci WHERE ${whereSql} ORDER BY ${orderSql} LIMIT :limit OFFSET :offset;`,
            { replacements, type: QueryTypes.SELECT }
          ),
        ]);

        const total = Number(countRows?.[0]?.cnt || 0);
        const items = dataRows.map((r) =>
          typeof r.data === "string" ? JSON.parse(r.data) : r.data
        );
        return { items, total, engine: "sqlite-fts5" };
      } catch (err) {
        logger.debug(`[SearchEngine] FTS5 fallback to LIKE: ${err}`);
      }
    }

    // Standard indexed browse (no search term) or last-resort LIKE
    const where: any = { profileId };
    if (mediaType) where.mediaType = mediaType;
    if (!allowAdult) where.isAdult = false;
    if (categoryId && categoryId !== "*" && categoryId !== "0") {
      where.categoryId = String(categoryId);
    }
    if (cleanSearch) {
      where.title = { [Op.like]: `%${cleanSearch}%` };
    }

    const order: any =
      sort === "alphabetic"
        ? [["title", "ASC"]]
        : sort === "oldest"
          ? [["addedOrder", "ASC"]]
          : [["addedOrder", "DESC"]];

    const { count, rows } = await CatalogItem.findAndCountAll({
      where,
      order,
      limit,
      offset,
    });

    return {
      items: rows.map((r) => r.data),
      total: count,
      engine: "sqlite",
    };
  }

  public async getAllChannels(profileId?: number): Promise<any[]> {
    if (!(await this.isAvailable())) return [];
    const results: any[] = [];
    const PAGE_SIZE = 5000;
    let offset = 0;

    try {
      while (true) {
        const body: any = { limit: PAGE_SIZE, offset };
        if (profileId !== undefined) {
          body.filter = `profileId = ${profileId}`;
        }
        const res = await fetch(`${this.baseUrl}/indexes/${CHANNELS_INDEX_NAME}/documents/fetch`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(4000),
        });
        if (!res.ok) break;
        const json: any = await res.json();
        const batch = Array.isArray(json.results) ? json.results : [];
        if (batch.length === 0) break;
        results.push(...batch);
        offset += batch.length;
        if (batch.length < PAGE_SIZE || results.length >= Number(json.total || 0)) {
          break;
        }
      }
    } catch (err) {
      logger.warn(`[SearchEngine] getAllChannels failed: ${err}`);
      return [];
    }
    return results;
  }

  public async findChannel(idOrCmd: string, profileId?: number): Promise<any | null> {
    if (!idOrCmd || !(await this.isAvailable())) return null;
    try {
      const filters: string[] = [];
      if (profileId !== undefined) filters.push(`profileId = ${profileId}`);
      const cleanId = String(idOrCmd).replace(new RegExp(`^${profileId}_`), "");
      const res = await fetch(`${this.baseUrl}/indexes/${CHANNELS_INDEX_NAME}/search`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          q: "",
          filter: [...filters, `id = "${cleanId.replace(/"/g, '\\"')}"`],
          limit: 1,
        }),
        signal: AbortSignal.timeout(1500),
      });
      if (res.ok) {
        const json: any = await res.json();
        if (Array.isArray(json.hits) && json.hits.length > 0) {
          return json.hits[0];
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  public async getExistingCatalogKeys(
    profileId: number,
    externalIds: string[]
  ): Promise<Set<string>> {
    const existing = new Set<string>();
    if (!externalIds || externalIds.length === 0 || !(await this.isAvailable())) {
      return existing;
    }
    try {
      const CHUNK = 200;
      for (let i = 0; i < externalIds.length; i += CHUNK) {
        const slice = externalIds.slice(i, i + CHUNK);
        const idsList = slice.map((id) => `"${String(id).replace(/"/g, '\\"')}"`).join(", ");
        const res = await fetch(`${this.baseUrl}/indexes/${INDEX_NAME}/documents/fetch`, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify({
            filter: `profileId = ${profileId} AND externalId IN [${idsList}]`,
            fields: ["mediaType", "externalId"],
            limit: slice.length * 2,
          }),
          signal: AbortSignal.timeout(2500),
        });
        if (!res.ok) continue;
        const json: any = await res.json();
        for (const doc of json.results || []) {
          if (doc?.mediaType && doc?.externalId) {
            existing.add(`${doc.mediaType}:${doc.externalId}`);
          }
        }
      }
    } catch (err) {
      logger.debug(`[SearchEngine] getExistingCatalogKeys fallback: ${err}`);
    }
    return existing;
  }

  public async clearSqliteCacheTablesIfSynced(): Promise<{
    clearedCatalog: boolean;
    clearedChannels: boolean;
  }> {
    if (!(await this.isAvailable())) {
      return { clearedCatalog: false, clearedChannels: false };
    }
    const stats = await this.getStats();
    let clearedCatalog = false;
    let clearedChannels = false;

    try {
      if (stats.numberOfDocuments > 0) {
        const [{ cnt }] = (await sequelize.query(
          "SELECT COUNT(*) AS cnt FROM catalog_items;",
          { type: QueryTypes.SELECT }
        )) as any;
        if (Number(cnt) > 0) {
          await sequelize.query("DELETE FROM `catalog_items`;");
          await sequelize.query("DELETE FROM `catalog_fts`;").catch(() => {});
          clearedCatalog = true;
          logger.info(`[SearchEngine] Cleared ${cnt} synced rows from SQLite catalog_items.`);
        }
      }
      if (stats.numberOfChannels > 0) {
        const [{ cnt }] = (await sequelize.query(
          "SELECT COUNT(*) AS cnt FROM channels;",
          { type: QueryTypes.SELECT }
        )) as any;
        if (Number(cnt) > 0) {
          await sequelize.query("DELETE FROM `channels`;");
          clearedChannels = true;
          logger.info(`[SearchEngine] Cleared ${cnt} synced rows from SQLite channels.`);
        }
      }
    } catch (err) {
      logger.warn(`[SearchEngine] clearSqliteCacheTablesIfSynced error: ${err}`);
    }
    return { clearedCatalog, clearedChannels };
  }

  public async findCatalogRowsLike(params: {
    profileId: number;
    mediaType?: "movie" | "series";
    categoryIds?: string[];
    allowAdult?: boolean;
    search?: string;
    externalId?: string;
    limit?: number;
  }): Promise<any[]> {
    if (!(await this.isAvailable())) return [];
    try {
      const filters: string[] = [`profileId = ${params.profileId}`];
      if (params.mediaType) filters.push(`mediaType = "${params.mediaType}"`);
      if (params.allowAdult === false) filters.push("isAdult = false");
      if (params.externalId) {
        filters.push(`externalId = "${String(params.externalId).replace(/"/g, '\\"')}"`);
      }
      if (params.categoryIds && params.categoryIds.length > 0) {
        const list = params.categoryIds
          .map((id) => `"${String(id).replace(/"/g, '\\"')}"`)
          .join(", ");
        filters.push(`categoryId IN [${list}]`);
      }

      const res = await fetch(`${this.baseUrl}/indexes/${INDEX_NAME}/search`, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          q: params.search ? String(params.search).trim() : "",
          filter: filters,
          sort: ["addedOrder:desc"],
          limit: params.limit || 60,
        }),
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) return [];
      const json: any = await res.json();
      return (json.hits || []).map((h: any) => ({
        profileId: h.profileId,
        mediaType: h.mediaType,
        externalId: h.externalId,
        categoryId: h.categoryId,
        categoryName: h.categoryName,
        title: h.title,
        addedOrder: h.addedOrder,
        isAdult: h.isAdult,
        data: h.data,
      }));
    } catch {
      return [];
    }
  }

  public async quickSearch(params: {
    profileId: number;
    q: string;
    allowAdult: boolean;
    allowedChannelGroups?: string[];
    limit?: number;
    mediaType?: "movie" | "series" | "tv";
    preferredLanguage?: string;
  }): Promise<{
    items: Array<{
      id: string;
      title: string;
      year: string | null;
      mediaType: "movie" | "series" | "tv";
      categoryId: string;
      categoryName: string;
      quality: string | null;
      poster: string | null;
      logo: string | null;
      rating: string | null;
      rawData: any;
    }>;
    processingTimeMs: number;
    engine: "meilisearch" | "sqlite";
  }> {
    const cleanQ = String(params.q || "").trim();
    const limit = Math.min(Math.max(1, params.limit || 12), 30);
    if (!cleanQ) {
      return { items: [], processingTimeMs: 0, engine: "meilisearch" };
    }

    const genreMap = await this.getGenreTitleMap(params.profileId);

    if (await this.isAvailable()) {
      try {
        const scopedMediaType = params.mediaType;
        const includeCatalog = !scopedMediaType || scopedMediaType === "movie" || scopedMediaType === "series";
        const includeChannels = !scopedMediaType || scopedMediaType === "tv";

        const catFilters = [`profileId = ${params.profileId}`];
        if (!params.allowAdult) catFilters.push("isAdult = false");
        if (scopedMediaType === "movie" || scopedMediaType === "series") {
          catFilters.push(`mediaType = "${scopedMediaType}"`);
        }

        const chFilters = [`profileId = ${params.profileId}`];
        if (!params.allowAdult) chFilters.push('censored != "1"');

        const prefLang = String(params.preferredLanguage || "").trim().toLowerCase();
        const fetchMultiplier = prefLang ? 3 : 1;

        const catalogLimit =
          scopedMediaType === "movie" || scopedMediaType === "series"
            ? Math.min(limit * fetchMultiplier, 40)
            : Math.max(8, Math.ceil(limit * 0.75 * fetchMultiplier));
        const channelLimit =
          scopedMediaType === "tv"
            ? Math.min(limit * fetchMultiplier, 40)
            : Math.max(4, Math.ceil(limit * 0.35 * fetchMultiplier));

        const [catRes, chRes] = await Promise.all([
          includeCatalog
            ? fetch(`${this.baseUrl}/indexes/${INDEX_NAME}/search`, {
                method: "POST",
                headers: this.headers(),
                body: JSON.stringify({
                  q: cleanQ,
                  filter: catFilters,
                  sort: ["addedOrder:desc"],
                  limit: catalogLimit,
                }),
                signal: AbortSignal.timeout(2000),
              })
            : Promise.resolve(null),
          includeChannels
            ? fetch(`${this.baseUrl}/indexes/${CHANNELS_INDEX_NAME}/search`, {
                method: "POST",
                headers: this.headers(),
                body: JSON.stringify({
                  q: cleanQ,
                  filter: chFilters,
                  limit: channelLimit,
                }),
                signal: AbortSignal.timeout(2000),
              })
            : Promise.resolve(null),
        ]);

        const catJson: any = catRes && catRes.ok ? await catRes.json() : { hits: [] };
        const chJson: any = chRes && chRes.ok ? await chRes.json() : { hits: [] };

        const catalogHits = Array.isArray(catJson.hits) ? catJson.hits : [];
        const channelHits = Array.isArray(chJson.hits) ? chJson.hits : [];

        const catalogItems = catalogHits.map((h: any) => {
          const d = (h.data && typeof h.data === "object" ? h.data : {}) as Record<string, any>;
          const catId = String(h.categoryId ?? d.category_id ?? "");
          const mediaType: "movie" | "series" =
            h.mediaType === "series" || d.is_series == 1 || d.is_series === "1"
              ? "series"
              : "movie";
          const title = String(h.title || d.name || d.title || "").trim();
          const categoryName =
            String(h.categoryName || "").trim() ||
            String(d.category_name || "").trim() ||
            genreMap.get(`${mediaType}:${catId}`) ||
            genreMap.get(catId) ||
            "";
          const rawRating = d.rating_imdb || d.rating_kinopoisk || null;
          const ratingStr =
            rawRating !== null && rawRating !== undefined && String(rawRating).trim() !== "" && Number(rawRating) > 0
              ? String(rawRating).trim()
              : null;
          const yearRaw = d.year ? String(d.year).trim() : "";
          const year = yearRaw && yearRaw !== "0" ? yearRaw : null;
          const poster = d.screenshot_uri ? String(d.screenshot_uri).trim() : null;

          return {
            id: String(h.externalId || d.id || ""),
            title,
            year,
            mediaType,
            categoryId: catId,
            categoryName,
            quality: extractQualityTag(title, categoryName),
            poster,
            logo: null,
            rating: ratingStr,
            rawData: { ...d, is_series: mediaType === "series" ? 1 : 0 },
          };
        });

        const ADULT_CHANNEL_RE = /\b(adult|xxx|18\+|for\s*adults|porn|erotic)\b/i;

        const channelItems = channelHits
          .map((ch: any) => {
            const genreId = String(ch.tv_genre_id || "");
            const categoryName =
              String(ch.categoryName || "").trim() ||
              genreMap.get(`channel:${genreId}`) ||
              genreMap.get(genreId) ||
              "Live TV";
            const title = String(ch.name || "").trim();
            if (!params.allowAdult && (String(ch.censored) === "1" || ADULT_CHANNEL_RE.test(categoryName) || ADULT_CHANNEL_RE.test(title))) {
              return null;
            }
            const logo = ch.logo ? String(ch.logo).trim() : null;
            return {
              id: String(ch.id || ""),
              title,
              year: null,
              mediaType: "tv" as const,
              categoryId: genreId,
              categoryName,
              quality: extractQualityTag(title, categoryName),
              poster: logo,
              logo,
              rating: null,
              rawData: ch,
            };
          })
          .filter((c: any): c is NonNullable<typeof c> => c !== null);

        const sortByPrefLang = (list: any[]): any[] => {
          if (!prefLang) return list;
          const matchesLang = (item: any) => {
            const cat = String(item?.categoryName || "").toLowerCase();
            const ttl = String(item?.title || "").toLowerCase();
            return cat.includes(prefLang) || ttl.includes(prefLang);
          };
          return [...list].sort((a, b) => Number(matchesLang(b)) - Number(matchesLang(a)));
        };

        const rankedCatalog = sortByPrefLang(catalogItems);
        const rankedChannels = sortByPrefLang(channelItems);

        // Interleave/combine keeping catalog matches first and TV matches visible when unscoped
        const combined =
          params.mediaType === "movie" || params.mediaType === "series"
            ? rankedCatalog.slice(0, limit)
            : params.mediaType === "tv"
              ? rankedChannels.slice(0, limit)
              : [
                  ...rankedCatalog.slice(0, Math.max(6, limit - Math.min(rankedChannels.length, 4))),
                  ...rankedChannels.slice(0, 4),
                ].slice(0, limit);

        const processingTimeMs = Math.max(
          Number(catJson.processingTimeMs || 0),
          Number(chJson.processingTimeMs || 0)
        );

        return { items: combined, processingTimeMs, engine: "meilisearch" };
      } catch (err) {
        logger.debug(`[SearchEngine] quickSearch fallback to SQLite: ${err}`);
      }
    }

    // Minimal SQLite fallback if Meilisearch is down
    if (params.mediaType === "tv") {
      const ADULT_CHANNEL_RE = /\b(adult|xxx|18\+|for\s*adults|porn|erotic)\b/i;
      const chWhere: any = {
        profileId: params.profileId,
        name: { [Op.like]: `%${cleanQ}%` },
      };
      if (!params.allowAdult) {
        chWhere.censored = { [Op.ne]: "1" };
      }
      const chRows = await Channel.findAll({
        where: chWhere,
        limit: params.allowAdult ? limit : limit * 2,
      });
      return {
        items: chRows
          .map((ch) => {
            const genreId = String(ch.tv_genre_id || "");
            const categoryName = genreMap.get(`channel:${genreId}`) || "";
            const name = String(ch.name || "").trim();
            if (!params.allowAdult && (ADULT_CHANNEL_RE.test(categoryName) || ADULT_CHANNEL_RE.test(name))) {
              return null;
            }
            return {
              id: String(ch.id),
              title: name,
              year: null,
              mediaType: "tv" as const,
              categoryId: genreId,
              categoryName,
              quality: extractQualityTag(name, categoryName),
              poster: null,
              logo: ch.logo ? String(ch.logo).trim() : null,
              rating: null,
              rawData: {
                id: ch.id,
                name: ch.name,
                cmd: ch.cmd,
                logo: ch.logo,
                tv_genre_id: ch.tv_genre_id,
                censored: ch.censored,
                number: ch.number,
                profileId: ch.profileId,
              },
            };
          })
          .filter((c): c is NonNullable<typeof c> => c !== null)
          .slice(0, limit),
        processingTimeMs: 0,
        engine: "sqlite",
      };
    }

    const where: any = {
      profileId: params.profileId,
      title: { [Op.like]: `%${cleanQ}%` },
    };
    if (!params.allowAdult) where.isAdult = false;
    if (params.mediaType === "movie" || params.mediaType === "series") {
      where.mediaType = params.mediaType;
    }
    const rows = await CatalogItem.findAll({
      where,
      order: [["addedOrder", "DESC"]],
      limit,
    });
    return {
      items: rows.map((r) => {
        const d = (r.data || {}) as Record<string, any>;
        const catId = String(r.categoryId || "");
        const categoryName =
          genreMap.get(`${r.mediaType}:${catId}`) || genreMap.get(catId) || "";
        return {
          id: String(r.externalId),
          title: String(r.title),
          year: d.year ? String(d.year) : null,
          mediaType: r.mediaType,
          categoryId: catId,
          categoryName,
          quality: extractQualityTag(r.title, categoryName),
          poster: d.screenshot_uri ? String(d.screenshot_uri) : null,
          logo: null,
          rating: d.rating_imdb ? String(d.rating_imdb) : null,
          rawData: d,
        };
      }),
      processingTimeMs: 0,
      engine: "sqlite",
    };
  }
}

export const searchEngineService = new SearchEngineService();
