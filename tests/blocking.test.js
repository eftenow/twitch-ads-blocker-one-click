const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const vm = require("node:vm");

const read = file => readFileSync(`extension/${file}`, "utf8");

for (const enabled of [true, false]) {
  test(`startup with conflict report pending and enabled=${enabled}`, async () => {
    const scripts = [];
    vm.runInNewContext(read("inject.js"), {
      chrome: {
        runtime: { getURL: path => path },
        storage: { local: { get: (_, done) => done({ enabled }) } }
      },
      window: { addEventListener() {} },
      document: {
        getElementById: () => null,
        createElement: () => ({ dataset: {} }),
        head: { appendChild: script => scripts.push(script.src) }
      },
      setTimeout() {}
    });
    await new Promise(setImmediate);
    assert.equal(scripts.includes("injected/vaft.js"), enabled);
  });
}

const engine = read("injected/vaft.js");
const workerCode = engine.slice(engine.indexOf("function declareOptions"), engine.indexOf("function maskAsNative"))
  + engine.slice(engine.indexOf("function hookWorkerFetch"), engine.indexOf("function getAccessToken"))
  + "declareOptions(globalThis); hookWorkerFetch();";

for (const [name, query, resolution] of [
  ["plain playlist", "", ",RESOLUTION=1280x720"],
  ["signed playlist", "?token=abc", ",RESOLUTION=1280x720"],
  ["missing resolution", "", ""]
]) {
  test(`blocks ad segments and preserves live segments with ${name}`, async () => {
    const master = "https://usher.ttvnw.net/api/channel/hls/test.m3u8?sig=abc";
    const media = "https://cdn.example/live.m3u8" + query;
    const worker = {
      URL, Response, Blob, atob, postMessage() {},
      fetch: async url => new Response(url === master
        ? `#EXTM3U\n#EXT-X-TWITCH-INFO:SERVER-TIME="1"\n#EXT-X-STREAM-INF:BANDWIDTH=100,CODECS="avc1"${resolution}\n${media}\n`
        : '#EXTM3U\n#EXT-X-DATERANGE:ID="twitch-stitched-ad",TYPE="MIDROLL"\n#EXTINF:2,live\nlive.ts\n#EXTINF:2,ad\nad.ts\n')
    };
    vm.runInNewContext(workerCode, worker);
    worker.BackupSwapFirst = false;
    await worker.fetch(master);
    await worker.fetch(media);
    assert.equal(worker.AdSegmentCache.has("ad.ts"), true);
    assert.equal(worker.AdSegmentCache.has("live.ts"), false);
    await worker.fetch(master);
  });
}

test("switches to clean backup video during a pre-roll", async () => {
  const master = "https://usher.ttvnw.net/api/channel/hls/test.m3u8?sig=abc";
  const media = "https://cdn.example/live.m3u8?token=abc";
  const backup = "https://cdn.example/backup.m3u8";
  const worker = {
    URL, Response, Blob, atob, setTimeout, clearTimeout, postMessage() {},
    getAccessToken: async () => Response.json({
      data: { streamPlaybackAccessToken: { signature: "backup", value: "test" } }
    }),
    fetch: async url => {
      if (url === media) return new Response('#EXTM3U\n#EXT-X-DATERANGE:ID="twitch-stitched-ad",TYPE="PREROLL"\n#EXTINF:2,ad\nad.ts\n');
      if (url === backup) return new Response("#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:1\n#EXTINF:2,live\nbackup.ts\n");
      if (url === "ad.ts") return new Response("");
      return new Response(`#EXTM3U\n#EXT-X-TWITCH-INFO:SERVER-TIME="1"\n#EXT-X-STREAM-INF:BANDWIDTH=100,CODECS="avc1",RESOLUTION=1280x720\n${url === master ? media : backup}\n`);
    }
  };
  vm.runInNewContext(workerCode, worker);
  await worker.fetch(master);
  const playlist = await (await worker.fetch(media)).text();
  assert.match(playlist, /backup\.ts/);
  assert.doesNotMatch(playlist, /ad\.ts/);
});

test("counts a visible VAFT banner once per break", async () => {
  const overlay = { style: { display: "none" } };
  const storage = {};
  let poll;
  vm.runInNewContext(read("stats.js"), {
    chrome: { storage: { local: {
      get: (defaults, done) => done({ ...defaults, ...storage }),
      set: (values, done) => { Object.assign(storage, values); done(); }
    } } },
    window: { addEventListener() {} },
    document: { querySelector: selector => selector === ".video-player .tas-adblock-overlay" ? overlay : null },
    setInterval: callback => { poll = callback; }
  });
  for (const display of ["none", "block", "block", "none", "block"]) {
    overlay.style.display = display;
    poll();
  }
  await new Promise(setImmediate);
  assert.equal(storage.stats.adBreaksBlocked, 2);
});
