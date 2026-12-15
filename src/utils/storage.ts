import { Channel } from "../models/Channel";
import { Genre, GenreType } from "../models/Genre";
import { EpgCache } from "../models/EpgCache";
import { Op } from "sequelize";
import { searchEngineService } from "../services/SearchEngineService";

export async function writeJSON(filename: string, data: any) {
  try {
    if (filename === "channel-groups.json") {
      await writeGenres(data, "channel");
    } else if (filename === "channels.json") {
      await writeChannels(data);
    } else if (filename === "movie-groups.json") {
      await writeGenres(data, "movie");
    } else if (filename === "series-groups.json") {
      await writeGenres(data, "series");
    } else if (filename === "epg-cache.json") {
      if (Array.isArray(data) && data.length > 0) {
        await writeEpgCache(data[0]);
      }
    }
  } catch (error) {
    console.error(`Error writing to database (${filename}):`, error);
    throw error;
  }
}

export function readJSON<T>(filename: string): T[] {
  throw new Error(
    "readJSON is deprecated. Use readChannels, readGenres, or readEpgCache instead.",
  );
}

export async function writeChannels(
  channels: any[],
  profileId?: number,
): Promise<void> {
  try {
    if (!Array.isArray(channels) || channels.length === 0) {
      console.warn(
        `[Storage] Ignoring writeChannels: received empty or non-array data. Retaining existing channels in cache.`
      );
      return;
    }

    const prefix = profileId !== undefined ? `${profileId}_` : ``;
    const channelsToInsert = channels.map((channel) => ({
      ...channel,
      id: `${prefix}${channel.id}`,
      profileId: profileId !== undefined ? profileId : null,
    }));

    // Sync refreshed channels into Meilisearch; only persist to SQLite if Meilisearch is unavailable
    if (await searchEngineService.isAvailable()) {
      if (profileId !== undefined) {
        await searchEngineService.deleteChannelsByProfile(profileId).catch(() => {});
      }
      await searchEngineService.upsertChannels(channelsToInsert).catch(() => {});
    } else {
      if (profileId !== undefined) {
        await Channel.destroy({ where: { profileId } });
      }
      await Channel.bulkCreate(channelsToInsert, {
        updateOnDuplicate: [
          "name",
          "cmd",
          "logo",
          "tv_genre_id",
          "censored",
          "number",
          "profileId",
        ],
      });
    }
  } catch (error) {
    console.error("Error writing channels to database:", error);
    throw error;
  }
}

export async function readChannels(profileId?: number): Promise<any[]> {
  try {
    const meiliChannels = await searchEngineService.getAllChannels(profileId);
    if (meiliChannels.length > 0) {
      return meiliChannels;
    }

    const channels = await Channel.findAll({
      where: profileId !== undefined ? { profileId } : {},
      raw: true,
    });
    const prefix = profileId !== undefined ? `${profileId}_` : ``;
    return channels.map(c => ({
      ...c,
      id: prefix ? c.id.replace(new RegExp(`^${prefix}`), "") : c.id
    }));
  } catch (error) {
    console.error("Error reading channels from database:", error);
    return [];
  }
}

export async function writeGenres(
  genres: any[],
  type: GenreType,
  profileId?: number,
): Promise<void> {
  try {
    if (!Array.isArray(genres) || genres.length === 0) {
      console.warn(
        `[Storage] Ignoring writeGenres (${type}): received empty or non-array data. Retaining existing genres in cache.`
      );
      return;
    }

    if (profileId !== undefined) {
      await Genre.destroy({
        where: { type, profileId },
      });
    } else {
      await Genre.destroy({ where: { type } });
    }

    const prefix = profileId !== undefined ? `${profileId}_` : ``;
    const genresToInsert = genres.map((genre) => ({
      ...genre,
      id: `${prefix}${type}_${genre.id}`,
      type,
      profileId: profileId !== undefined ? profileId : null,
    }));

    await Genre.bulkCreate(genresToInsert, {
      updateOnDuplicate: [
        "title",
        "number",
        "alias",
        "censored",
        "type",
        "profileId",
      ],
    });
  } catch (error) {
    console.error(`Error writing ${type} genres to database:`, error);
    throw error;
  }
}

export async function readGenres(
  type: GenreType,
  profileId?: number,
): Promise<any[]> {
  try {
    const genres = await Genre.findAll({
      where: {
        type,
        ...(profileId !== undefined ? { profileId } : {}),
      },
      raw: true,
    });

    const prefix = profileId !== undefined ? `${profileId}_` : ``;
    return genres.map((g) => ({
      ...g,
      id: g.id.replace(new RegExp(`^${prefix}${type}_`), "").replace(new RegExp(`^${type}_`), ""),
    }));
  } catch (error) {
    console.error(`Error reading ${type} genres from database:`, error);
    return [];
  }
}

export async function writeEpgCache(
  cacheData: { timestamp: Date; data: any },
  profileId?: number,
): Promise<void> {
  try {
    if (profileId !== undefined) {
      await EpgCache.destroy({ where: { profileId } });
    }

    await EpgCache.create({
      timestamp: cacheData.timestamp,
      data: JSON.stringify(cacheData.data),
      profileId: profileId !== undefined ? profileId : null,
    });
  } catch (error) {
    console.error("Error writing EPG cache to database:", error);
    throw error;
  }
}

export async function readEpgCache(profileId?: number): Promise<any | null> {
  try {
    const cache = await EpgCache.findOne({
      where: profileId !== undefined ? { profileId } : {},
      order: [["timestamp", "DESC"]],
    });

    if (!cache) return null;

    return {
      timestamp: cache.timestamp,
      data: JSON.parse(cache.data),
    };
  } catch (error) {
    console.error("Error reading EPG cache from database:", error);
    return null;
  }
}
