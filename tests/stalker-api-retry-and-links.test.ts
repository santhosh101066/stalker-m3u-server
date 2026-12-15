import test from "node:test";
import assert from "node:assert/strict";
import { httpClient } from "@/utils/httpClient";
import { initialConfig } from "@/config/server";
import { stalkerApi } from "@/utils/stalker";

// Helper to reset stalkerApi internal cache between tests
function resetStalkerState() {
  const api: any = stalkerApi;
  if (api.cache) {
    api.cache.flushAll();
    api.cache.set("auth_token", "test-token", 3600);
  }
  if (api.inFlight) {
    api.inFlight.clear();
  }
  api.seriesEndpointUnsupported = false;
  initialConfig.hostname = "portal.example.com";
  initialConfig.port = "8080";
  initialConfig.contextPath = "stalker_portal";
  initialConfig.nativeCmd = false;
}

test("getMovies retries on empty js.data and caches once non-empty result arrives", async () => {
  resetStalkerState();
  const originalRequest = httpClient.request.bind(httpClient);
  let calls = 0;

  (httpClient as any).request = async () => {
    calls++;
    if (calls < 3) {
      return { status: 200, data: { js: { data: [], total_items: 0 } } };
    }
    return {
      status: 200,
      data: {
        js: {
          data: [{ id: "101", name: "Test Movie", cmd: "/media/file_101.mpg" }],
          total_items: 1,
        },
      },
    };
  };

  try {
    const res = await stalkerApi.getMovies({ category: "10", page: 1 });
    assert.equal(calls, 3, "Expected 3 attempts when first two return empty data");
    assert.equal(res.js.data.length, 1);
    assert.equal(res.js.data[0].id, "101");

    // Second call should hit StalkerAPI in-memory cache (no new HTTP call)
    const cachedRes = await stalkerApi.getMovies({ category: "10", page: 1 });
    assert.equal(calls, 3, "Expected cached result without another HTTP call");
    assert.equal(cachedRes.js.data.length, 1);
  } finally {
    (httpClient as any).request = originalRequest;
  }
});

test("getMovies does NOT cache empty response after retries exhaust", async () => {
  resetStalkerState();
  const originalRequest = httpClient.request.bind(httpClient);
  let calls = 0;

  (httpClient as any).request = async () => {
    calls++;
    if (calls <= 3) {
      return { status: 200, data: { js: { data: [], total_items: 0 } } };
    }
    return {
      status: 200,
      data: {
        js: {
          data: [{ id: "202", name: "Recovered Movie", cmd: "/media/file_202.mpg" }],
          total_items: 1,
        },
      },
    };
  };

  try {
    const first = await stalkerApi.getMovies({ category: "20", page: 2 });
    assert.equal(first.js.data.length, 0);
    assert.equal(calls, 3);

    // Must not be cached — next call should hit live again and succeed
    const second = await stalkerApi.getMovies({ category: "20", page: 2 });
    assert.equal(second.js.data.length, 1);
    assert.equal(second.js.data[0].id, "202");
    assert.equal(calls, 4);
  } finally {
    (httpClient as any).request = originalRequest;
  }
});

test("getMoviesGroups and getChannels retry when portal returns empty array", async () => {
  resetStalkerState();
  const originalRequest = httpClient.request.bind(httpClient);
  let groupCalls = 0;
  let channelCalls = 0;

  (httpClient as any).request = async (cfg: any) => {
    const action = cfg?.params?.action;
    if (action === "get_categories") {
      groupCalls++;
      if (groupCalls === 1) {
        return { status: 200, data: { js: [] } };
      }
      return { status: 200, data: { js: [{ id: "1", title: "Action" }] } };
    }
    if (action === "get_all_channels") {
      channelCalls++;
      if (channelCalls === 1) {
        return { status: 200, data: { js: { data: [] } } };
      }
      return { status: 200, data: { js: { data: [{ id: "10", name: "BBC One", cmd: "ffmpeg http://ch/10" }] } } };
    }
    return { status: 200, data: { js: {} } };
  };

  try {
    const groups = await stalkerApi.getMoviesGroups();
    assert.equal(groupCalls, 2);
    assert.equal(groups.js.length, 1);

    const channels = await stalkerApi.getChannels();
    assert.equal(channelCalls, 2);
    assert.equal(channels.js.data.length, 1);
  } finally {
    (httpClient as any).request = originalRequest;
  }
});

test("makeRequest retries on transient 502/503 network errors", async () => {
  resetStalkerState();
  const originalRequest = httpClient.request.bind(httpClient);
  let calls = 0;

  (httpClient as any).request = async () => {
    calls++;
    if (calls < 2) {
      const err: any = new Error("Request failed with status code 503");
      err.isAxiosError = true;
      err.response = { status: 503 };
      throw err;
    }
    return {
      status: 200,
      data: {
        js: {
          data: [{ id: "303", name: "Movie After 503", cmd: "/media/file_303.mpg" }],
          total_items: 1,
        },
      },
    };
  };

  try {
    const res = await stalkerApi.getMovies({ category: "30", page: 1 });
    assert.equal(calls, 2);
    assert.equal(res.js.data[0].id, "303");
  } finally {
    (httpClient as any).request = originalRequest;
  }
});

test("getMovieLink ALWAYS uses explicit cmd even when nativeCmd is false and NEVER falls back to /media/file_${id}.mpg", async () => {
  resetStalkerState();
  initialConfig.nativeCmd = false;
  const originalRequest = httpClient.request.bind(httpClient);
  const sentCmds: string[] = [];

  (httpClient as any).request = async (cfg: any) => {
    sentCmds.push(cfg?.params?.cmd);
    return {
      status: 200,
      data: { js: { cmd: "ffmpeg http://stream.example.com/exact_movie.mkv" } },
    };
  };

  try {
    const res: any = await stalkerApi.getMovieLink({
      series: "",
      id: 5000,
      download: 0,
      cmd: "/media/file_99812.mpg",
    });
    assert.deepEqual(sentCmds, ["/media/file_99812.mpg"]);
    assert.equal(res.js.cmd, "ffmpeg http://stream.example.com/exact_movie.mkv");
  } finally {
    (httpClient as any).request = originalRequest;
  }
});

test("getMovieLink does NOT fall back to /media/file_${id}.mpg when explicit cmd fails or returns nothing_to_play", async () => {
  resetStalkerState();
  initialConfig.nativeCmd = false;
  const originalRequest = httpClient.request.bind(httpClient);
  const sentCmds: string[] = [];

  (httpClient as any).request = async (cfg: any) => {
    sentCmds.push(cfg?.params?.cmd);
    return {
      status: 200,
      data: { js: { cmd: "", error: "nothing_to_play" } },
    };
  };

  try {
    await assert.rejects(
      () =>
        stalkerApi.getMovieLink({
          series: "",
          id: 5000,
          download: 0,
          cmd: "/media/file_99812.mpg",
        }),
      /nothing_to_play|stream|cmd/i,
    );
    assert.deepEqual(sentCmds, ["/media/file_99812.mpg"], "Must not fall back to /media/file_5000.mpg");
  } finally {
    (httpClient as any).request = originalRequest;
  }
});

test("getSeriesLink ALWAYS uses explicit cmd and NEVER falls back to /media/file_${id}.mpg or String(id)", async () => {
  resetStalkerState();
  initialConfig.nativeCmd = false;
  initialConfig.contextPath = "";
  const originalRequest = httpClient.request.bind(httpClient);
  const sentCmds: string[] = [];

  (httpClient as any).request = async (cfg: any) => {
    sentCmds.push(cfg?.params?.cmd);
    return {
      status: 200,
      data: { js: { cmd: "", error: "nothing_to_play" } },
    };
  };

  try {
    await assert.rejects(
      () =>
        stalkerApi.getSeriesLink({
          series: "4",
          id: 7000,
          download: 0,
          cmd: "/media/file_88123.mpg",
        }),
      /nothing_to_play|stream|cmd/i,
    );
    assert.deepEqual(sentCmds, ["/media/file_88123.mpg"], "Must not fall back to /media/file_7000.mpg or 7000");
  } finally {
    (httpClient as any).request = originalRequest;
  }
});

test("getMovieLink and getSeriesLink reject invalid id when cmd is omitted", async () => {
  resetStalkerState();
  await assert.rejects(
    () => stalkerApi.getMovieLink({ series: "", id: 0, download: 0 }),
    /id|cmd/i,
  );
  await assert.rejects(
    () => stalkerApi.getSeriesLink({ series: "1", id: NaN, download: 0 }),
    /id|cmd/i,
  );
});

test("getMovieLink tries /media/file_${id}.mpg first when cmd is an HTTP URL and falls back to HTTP cmd if needed", async () => {
  resetStalkerState();
  initialConfig.nativeCmd = true;
  const originalRequest = httpClient.request.bind(httpClient);
  const sentCmds: string[] = [];

  (httpClient as any).request = async (cfg: any) => {
    const sent = cfg?.params?.cmd;
    sentCmds.push(sent);
    if (sent === "/media/file_2899058.mpg") {
      return {
        status: 200,
        data: { js: { cmd: "http://212.102.58.186:55899/stream/index.m3u8?token=abc" } },
      };
    }
    return { status: 200, data: { js: { cmd: "", error: "nothing_to_play" } } };
  };

  try {
    const res: any = await stalkerApi.getMovieLink({
      series: "",
      id: 2899058,
      download: 0,
      cmd: "http://212.102.58.186:55899/stream/index.m3u8",
    });
    assert.deepEqual(sentCmds, ["/media/file_2899058.mpg"]);
    assert.equal(res.js.cmd, "http://212.102.58.186:55899/stream/index.m3u8?token=abc");

    // Fallback case when portal rejects /media/file_${id}.mpg and expects the HTTP URL cmd
    sentCmds.length = 0;
    (httpClient as any).request = async (cfg: any) => {
      const sent = cfg?.params?.cmd;
      sentCmds.push(sent);
      if (sent === "/media/file_2899059.mpg") {
        return { status: 200, data: { js: { cmd: "", error: "nothing_to_play" } } };
      }
      return {
        status: 200,
        data: { js: { cmd: "http://example.com/live/movie.m3u8?token=xyz" } },
      };
    };

    const fallbackRes: any = await stalkerApi.getMovieLink({
      series: "",
      id: 2899059,
      download: 0,
      cmd: "http://example.com/live/movie.m3u8",
    });
    assert.deepEqual(sentCmds, ["/media/file_2899059.mpg", "http://example.com/live/movie.m3u8"]);
    assert.equal(fallbackRes.js.cmd, "http://example.com/live/movie.m3u8?token=xyz");
  } finally {
    (httpClient as any).request = originalRequest;
  }
});
