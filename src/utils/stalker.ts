import { initialConfig } from "@/config/server";
import {
  ArrayData,
  Channel,
  Data,
  EPG_List,
  Genre,
  MoviesApiParams,
  Program,
  Programs,
  Video,
} from "@/types/types";
import { IProvider } from "@/interfaces/Provider";
import axios, { AxiosError, AxiosRequestConfig } from "axios";
import { httpClient } from "@/utils/httpClient";
import NodeCache from "node-cache";
import { Token } from "@/models/Token";
import pLimit from "p-limit";
import { logger } from "@/utils/logger";

const requestLimit = pLimit(5);
const backgroundLimit = pLimit(1);

async function httpRequest<T = any>(
  url: string,
  params: Record<string, any> = {},
  options: {
    method?: string;
    headers?: Record<string, string>;
    timeout?: number;
  } = { timeout: 120000 },
): Promise<T> {
  return httpClient
    .request<T>({
      url,
      params,
      method: options.method || "GET",
      headers: options.headers,
      timeout: options.timeout ?? 120000,
    })
    .then((res) => {
      if (res.status !== 200) {
        throw new Error(`Request failed with status ${res.status}`);
      }
      return res.data;
    });
}

export class StalkerAPI implements IProvider {
  private cache = new NodeCache({ stdTTL: 3700, checkperiod: 600 });
  private random: string = "";
  private seriesEndpointUnsupported = false;
  private uid: string = "";
  private isProfileFetching: boolean = false;

  private profileRefreshPromise: Promise<string | null> | null = null;
  private inFlight = new Map<string, Promise<any>>();

  private watchdogInterval: NodeJS.Timeout | null = null;
  private watchdogStarted: boolean = false;
  private activeChannelId: string = "0";
  private lastRequestTime: number = 0;

  private getCacheKey(endpoint: string, params: Record<string, any>): string {
    const keyParts = [endpoint];
    Object.keys(params)
      .sort()
      .forEach((key) => {
        if (key !== "token" && key !== "timestamp" && key !== "api_signature") {
          keyParts.push(
            `${key}:${typeof params[key] === "object" ? JSON.stringify(params[key]) : params[key]}`,
          );
        }
      });
    return keyParts.join("|");
  }

  private isCacheable(params: Record<string, any>): boolean {
    const cacheableActions = [
      "get_genres",
      "get_all_channels",
      "get_categories",
      "get_ordered_list",
      "get_epg",
      "get_all_program_for_ch",
      "get_short_epg",
    ];
    return cacheableActions.includes(params.action);
  }

  private getCacheTTL(action: string): number {
    switch (action) {
      case "get_genres":
      case "get_categories":
      case "get_all_channels":
        return 21600; // 6 hours
      case "get_ordered_list":
      case "get_epg":
      case "get_all_program_for_ch":
      case "get_short_epg":
        return 600; // 10 minutes
      default:
        return 600;
    }
  }

  constructor() {
    this.loadTokenFromDB();
  }

  async loadTokenFromDB() {
    try {
      const tokenRecord = await Token.findOne({ where: { isValid: true } });
      if (tokenRecord?.token) {
        logger.info(
          `[StalkerAPI] Restored valid token from DB: ${tokenRecord.token}`,
        );
        this.cache.set("auth_token", tokenRecord.token, 3600);
      }
    } catch (err) {
      logger.warn("[StalkerAPI] Could not restore token from DB");
    }
  }

  getBaseUrl() {
    return `http://${initialConfig.hostname}:${initialConfig.port}${
      initialConfig.contextPath != "" ? `/${initialConfig.contextPath}` : ""
    }`;
  }

  getPhpUrl() {
    return initialConfig.contextPath != "" ? "/server/load.php" : "/portal.php";
  }

  async startWatchdog(interval: number = 30) {
    if (this.watchdogInterval) {
      return;
    }
    this.watchdogStarted = true;
    logger.info(`[Watchdog] Starting service with ${interval}s interval...`);

    await this.runWatchdogCheck(true);

    this.watchdogInterval = setInterval(() => {
      this.runWatchdogCheck();
    }, interval * 1000);
  }

  setActiveChannel(channelId: string) {
    if (this.activeChannelId === channelId) {
      return;
    }
    this.activeChannelId = channelId;
    logger.info(`[Watchdog] Active channel ID updated to: ${channelId}`);
  }

  runWatchdogCheck = async (init = false) => {
    try {
      let currentToken = this.cache.get<string>("auth_token");

      if (!currentToken) {
        logger.info("[Watchdog] Token missing, fetching new token...");
        currentToken = (await this.getToken(false)) || "";
      }

      if (!currentToken) return;

      const currentTime = new Date().toISOString().split("T")[1].split(".")[0];

      const res = await httpClient.get(
        `${this.getBaseUrl()}${this.getPhpUrl()}`,
        this._getAxiosRequestConfig(
          {
            type: "watchdog",
            action: "get_events",
            init,
            cur_play_type: "1",
            event_active_id: this.activeChannelId,
            JsHttpRequest: "1-xml",
          },
          currentToken,
          {
            validateStatus: (status) => true,
            withCredentials: true,
            contentType: "application/json",
          },
        ),
      );

      if (res.status === 200) {
        logger.debug(`[Watchdog] Heartbeat successful for channel ${this.activeChannelId}`);
      } else {
        logger.warn(`[Watchdog] Unexpected status code: ${res.status}`);
      }

      this.handleWatchdogEvents(res.data);
    } catch (err) {
      logger.error(`[Watchdog] Error during check: ${(err as Error).message}`);
    }
  };

  stopWatchdog() {
    if (this.watchdogInterval) {
      clearInterval(this.watchdogInterval);
      this.watchdogInterval = null;
      this.watchdogStarted = false;
      logger.info("[Watchdog] Service stopped.");
    }
  }

  private handleWatchdogEvents(data: any) {
    if (!data || !data.event) {
      return;
    }
    switch (data.event) {
      case "reboot":
        logger.warn("[Watchdog] Event: REBOOT required.");
        break;
      case "reload_portal":
        logger.warn("[Watchdog] Event: RELOAD PORTAL.");
        break;
      case "send_msg":
        logger.info("[Watchdog] Event: Message received.");
        break;
      case "update_channels":
        logger.info("[Watchdog] Event: Channel update available.");
        break;
      case "update_epg":
        logger.info("[Watchdog] Event: EPG update requested.");
        break;
      default:
        logger.info(`[Watchdog] Unhandled event: ${data.event}`);
    }
  }

  private _getAxiosRequestConfig(
    params: Record<string, any>,
    token: string,
    options?: {
      contentType?: string;
      withCredentials?: boolean;
      validateStatus?: (status: number) => boolean;
      referrer?: string;
    },
  ): AxiosRequestConfig {
    return {
      params: {
        ...params,
        mac: initialConfig.mac,
        token,
      },
      headers: {
        "User-Agent":
          "Mozilla/5.0 (QtEmbedded; U; Linux; C) AppleWebKit/533.3 (KHTML, like Gecko) MAG250 stbapp rv:2.7.3-r7-250 Safari/533.3",
        "X-User-Agent": `model=${initialConfig.stbType || "MAG250"};link=wifi;mac=${initialConfig.mac};pkg=2.24.0-r19-250`,
        Cookie: `mac=${initialConfig.mac}; stb_lang=en; timezone=Europe/London`,
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(initialConfig.serialNumber ? { SN: initialConfig.serialNumber } : {}),
        "Accept-Encoding": "gzip, deflate, br",
        Accept: "*/*",
        Connection: "keep-alive",
        "Content-Type": options?.contentType || "application/json",
        Referrer: options?.referrer || this.getBaseUrl(),
      },
      timeout: 120000,
      validateStatus: options?.validateStatus || ((status) => status === 200),
      withCredentials: options?.withCredentials || true,
    };
  }

  private async performHandshake(token: string = "") {
    const handshakeParams: Record<string, any> = {
      type: "stb",
      action: "handshake",
      mac: initialConfig.mac,
      device_id: initialConfig.deviceId1,
      device_id2: initialConfig.deviceId2,
      serial_number: initialConfig.serialNumber,
      stb_type: initialConfig.stbType,
      JsHttpRequest: "1-xml",
    };

    if (initialConfig.signature) {
      handshakeParams.signature = initialConfig.signature;
    }
    if (initialConfig.serialNumberCut) {
      handshakeParams.serial_number_cut = initialConfig.serialNumberCut;
    }
    if (initialConfig.authType === "credentials" && initialConfig.username) {
      handshakeParams.login = initialConfig.username;
      handshakeParams.password = initialConfig.password || "";
    }

    return httpRequest(
      `${this.getBaseUrl()}${this.getPhpUrl()}`,
      handshakeParams,
      (() => {
        const config = this._getAxiosRequestConfig({}, token, {
          referrer: this.getBaseUrl(),
        });
        return {
          method: config.method,
          headers: config.headers as Record<string, string>,
          timeout: config.timeout,
        };
      })(),
    );
  }

  async getToken(refreshToken: boolean) {
    try {
      const cachedToken = this.cache.get<string>("auth_token");
      const ttl = this.cache.getTtl("auth_token");

      if (
        !refreshToken &&
        cachedToken &&
        ttl &&
        ttl - Date.now() > 5 * 60 * 1000
      ) {
        return cachedToken;
      }

      if (this.profileRefreshPromise) {
        logger.info("Waiting for in-progress token refresh...");
        return this.profileRefreshPromise;
      }

      this.profileRefreshPromise = (async () => {
        try {
          this.isProfileFetching = true;
          const currentToken = this.cache.get<string>("auth_token");

          if (currentToken) {
            try {
              await this.__refreshToken();
              const newToken = this.cache.get<string>("auth_token");
              this.isProfileFetching = false;
              return newToken || null;
            } catch (refreshError) {
              logger.warn("Token refresh failed, forcing full re-handshake.");
            }
          }

          logger.info("Performing full handshake...");
          this.cache.del("auth_token");

          const response: any = await this.performHandshake();
          logger.info(`Handshake response: ${JSON.stringify(response)}`);

          if (response?.js?.token) {
            const newToken = response.js.token;
            this.random = response.js.random;

            this.cache.set("auth_token", newToken, 3600);
            this.updateTokenInDB(newToken);

            await this.__refreshToken();

            this.isProfileFetching = false;
            return newToken;
          } else {
            throw new Error(
              "Authentication failed - Invalid handshake response",
            );
          }
        } catch (err) {
          logger.error(`getToken inner promise error: ${err}`);
          this.cache.del("auth_token");
          this.isProfileFetching = false;
          throw err;
        } finally {
          this.profileRefreshPromise = null;
        }
      })();

      return this.profileRefreshPromise;
    } catch (error) {
      logger.error(`getToken outer error: ${error}`);
      this.profileRefreshPromise = null;
      throw error;
    }
  }

  async fetchNewToken() {
    try {
      logger.info("Forcing fetch of NEW token via handshake...");

      this.cache.del("auth_token");

      const token = await this.getToken(true);
      return { token };
    } catch (error) {
      logger.error(`fetchNewToken failed: ${error}`);
      return { token: null, error };
    }
  }

  private async updateTokenInDB(token: string) {
    try {
      await Token.destroy({ where: {} });
      await Token.create({ token, isValid: true });
    } catch (e) {
      logger.error(`DB Token update failed ${e}`);
    }
  }

  clearCache() {
    const token = this.cache.get("auth_token");
    this.cache.flushAll();
    this.seriesEndpointUnsupported = false;
    this.inFlight.clear();
    if (token) {
      this.cache.set("auth_token", token, 3600);
    }
    this.random = "";
  }

  async getExpiry(): Promise<string | null> {
    try {
      const currentToken = this.cache.get<string>("auth_token");
      if (!currentToken) {
        await this.getToken(false);
      }

      const token = this.cache.get<string>("auth_token");
      if (!token) return null;

      const profile = await httpRequest(
        `${this.getBaseUrl()}${this.getPhpUrl()}`,
        {
          type: "stb",
          action: "get_profile",
          hd: 1,
          num_banks: 2,
          stb_type: initialConfig.stbType,
          sn: initialConfig.serialNumber,
          mac: initialConfig.mac,
          device_id: initialConfig.deviceId1,
          device_id2: initialConfig.deviceId2,
          token: token,
          JsHttpRequest: "1-xml",
        },
        (() => {
          const config = this._getAxiosRequestConfig({}, token, {
            referrer: this.getBaseUrl(),
          });
          return {
            method: config.method,
            headers: config.headers as Record<string, string>,
            timeout: config.timeout,
          };
        })(),
      );

      if (profile && profile.js && profile.js.expire_billing_date) {
        return profile.js.expire_billing_date;
      }
      return null;
    } catch (e) {
      logger.error(`Failed to get expiry: ${e}`);
      return null;
    }
  }

  private async __refreshToken(secondAuth = 0) {
    const currentToken = this.cache.get<string>("auth_token");
    if (!currentToken) {
      throw new Error("No token to refresh");
    }
    try {
      this.stopWatchdog();

      const profile = await httpRequest(
        `${this.getBaseUrl()}${this.getPhpUrl()}`,
        {
          type: "stb",
          action: "get_profile",
          hd: 1,
          auth_second_step: secondAuth,
          num_banks: 2,
          timestamp: Math.floor(Date.now() / 1000),
          image_version: "218",
          video_out: "hdmi",
          stb_type: initialConfig.stbType,
          ver: "ImageDescription: 0.2.18-r14-pub-250; ImageDate: Fri Jan 15 15:20:44 EET 2016; PORTAL version: 5.1.0; API Version: JS API version: 328; STB API version: 134; Player Engine version: 0x566",
          hw_version_2: "500482917046b738ac8dea718bc1e8c3",
          hw_version: "1.7-BD-00",
          not_valid_token: 0,
          client_type: "STB",
          api_signature: "263",
          metrics: {
            mac: initialConfig.mac,
            sn: initialConfig.serialNumber,
            model: initialConfig.stbType,
            type: "STB",
            uid: this.uid,
            random: this.random,
          },
          device_id: initialConfig.deviceId1,
          device_id2: initialConfig.deviceId2,
          signature: initialConfig.signature || "",
          serial_number_cut: initialConfig.serialNumberCut || undefined,
          sn: initialConfig.serialNumber,
          mac: initialConfig.mac,
          token: currentToken,
          JsHttpRequest: "1-xml",
        },
        (() => {
          const config = this._getAxiosRequestConfig({}, currentToken, {
            referrer: this.getBaseUrl(),
          });
          return {
            method: config.method,
            headers: config.headers as Record<string, string>,
            timeout: config.timeout,
          };
        })(),
      );
      
      if (typeof profile !== "object" || !profile.js) {
        throw new Error(
          "Profile refresh failed, invalid response. Likely auth failure.",
        );
      }

      if (profile.js.id || profile.js.uid) {
        this.uid = String(profile.js.id || profile.js.uid);
        logger.info(`[StalkerAPI] Set UID to: ${this.uid}`);
      }

      // Auto-populate device parameters returned from server if not set
      if (profile.js.device_id && !initialConfig.deviceId1) {
        initialConfig.deviceId1 = profile.js.device_id;
        logger.info(`[StalkerAPI] Auto-extracted device_id: ${initialConfig.deviceId1}`);
      }
      if (profile.js.device_id2 && !initialConfig.deviceId2) {
        initialConfig.deviceId2 = profile.js.device_id2;
        logger.info(`[StalkerAPI] Auto-extracted device_id2: ${initialConfig.deviceId2}`);
      }
      if (profile.js.sn && !initialConfig.serialNumber) {
        initialConfig.serialNumber = profile.js.sn;
        logger.info(`[StalkerAPI] Auto-extracted serial_number: ${initialConfig.serialNumber}`);
      }
      if (profile.js.signature && !initialConfig.signature) {
        initialConfig.signature = profile.js.signature;
        logger.info(`[StalkerAPI] Auto-extracted signature: ${initialConfig.signature}`);
      }

      if (profile.js.blocked === 1 || profile.js.blocked === "1") {
        logger.error(`[StalkerAPI] Account is BLOCKED: ${profile.js.blocked}`);
        throw new Error("Subscription blocked by portal");
      }

      logger.info(`Expires on : ${profile.js.expire_billing_date}`);

      if (profile.js.status === 2 && secondAuth == 0) {
        await this.__refreshToken(1);
      } else {
        this.cache.ttl("auth_token", 3600);
      }
    } catch (error) {
      logger.error(
        `__refreshToken error: ${(error as AxiosError).message || error}`,
      );
      throw error;
    }
  }

  async makeRequest<T = any>(
    endpoint: string,
    params: Record<string, any> = {},
    isFetch = true,
    options?: { priority?: "interactive" | "background"; timeoutMs?: number },
  ): Promise<T> {
    const priority = options?.priority || "interactive";
    if (priority === "interactive") {
      this.lastRequestTime = Date.now();
    }

    const cacheable = this.isCacheable(params);
    const cacheKey = this.getCacheKey(endpoint, params);

    if (cacheable) {
      const cached = this.cache.get<T>(cacheKey);
      if (cached !== undefined) {
        return cached;
      }
      const pending = this.inFlight.get(cacheKey);
      if (pending) {
        return pending;
      }
    }

    const limiter = priority === "background" ? backgroundLimit : requestLimit;
    const timeoutMs = options?.timeoutMs ?? (priority === "background" ? 15000 : 120000);
    const listActions = new Set([
      "get_ordered_list",
      "get_categories",
      "get_all_channels",
      "get_genres",
    ]);
    const isListAction = listActions.has(String(params?.action || ""));
    const maxEmptyAttempts = params?.search ? 2 : 3;

    const isEmptyListResponse = (resp: any): boolean => {
      if (!resp) return true;
      if (typeof resp !== "object") return false;
      if (resp.js == null) return true;
      if (Array.isArray(resp.js)) return resp.js.length === 0;
      if (Array.isArray(resp.js?.data)) return resp.js.data.length === 0;
      return false;
    };

    const execute = async (): Promise<T> => {
      let attempts = 0;
      const maxAttempts = 3;

      while (attempts < maxAttempts) {
        attempts++;

        if (this.profileRefreshPromise) {
          logger.info(
            `[makeRequest] Waiting for ongoing auth before requesting ${endpoint} (attempt ${attempts})...`,
          );
          await this.profileRefreshPromise;
        }

        let token = this.cache.get<string>("auth_token");
        if (!token) {
          token = (await this.getToken(false)) || "";
        }

        const url = `${this.getBaseUrl()}${endpoint}`;

        try {
          const response = await limiter(async () => {
            return httpRequest(
              url,
              { ...params, uid: this.uid, JsHttpRequest: "1-xml" },
              (() => {
                const config = this._getAxiosRequestConfig({}, token!, {
                  referrer: this.getBaseUrl(),
                });
                return {
                  method: config.method,
                  headers: config.headers as Record<string, string>,
                  timeout: timeoutMs,
                };
              })(),
            );
          });

          if (
            (typeof response === "string" &&
              response.startsWith("Authorization failed.")) ||
            response === "Authorization failed."
          ) {
            if (params?.type === "series") {
              logger.debug(
                `[StalkerAPI] Portal returned "${response}" for type="series" on ${endpoint}; skipping token re-handshake.`,
              );
              return response;
            }
            logger.warn(
              `[StalkerAPI] Auth failed (portal message) for ${endpoint}. Attempt ${attempts}/${maxAttempts}`,
            );
            if (attempts < maxAttempts) {
              if (!this.profileRefreshPromise) {
                this.cache.del("auth_token");
                await this.getToken(true);
              } else {
                await this.profileRefreshPromise;
              }
              continue;
            }
            throw new Error(`Authorization Failed: Portal response "${typeof response === "string" ? response : JSON.stringify(response)}"`);
          }

          if (isListAction && isEmptyListResponse(response) && attempts < maxEmptyAttempts) {
            logger.warn(
              `[StalkerAPI] Empty list response for action=${params.action} (attempt ${attempts}/${maxEmptyAttempts}); retrying...`,
            );
            await new Promise((r) => setTimeout(r, 300 * attempts));
            continue;
          }

          if (cacheable) {
            // Do not cache if response is empty, has an empty data array, or has error
            const hasData =
              response &&
              (typeof response !== "object" ||
                (response.js &&
                  (!Array.isArray(response.js.data) ||
                    response.js.data.length > 0)) ||
                (Array.isArray(response.js) && response.js.length > 0) ||
                (Array.isArray(response) && response.length > 0));

            if (hasData) {
              const ttl = this.getCacheTTL(params.action);
              this.cache.set(cacheKey, response, ttl);
            }
          }
          return response;
        } catch (error: any) {
          const status = error?.response?.status;
          const isAuthError =
            (axios.isAxiosError(error) && (status === 401 || status === 403)) ||
            (error instanceof Error && (error.message.includes("401") || error.message.includes("403")));

          if (isAuthError) {
            logger.warn(
              `[StalkerAPI] Auth error (401/403) detected for ${endpoint}: ${error.message || error}. Attempt ${attempts}/${maxAttempts}`,
            );
            if (attempts < maxAttempts) {
              if (!this.profileRefreshPromise) {
                this.cache.del("auth_token");
                await this.getToken(true);
              }
              continue;
            }
          }

          const isTransientError =
            status === 502 ||
            status === 503 ||
            status === 504 ||
            error?.code === "ECONNRESET" ||
            error?.code === "ETIMEDOUT" ||
            error?.code === "ECONNABORTED" ||
            error?.code === "EPIPE";

          if (isTransientError && attempts < maxAttempts) {
            logger.warn(
              `[StalkerAPI] Transient error (${status || error?.code || error?.message}) for ${endpoint}; retrying (${attempts}/${maxAttempts})...`,
            );
            await new Promise((r) => setTimeout(r, 300 * attempts));
            continue;
          }

          throw error;
        }
      }
      throw new Error("Request failed after maximum authorization attempts.");
    };

    if (cacheable) {
      const promise = execute().finally(() => {
        this.inFlight.delete(cacheKey);
      });
      this.inFlight.set(cacheKey, promise);
      return promise;
    }

    return execute();
  }

  async getChannelGroups() {
    return this.makeRequest<Data<Genre[]>>(this.getPhpUrl(), {
      type: "itv",
      action: "get_genres",
    });
  }

  async getChannels() {
    return this.makeRequest<Data<Programs<Channel>>>(this.getPhpUrl(), {
      type: "itv",
      action: "get_all_channels",
    });
  }

  async getChannelLink(cmd: string, startTime?: number, endTime?: number) {
    const params: any = {
      type: "itv",
      action: "create_link",
      cmd,
      disable_ad: "0",
    };
    if (startTime && endTime) {
      params.start_time = startTime;
      params.end_time = endTime;
    }
    return this.makeRequest<Data<Program>>(
      this.getPhpUrl(),
      params,
      true,
    );
  }

  async getMoviesGroups() {
    return this.makeRequest<Data<Genre[]>>(this.getPhpUrl(), {
      type: "vod",
      action: "get_categories",
    });
  }

  async getMovies({
    category = "*",
    page,
    movieId = 0,
    seasonId = 0,
    episodeId = 0,
    disableProfile = false,
    search = "",
    sort,
    priority,
  }: MoviesApiParams) {
    const params: any = {
      type: "vod",
      action: "get_ordered_list",
      category,
      genre: "*",
      p: page,
      sortby: sort || "added",
      movie_id: movieId,
      season_id: seasonId,
      episode_id: episodeId,
    };

    if (search) {
      params.search = search;
    }
    return this.makeRequest<Data<Programs<Video>>>(
      this.getPhpUrl(),
      params,
      true,
      { priority },
    );
  }
  async getSeries({
    category = "*",
    page,
    movieId = 0,
    seasonId = 0,
    episodeId = 0,
    search = "",
    sort,
    priority,
    ...others
  }: MoviesApiParams) {
    const params: any = {
      type: "vod",
      action: "get_ordered_list",
      category,
      genre: "*",
      p: page,
      sortby: sort || "added",
      movie_id: movieId,
      season_id: seasonId,
      episode_id: episodeId,
      ...others,
    };

    if (search) {
      params.search = search;
    }

    if (!this.seriesEndpointUnsupported) {
      let res: Data<Programs<Video>>;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          res = await this.makeRequest<Data<Programs<Video>>>(
            this.getPhpUrl(),
            { ...params, type: "series" },
            true,
            { priority },
          );
          const hasData = Array.isArray(res?.js?.data) && res.js.data.length > 0;
          if (hasData) return res;
        } catch {
          // Retry once after short delay before falling back to type="vod"
        }
        if (attempt === 1) {
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      if (Number(page) === 1 && !search) {
        this.seriesEndpointUnsupported = true;
        logger.info("[StalkerAPI] Portal does not support type=\"series\"; caching fallback to type=\"vod\".");
      }
    }

    const vodRes = await this.makeRequest<Data<Programs<Video>>>(
      this.getPhpUrl(),
      params,
      true,
      { priority },
    );
    if (!Array.isArray(vodRes?.js?.data) || vodRes.js.data.length === 0) {
      await new Promise((r) => setTimeout(r, 400));
      return this.makeRequest<Data<Programs<Video>>>(
        this.getPhpUrl(),
        params,
        true,
        { priority },
      );
    }
    return vodRes;
  }

  async getMovieLink({
    series,
    id,
    download = 0,
    cmd,
  }: {
    series: string;
    id: number;
    download: number;
    cmd?: string;
  }) {
    const explicitCmd = typeof cmd === "string" ? cmd.trim() : "";
    const hasValidId = Number.isFinite(Number(id)) && Number(id) > 0;
    if (!explicitCmd && !hasValidId) {
      throw new Error("Valid item id or cmd is required to resolve movie link.");
    }

    const isHttpUrlCmd = /^((ffmpeg|ffrt\d*)\s+)?https?:\/\//i.test(explicitCmd);
    const fileCmd = hasValidId ? `/media/file_${id}.mpg` : "";
    // Never override/fallback a non-HTTP explicit cmd (e.g. /media/file_X.mpg) to /media/file_${id}.mpg
    // — doing so can play the wrong video. For HTTP URL cmds, try fileCmd first to avoid 23s+ portal hangs.
    const primaryCmd = isHttpUrlCmd && fileCmd ? fileCmd : explicitCmd || fileCmd;
    const fallbackCmd = isHttpUrlCmd && fileCmd && explicitCmd !== fileCmd ? explicitCmd : "";

    const baseParams = {
      type: "vod",
      action: "create_link",
      force_ch_link_check: "0",
      disable_ad: "0",
      download,
      forced_storage: "",
      series: Number(series),
    };

    const tryCreateLink = async (targetCmd: string) => {
      const res: any = await this.makeRequest<Data<Programs<Video>>>(this.getPhpUrl(), {
        ...baseParams,
        cmd: targetCmd,
      });
      const streamCmd = res?.js?.cmd || res?.cmd;
      if (!streamCmd || typeof streamCmd !== "string" || !streamCmd.trim() || res?.js?.error === "nothing_to_play") {
        throw new Error(res?.js?.error || `Stream URL not found for cmd (${targetCmd})`);
      }
      return res;
    };

    try {
      return await tryCreateLink(primaryCmd);
    } catch (err) {
      if (!fallbackCmd) throw err;
      logger.warn(`[StalkerAPI] Primary movie cmd (${primaryCmd}) failed (${err}); falling back to explicit HTTP cmd`);
      return await tryCreateLink(fallbackCmd);
    }
  }

  async getSeriesLink({
    series,
    id,
    download = 0,
    cmd,
  }: {
    series: string;
    id: number;
    download: number;
    cmd?: string;
  }) {
    const explicitCmd = typeof cmd === "string" ? cmd.trim() : "";
    const hasValidId = Number.isFinite(Number(id)) && Number(id) > 0;
    if (!explicitCmd && !hasValidId) {
      throw new Error("Valid item id or cmd is required to resolve series link.");
    }

    const isHttpUrlCmd = /^((ffmpeg|ffrt\d*)\s+)?https?:\/\//i.test(explicitCmd);
    const defaultCmd = hasValidId
      ? (initialConfig.contextPath === "" ? String(id) : `/media/file_${id}.mpg`)
      : "";
    const primaryCmd = isHttpUrlCmd && defaultCmd ? defaultCmd : explicitCmd || defaultCmd;
    const fallbackCmd = isHttpUrlCmd && defaultCmd && explicitCmd !== defaultCmd ? explicitCmd : "";

    const baseParams = {
      type: "vod",
      action: "create_link",
      force_ch_link_check: "0",
      disable_ad: "0",
      download,
      forced_stop_range: "",
      series: series,
    };

    const tryCreateLink = async (targetCmd: string) => {
      const res: any = await this.makeRequest<Data<Programs<Video>>>(this.getPhpUrl(), {
        ...baseParams,
        cmd: targetCmd,
      });
      const streamCmd = res?.js?.cmd || res?.cmd;
      if (!streamCmd || typeof streamCmd !== "string" || !streamCmd.trim() || res?.js?.error === "nothing_to_play") {
        throw new Error(res?.js?.error || `Stream URL not found for series cmd (${targetCmd})`);
      }
      return res;
    };

    try {
      return await tryCreateLink(primaryCmd);
    } catch (err) {
      if (!fallbackCmd) throw err;
      logger.warn(`[StalkerAPI] Primary series cmd (${primaryCmd}) failed (${err}); falling back to explicit HTTP cmd`);
      return await tryCreateLink(fallbackCmd);
    }
  }

  async getSeriesGroups() {
    if (!this.seriesEndpointUnsupported) {
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const res = await this.makeRequest<Data<Genre[]>>(this.getPhpUrl(), {
            type: "series",
            action: "get_categories",
          });
          if (Array.isArray(res?.js) && res.js.length > 0) {
            return res;
          }
        } catch {
          // Retry before falling back to type="vod"
        }
        if (attempt === 1) {
          await new Promise((r) => setTimeout(r, 400));
        }
      }
      this.seriesEndpointUnsupported = true;
      logger.info("[StalkerAPI] Portal does not support type=\"series\" categories; caching fallback to type=\"vod\".");
    }

    const vodRes = await this.makeRequest<Data<Genre[]>>(this.getPhpUrl(), {
      type: "vod",
      action: "get_categories",
    });
    if (!Array.isArray(vodRes?.js) || vodRes.js.length === 0) {
      await new Promise((r) => setTimeout(r, 400));
      return this.makeRequest<Data<Genre[]>>(this.getPhpUrl(), {
        type: "vod",
        action: "get_categories",
      });
    }
    return vodRes;
  }

  async getEPG(channelId: string, date?: string, priority: "interactive" | "background" = "interactive") {
    if (date) {
      return this.makeRequest<any>(this.getPhpUrl(), {
        type: "itv",
        action: "get_epg",
        ch_id: channelId,
        date: date,
      }, true, { priority });
    }

    try {
      const res: any = await this.makeRequest<any>(this.getPhpUrl(), {
        type: "epg",
        action: "get_all_program_for_ch",
        ch_id: channelId,
      }, true, { priority });

      const list = res?.js?.data || res?.js || res?.data || [];
      if (Array.isArray(list) && list.length > 0) {
        return { js: list };
      }
    } catch (err) {
      logger.debug(`[StalkerAPI] get_all_program_for_ch failed for ${channelId}: ${err}`);
    }

    // Fallback: get_short_epg
    try {
      const shortRes: any = await this.makeRequest<any>(this.getPhpUrl(), {
        type: "itv",
        action: "get_short_epg",
        ch_id: channelId,
      }, true, { priority });
      const shortList = shortRes?.js?.data || shortRes?.js || shortRes?.data || [];
      if (Array.isArray(shortList)) {
        return { js: shortList };
      }
    } catch (shortErr) {
      logger.debug(`[StalkerAPI] get_short_epg failed for ${channelId}: ${shortErr}`);
    }

    return { js: [] };
  }

  async addToken(token: string) {
    try {
      await Token.findOrCreate({ where: { token } });
      if (!initialConfig.tokens.includes(token)) {
        initialConfig.tokens.push(token);
      }
    } catch (err) {
      logger.error(`Failed to save token to DB: ${err}`);
    }
  }

  async removeToken(token: string) {
    try {
      await Token.destroy({ where: { token } });
      initialConfig.tokens = initialConfig.tokens.filter((t) => t !== token);
    } catch (err) {
      logger.error(`Failed to remove token from DB: ${err}`);
    }
  }

  markInteractiveTraffic() {
    this.lastRequestTime = Date.now();
  }

  getActiveRequestCount() {
    return requestLimit.activeCount + requestLimit.pendingCount;
  }

  getLastRequestTime() {
    return this.lastRequestTime;
  }

  isIdle(thresholdMs: number = 30000) {
    return (
      this.getActiveRequestCount() === 0 &&
      Date.now() - this.lastRequestTime > thresholdMs
    );
  }
}

export const stalkerApi = new StalkerAPI();
