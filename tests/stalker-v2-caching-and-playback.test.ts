import test from "node:test";
import assert from "node:assert/strict";
import { stalkerV2 } from "@/routes/stalkerV2";
import { searchEngineService } from "@/services/SearchEngineService";
import { catalogSyncService } from "@/services/CatalogSyncService";
import { serverManager } from "@/serverManager";
import { ConfigProfile } from "@/models/ConfigProfile";
import { User } from "@/models/User";

function findRouteHandler(path: string) {
  const route = stalkerV2.find((r) => r.path === path && r.method === "GET");
  if (!route || typeof route.handler !== "function") {
    throw new Error(`Route GET ${path} not found`);
  }
  return route.handler as (request: any, h: any) => Promise<any>;
}

function createMockH() {
  return {
    redirect: (url: string) => ({ _redirect: url }),
    response: (body: any) => {
      const res: any = {
        _body: body,
        _status: 200,
        _headers: {} as Record<string, string>,
        code(status: number) {
          res._status = status;
          return res;
        },
        header(k: string, v: string) {
          res._headers[k] = v;
          return res;
        },
      };
      return res;
    },
  };
}

function createMockRequest(query: Record<string, any> = {}) {
  return {
    query,
    auth: { credentials: { id: 1, role: "admin" } },
    headers: {},
  };
}

test("/api/v2/movies serves Meilisearch even when movieDone=false if requested page has items", async () => {
  const handler = findRouteHandler("/api/v2/movies");
  const origFindOneProfile = ConfigProfile.findOne;
  const origFindByPkUser = User.findByPk;
  const origGetCatalogCount = searchEngineService.getCatalogCount.bind(searchEngineService);
  const origGetBackfillState = catalogSyncService.getBackfillState.bind(catalogSyncService);
  const origSearchCatalog = searchEngineService.searchCatalog.bind(searchEngineService);
  const origGetProvider = serverManager.getProvider.bind(serverManager);

  let liveCalled = false;

  (ConfigProfile as any).findOne = async () => ({ id: 17, isActive: true });
  (User as any).findByPk = async () => ({ id: 1, allowAdult: true });
  searchEngineService.getCatalogCount = async () => 500;
  catalogSyncService.getBackfillState = async () => ({
    moviePage: 10,
    seriesPage: 1,
    movieDone: false,
    seriesDone: false,
  });
  searchEngineService.searchCatalog = async () => ({
    items: [{ id: "901", name: "Meili Movie", cmd: "/media/file_901.mpg" }],
    total: 500,
    engine: "meilisearch",
  });
  serverManager.getProvider = () =>
    ({
      getMovies: async () => {
        liveCalled = true;
        return { js: { data: [], total_items: 0 } };
      },
    }) as any;

  try {
    const result = await handler(
      createMockRequest({ category: "10", page: 1 }),
      createMockH(),
    );
    assert.equal(liveCalled, false, "Should serve from Meilisearch without hitting Live");
    assert.equal(result.source, "meilisearch");
    assert.equal(result.data.length, 1);
    assert.equal(result.data[0].id, "901");
  } finally {
    (ConfigProfile as any).findOne = origFindOneProfile;
    (User as any).findByPk = origFindByPkUser;
    searchEngineService.getCatalogCount = origGetCatalogCount;
    catalogSyncService.getBackfillState = origGetBackfillState;
    searchEngineService.searchCatalog = origSearchCatalog;
    serverManager.getProvider = origGetProvider;
  }
});

test("/api/v2/movies falls back to pageCache -> Live -> write-through when Meilisearch page is empty", async () => {
  const handler = findRouteHandler("/api/v2/movies");
  const origFindOneProfile = ConfigProfile.findOne;
  const origFindByPkUser = User.findByPk;
  const origGetCatalogCount = searchEngineService.getCatalogCount.bind(searchEngineService);
  const origGetBackfillState = catalogSyncService.getBackfillState.bind(catalogSyncService);
  const origSearchCatalog = searchEngineService.searchCatalog.bind(searchEngineService);
  const origGetCachedPage = searchEngineService.getCachedPage.bind(searchEngineService);
  const origSetCachedPage = searchEngineService.setCachedPage.bind(searchEngineService);
  const origUpsertCatalogItems = catalogSyncService.upsertCatalogItems.bind(catalogSyncService);
  const origGetProvider = serverManager.getProvider.bind(serverManager);

  const pageStore = new Map<string, any>();
  let liveCalls = 0;
  let upsertedCount = 0;

  (ConfigProfile as any).findOne = async () => ({ id: 17, isActive: true });
  (User as any).findByPk = async () => ({ id: 1, allowAdult: true });
  searchEngineService.getCatalogCount = async () => 50;
  catalogSyncService.getBackfillState = async () => ({
    moviePage: 2,
    seriesPage: 1,
    movieDone: false,
    seriesDone: false,
  });
  searchEngineService.searchCatalog = async () => ({
    items: [],
    total: 0,
    engine: "meilisearch",
  });
  searchEngineService.getCachedPage = (k: string) => pageStore.get(k);
  searchEngineService.setCachedPage = (k: string, v: any) => {
    pageStore.set(k, v);
  };
  catalogSyncService.upsertCatalogItems = async (_p, _m, items) => {
    upsertedCount += items.length;
    return { newCount: items.length, newItems: items };
  };
  serverManager.getProvider = () =>
    ({
      getMovies: async () => {
        liveCalls++;
        return {
          js: {
            data: [{ id: "777", name: "Live Movie", cmd: "/media/file_777.mpg" }],
            total_items: 1,
          },
        };
      },
    }) as any;

  try {
    // 1st request: Meili miss -> pageCache miss -> Live -> writes to pageCache & Meili
    const first = await handler(
      createMockRequest({ category: "99", page: 5 }),
      createMockH(),
    );
    assert.equal(liveCalls, 1);
    assert.equal(upsertedCount, 1);
    assert.equal(first.source, "live");
    assert.equal(first.data[0].id, "777");
    assert.equal(pageStore.size, 1);

    // 2nd request: Meili still miss -> pageCache HIT -> no Live call
    const second = await handler(
      createMockRequest({ category: "99", page: 5 }),
      createMockH(),
    );
    assert.equal(liveCalls, 1, "Second request must be served from pageCache");
    assert.equal(second.data[0].id, "777");
  } finally {
    (ConfigProfile as any).findOne = origFindOneProfile;
    (User as any).findByPk = origFindByPkUser;
    searchEngineService.getCatalogCount = origGetCatalogCount;
    catalogSyncService.getBackfillState = origGetBackfillState;
    searchEngineService.searchCatalog = origSearchCatalog;
    searchEngineService.getCachedPage = origGetCachedPage;
    searchEngineService.setCachedPage = origSetCachedPage;
    catalogSyncService.upsertCatalogItems = origUpsertCatalogItems;
    serverManager.getProvider = origGetProvider;
  }
});

test("/api/v2/series fetches episodes from live portal and serves subsequent hits from pageCache with source live", async () => {
  const handler = findRouteHandler("/api/v2/series");
  const origFindOneProfile = ConfigProfile.findOne;
  const origFindByPkUser = User.findByPk;
  const origGetCachedPage = searchEngineService.getCachedPage.bind(searchEngineService);
  const origSetCachedPage = searchEngineService.setCachedPage.bind(searchEngineService);
  const origGetProvider = serverManager.getProvider.bind(serverManager);

  const mockEpisodes = Array.from({ length: 6 }, (_, i) => ({
    id: `ep-${i + 15}`,
    name: `Episode ${i + 15}`,
    series_number: i + 15,
    is_episode: 1,
  }));
  const pageMem = new Map<string, any>();
  let liveCalls = 0;

  (ConfigProfile as any).findOne = async () => ({ id: 17, isActive: true });
  (User as any).findByPk = async () => ({ id: 1, allowAdult: true });
  searchEngineService.getCachedPage = (k: string) => pageMem.get(k);
  searchEngineService.setCachedPage = (k: string, v: any) => pageMem.set(k, v);
  serverManager.getProvider = () =>
    ({
      getSeries: async () => {
        liveCalls++;
        return { js: { data: mockEpisodes, total_items: 20 } };
      },
    }) as any;

  try {
    const first = await handler(
      createMockRequest({ movieId: "500", seasonId: "1", page: 2 }),
      createMockH(),
    );
    assert.equal(liveCalls, 1);
    assert.equal(first.source, "live");
    assert.equal(first.page, 2);
    assert.equal(first.total_items, 20);
    assert.equal(first.data.length, 6);
    assert.equal(first.data[0].id, "ep-15");

    const second = await handler(
      createMockRequest({ movieId: "500", seasonId: "1", page: 2 }),
      createMockH(),
    );
    assert.equal(liveCalls, 1, "Second request should hit pageCache without calling live portal");
    assert.equal(second.source, "live");
    assert.equal(second.data[0].id, "ep-15");
  } finally {
    (ConfigProfile as any).findOne = origFindOneProfile;
    (User as any).findByPk = origFindByPkUser;
    searchEngineService.getCachedPage = origGetCachedPage;
    searchEngineService.setCachedPage = origSetCachedPage;
    serverManager.getProvider = origGetProvider;
  }
});

test("/api/v2/movie-link validates inputs and rejects empty/nothing_to_play responses", async () => {
  const handler = findRouteHandler("/api/v2/movie-link");
  const origFindByPkUser = User.findByPk;
  const origGetProvider = serverManager.getProvider.bind(serverManager);

  (User as any).findByPk = async () => ({ id: 1, allowAdult: true });
  serverManager.getProvider = () =>
    ({
      getMovieLink: async () => ({ js: { cmd: "", error: "nothing_to_play" } }),
      getSeriesLink: async () => ({ js: { cmd: "ffmpeg http://ok/ep1.ts" } }),
    }) as any;

  try {
    const missingParams = await handler(createMockRequest({}), createMockH());
    assert.equal(missingParams._status, 400);

    const nothingToPlay = await handler(
      createMockRequest({ id: "500", cmd: "/media/file_999.mpg" }),
      createMockH(),
    );
    assert.equal(nothingToPlay._status, 404);
    assert.equal(nothingToPlay._body.success, false);

    const validSeries = await handler(
      createMockRequest({ id: "500", series: "2", cmd: "/media/file_888.mpg" }),
      createMockH(),
    );
    assert.equal(validSeries._status, 200);
    assert.equal(validSeries._body.js.cmd, "ffmpeg http://ok/ep1.ts");
  } finally {
    (User as any).findByPk = origFindByPkUser;
    serverManager.getProvider = origGetProvider;
  }
});

test("/api/v2/movies omits mediaType filter when querying a specific VOD categoryId so web-series categories serve from Meilisearch", async () => {
  const handler = findRouteHandler("/api/v2/movies");
  const origFindOneProfile = ConfigProfile.findOne;
  const origFindByPkUser = User.findByPk;
  const origGetCatalogCount = searchEngineService.getCatalogCount.bind(searchEngineService);
  const origGetBackfillState = catalogSyncService.getBackfillState.bind(catalogSyncService);
  const origSearchCatalog = searchEngineService.searchCatalog.bind(searchEngineService);

  let capturedMediaType: any = "NOT_CALLED";
  let capturedCategoryId: any = null;

  (ConfigProfile as any).findOne = async () => ({ id: 17, isActive: true });
  (User as any).findByPk = async () => ({ id: 1, allowAdult: true });
  searchEngineService.getCatalogCount = async () => 500;
  catalogSyncService.getBackfillState = async () => ({
    moviePage: 10,
    seriesPage: 1,
    movieDone: false,
    seriesDone: false,
  });
  searchEngineService.searchCatalog = async (params: any) => {
    capturedMediaType = params.mediaType;
    capturedCategoryId = params.categoryId;
    return {
      items: [{ id: "333758", name: "Tamil Web Series Item", is_series: 1 }],
      total: 308,
      engine: "meilisearch",
    };
  };

  try {
    const res = await handler(
      createMockRequest({ category: "38", page: 5, sort: "latest" }),
      createMockH(),
    );
    assert.equal(capturedMediaType, undefined);
    assert.equal(capturedCategoryId, "38");
    assert.equal(res.source, "meilisearch");
    assert.equal(res.total_items, 308);
    assert.equal(res.data.length, 1);
  } finally {
    (ConfigProfile as any).findOne = origFindOneProfile;
    (User as any).findByPk = origFindByPkUser;
    searchEngineService.getCatalogCount = origGetCatalogCount;
    catalogSyncService.getBackfillState = origGetBackfillState;
    searchEngineService.searchCatalog = origSearchCatalog;
  }
});

test("/api/v2/movie-link returns 404 when getMovieLink throws nothing_to_play", async () => {
  const handler = findRouteHandler("/api/v2/movie-link");
  const origFindByPkUser = User.findByPk;
  const origGetProvider = serverManager.getProvider.bind(serverManager);

  (User as any).findByPk = async () => ({ id: 1, allowAdult: true });
  serverManager.getProvider = () =>
    ({
      getMovieLink: async () => {
        throw new Error("nothing_to_play");
      },
    }) as any;

  try {
    const res = await handler(
      createMockRequest({ id: "2899058", cmd: "http://example.com/index.m3u8" }),
      createMockH(),
    );
    assert.equal(res._status, 404);
    assert.equal(res._body.success, false);
    assert.equal(res._body.error, "nothing_to_play");
  } finally {
    (User as any).findByPk = origFindByPkUser;
    serverManager.getProvider = origGetProvider;
  }
});

test("CatalogSyncService.syncBackfillBatch retries transient auth/429 failures and advances contiguous watermark cleanly", async () => {
  const origGetProvider = serverManager.getProvider.bind(serverManager);
  const origUpsert = catalogSyncService.upsertCatalogItemsDetailed.bind(catalogSyncService);

  let getTokenCalls = 0;
  const pageAttempts = new Map<number, number>();
  const upsertedPages: number[] = [];

  serverManager.getProvider = () =>
    ({
      isIdle: () => true,
      getToken: async () => {
        getTokenCalls++;
        return "tok-1";
      },
      getMovies: async ({ page }: { page: number }) => {
        const count = (pageAttempts.get(page) || 0) + 1;
        pageAttempts.set(page, count);
        // Page 11 fails once with Authorization failed, then succeeds on retry
        if (page === 11 && count === 1) {
          throw new Error("Authorization failed.");
        }
        // Page 13 fails all 3 attempts (initial + 2 retries) -> stays in failedPages while watermark stops at 13
        if (page === 13) {
          throw new Error("429 Too Many Requests");
        }
        return {
          js: {
            total_items: 1000,
            max_page_items: 14,
            data: [{ id: String(page * 100), name: `Movie ${page}` }],
          },
        };
      },
    }) as any;

  catalogSyncService.upsertCatalogItemsDetailed = async (_pid, _type, _items, page) => {
    upsertedPages.push(page);
    return { newMovies: 1, newSeries: 0, totalNew: 1, newSamples: [] };
  };

  try {
    const result = await catalogSyncService.syncBackfillBatch(17, "movie", 10, 5, true);
    assert.ok(getTokenCalls >= 2, "Should warm token initially and refresh once after auth error");
    assert.equal(result.pagesFetched, 4, "Pages 10, 11, 12, 14 should succeed");
    assert.equal(result.nextPage, 13, "Watermark must stop at first uncompleted page (13)");
    assert.deepEqual(result.failedPages, [], "Page 13 is at watermark so it will naturally be re-attempted next run");
    assert.ok(upsertedPages.includes(11), "Page 11 should succeed after retry");
    assert.ok(upsertedPages.includes(14), "Page 14 should complete concurrently");
  } finally {
    serverManager.getProvider = origGetProvider;
    catalogSyncService.upsertCatalogItemsDetailed = origUpsert;
  }
});

