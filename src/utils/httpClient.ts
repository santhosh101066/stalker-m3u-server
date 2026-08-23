import axios, { AxiosInstance, AxiosError } from "axios";
import http from "http";
import https from "https";
import { HttpProxyAgent, HttpsProxyAgent } from "hpagent";
import { appConfig } from "@/config/server";
import { logger } from "@/utils/logger";

const proxyUrl = appConfig.proxy.httpProxy;

let httpAgent: http.Agent;
let httpsAgent: https.Agent;

if (proxyUrl) {
  try {
    const parsed = new URL(proxyUrl);
    logger.info(`[HttpClient] Configured outbound proxy agent: ${parsed.hostname}:${parsed.port || (parsed.protocol === "https:" ? 443 : 80)}`);
    httpAgent = new HttpProxyAgent({
      keepAlive: true,
      proxy: proxyUrl,
    });
    httpsAgent = new HttpsProxyAgent({
      keepAlive: true,
      proxy: proxyUrl,
    });
  } catch (e) {
    logger.error(`[HttpClient] Invalid proxy URL: ${proxyUrl}, falling back to direct connection.`);
    httpAgent = new http.Agent({ keepAlive: true });
    httpsAgent = new https.Agent({ keepAlive: true });
  }
} else {
  httpAgent = new http.Agent({ keepAlive: true });
  httpsAgent = new https.Agent({ keepAlive: true });
}

const httpClient: AxiosInstance = axios.create({
  proxy: false,
  httpAgent,
  httpsAgent,
  timeout: appConfig.api.timeout,
  validateStatus: (status) => status !== 429,
});

const MAX_RETRIES = appConfig.api.retries;
const RETRY_DELAY = 1000;

httpClient.interceptors.response.use(
  (response) => {
    return response;
  },
  async (error: AxiosError) => {
    const config = error.config as any;

    const isAborted = error.message?.toLowerCase().includes("aborted") || 
                      error.code === "ERR_CANCELED";
    const isTimeout = error.code === "ECONNABORTED" || error.code === "ETIMEDOUT" || error.message?.toLowerCase().includes("timeout");

    if (!config || config.responseType === "stream" || config.skipRetry || isAborted || isTimeout || config.__retryCount >= MAX_RETRIES) {
      return Promise.reject(error);
    }

    // Do not retry on 500, 502, 503, or non-429 status codes
    const shouldRetry = error.response?.status === 429 || (!error.response && !error.message?.includes("Bad response"));

    if (shouldRetry) {
      config.__retryCount = (config.__retryCount || 0) + 1;

      let delay = RETRY_DELAY * Math.pow(2, config.__retryCount - 1);

      if (error.response?.status === 429) {
        delay = Math.floor(Math.random() * (30000 - 10000 + 1) + 10000);
      }

      const errorMessage = error.response
        ? `Status ${error.response.status}`
        : error.message;

      logger.warn(
        `[HttpClient] Request failed: ${errorMessage}. Retrying (${config.__retryCount}/${MAX_RETRIES}) in ${delay}ms...`,
      );

      await new Promise((resolve) => setTimeout(resolve, delay));

      return httpClient(config);
    }

    return Promise.reject(error);
  },
);

export { httpClient };
