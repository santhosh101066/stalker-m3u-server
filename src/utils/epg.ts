import {
  readChannels,
  readGenres,
  readEpgCache,
  writeEpgCache,
} from "./storage";
import { serverManager } from "@/serverManager";
import { Channel, EPG_List, Genre } from "@/types/types";
import { initialConfig } from "@/config/server";
import { ConfigProfile } from "@/models/ConfigProfile";
import { catalogSyncService } from "@/services/CatalogSyncService";

const CACHE_DURATION_MS = 12 * 60 * 60 * 1000;

interface EpgCache {
  timestamp: Date;
  data: Record<string, EPG_List[]>;
}

/**
 * Reads the EPG cache from database for the active profile.
 * Can filter for specific channelIds or return full cache.
 */
export async function getEpgCache(channelIds?: string[]): Promise<EpgCache | null> {
  try {
    const activeProfile = await ConfigProfile.findOne({
      where: { isActive: true },
    });
    const profileId = activeProfile?.id;

    const cache = await readEpgCache(profileId);
    if (!cache) {
      return null;
    }

    const isStale =
      Date.now() - new Date(cache.timestamp).getTime() > CACHE_DURATION_MS;
    if (isStale) {
      return null;
    }

    if (channelIds && channelIds.length > 0) {
      const channelSet = new Set(channelIds.map(String));
      const filteredData: Record<string, EPG_List[]> = {};
      for (const chId of channelSet) {
        if (cache.data[chId]) {
          filteredData[chId] = cache.data[chId];
        }
      }
      return { timestamp: cache.timestamp, data: filteredData };
    }

    return cache;
  } catch (error) {
    console.warn("Could not read EPG cache:", error);
    return null;
  }
}

/**
 * Fetches and caches EPG only for the requested channel IDs (on-demand).
 * Does not spam provider for all channels; caches each fetched channel into DB.
 */
export async function getOrFetchChannelsEpg(
  channelIds: string[]
): Promise<Record<string, EPG_List[]>> {
  if (!channelIds || channelIds.length === 0) return {};

  const activeProfile = await ConfigProfile.findOne({
    where: { isActive: true },
  });
  const profileId = activeProfile?.id;

  const currentCache = (await readEpgCache(profileId)) || {
    timestamp: new Date(),
    data: {},
  };
  const isStale =
    Date.now() - new Date(currentCache.timestamp).getTime() > CACHE_DURATION_MS;

  const cachedData: Record<string, EPG_List[]> = isStale ? {} : currentCache.data || {};
  const missingIds = channelIds.filter((id) => !cachedData[id]);

  if (missingIds.length > 0) {
    console.log(
      `[EPG] Fetching on-demand EPG for ${missingIds.length} requested channels...`
    );

    // Limit concurrency to 3 requests at a time to prevent rate limiting/spam
    const CONCURRENCY = 3;
    for (let i = 0; i < missingIds.length; i += CONCURRENCY) {
      const chunk = missingIds.slice(i, i + CONCURRENCY);
      const results = await Promise.all(
        chunk.map(async (chId) => {
          try {
            const epg = await serverManager.getProvider().getEPG(chId);
            const rawList = epg?.js || [];
            const normalizedList = Array.isArray(rawList)
              ? rawList.map((item: any) => {
                  const startSec = parseInt(item.start_timestamp || item.time || 0);
                  const stopSec = parseInt(item.stop_timestamp || item.time_to || 0);
                  return {
                    ...item,
                    name: item.name || item.t_name || 'Program',
                    start_timestamp: String(startSec),
                    stop_timestamp: String(stopSec),
                    start: startSec > 0 ? new Date(startSec * 1000).toISOString() : item.start,
                    end: stopSec > 0 ? new Date(stopSec * 1000).toISOString() : item.end || item.stop,
                  };
                })
              : [];
            return { id: chId, epg: normalizedList };
          } catch (err) {
            console.error(`[EPG] Failed to fetch EPG for channel ${chId}:`, err);
            return { id: chId, epg: [] };
          }
        })
      );

      for (const res of results) {
        cachedData[res.id] = res.epg;
      }
      if (i + CONCURRENCY < missingIds.length) {
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
    }

    // Persist updated cache to DB
    const updatedCache: EpgCache = {
      timestamp: isStale ? new Date() : currentCache.timestamp,
      data: cachedData,
    };
    await writeEpgCache(updatedCache, profileId).catch((err) => {
      console.warn("[EPG] Failed to persist on-demand cache:", err);
    });
  }

  // Return only the requested channel EPGs
  const responseData: Record<string, EPG_List[]> = {};
  for (const id of channelIds) {
    if (cachedData[id]) {
      responseData[id] = cachedData[id];
    }
  }
  return responseData;
}

/**
 * Fetches EPG for all filtered channels and writes to cache for the active profile.
 */
export async function fetchAndCacheEpg(): Promise<EpgCache> {
  console.log("Fetching fresh EPG data...");

  const activeProfile = await ConfigProfile.findOne({ where: { isActive: true } });
  const profileId = activeProfile?.id;

  const [channels, genres] = await Promise.all([
    readChannels(profileId),
    readGenres("channel", profileId)
  ]);

  // FIX 1: Use a Map for O(1) lookup instead of .find() inside .filter()
  const genreMap = new Map(genres.map(g => [g.id, g.title]));
  const groupSet = new Set(initialConfig.groups);

  const filteredChannels = channels.filter((channel) => {
    const genreTitle = genreMap.get(channel.tv_genre_id);
    return genreTitle && groupSet.has(genreTitle);
  });

  const CONCURRENCY_LIMIT = 2; // Gentle concurrency to avoid saturating portal rate limits
  const epgData: Record<string, EPG_List[]> = {}; // Directly push to final object

  console.log(`Starting EPG fetch for ${filteredChannels.length} channels...`);

  for (let i = 0; i < filteredChannels.length; i += CONCURRENCY_LIMIT) {
    if (!catalogSyncService.isUserIdle(15_000) || !serverManager.getProvider().isIdle(15_000)) {
      console.log(`[EPG] Pausing background EPG fetch at ${i}/${filteredChannels.length} — user traffic active`);
      return { timestamp: new Date(0), data: epgData };
    }

    const chunk = filteredChannels.slice(i, i + CONCURRENCY_LIMIT);

    const chunkResults = await Promise.all(
      chunk.map(async (channel) => {
        try {
          const epg = await serverManager.getProvider().getEPG(channel.id, undefined, "background");
          return { id: channel.id, epg: epg.js || [] };
        } catch (error) {
          console.error(`Error for ${channel.id}:`, error);
          return { id: channel.id, epg: [] };
        }
      })
    );

    // FIX 2: Merge results into epgData immediately
    for (const res of chunkResults) {
      epgData[res.id] = res.epg;
    }

    // FIX 3: THE MAGIC STICK - Yield control back to Event Loop
    await new Promise(resolve => setImmediate(resolve));
    
    if (i + CONCURRENCY_LIMIT < filteredChannels.length) {
      await new Promise(resolve => setTimeout(resolve, 500));
    }
  }

  const cache: EpgCache = { timestamp: new Date(), data: epgData };
  await writeEpgCache(cache, profileId);

  console.log("EPG cache updated.");
  return cache;
}