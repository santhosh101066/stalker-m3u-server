import { serverManager } from "@/serverManager";
import { logger } from "./logger";
import NodeCache from "node-cache";

// Cache resolved stream links for 2 minutes to prevent repeated create_link portal calls on playlist refreshes
const streamLinkCache = new NodeCache({ stdTTL: 120, checkperiod: 30 });
const pendingCmds = new Map<string, Promise<string | null>>();

export function invalidateStreamLink(cmd: string, startTime?: number, endTime?: number) {
  const cacheKey = startTime && endTime ? `${cmd}_${startTime}_${endTime}` : cmd;
  streamLinkCache.del(cacheKey);
}

export async function cmdPlayerV2(cmd: string, startTime?: number, endTime?: number, forceRefresh: boolean = false): Promise<string | null> {
  const cacheKey = startTime && endTime ? `${cmd}_${startTime}_${endTime}` : cmd;

  if (!forceRefresh) {
    const cachedUrl = streamLinkCache.get<string>(cacheKey);
    if (cachedUrl) {
      return cachedUrl;
    }
  }

  if (pendingCmds.has(cacheKey)) {
    logger.info(`[cmdPlayerV2] Deduping request for ${cacheKey}...`);
    return pendingCmds.get(cacheKey)!;
  }

  const promise = (async () => {
    let attempts = 0;
    const maxAttempts = 10;
    const delay = 1000;

    while (attempts < maxAttempts) {
      try {
        const response = await serverManager.getProvider().getChannelLink(cmd, startTime, endTime);
        if (response && response.js && response.js.cmd) {
          const resolvedUrl = response.js.cmd;
          streamLinkCache.set(cacheKey, resolvedUrl);
          return resolvedUrl;
        }
        logger.warn(
          `[cmdPlayerV2] Attempt ${attempts + 1} failed to resolve URL for ${cmd}. Response: ${JSON.stringify(response || null)}. Retrying...`,
        );
      } catch (err) {
        logger.error(`[cmdPlayerV2] Error on attempt ${attempts + 1}: ${err}`);
      }
      attempts++;
      if (attempts < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }

    logger.error(
      `[cmdPlayerV2] Failed to resolve URL for ${cmd} after ${maxAttempts} attempts.`,
    );
    return null;
  })();

  pendingCmds.set(cacheKey, promise);

  try {
    return await promise;
  } finally {
    pendingCmds.delete(cacheKey);
  }
}
