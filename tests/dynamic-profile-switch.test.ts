import test from "node:test";
import assert from "node:assert/strict";
import { serverManager } from "@/serverManager";
import { searchEngineService } from "@/services/SearchEngineService";
import { catalogSyncService } from "@/services/CatalogSyncService";
import { CatalogEpisode } from "@/models/CatalogEpisode";
import { SystemConfig } from "@/models/SystemConfig";

test("serverManager.restartServer delegates to dynamic reloadConfig without stopping Hapi server", async () => {
  const origReload = serverManager.reloadConfig.bind(serverManager);
  let stopCalled = false;
  let startCalled = false;
  let reloadCalled = false;

  serverManager.setServer({
    stop: async () => {
      stopCalled = true;
    },
    start: async () => {
      startCalled = true;
    },
  } as any);

  serverManager.reloadConfig = async () => {
    reloadCalled = true;
  };

  try {
    await serverManager.restartServer();
    assert.equal(reloadCalled, true, "restartServer should delegate to reloadConfig");
    assert.equal(stopCalled, false, "restartServer must not stop the HTTP server");
    assert.equal(startCalled, false, "restartServer must not restart the HTTP server");
  } finally {
    serverManager.reloadConfig = origReload;
  }
});

test("serverManager.reloadConfig invalidates SearchEngineService caches dynamically", async () => {
  const origInvalidate = searchEngineService.invalidateCaches.bind(searchEngineService);
  const origInitProvider = serverManager.initProvider.bind(serverManager);
  let invalidated = false;
  let providerReinitialized = false;

  searchEngineService.setCachedPage("17:test-key", { ok: true }, 60);
  assert.deepEqual(searchEngineService.getCachedPage("17:test-key"), { ok: true });

  searchEngineService.invalidateCaches = (pid?: number) => {
    invalidated = true;
    origInvalidate(pid);
  };
  serverManager.initProvider = () => {
    providerReinitialized = true;
  };

  try {
    await serverManager.reloadConfig();
    assert.equal(providerReinitialized, true);
    assert.equal(invalidated, true);
    assert.equal(searchEngineService.getCachedPage("17:test-key"), undefined);
  } finally {
    searchEngineService.invalidateCaches = origInvalidate;
    serverManager.initProvider = origInitProvider;
  }
});

test("CatalogSyncService.getStatus scopes lastSyncedAt per profileId and restores from SystemConfig", async () => {
  const origGetCount = searchEngineService.getCatalogCount.bind(searchEngineService);
  const origEpCount = CatalogEpisode.count;
  const origFindByPk = SystemConfig.findByPk;

  const iso17 = "2026-12-14T16:45:00.000Z";
  searchEngineService.getCatalogCount = async () => 10;
  (CatalogEpisode as any).count = async () => 0;
  (SystemConfig as any).findByPk = async (key: string) => {
    if (key === "catalog_last_sync_17") return { value: iso17 };
    if (key === "catalog_backfill_17" || key === "catalog_backfill_99") {
      return { value: { moviePage: 1, seriesPage: 1, movieDone: false, seriesDone: false } };
    }
    return null;
  };

  try {
    const status17 = await catalogSyncService.getStatus(17);
    assert.equal(new Date(status17.lastSyncedAt as Date).toISOString(), iso17);

    const status99 = await catalogSyncService.getStatus(99);
    assert.equal(status99.lastSyncedAt, null, "Profile 99 must not inherit Profile 17 lastSyncedAt");
  } finally {
    searchEngineService.getCatalogCount = origGetCount;
    (CatalogEpisode as any).count = origEpCount;
    (SystemConfig as any).findByPk = origFindByPk;
  }
});
