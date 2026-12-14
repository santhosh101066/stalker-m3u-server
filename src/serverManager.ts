import { Server } from "@hapi/hapi";
import { IProvider } from "@/interfaces/Provider";
import { stalkerApi } from "@/utils/stalker";
import { XtreamClient } from "@/utils/xtream-client";
import { initialConfig, loadActiveProfileFromDB } from "@/config/server";
import { logger } from "@/utils/logger";
import { searchEngineService } from "@/services/SearchEngineService";

class ServerManager {
  private static instance: ServerManager;
  private server: Server | null = null;
  private provider: IProvider | null = null;

  private constructor() {}

  static getInstance(): ServerManager {
    if (!ServerManager.instance) {
      ServerManager.instance = new ServerManager();
      ServerManager.instance.initProvider();
    }
    return ServerManager.instance;
  }

  initProvider() {
    stalkerApi.stopWatchdog();
    stalkerApi.clearCache();

    if (initialConfig.providerType === "xtream") {
      this.provider = new XtreamClient();
      logger.info("Initialized Xtream Codes Provider");
    } else {
      this.provider = stalkerApi;
      stalkerApi.loadTokenFromDB();
      logger.info("Initialized Stalker Provider");
    }
  }

  getProvider(): IProvider {
    if (!this.provider) {
      this.initProvider();
    }
    return this.provider!;
  }

  setServer(server: Server) {
    this.server = server;
  }

  async reloadConfig() {
    try {
      await loadActiveProfileFromDB();
      this.initProvider();
      searchEngineService.invalidateCaches();
      logger.info("Configuration reloaded dynamically without restarting server");
    } catch (error) {
      logger.error(`Failed to reload config: ${error}`);
      throw error;
    }
  }

  async restartServer() {
    logger.info("restartServer() delegated to dynamic reloadConfig() (zero-downtime)");
    return this.reloadConfig();
  }
}

export const serverManager = ServerManager.getInstance();
