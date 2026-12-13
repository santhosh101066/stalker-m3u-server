import test from "node:test";
import assert from "node:assert/strict";
import { stalkerV2 } from "@/routes/stalkerV2";
import { searchEngineService } from "@/services/SearchEngineService";
import { catalogSyncService } from "@/services/CatalogSyncService";
import { serverManager } from "@/serverManager";
import { ConfigProfile } from "@/models/ConfigProfile";
import { CatalogEpisode } from "@/models/CatalogEpisode";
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

test("/api/v2/series caches multi-page episodes in CatalogEpisode and serves page 2 from cache", async () => {
  const handler = findRouteHandler("/api/v2/series");
  const origFindOneProfile = ConfigProfile.findOne;
  const origFindByPkUser = User.findByPk;
  const origFindAllEps = CatalogEpisode.findAll;
  const origGetCachedPage = searchEngineService.getCachedPage.bind(searchEngineService);
  const origSetCachedPage = searchEngineService.setCachedPage.bind(searchEngineService);
  const origGetProvider = serverManager.getProvider.bind(serverManager);

  const mockEpisodes = Array.from({ length: 20 }, (_, i) => ({
    seriesNumber: i + 1,
    data: { id: `ep-${i + 1}`, name: `Episode ${i + 1}`, series_number: i + 1, is_episode: 1 },
  }));
  let liveCalled = false;

  (ConfigProfile as any).findOne = async () => ({ id: 17, isActive: true });
  (User as any).findByPk = async () => ({ id: 1, allowAdult: true });
  (CatalogEpisode as any).findAll = async () => mockEpisodes;
  searchEngineService.getCachedPage = () => undefined;
  searchEngineService.setCachedPage = () => {};
  serverManager.getProvider = () =>
    ({
      getSeries: async () => {
        liveCalled = true;
        return { js: { data: [], total_items: 0 } };
      },
    }) as any;

  try {
    const page2 = await handler(
      createMockRequest({ movieId: "500", seasonId: "1", page: 2 }),
      createMockH(),
    );
    assert.equal(liveCalled, false, "Page 2 of cached episodes should serve locally");
    assert.equal(page2.source, "local");
    assert.equal(page2.page, 2);
    assert.equal(page2.total_items, 20);
    assert.equal(page2.data.length, 6);
    assert.equal(page2.data[0].id, "ep-15");
  } finally {
    (ConfigProfile as any).findOne = origFindOneProfile;
    (User as any).findByPk = origFindByPkUser;
    (CatalogEpisode as any).findAll = origFindAllEps;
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
