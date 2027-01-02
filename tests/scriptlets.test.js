const test   = require('node:test');
const assert = require('node:assert');
const vm     = require('vm');

// ─── SCRIPTLET FUNCTION EXTRACTION ─────
// The scriptlet functions are pure JS — no chrome APIs, no imports at runtime.
// We extract them from the ES module by stripping the export keywords,
// then evaluate them in a vm context to test in isolation.

const fs   = require('fs');
const path = require('path');

const engineCode = fs.readFileSync(
  path.join(__dirname, '..', 'extension', 'scriptlets', 'engine.js'), 'utf8'
)
  .replace(/import[\s\S]*?from\s+['"][^'"]+['"];?\s*/g, '')
  .replace(/^export\s+/gm, '');

const fingerprintRandomizationCode = fs.readFileSync(
  path.join(__dirname, '..', 'extension', 'scriptlets', 'fingerprintRandomization.js'), 'utf8'
);

const plain = value => JSON.parse(JSON.stringify(value));

const libCode = fs.readFileSync(
  path.join(__dirname, '..', 'extension', 'scriptlets', 'lib.js'), 'utf8'
)
  .replace(/^export\s+function/gm, 'function')
  .replace(/^export\s+const\s+SCRIPTLET_MAP.*/ms, ''); // Strip Map export — not needed for unit tests

function makeWindow() {
  return {
    setTimeout:    (fn, d) => { try { fn(); } catch(e) {} return 1; },
    setInterval:   () => 1,
    clearTimeout:  () => {},
    clearInterval: () => {},
    fetch:         () => Promise.resolve({ ok: true }),
    Response:      class { constructor(b, o) { this.blob=b; this.status=o.status; } },
    Blob:          class { constructor(p, o) { this.parts=p; this.type=o.type; } },
    XMLHttpRequest: class { open() {} send() {} },
    eval:          (code) => code,
    location:      { hostname: 'test.example.com' },
    document: {
      querySelectorAll: () => [],
      documentElement: { setAttribute: () => {}, getAttribute: () => null }
    },
    MutationObserver: class { observe() {} }
  };
}

function runScriptlet(name, args, windowOverrides = {}) {
  const win = { ...makeWindow(), ...windowOverrides, console };
  win.window = new Proxy(win, {});
  const sandbox = win;
  vm.createContext(sandbox);
  vm.runInContext(libCode, sandbox);
  vm.runInContext(`${name}(${JSON.stringify(args)})`, sandbox);
  return sandbox;
}

function runFingerprintRandomization({
  language = 'en-US',
  languages = ['en-US', 'en'],
  hostname = 'www.example.com',
  saltBytes = [1, 2, 3, 4, 5, 6, 7, 8],
  exposeSeedForTest = false
} = {}) {
  const storage = new Map();
  const storageAccesses = [];
  const sandbox = {
    console,
    location: { hostname },
    sessionStorage: {
      getItem: key => {
        storageAccesses.push(['getItem', key]);
        return storage.get(key) || null;
      },
      setItem: (key, value) => {
        storageAccesses.push(['setItem', key]);
        storage.set(key, String(value));
      }
    },
    crypto: {
      getRandomValues: buffer => {
        for (let i = 0; i < buffer.length; i++) buffer[i] = saltBytes[i % saltBytes.length];
        return buffer;
      }
    },
    Uint8Array,
    Uint8ClampedArray
  };
  sandbox.self = sandbox;
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.__storageAccesses = storageAccesses;
  vm.createContext(sandbox);
  vm.runInContext(`
    const initialLanguage = ${JSON.stringify(language)};
    const initialLanguages = ${JSON.stringify(languages)};
    function Navigator() {}
    function getLanguage() { return initialLanguage; }
    function getLanguages() { return initialLanguages.slice(); }
    Object.defineProperty(Navigator.prototype, 'language', {
      get: getLanguage,
      configurable: true,
      enumerable: true
    });
    Object.defineProperty(Navigator.prototype, 'languages', {
      get: getLanguages,
      configurable: true,
      enumerable: true
    });
    self.Navigator = Navigator;
    self.navigator = new Navigator();
  `, sandbox);
  const code = exposeSeedForTest
    ? fingerprintRandomizationCode.replace(
      'const seed = fnv1a(seedScope + \'|\' + salt);',
      'const seed = fnv1a(seedScope + \'|\' + salt); self.__chromaFprTestSeedScope = seedScope; self.__chromaFprTestSeed = seed;'
    )
    : fingerprintRandomizationCode;
  vm.runInContext(code, sandbox);
  return sandbox;
}

// ─── ABORT-ON-PROPERTY-READ ─────
test('bundled anti-detection rules', async (t) => {
  const parser = {};
  vm.createContext(parser);
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/subscriptions/parser.js'), 'utf8')
    .replace(/^export\s+/gm, ''), parser);
  const { scriptletRules } = parser.parseList(fs.readFileSync(
    path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));
  function page(hostname, overrides = {}) {
    const pendingTimers = [];
    const base = makeWindow();
    const sandbox = { ...base, console,
      setTimeout: (callback) => { pendingTimers.push(callback); return pendingTimers.length; },
      ...overrides,
      document: { ...base.document, ...(overrides.document || {}) } };
    sandbox.window = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(fs.readFileSync(path.join(__dirname, '../extension/scriptlets/lib.js'), 'utf8')
      .replace(/^export\s+/gm, ''), sandbox);
    for (const rule of scriptletRules) {
      if (!rule.domains?.some(domain => hostname === domain || hostname.endsWith('.' + domain))) continue;
      vm.runInContext(`SCRIPTLET_MAP.get(${JSON.stringify(rule.scriptlet)})(${JSON.stringify(rule.args)})`, sandbox);
    }
    return { sandbox, pendingTimers };
  }

  await t.test('Dailymotion canary stays true and only its detector timer is suppressed', () => {
    for (const host of ['www.dailymotion.com', 'geo.dailymotion.com']) {
      const { sandbox, pendingTimers } = page(host);
      assert.strictEqual(vm.runInContext('__NATIVEADS_CANARY__', sandbox), true);
      vm.runInContext(`
        __NATIVEADS_CANARY__ = false;
        setTimeout(function adBlockerDetection() { window.blocked = true; }, 100);
        setTimeout(function playerProgress() { window.progress = true; }, 100);
      `, sandbox);
      assert.strictEqual(vm.runInContext('__NATIVEADS_CANARY__', sandbox), true);
      assert.strictEqual(pendingTimers.length, 1);
      pendingTimers[0]();
      assert.strictEqual(sandbox.blocked, undefined);
      assert.strictEqual(sandbox.progress, true);
    }
  });

  await t.test('MLive stops detector access and recovery scripts but permits normal DOM work', () => {
    const { sandbox } = page('www.mlive.com');
    vm.runInContext(`
      _sp_ = { consent: 'unchanged' };
      admiral('engage');
    `, sandbox);
    assert.throws(() => vm.runInContext('_sp_._networkListenerData', sandbox), /ReferenceError/);
    assert.strictEqual(vm.runInContext('_sp_.consent', sandbox), 'unchanged');
    assert.strictEqual(sandbox.admrlLoaded, true);
    sandbox.document.currentScript = { textContent: 'load admiral recovery' };
    assert.throws(() => vm.runInContext('document.createElement', sandbox), /ReferenceError/);
    sandbox.document.currentScript = { textContent: 'render article' };
    assert.doesNotThrow(() => vm.runInContext('document.createElement', sandbox));
  });

  await t.test('lookalike and unrelated hosts receive no site hooks', () => {
    for (const host of ['notdailymotion.com', 'dailymotion.com.example', 'notmlive.com', 'example.com']) {
      const { sandbox } = page(host);
      assert.strictEqual(sandbox.__NATIVEADS_CANARY__, undefined);
      assert.strictEqual(sandbox.admiral, undefined);
      assert.strictEqual(Object.getOwnPropertyDescriptor(sandbox, '_sp_'), undefined);
    }
  });

  await t.test('Pinterest rules prune home/search feeds and startup maps without changing organic pins', () => {
    const organic = { id: 'organic', title: 'Sponsored post design ideas', images: { orig: 'pin.jpg' } };
    const ad = { id: 'promoted', pin_promotion_id: 'campaign-1', images: { orig: 'ad.jpg' } };
    const payloads = [
      [{ resource_response: { data: [ad, ad, organic, ad], bookmark: 'next' } },
        { resource_response: { data: [organic], bookmark: 'next' } }],
      [{ resource_response: { data: { results: [ad, organic], bookmark: 'search-next' } } },
        { resource_response: { data: { results: [organic], bookmark: 'search-next' } } }],
      [{ initialReduxState: { pins: { a: ad, b: organic }, resources: {
        UserHomefeedResource: { first: { data: [ad, organic] }, second: { data: [organic, ad] } }
      }, user: { id: 'user' } } },
        { initialReduxState: { pins: { b: organic }, resources: {
          UserHomefeedResource: { first: { data: [organic] }, second: { data: [organic] } }
        }, user: { id: 'user' } } }],
      [{ unrelated: { data: [ad, organic] } }, { unrelated: { data: [ad, organic] } }]
    ];
    for (const host of ['pinterest.com', 'www.pinterest.com', 'notpinterest.com', 'pinterest.com.example']) {
      const { sandbox } = page(host);
      for (const [before, after] of payloads) {
        sandbox.input = JSON.stringify(before);
        const result = vm.runInContext('JSON.parse(input)', sandbox);
        assert.deepStrictEqual(plain(result), host === 'pinterest.com' || host === 'www.pinterest.com' ? after : before);
      }
    }
  });

  await t.test('Plex rules prune VOD Ad arrays from fetch responses and JSON.parse without altering media streams', async () => {
    const adPayload = {
      MediaContainer: {
        playQueueID: 'pq-1',
        Metadata: [
          {
            ratingKey: '5d9f351368e4c8001fb5e61d',
            Ad: [{ internal: true, type: 'vmap', url: 'https://vod.provider.plex.tv/vmap?x=1' }],
            Media: [{ id: 1, Part: [{ key: '/library/parts/1.m3u8', Stream: [{ id: 'eng', streamType: 3 }] }] }],
            Marker: [{ type: 'credits', startTimeOffset: 1000 }]
          },
          {
            ratingKey: 'personal-item',
            Media: [{ id: 2, Part: [{ key: '/library/parts/2.m3u8' }] }]
          }
        ]
      }
    };
    const expectedPruned = {
      MediaContainer: {
        playQueueID: 'pq-1',
        Metadata: [
          {
            ratingKey: '5d9f351368e4c8001fb5e61d',
            Media: [{ id: 1, Part: [{ key: '/library/parts/1.m3u8', Stream: [{ id: 'eng', streamType: 3 }] }] }],
            Marker: [{ type: 'credits', startTimeOffset: 1000 }]
          },
          {
            ratingKey: 'personal-item',
            Media: [{ id: 2, Part: [{ key: '/library/parts/2.m3u8' }] }]
          }
        ]
      }
    };
    for (const host of ['watch.plex.tv', 'app.plex.tv', 'notplex.tv', 'plex.tv.example']) {
      const shouldPrune = host === 'watch.plex.tv' || host === 'app.plex.tv';
      class MockResponse {
        constructor(raw) { this._raw = raw; }
        json() { return Promise.resolve(JSON.parse(this._raw)); }
      }
      const { sandbox } = page(host, { Response: MockResponse });
      sandbox.input = JSON.stringify(adPayload);
      const parsed = vm.runInContext('JSON.parse(input)', sandbox);
      const fetched = await vm.runInContext('new Response(input).json()', sandbox);
      assert.deepStrictEqual(plain(parsed), shouldPrune ? expectedPruned : adPayload, host);
      assert.deepStrictEqual(plain(fetched), shouldPrune ? expectedPruned : adPayload, host);
    }
  });

  await t.test('Pluto TV rules prune VOD DASH ad periods and session adBreaks without touching Live TV or lookalikes', async () => {
    const vodMpd = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<MPD type="static" mediaPresentationDuration="PT255.000S">',
      '<Period id="movie-1" duration="PT120.000S" start="PT0S"><BaseURL>https://siloh-ns1.plutotv.net/528_pluto/clip/movie/dash/</BaseURL></Period>',
      '<Period id="ad-1" duration="PT30.000S" start="PT120.000S"><BaseURL>https://siloh-ns1.plutotv.net/mp4/v1/id3(p=clik,id=ad1)/</BaseURL></Period>',
      '<Period id="ad-2" duration="PT15.000S" start="PT150.000S"><BaseURL>https://siloh-ns1.plutotv.net/v1/jit/p(7_ad%2Fcreative%2Fad2%2F)/</BaseURL></Period>',
      '<Period id="movie-2" duration="PT80.000S" start="PT165.000S"><BaseURL>https://siloh-ns1.plutotv.net/528_pluto/clip/movie/dash/</BaseURL></Period>',
      '<Period id="bumper" duration="PT10.000S" start="PT245.000S"><BaseURL>https://siloh-ns1.plutotv.net/v1/jit/p(ptv_ad_bumper_15)/</BaseURL></Period>',
      '</MPD>'
    ].join('');
    const liveMpd = [
      '<MPD type="dynamic" minimumUpdatePeriod="PT300.000S">',
      '<Period id="live-ad" duration="PT30.000S" start="PT100.000S"><BaseURL>https://siloh-ns1.plutotv.net/mp4/v1/id3(p=clik,id=live1)/</BaseURL></Period>',
      '<Period id="live-1" duration="PT300.000S" start="PT130.000S"><BaseURL>https://siloh-ns1.plutotv.net/573_pluto/clip/live/dash/</BaseURL></Period>',
      '</MPD>'
    ].join('');
    const vodSession = {
      streamStartTime: '2026-12-20T02:27:32.000Z',
      streamInfo: { streamType: 'episode', streamID: 'ep1' },
      adBreaks: [{ startTime: '2026-12-20T02:29:32.000Z', adBreakDuration: 45000 }],
      clips: [
        { type: 'clip', clipID: 'movie1', name: 'Bad Santa', startTime: '2026-12-20T02:27:32.000Z', endTime: '2026-12-20T02:29:32.000Z', thumbnails: [{ width: 320 }] },
        { type: 'creative', clipID: 'ad1', name: 'Bad Santa', startTime: '2026-12-20T02:29:32.000Z', endTime: '2026-12-20T02:30:17.000Z' },
        { type: 'clip', clipID: 'movie1', name: 'Bad Santa', startTime: '2026-12-20T02:30:17.000Z', endTime: '2026-12-20T02:31:37.000Z' },
        { type: 'clip', clipID: 'promo1', name: 'Dancing Astronaut 15s v1 - Promo', startTime: '2026-12-20T02:31:37.000Z', endTime: '2026-12-20T02:31:47.000Z' }
      ]
    };
    const liveSession = {
      streamStartTime: '2026-12-20T02:27:23.000Z',
      streamInfo: { streamType: 'channel', streamID: 'ch1' },
      adBreaks: [{ startTime: '2026-12-20T02:33:53.000Z', adBreakDuration: 180000 }],
      clips: [{ type: 'clip', clipID: 'live1', name: 'Catch Me If You Can', startTime: '2026-12-20T02:21:44.000Z', endTime: '2026-12-20T02:33:53.000Z' }]
    };

    for (const host of ['pluto.tv', 'www.pluto.tv', 'notpluto.tv', 'pluto.tv.example']) {
      const shouldPatch = host === 'pluto.tv' || host === 'www.pluto.tv';
      class MockResponse {
        constructor(body, init = {}) {
          this._body = String(body);
          this.status = init.status || 200;
          this.statusText = init.statusText || 'OK';
          this.ok = this.status >= 200 && this.status < 300;
          this.headers = init.headers;
          this.url = init.url || '';
        }
        clone() { return new MockResponse(this._body, { status: this.status, statusText: this.statusText, headers: this.headers, url: this.url }); }
        text() { return Promise.resolve(this._body); }
        json() { return Promise.resolve(JSON.parse(this._body)); }
      }
      const { sandbox } = page(host, {
        Response: MockResponse,
        Headers,
        fetch: async (url) => {
          const u = String(url);
          const body = u.includes('episode/ep1/main.mpd') ? vodMpd
            : u.includes('channel/ch1/stream.mpd') ? liveMpd
            : u.includes('session-vod') ? JSON.stringify(vodSession)
            : JSON.stringify(liveSession);
          return new MockResponse(body, { status: 200, url: u, headers: { 'content-type': 'application/dash+xml', 'content-length': String(body.length) } });
        }
      });

      const gotVodMpd = await vm.runInContext('window.fetch("https://ipv4.pluto.tv/api/tn/video/playout/v2/stitch/dash/episode/ep1/main.mpd?x=1").then(async r => ({ text: await r.text(), url: r.url }))', sandbox);
      const gotLiveMpd = await vm.runInContext('window.fetch("https://ipv4.pluto.tv/api/tn/video/playout/v2/stitch/dash/channel/ch1/stream.mpd?x=1").then(r => r.text())', sandbox);
      const gotVodSession = plain(await vm.runInContext('window.fetch("https://ipv4.pluto.tv/session-vod").then(r => r.json())', sandbox));
      const gotLiveSession = plain(await vm.runInContext('window.fetch("https://ipv4.pluto.tv/session-live").then(r => r.json())', sandbox));

      if (shouldPatch) {
        assert.ok(gotVodMpd.text.includes('mediaPresentationDuration="PT200.000S"'), host);
        assert.ok(gotVodMpd.text.includes('id="movie-1" duration="PT120.000S" start="PT0S"'), host);
        assert.ok(gotVodMpd.text.includes('id="movie-2" duration="PT80.000S" start="PT120.000S"'), host);
        assert.ok(!gotVodMpd.text.includes('id="ad-1"') && !gotVodMpd.text.includes('id="ad-2"') && !gotVodMpd.text.includes('id="bumper"'), host);
        assert.strictEqual(gotVodMpd.url, 'https://ipv4.pluto.tv/api/tn/video/playout/v2/stitch/dash/episode/ep1/main.mpd?x=1');
        assert.deepStrictEqual(gotVodSession.adBreaks, [], host);
        assert.strictEqual(gotVodSession.clips.length, 2, host);
        assert.strictEqual(gotVodSession.clips[0].startTime, '2026-12-20T02:27:32.000Z');
        assert.strictEqual(gotVodSession.clips[0].endTime, '2026-12-20T02:29:32.000Z');
        assert.strictEqual(gotVodSession.clips[1].startTime, '2026-12-20T02:29:32.000Z');
        assert.strictEqual(gotVodSession.clips[1].endTime, '2026-12-20T02:30:52.000Z');
      } else {
        assert.strictEqual(gotVodMpd.text, vodMpd, host);
        assert.deepStrictEqual(gotVodSession, vodSession, host);
      }
      assert.strictEqual(gotLiveMpd, liveMpd, host);
      assert.deepStrictEqual(gotLiveSession, liveSession, host);
    }
  });

  await t.test('Prime Video rules prune Remote ad breaks, pause ads, and legacy cuepoints while preserving Main/Card items and transitionTimecodes', () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));
    const primePayload = {
      transitionTimecodes: { result: { skipIntro: { startMs: 10000, endMs: 40000 } } },
      vodPlaybackUrls: {
        result: {
          playbackUrls: {
            urlSets: { default: { urls: { manifest: { url: 'https://cdn.example/main.mpd' } } } },
            cuepoints: { encodedManifest: 'abc', pauseBehavior: '{}' }
          }
        }
      },
      vodPlaylistedPlaybackUrls: {
        result: {
          playbackUrls: {
            fullTitleDurationMs: 3756006,
            pauseBehavior: 'https://public-alb.us-east-2.prod.regolith.prime-video.amazon.dev/getAds?format=PAUSE_ADS_STATIC',
            pauseAdsResolution: {
              pauseAdsResolutionUrl: 'https://public-alb.us-east-2.prod.regolith.prime-video.amazon.dev/getAds?format=PAUSE_ADS_STATIC'
            },
            intraTitlePlaylist: [
              { type: 'Remote', urlsInPriorityOrder: ['/cdp/getVideoAds?adMarkerId=0'], shouldShowOnScrubBar: true },
              { type: 'Card', startMs: 0, endMs: 6006, contentMetadata: { contentSubType: 'Logo' } },
              { type: 'Main', startMs: 0, endMs: 1458874, urls: [{ url: 'https://cdn.example/part1.mpd' }] },
              { type: 'Remote', urlsInPriorityOrder: ['/cdp/getVideoAds?adMarkerId=1458874'], shouldShowOnScrubBar: true },
              { type: 'Main', startMs: 1458874, endMs: 3750000, urls: [{ url: 'https://cdn.example/part2.mpd' }] }
            ]
          }
        }
      }
    };
    const expectedPruned = {
      transitionTimecodes: { result: { skipIntro: { startMs: 10000, endMs: 40000 } } },
      vodPlaybackUrls: {
        result: {
          playbackUrls: {
            urlSets: { default: { urls: { manifest: { url: 'https://cdn.example/main.mpd' } } } }
          }
        }
      },
      vodPlaylistedPlaybackUrls: {
        result: {
          playbackUrls: {
            fullTitleDurationMs: 3756006,
            intraTitlePlaylist: [
              { type: 'Card', startMs: 0, endMs: 6006, contentMetadata: { contentSubType: 'Logo' } },
              { type: 'Main', startMs: 0, endMs: 1458874, urls: [{ url: 'https://cdn.example/part1.mpd' }] },
              { type: 'Main', startMs: 1458874, endMs: 3750000, urls: [{ url: 'https://cdn.example/part2.mpd' }] }
            ]
          }
        }
      }
    };

    for (const host of ['www.primevideo.com', 'www.amazon.com', 'www.amazon.co.uk', 'notprimevideo.com', 'primevideo.com.example']) {
      const shouldPrune = host === 'www.primevideo.com' || host === 'www.amazon.com' || host === 'www.amazon.co.uk';
      const { sandbox } = page(host);
      sandbox.input = JSON.stringify(primePayload);
      const parsed = plain(vm.runInContext('JSON.parse(input)', sandbox));
      assert.deepStrictEqual(parsed, shouldPrune ? expectedPruned : primePayload, host);
    }

    const primeNetworkRules = parsedList.networkRules.filter(rule =>
      rule.condition?.urlFilter?.includes('/cdp/getVideoAds') ||
      rule.condition?.urlFilter?.includes('regolith.prime-video.amazon.dev/getAds')
    );
    assert.strictEqual(primeNetworkRules.length, 6);
    for (const rule of primeNetworkRules) {
      assert.strictEqual(rule.action?.type, 'block');
      assert.deepStrictEqual(plain(rule.condition?.resourceTypes), ['xmlhttprequest']);
      assert.ok(Array.isArray(rule.condition?.initiatorDomains) && rule.condition.initiatorDomains.length > 0);
    }
  });

  await t.test('Fandango at Home rules prune AVOD mid-roll spots while preserving pre-roll advertStreamingSessions and contentSearch definitions', () => {
    const stripSecure = text => text.startsWith('/*-secure-') ? text.slice(10, -2) : text;
    const advertResponse = {
      _type: 'advertContentResponse',
      advertContent: [{
        _type: 'advertContent',
        advertContentDefinitionId: ['78940'],
        advertContentId: ['3'],
        advertStreamingSessions: [{
          _type: 'advertStreamingSessionList',
          advertStreamingSession: [{
            advertId: ['1235102'],
            advertType: ['preRoll']
          }]
        }],
        contentId: ['2302740'],
        maxVideoQuality: ['hdx'],
        midRollSpotSecond: ['681', '1553', '2409'],
        state: ['created']
      }],
      status: ['success']
    };
    const expectedAdvertResponse = {
      _type: 'advertContentResponse',
      advertContent: [{
        _type: 'advertContent',
        advertContentDefinitionId: ['78940'],
        advertContentId: ['3'],
        advertStreamingSessions: [{
          _type: 'advertStreamingSessionList',
          advertStreamingSession: [{
            advertId: ['1235102'],
            advertType: ['preRoll']
          }]
        }],
        contentId: ['2302740'],
        maxVideoQuality: ['hdx'],
        state: ['created']
      }],
      status: ['success']
    };
    const midRollResponse = {
      _type: 'advertContent',
      advertContentId: ['3'],
      contentId: ['2302740'],
      advertStreamingSessions: [{
        _type: 'advertStreamingSessionList',
        advertStreamingSession: [{ advertId: ['999999'], advertType: ['midRoll'] }]
      }],
      midRollSpotSecond: ['681', '1553']
    };
    const expectedMidRollResponse = {
      _type: 'advertContent',
      advertContentId: ['3'],
      contentId: ['2302740'],
      advertStreamingSessions: [{
        _type: 'advertStreamingSessionList',
        advertStreamingSession: [{ advertId: ['999999'], advertType: ['midRoll'] }]
      }]
    };
    const contentSearchResponse = {
      _type: 'contentList',
      content: [{
        _type: 'content',
        contentId: ['2302740'],
        advertContentDefinitions: [{
          _type: 'advertContentDefinitionList',
          advertContentDefinition: [{
            _type: 'advertContentDefinition',
            advertContentDefinitionId: ['78940'],
            midRollSpotSecond: ['681', '1553', '2409'],
            preRollEnabled: ['true']
          }]
        }]
      }]
    };

    for (const host of ['athome.fandango.com', 'www.vudu.com', 'www.fandango.com', 'athome.fandango.com.example', 'notvudu.com']) {
      const shouldPrune = host === 'athome.fandango.com' || host === 'www.vudu.com';
      const { sandbox } = page(host);

      sandbox.input = stripSecure(`/*-secure-${JSON.stringify(advertResponse)}*/`);
      assert.deepStrictEqual(
        plain(vm.runInContext('JSON.parse(input)', sandbox)),
        shouldPrune ? expectedAdvertResponse : advertResponse,
        `${host} advertContentResponse`
      );

      sandbox.input = stripSecure(`/*-secure-${JSON.stringify(midRollResponse)}*/`);
      assert.deepStrictEqual(
        plain(vm.runInContext('JSON.parse(input)', sandbox)),
        shouldPrune ? expectedMidRollResponse : midRollResponse,
        `${host} advertContentMidRollGet`
      );

      sandbox.input = stripSecure(`/*-secure-${JSON.stringify(contentSearchResponse)}*/`);
      assert.deepStrictEqual(
        plain(vm.runInContext('JSON.parse(input)', sandbox)),
        contentSearchResponse,
        `${host} contentSearch`
      );
    }
  });

  await t.test('Sling TV rule disables VOD SSAI and pause ads while leaving Live TV, DVR, and third-party manifests untouched', () => {
    const vodAuth = {
      jwt: 'tok',
      ssai_manifest: 'https://p-dynaman.movetv.com/manifest/vod/25321eaa/widevine/master.m3u8?brand=sling&supports_slot_template=sltp&plan_type=freestream',
      ad_manifest: 'https://p-dynaman.movetv.com/manifest/ad/master.m3u8?brand=sling',
      qvt: {
        playback_info: {
          content_type: 'svod',
          dai_vod_enable: true,
          dai_linear_enable: true,
          ad_info: { ads_service_url: 'https://p-adapt.movetv.com/fw' }
        }
      }
    };
    const expectedVodAuth = {
      jwt: 'tok',
      ssai_manifest: 'https://p-dynaman.movetv.com/manifest/vod/25321eaa/widevine/master.m3u8?brand=sling&plan_type=freestream&dai_vod_enable=false',
      ad_manifest: null,
      qvt: {
        playback_info: {
          content_type: 'svod',
          dai_vod_enable: false,
          dai_linear_enable: true
        }
      }
    };
    const liveAuth = {
      jwt: 'tok',
      ssai_manifest: 'https://p-dynaman.movetv.com/manifest/live/chan1/widevine/master.m3u8?supports_slot_template=sltp',
      ad_manifest: 'https://p-dynaman.movetv.com/manifest/ad/master.m3u8',
      qvt: {
        playback_info: {
          content_type: 'linear',
          dai_linear_enable: true,
          ad_info: { channel_name: 'cnn' }
        }
      }
    };
    const dvrAuth = {
      jwt: 'tok',
      ssai_manifest: 'https://p-dynaman.movetv.com/manifest/dvr/rec1/widevine/master.m3u8?supports_slot_template=sltp',
      qvt: {
        playback_info: {
          content_type: 'recording',
          dai_dvr_enable: true,
          ad_info: { channel_name: 'dvr' }
        }
      }
    };
    const thirdPartyVodAuth = {
      jwt: 'tok',
      ssai_manifest: 'https://evil.example/manifest/vod/123/master.m3u8?supports_slot_template=sltp',
      ad_manifest: 'https://evil.example/manifest/ad/master.m3u8',
      qvt: {
        playback_info: {
          content_type: 'svod',
          dai_vod_enable: true,
          ad_info: { ads_service_url: 'https://evil.example/fw' }
        }
      }
    };

    for (const host of ['watch.sling.com', 'sling.com', 'notsling.com', 'watch.sling.com.example']) {
      const shouldPatch = host === 'watch.sling.com' || host === 'sling.com';
      const { sandbox } = page(host, { URL });

      sandbox.input = JSON.stringify(vodAuth);
      const gotVod = plain(vm.runInContext('JSON.parse(input)', sandbox));
      if (shouldPatch) {
        const parsedUrl = new URL(gotVod.ssai_manifest);
        assert.strictEqual(parsedUrl.searchParams.get('dai_vod_enable'), 'false', host);
        assert.strictEqual(parsedUrl.searchParams.has('supports_slot_template'), false, host);
        assert.strictEqual(parsedUrl.searchParams.get('brand'), 'sling', host);
        assert.strictEqual(parsedUrl.searchParams.get('plan_type'), 'freestream', host);
        assert.deepStrictEqual(gotVod, expectedVodAuth, host);
      } else {
        assert.deepStrictEqual(gotVod, vodAuth, host);
      }

      sandbox.input = JSON.stringify(liveAuth);
      assert.deepStrictEqual(plain(vm.runInContext('JSON.parse(input)', sandbox)), liveAuth, `${host} live`);

      sandbox.input = JSON.stringify(dvrAuth);
      assert.deepStrictEqual(plain(vm.runInContext('JSON.parse(input)', sandbox)), dvrAuth, `${host} dvr`);

      sandbox.input = JSON.stringify(thirdPartyVodAuth);
      assert.deepStrictEqual(plain(vm.runInContext('JSON.parse(input)', sandbox)), thirdPartyVodAuth, `${host} third-party`);
    }
  });

  await t.test('Cineverse / Matchpoint family rules prune CSAI ad fields and unwrap GumGum SSAI HLS segments', () => {
    const playDetails = {
      title: 'Jekyll',
      type: 'vod',
      url: '/api/cine-media/master?mdid=abc',
      duration: 5400,
      pause_time: 0,
      bif_url: 'https://cdn.matchpoint.tv/bifs/SD.bif',
      cuepoints: '0,680,1420',
      pre_roll_url: 'https://s.indq.net/?position=preroll',
      mid_roll_url: 'https://s.indq.net/?position=midroll',
      bumper_url: [{ url: 'https://cdn.matchpoint.tv/bumper.m3u8' }],
      details: { item_id: '1000000047253', title: 'Jekyll' }
    };
    const expectedPruned = {
      title: 'Jekyll',
      type: 'vod',
      url: '/api/cine-media/master?mdid=abc',
      duration: 5400,
      pause_time: 0,
      bif_url: 'https://cdn.matchpoint.tv/bifs/SD.bif',
      details: { item_id: '1000000047253', title: 'Jekyll' }
    };
    const seg35 = 'https://dove-cineverse.cdn-gc.matchpoint.tv/cinedigm/1000000062932/hls/media/375_000035.ts';
    const seg36 = 'https://dove-cineverse.cdn-gc.matchpoint.tv/cinedigm/1000000062932/hls/media/375_000036.ts';
    const seg37 = 'https://dove-cineverse.cdn-gc.matchpoint.tv/cinedigm/1000000062932/hls/media/375_000037.ts';
    const wrappedPlaylist = [
      '#EXTM3U',
      '#EXT-X-VERSION:4',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      '#EXTINF:10.01,',
      'https://dove-cineverse.cdn-gc.matchpoint.tv/cinedigm/1000000062932/hls/media/375_000033.ts',
      '#EXT-X-DISCONTINUITY',
      '#EXTINF:10.01,',
      'https://dove-cineverse.cdn-gc.matchpoint.tv/cinedigm/1000000062932/hls/media/375_000034.ts',
      '#EXT-X-DISCONTINUITY',
      '#EXT-X-KEY:METHOD=NONE',
      '#EXTINF:10.01,',
      `https://ssai.gumgum.com/gs/segment/ad3/id/cineverse/9040499/0/35/0/0/segment/video/1?gg.content=${encodeURIComponent(seg35)}`,
      '#EXTINF:10.01,',
      `https://ssai.gumgum.com/gs/segment/ad3/id/cineverse/9040499/0/35/0/1/segment/video/1?gg.content=${encodeURIComponent(seg36)}`,
      '#EXTINF:10.01,',
      `https://ssai.gumgum.com/gs/segment/ad3/id/cineverse/9040499/0/35/0/2/segment/video/1?gg.content=${encodeURIComponent(seg37)}`,
      '#EXT-X-DISCONTINUITY',
      '#EXTINF:10.01,',
      'https://dove-cineverse.cdn-gc.matchpoint.tv/cinedigm/1000000062932/hls/media/375_000038.ts'
    ].join('\n');
    const expectedPlaylist = [
      '#EXTM3U',
      '#EXT-X-VERSION:4',
      '#EXT-X-PLAYLIST-TYPE:VOD',
      '#EXTINF:10.01,',
      'https://dove-cineverse.cdn-gc.matchpoint.tv/cinedigm/1000000062932/hls/media/375_000033.ts',
      '#EXT-X-DISCONTINUITY',
      '#EXTINF:10.01,',
      'https://dove-cineverse.cdn-gc.matchpoint.tv/cinedigm/1000000062932/hls/media/375_000034.ts',
      '#EXTINF:10.01,',
      seg35,
      '#EXTINF:10.01,',
      seg36,
      '#EXTINF:10.01,',
      seg37,
      '#EXTINF:10.01,',
      'https://dove-cineverse.cdn-gc.matchpoint.tv/cinedigm/1000000062932/hls/media/375_000038.ts'
    ].join('\n');

    class MockXHR {
      constructor() { this.readyState = 0; this.responseType = ''; this._ls = []; }
      open(method, url) { this._url = url; }
      addEventListener(type, fn) { if (type === 'readystatechange') this._ls.push(fn); }
      send() {
        this.readyState = 4;
        this.responseText = wrappedPlaylist;
        this.response = wrappedPlaylist;
        for (const fn of this._ls) fn();
      }
    }

    const matchingHosts = [
      'www.midnightpulp.com',
      'midnightpulp.com',
      'streaming.cineverse.com',
      'www.cineverse.com',
      'www.asiancrush.com',
      'asiancrush.com',
      'www.retrocrush.tv',
      'retrocrush.tv',
      'www.dovechannel.com',
      'www.fandor.com',
      'www.screambox.com'
    ];
    for (const host of [...matchingHosts, 'notcineverse.com', 'notretrocrush.tv', 'streaming.cineverse.com.example']) {
      const shouldPatch = matchingHosts.includes(host);
      const { sandbox } = page(host, { URL, XMLHttpRequest: MockXHR });
      sandbox.input = JSON.stringify(playDetails);
      assert.deepStrictEqual(
        plain(vm.runInContext('JSON.parse(input)', sandbox)),
        shouldPatch ? expectedPruned : playDetails,
        host
      );
      const xhrOut = vm.runInContext(`(() => {
        const x = new XMLHttpRequest();
        x.open('GET', '/api/cine-media/playlist?f=https%3A%2F%2Fssai.gumgum.com%2Fgs%2Fstream%2Fmedia%2Fcineverse%2F9040499%2Fabc');
        x.send();
        return { text: x.responseText, resp: x.response };
      })()`, sandbox);
      assert.strictEqual(xhrOut.text, shouldPatch ? expectedPlaylist : wrappedPlaylist, `${host} xhr text`);
      assert.strictEqual(xhrOut.resp, shouldPatch ? expectedPlaylist : wrappedPlaylist, `${host} xhr resp`);
    }
  });

  await t.test('Filmzie rules stub Google IMA, allow /js/ads.js, block nuload/VMAP, and hide GPT slots', async () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    const allowProbe = parsedList.networkRules.find(rule => rule.condition?.urlFilter === '||filmzie.com/js/ads.js');
    assert.ok(allowProbe, 'must allow /js/ads.js probe');
    assert.strictEqual(allowProbe.action?.type, 'allow');
    assert.deepStrictEqual(plain(allowProbe.condition?.resourceTypes), ['script']);
    assert.deepStrictEqual(plain(allowProbe.condition?.initiatorDomains), ['filmzie.com']);

    const blockNuload = parsedList.networkRules.find(rule => rule.condition?.urlFilter === '||nuload.net^');
    assert.ok(blockNuload, 'must block nuload.net');
    assert.strictEqual(blockNuload.action?.type, 'block');
    assert.deepStrictEqual(plain(blockNuload.condition?.initiatorDomains), ['filmzie.com']);

    const blockVmap = parsedList.networkRules.find(rule => rule.condition?.urlFilter === '||filmzie.com/api/v1/video/stream/*/ad/vmap');
    assert.ok(blockVmap, 'must block Filmzie VMAP endpoint');
    assert.strictEqual(blockVmap.action?.type, 'block');
    assert.deepStrictEqual(plain(blockVmap.condition?.resourceTypes), ['xmlhttprequest']);
    assert.deepStrictEqual(plain(blockVmap.condition?.initiatorDomains), ['filmzie.com']);

    const gptCosmetic = parsedList.cosmeticRules.find(rule =>
      rule.selector === '[id^="div-gpt-"]' && rule.domains?.includes('filmzie.com') && !rule.isException
    );
    assert.ok(gptCosmetic, 'must hide GPT slots on filmzie.com');

    for (const host of ['filmzie.com', 'www.filmzie.com', 'notfilmzie.com', 'filmzie.com.example']) {
      const shouldStub = host === 'filmzie.com' || host === 'www.filmzie.com';
      const { sandbox } = page(host, { google: { cast: { ok: true } } });
      assert.strictEqual(vm.runInContext('window.google.cast.ok', sandbox), true, host);
      if (!shouldStub) {
        assert.strictEqual(vm.runInContext('window.google.ima', sandbox), undefined, host);
        continue;
      }

      const result = await vm.runInContext(`new Promise((resolve) => {
        const ima = window.google.ima;
        const container = new ima.AdDisplayContainer({}, {});
        container.initialize();
        const loader = new ima.AdsLoader(container);
        const errors = [];
        let cuePoints = null;
        loader.addEventListener(ima.AdsManagerLoadedEvent.Type.ADS_MANAGER_LOADED, (evt) => {
          const mgr = evt.getAdsManager({}, new ima.AdsRenderingSettings());
          cuePoints = mgr.getCuePoints();
          mgr.addEventListener(ima.AdErrorEvent.Type.AD_ERROR, (e) => {
            errors.push(e.getError().getErrorCode());
          });
          mgr.init(640, 360);
          mgr.start();
          mgr.destroy();
          mgr.start();
          resolve({ cuePoints, errors });
        });
        loader.requestAds(new ima.AdsRequest(), {});
      })`, sandbox);
      assert.deepStrictEqual(plain(result), { cuePoints: [], errors: [1009, 1009] }, host);
    }
  });

  await t.test('JustWatch rules prune SRA/player ad metadata, block sr-assets2, and hide MrrBanner/ad-unit slots', async () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    const blockSrAssets = parsedList.networkRules.find(rule => rule.condition?.urlFilter === '||sr-assets2.justwatch.com^');
    assert.ok(blockSrAssets, 'must block sr-assets2.justwatch.com');
    assert.strictEqual(blockSrAssets.action?.type, 'block');
    assert.deepStrictEqual(plain(blockSrAssets.condition?.initiatorDomains), ['justwatch.com']);

    const mrrCosmetic = parsedList.cosmeticRules.find(rule =>
      rule.selector === '.layout-container:has(> .mrr-banner-link)' && rule.domains?.includes('justwatch.com') && !rule.isException
    );
    assert.ok(mrrCosmetic, 'must hide MrrBanner containers on justwatch.com');

    const adUnitCosmetic = parsedList.cosmeticRules.find(rule =>
      rule.selector === '.ad-unit' && rule.domains?.includes('justwatch.com') && !rule.isException
    );
    assert.ok(adUnitCosmetic, 'must hide .ad-unit wrappers on justwatch.com');

    const sraPayload = {
      data: {
        sendSraBid: {
          __typename: 'SendSraBidPayload',
          ad: { bidId: 'b1', holdoutGroup: false, campaign: { name: 'CAMP' } }
        }
      }
    };
    const expectedSraPruned = {
      data: { sendSraBid: { __typename: 'SendSraBidPayload' } }
    };

    const getAdPayload = {
      data: {
        getAd: {
          bidID: 'b2',
          ads: [{ bidId: 'b2', campaign: { name: 'CAMP' } }]
        }
      }
    };
    const expectedGetAdPruned = {
      data: { getAd: { bidID: 'b2' } }
    };

    const playInfoPayload = {
      data: {
        getPlayInformation: {
          playbackId: 'pb1',
          vastTag: 'https://pubads.g.doubleclick.net/gampad/ads?iu=/123',
          availableAdBreaks: [900],
          adBreaks: [{ breakIndex: 1, start: 900.9, duration: 15, placement: 'jwtv_midroll' }],
          streams: [{
            manifestContent: '#EXTM3U\n#EXT-X-VERSION:3',
            manifestUrlDash: 'https://apis.justwatch.com/jwtv/manifest/dash.mpd',
            manifestUrlSignedVariants: 'https://apis.justwatch.com/jwtv/manifest/hls.m3u8',
            secureStreamPaths: [{ Path: 'https://video.justwatch.com/p', SignedCookie: 'c=1' }],
            drmConfigs: [{ drmType: 'widevine', laURL: 'https://apis.justwatch.com/drm/license' }]
          }],
          offer: { id: 'o1' }
        }
      }
    };
    const expectedPlayInfoPruned = {
      data: {
        getPlayInformation: {
          playbackId: 'pb1',
          streams: [{
            manifestContent: '#EXTM3U\n#EXT-X-VERSION:3',
            manifestUrlDash: 'https://apis.justwatch.com/jwtv/manifest/dash.mpd',
            secureStreamPaths: [{ Path: 'https://video.justwatch.com/p', SignedCookie: 'c=1' }],
            drmConfigs: [{ drmType: 'widevine', laURL: 'https://apis.justwatch.com/drm/license' }]
          }],
          offer: { id: 'o1' }
        }
      }
    };

    const organicPayload = {
      data: { urlV2: { id: 'd1', node: { id: 'tm85393', offers: [{ id: 'o1' }] } } }
    };

    for (const host of ['justwatch.com', 'www.justwatch.com', 'notjustwatch.com', 'justwatch.com.example']) {
      const shouldPrune = host === 'justwatch.com' || host === 'www.justwatch.com';
      class MockResponse {
        constructor(data) { this._data = data; }
        async json() { return JSON.parse(JSON.stringify(this._data)); }
      }
      const { sandbox } = page(host, { Response: MockResponse });

      for (const [label, before, after] of [
        ['sendSraBid', sraPayload, expectedSraPruned],
        ['getAd', getAdPayload, expectedGetAdPruned],
        ['getPlayInformation', playInfoPayload, expectedPlayInfoPruned],
        ['urlV2', organicPayload, organicPayload]
      ]) {
        sandbox.input = JSON.stringify(before);
        assert.deepStrictEqual(
          plain(vm.runInContext('JSON.parse(input)', sandbox)),
          shouldPrune ? after : before,
          `${host} JSON.parse ${label}`
        );

        sandbox.rawPayload = before;
        const viaResponse = await vm.runInContext('new Response(rawPayload).json()', sandbox);
        assert.deepStrictEqual(
          plain(viaResponse),
          shouldPrune ? after : before,
          `${host} Response.json ${label}`
        );
      }
    }
  });

  await t.test('Hulu VOD rules prune DASH SSAI ad periods over XHR and clear v6/playlist breaks and pause ads without touching Live TV or lookalikes', async () => {
    const vodMpd = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:hulu="urn:com:hulu:schema:mpd:2015" type="static" mediaPresentationDuration="PT1593.842S">',
      '<Period id="ad-bumper-0-0-0" duration="PT5.005S" start="PT0.000S"><hulu:SegmentType schemeIdUri="urn:com:hulu:segment-type:2018" value="bumper"></hulu:SegmentType></Period>',
      '<Period id="ad-1-0-0" duration="PT30.030S" start="PT5.005S"><hulu:SegmentType schemeIdUri="urn:com:hulu:segment-type:2018" value="ad"></hulu:SegmentType></Period>',
      '<Period id="content-0" duration="PT836.836S" start="PT35.035S"><hulu:SegmentType schemeIdUri="urn:com:hulu:segment-type:2018" value="content"></hulu:SegmentType></Period>',
      '<Period id="ad-2-0-0" duration="PT30.030S" start="PT871.871S"><hulu:SegmentType schemeIdUri="urn:com:hulu:segment-type:2018" value="ad"></hulu:SegmentType></Period>',
      '<Period id="content-1" duration="PT691.941S" start="PT901.901S"><hulu:SegmentType schemeIdUri="urn:com:hulu:segment-type:2018" value="content"></hulu:SegmentType></Period>',
      '</MPD>'
    ].join('');
    const liveMpd = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" xmlns:hulu="urn:com:hulu:schema:mpd:2015" type="dynamic">',
      '<Period id="ad-1-0-0" duration="PT30.030S" start="PT0.000S"><hulu:SegmentType schemeIdUri="urn:com:hulu:segment-type:2018" value="ad"></hulu:SegmentType></Period>',
      '<Period id="content-0" duration="PT836.836S" start="PT30.030S"><hulu:SegmentType schemeIdUri="urn:com:hulu:segment-type:2018" value="content"></hulu:SegmentType></Period>',
      '</MPD>'
    ].join('');

    const playlistPayload = {
      asset_playback_type: 'VOD',
      use_manifest_breaks: false,
      stream_url: 'https://hulu-vod.manifest.edge.bamgrid.com/hulu/v2/vod/dash/f530/6480/manifest.mpd?breaks=abc',
      wv_server: 'https://hulu.playback.edge.bamgrid.com/widevine-hulu/v1/hulu/vod/obtain-license/500686788',
      video_metadata: { length: 1528777 },
      breaks: [
        { pod: 0, type: 'AdBreakInfo', pos: 0, duration: 30030 },
        { pod: 1, type: 'AdBreakInfo', pos: 836836, duration: 30030 }
      ],
      custom_breaks_data: [{ asset_id: '1', pod: 1, type: 'AD' }],
      pause_ads: { minSecondsBetweenAds: 300, creatives: [{ id: 'p1' }] },
      sauron_id: 'sid'
    };
    const expectedPrunedPlaylist = {
      asset_playback_type: 'VOD',
      use_manifest_breaks: false,
      stream_url: 'https://hulu-vod.manifest.edge.bamgrid.com/hulu/v2/vod/dash/f530/6480/manifest.mpd?breaks=abc',
      wv_server: 'https://hulu.playback.edge.bamgrid.com/widevine-hulu/v1/hulu/vod/obtain-license/500686788',
      video_metadata: { length: 1528777 },
      breaks: [],
      custom_breaks_data: [],
      sauron_id: 'sid'
    };

    class MockXHR {
      constructor() { this.readyState = 0; this.status = 200; this.responseType = 'text'; this._ls = []; }
      open(method, url) { this._method = method; this._url = url; }
      addEventListener(type, fn) { if (type === 'readystatechange') this._ls.push(fn); }
      send() {
        const body = this._url.includes('/live/dash/') ? liveMpd : vodMpd;
        this.readyState = 4;
        this.responseText = body;
        this.response = body;
        for (const fn of this._ls) fn();
      }
    }

    for (const host of ['www.hulu.com', 'hulu.com', 'nothulu.com', 'hulu.com.example']) {
      const shouldPatch = host === 'www.hulu.com' || host === 'hulu.com';
      class MockResponse {
        constructor(data) { this._data = data; }
        async json() { return JSON.parse(JSON.stringify(this._data)); }
      }
      const { sandbox } = page(host, { XMLHttpRequest: MockXHR, Response: MockResponse });

      const vodOut = vm.runInContext(`(() => {
        const x = new window.XMLHttpRequest();
        x.open('GET', 'https://hulu-vod.manifest.edge.bamgrid.com/hulu/v2/vod/dash/f530/6480/manifest.mpd?breaks=abc');
        x.responseType = 'text';
        x.send();
        return x.responseText;
      })()`, sandbox);
      if (shouldPatch) {
        assert.ok(!vodOut.includes('id="ad-bumper-0-0-0"') && !vodOut.includes('id="ad-1-0-0"') && !vodOut.includes('id="ad-2-0-0"'), `${host} ad and bumper periods removed`);
        assert.ok(vodOut.includes('<Period id="content-0" duration="PT836.836S" start="PT0S">'), `${host} content-0 retimed`);
        assert.ok(vodOut.includes('<Period id="content-1" duration="PT691.941S" start="PT836.836S">'), `${host} content-1 retimed`);
        assert.ok(vodOut.includes('mediaPresentationDuration="PT1528.777S"'), `${host} duration updated`);
      } else {
        assert.strictEqual(vodOut, vodMpd, `${host} VOD MPD untouched`);
      }

      const liveOut = vm.runInContext(`(() => {
        const x = new window.XMLHttpRequest();
        x.open('GET', 'https://hulu-vod.manifest.edge.bamgrid.com/hulu/v2/live/dash/chan1/manifest.mpd');
        x.responseType = 'text';
        x.send();
        return x.responseText;
      })()`, sandbox);
      assert.strictEqual(liveOut, liveMpd, `${host} live URL untouched`);

      const dynamicOnVodUrl = vm.runInContext(`(() => {
        const x = new window.XMLHttpRequest();
        x.open('GET', 'https://hulu-vod.manifest.edge.bamgrid.com/hulu/v2/vod/dash/live-style/manifest.mpd');
        x.responseType = 'text';
        const origSend = x.send.bind(x);
        x.send = () => { x.readyState = 4; x.responseText = ${JSON.stringify(liveMpd)}; x.response = ${JSON.stringify(liveMpd)}; for (const fn of x._ls) fn(); };
        x.send();
        return x.responseText;
      })()`, sandbox);
      assert.strictEqual(dynamicOnVodUrl, liveMpd, `${host} dynamic MPD untouched`);

      sandbox.input = JSON.stringify(playlistPayload);
      assert.deepStrictEqual(
        plain(vm.runInContext('JSON.parse(input)', sandbox)),
        shouldPatch ? expectedPrunedPlaylist : playlistPayload,
        `${host} JSON.parse playlist`
      );
      sandbox.rawPayload = playlistPayload;
      assert.deepStrictEqual(
        plain(await vm.runInContext('new Response(rawPayload).json()', sandbox)),
        shouldPatch ? expectedPrunedPlaylist : playlistPayload,
        `${host} Response.json playlist`
      );
    }
  });

  await t.test('Disney+ rules prune SGAI adSession, insertion points, and break enforcement while preserving stream.insertion and playback metadata', async () => {
    const ctrRegular = {
      stream: {
        streamingType: 'VOD',
        sources: [{ priority: 1, complete: { url: 'https://vod-dsc.media.dssott.com/main.m3u8' } }],
        editorial: [{ label: 'up_next', offsetMillis: 5523208 }],
        playbackRights: { contentType: 'vod' },
        adsQos: { subscriptionType: 'ADS_REQUIRED', assetInsertionStrategy: 'SGAI' },
        insertion: {
          mode: 'SGAI',
          adSession: {
            id: 's1',
            getPodUrl: 'https://us-east-2.ads.digital.disneyadvertising.com/v2.11/sessions/s1/vod',
            getPauseUrl: 'https://us-east-2.ads.digital.disneyadvertising.com/v2.11/sessions/s1/pause'
          },
          points: [
            {
              id: 'INT-0',
              offset: 0,
              placement: 'PREROLL',
              content: [
                { type: 'AD_SERVICE_CONTENT', playoutRequired: true },
                { type: 'AUXILIARY_CONTENT', subtype: 'BRAND_BUMPER' }
              ]
            },
            {
              id: 'INT-2',
              offset: 1361000,
              placement: 'MIDROLL',
              content: [{ type: 'AD_SERVICE_CONTENT', playoutRequired: true, midrollIndex: 1 }]
            }
          ],
          breaks: [
            { content: 'PASSTHROUGH_ADS', seekEnforcementRequired: true },
            { content: 'SLATE', seekEnforcementRequired: true }
          ],
          seekEnforcementBehaviors: { default: { playoutRequired: false } }
        }
      }
    };
    const expectedPruned = {
      stream: {
        streamingType: 'VOD',
        sources: [{ priority: 1, complete: { url: 'https://vod-dsc.media.dssott.com/main.m3u8' } }],
        editorial: [{ label: 'up_next', offsetMillis: 5523208 }],
        playbackRights: { contentType: 'vod' },
        adsQos: { subscriptionType: 'ADS_REQUIRED', assetInsertionStrategy: 'SGAI' },
        insertion: {
          mode: 'SGAI',
          points: [],
          breaks: [],
          seekEnforcementBehaviors: { default: { playoutRequired: false } }
        }
      }
    };
    const adFreePayload = {
      stream: {
        sources: [{ priority: 1, complete: { url: 'https://vod-dsc.media.dssott.com/adfree.m3u8' } }],
        adsQos: { subscriptionType: 'NO_ADS_REQUIRED', assetInsertionStrategy: 'NONE' }
      }
    };

    for (const host of ['www.disneyplus.com', 'disneyplus.com', 'notdisneyplus.com', 'disneyplus.com.example']) {
      const shouldPrune = host === 'www.disneyplus.com' || host === 'disneyplus.com';
      class MockResponse {
        constructor(data) { this._data = data; }
        async json() { return JSON.parse(JSON.stringify(this._data)); }
      }
      const { sandbox } = page(host, { Response: MockResponse });

      for (const [label, before, after] of [
        ['ctr-regular', ctrRegular, expectedPruned],
        ['ad-free', adFreePayload, adFreePayload]
      ]) {
        sandbox.input = JSON.stringify(before);
        assert.deepStrictEqual(
          plain(vm.runInContext('JSON.parse(input)', sandbox)),
          shouldPrune ? after : before,
          `${host} JSON.parse ${label}`
        );
        sandbox.rawPayload = before;
        assert.deepStrictEqual(
          plain(await vm.runInContext('new Response(rawPayload).json()', sandbox)),
          shouldPrune ? after : before,
          `${host} Response.json ${label}`
        );
      }
    }
  });

  await t.test('BuzzFeed TV rules block VMAP and Hybrid_Web ad pods and skip videojs-contrib-ads waits on target hosts only', async () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    const expectedFilters = [
      '||data-store-trans-cdn.api.cms.amdvids.com/vmap/',
      '||prod.localnowapi.com/vod/api/v2/Advertising/GetPreRoll',
      '||mediatailor.us-east-1.amazonaws.com/v1/master/*/Hybrid_Web/'
    ];
    for (const urlFilter of expectedFilters) {
      const rule = parsedList.networkRules.find(r => r.condition?.urlFilter === urlFilter);
      assert.ok(rule, `must block ${urlFilter}`);
      assert.strictEqual(rule.action?.type, 'block');
      assert.deepStrictEqual(plain(rule.condition?.resourceTypes), ['xmlhttprequest']);
      assert.deepStrictEqual(plain(rule.condition?.initiatorDomains), ['buzzfeedtv.com', 'localnow.com']);
    }

    assert.ok(
      !parsedList.networkRules.some(r => String(r.condition?.urlFilter || '').includes('/video/play/')),
      'must not block /video/play/ metadata endpoint'
    );
    assert.ok(
      !parsedList.networkRules.some(r => String(r.condition?.urlFilter || '').includes('GetPlayback')),
      'must not block GetPlayback metadata endpoint'
    );
    assert.ok(
      !parsedList.networkRules.some(r => String(r.condition?.urlFilter || '').includes('streaming-orig-mcdn.api.cms.amdvids.com')),
      'must not block clean origin HLS CDN'
    );

    for (const host of ['buzzfeedtv.com', 'www.buzzfeedtv.com', 'localnow.com', 'www.localnow.com', 'notbuzzfeedtv.com', 'buzzfeedtv.com.example']) {
      const shouldSkip = ['buzzfeedtv.com', 'www.buzzfeedtv.com', 'localnow.com', 'www.localnow.com'].includes(host);
      const listeners = new Map();
      const doc = {
        addEventListener(type, fn, capture) {
          assert.strictEqual(capture, true, `${host} listener for ${type} should use capture phase`);
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        dispatch(type, target) {
          for (const fn of listeners.get(type) || []) fn({ target });
        }
      };
      page(host, { document: doc });

      const triggers = [];
      const eventHandlers = new Map();
      const player = {
        ads: {
          settings: { timeout: 5000 },
          nopreroll_: false,
          nopostroll_: false,
          inAdBreak: () => false,
          isContentResuming: () => false
        },
        on(type, fn) {
          if (!eventHandlers.has(type)) eventHandlers.set(type, []);
          eventHandlers.get(type).push(fn);
        },
        trigger(type) {
          triggers.push(type);
          if (type === 'nopreroll') this.ads.nopreroll_ = true;
          if (type === 'nopostroll') this.ads.nopostroll_ = true;
          for (const fn of eventHandlers.get(type) || []) fn();
        }
      };
      const videoEl = { closest: (sel) => (sel.includes('video-js') ? { player } : null) };
      doc.dispatch('loadstart', videoEl);

      assert.strictEqual(player.ads.nopreroll_, shouldSkip, `${host} nopreroll_`);
      assert.strictEqual(player.ads.nopostroll_, shouldSkip, `${host} nopostroll_`);
      assert.strictEqual(player.ads.settings.prerollTimeout, shouldSkip ? 0 : undefined, `${host} prerollTimeout`);
      assert.strictEqual(player.ads.settings.postrollTimeout, shouldSkip ? 0 : undefined, `${host} postrollTimeout`);
      assert.deepStrictEqual(triggers, shouldSkip ? ['nopreroll', 'nopostroll'] : [], `${host} triggers`);
    }
  });

  await t.test('CWTV rules defuse Admiral loaders/modal/callback without breaking CWPersona and scope recovery/TrueX blocks', () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    const allowGtm = parsedList.networkRules.find(r => r.condition?.urlFilter === '||www.googletagmanager.com/gtm.js?id=GTM-NG34759');
    assert.ok(allowGtm, 'must allow GTM-NG34759 container on cwtv.com so Brightcove player loads');
    assert.strictEqual(allowGtm.action?.type, 'allow');
    assert.strictEqual(allowGtm.priority, 2);
    assert.deepStrictEqual(plain(allowGtm.condition?.resourceTypes), ['script']);
    assert.deepStrictEqual(plain(allowGtm.condition?.initiatorDomains), ['cwtv.com']);

    for (const urlFilter of ['||dragonlace.net^', '||alchemyjewels.com^', '||succeedscene.com^', '||get.truex.com^']) {
      const rule = parsedList.networkRules.find(r => r.condition?.urlFilter === urlFilter);
      assert.ok(rule, `must block ${urlFilter}`);
      assert.strictEqual(rule.action?.type, 'block');
      assert.deepStrictEqual(plain(rule.condition?.initiatorDomains), ['cwtv.com']);
    }

    for (const safeHost of ['players.brightcove.net', 'manifest.prod.boltdns.net', 'stream.cwtv.com']) {
      assert.ok(
        !parsedList.networkRules.some(r => String(r.condition?.urlFilter || '').includes(safeHost)),
        `must not block ${safeHost}`
      );
    }

    for (const host of ['www.cwtv.com', 'cwtv.com', 'notcwtv.com', 'cwtv.com.example']) {
      const shouldProtect = host === 'www.cwtv.com' || host === 'cwtv.com';
      const doc = {
        documentElement: { nodeType: 1 },
        readyState: 'loading',
        currentScript: null,
        createElement(tag) { return { tagName: tag.toUpperCase() }; },
        createTreeWalker() { return { nextNode: () => null }; },
        addEventListener() {}
      };
      const { sandbox } = page(host, {
        document: doc,
        NodeFilter: { SHOW_ELEMENT: 1 },
        MutationObserver: class { observe() {} disconnect() {} }
      });

      if (shouldProtect) {
        assert.strictEqual(vm.runInContext('typeof window.admiral', sandbox), 'function', `${host} admiral type`);
        assert.strictEqual(vm.runInContext('window.admrlLoaded', sandbox), true, `${host} admrlLoaded`);
        let cbCalled = false;
        sandbox.__cb = () => { cbCalled = true; };
        vm.runInContext('window.admiral = function() { __cb(); }; window.admiral("after", "measure.detected", __cb);', sandbox);
        assert.strictEqual(cbCalled, false, `${host} admiral noop should ignore reassignment and callbacks`);
      } else {
        assert.strictEqual(vm.runInContext('window.admiral', sandbox), undefined, `${host} admiral untouched`);
        assert.strictEqual(vm.runInContext('window.admrlLoaded', sandbox), undefined, `${host} admrlLoaded untouched`);
      }

      const runInline = (textContent) => {
        sandbox.document.currentScript = { src: '', textContent };
        try {
          vm.runInContext('document.createElement("script")', sandbox);
          return false;
        } catch (err) {
          return true;
        } finally {
          sandbox.document.currentScript = null;
        }
      };

      const v1Aborted = runInline('t.src="https://honeybutterbliss.com/v2"; n.setTargeting("admiral-engaged","true");');
      const v4Aborted = runInline('h="https://dragonlace.net/dist/nay"; /* succeedscene.com Disable Your Adblocker __apEarlyInstalled purpose:failsafe */');
      const personaAborted = runInline('function initMyCWButton() {} window.admiral("after", "measure.detected", function(user) { if (user.adblocking) videojs("cw-player").dispose(); });');

      assert.strictEqual(v1Aborted, shouldProtect, `${host} Admiral v1 inline script`);
      assert.strictEqual(v4Aborted, shouldProtect, `${host} Admiral v4 inline script`);
      assert.strictEqual(personaAborted, false, `${host} CWPersona/MyCW inline script must not be aborted`);
    }
  });

  await t.test('CBS rules prune freeWheelAds from presetPlayerParams, neutralize Admiral globals, and scope bootstrap/ad CDN blocks', () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    const admiralBootstrap = parsedList.networkRules.find(r => r.condition?.urlFilter === '||cbs.com/xhr/admiral/');
    assert.ok(admiralBootstrap, 'must block ||cbs.com/xhr/admiral/');
    assert.strictEqual(admiralBootstrap.action?.type, 'block');
    assert.deepStrictEqual(plain(admiralBootstrap.condition?.resourceTypes), ['script']);
    assert.deepStrictEqual(plain(admiralBootstrap.condition?.initiatorDomains), ['cbs.com']);

    const adCdn = parsedList.networkRules.find(r => r.condition?.urlFilter === '||ads.play.cbsi.video^');
    assert.ok(adCdn, 'must block ||ads.play.cbsi.video^');
    assert.strictEqual(adCdn.action?.type, 'block');
    assert.deepStrictEqual(plain(adCdn.condition?.initiatorDomains), ['cbs.com']);

    for (const safeHost of ['vod.pplus.paramount.tech', 'cbsi.live.ott.irdeto.com', 'cdn.jsdelivr.net']) {
      assert.ok(
        !parsedList.networkRules.some(r =>
          String(r.condition?.urlFilter || '').includes(safeHost) &&
          (!r.condition?.initiatorDomains || r.condition.initiatorDomains.includes('cbs.com'))
        ),
        `must not block ${safeHost} on cbs.com`
      );
    }

    for (const host of ['www.cbs.com', 'cbs.com', 'notcbs.com', 'cbs.com.example']) {
      const shouldProtect = host === 'www.cbs.com' || host === 'cbs.com';
      const { sandbox } = page(host);

      const vodPayload = JSON.stringify({
        partner: 'cbs',
        freeWheelAds: true,
        dai: false,
        isLive: false,
        _contentID: 'ALVE01M2KQD498ETTRY98D5V677Q2V',
        pid: '01a2637a-0290-743f-afaa-efeb2dd14a68'
      });
      const livePayload = JSON.stringify({
        partner: 'cbs',
        isLive: true,
        freeWheelAds: true,
        dai: false,
        daistreamKey: 'bRE69gQJQm2_cW4qnf6okg',
        assetURL: 'https://dai.google.com/linear/hls/event/bRE69gQJQm2_cW4qnf6okg/master.m3u8',
        liveStreamMetadata: {
          channelName: 'Judge Judy Channel',
          daistreamKey: 'bRE69gQJQm2_cW4qnf6okg'
        },
        apiMetadata: {
          streamingUrl: 'https://dai.google.com/linear/hls/event/bRE69gQJQm2_cW4qnf6okg/master.m3u8',
          liveStreamingUrl: 'https://dai.google.com/linear/hls/event/bRE69gQJQm2_cW4qnf6okg/master.m3u8',
          daistreamKey: 'bRE69gQJQm2_cW4qnf6okg'
        },
        metaData: {
          daistreamKey: 'bRE69gQJQm2_cW4qnf6okg'
        }
      });

      sandbox.__vodPayload = vodPayload;
      sandbox.__livePayload = livePayload;
      const parsed = plain(vm.runInContext('JSON.parse(__vodPayload)', sandbox));
      const parsedLive = plain(vm.runInContext('JSON.parse(__livePayload)', sandbox));

      if (shouldProtect) {
        assert.strictEqual(parsed.freeWheelAds, undefined, `${host} freeWheelAds must be pruned`);
        assert.strictEqual(parsed.freeWheelAds === true, false, `${host} Avia $d() skips FreeWheel CSAI`);
        assert.strictEqual(parsed.partner, 'cbs', `${host} partner preserved`);
        assert.strictEqual(parsed.dai, false, `${host} dai preserved`);
        assert.strictEqual(parsed.isLive, false, `${host} isLive preserved`);
        assert.strictEqual(parsed._contentID, 'ALVE01M2KQD498ETTRY98D5V677Q2V', `${host} _contentID preserved`);
        assert.strictEqual(parsed.pid, '01a2637a-0290-743f-afaa-efeb2dd14a68', `${host} pid preserved`);

        assert.strictEqual(parsedLive.freeWheelAds, undefined, `${host} live freeWheelAds must be pruned`);
        assert.strictEqual(parsedLive.daistreamKey, undefined, `${host} top-level daistreamKey must be pruned`);
        assert.strictEqual(parsedLive.liveStreamMetadata.daistreamKey, undefined, `${host} liveStreamMetadata.daistreamKey must be pruned`);
        assert.strictEqual(parsedLive.apiMetadata.daistreamKey, undefined, `${host} apiMetadata.daistreamKey must be pruned`);
        assert.strictEqual(parsedLive.metaData.daistreamKey, undefined, `${host} metaData.daistreamKey must be pruned`);
        assert.strictEqual(parsedLive.isLive, true, `${host} live isLive preserved`);
        assert.strictEqual(parsedLive.assetURL, 'https://dai.google.com/linear/hls/event/bRE69gQJQm2_cW4qnf6okg/master.m3u8', `${host} live assetURL preserved`);
        assert.strictEqual(parsedLive.liveStreamMetadata.channelName, 'Judge Judy Channel', `${host} live channelName preserved`);
        assert.strictEqual(parsedLive.apiMetadata.streamingUrl, 'https://dai.google.com/linear/hls/event/bRE69gQJQm2_cW4qnf6okg/master.m3u8', `${host} live streamingUrl preserved`);
        assert.strictEqual(parsedLive.apiMetadata.liveStreamingUrl, 'https://dai.google.com/linear/hls/event/bRE69gQJQm2_cW4qnf6okg/master.m3u8', `${host} live liveStreamingUrl preserved`);

        assert.strictEqual(vm.runInContext('typeof window.admiral', sandbox), 'function', `${host} admiral type`);
        assert.strictEqual(vm.runInContext('window.admrlLoaded', sandbox), true, `${host} admrlLoaded`);
        let cbCalled = false;
        sandbox.__cb = () => { cbCalled = true; };
        vm.runInContext('window.admiral = function() { __cb(); }; window.admiral("after", "measure.detected", __cb);', sandbox);
        assert.strictEqual(cbCalled, false, `${host} admiral noop ignores reassignment and callbacks`);
      } else {
        assert.strictEqual(parsed.freeWheelAds, true, `${host} freeWheelAds untouched`);
        assert.strictEqual(parsedLive.freeWheelAds, true, `${host} live freeWheelAds untouched`);
        assert.strictEqual(parsedLive.liveStreamMetadata.daistreamKey, 'bRE69gQJQm2_cW4qnf6okg', `${host} live daistreamKey untouched`);
        assert.strictEqual(vm.runInContext('window.admiral', sandbox), undefined, `${host} admiral untouched`);
        assert.strictEqual(vm.runInContext('window.admrlLoaded', sandbox), undefined, `${host} admrlLoaded untouched`);
      }
    }
  });

  await t.test('CNN rules promote WBD Bolt single-video fallback on VOD and Live playbackInfo and scope DiscoMax GMSS blocks', async () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    for (const urlFilter of ['||prd.api.discomax.com/tracker/', '||prd.api.discomax.com/global-manifest-stitcher-service/']) {
      const rule = parsedList.networkRules.find(r => r.condition?.urlFilter === urlFilter);
      assert.ok(rule, `must block ${urlFilter}`);
      assert.strictEqual(rule.action?.type, 'block');
      assert.deepStrictEqual(plain(rule.condition?.resourceTypes), ['xmlhttprequest']);
      assert.deepStrictEqual(plain(rule.condition?.initiatorDomains), ['cnn.com']);
    }

    for (const safePattern of ['drm-proxy', 'playbackInfo', 'prd.media.cnn.com', 'prd.media.max.com']) {
      assert.ok(
        !parsedList.networkRules.some(r =>
          String(r.condition?.urlFilter || '').includes(safePattern) &&
          (!r.condition?.initiatorDomains || r.condition.initiatorDomains.includes('cnn.com'))
        ),
        `must not block ${safePattern} on cnn.com`
      );
    }

    const vodSsaiUrl = 'https://gcp.amer-free.prd.media.cnn.com/global/2f8c2c37-8051-5c14-b34e-6c40eb91a0a3/dash.mpd?rtype=s';
    const vodFallbackUrl = 'https://gcp.amer-free.prd.media.cnn.com/global/2f8c2c37-8051-5c14-b34e-6c40eb91a0a3/1_d926aa_fallback.mpd';
    const liveSsaiUrl = 'https://cf.live.cnn.us.prd.media.max.com/live/use1/644/main.mpd?rtype=s';
    const liveFallbackUrl = 'https://cf.live.cnn.us.prd.media.max.com/live/use1/644/fallback.mpd?rtype=admo';
    const liveDrmUrl = 'https://busy.any-any.prd.api.discomax.com/drm-proxy/any/drm-proxy/drm/license/widevine?x-wbd-tenant=cnn';
    const naturalUrl = 'https://gcp.cnn.us.prd.media.max.com/787fd6ba-27c0-4734-ad8b-c057af06e066/dash.mpd?rtype=r';
    const naturalFallbackUrl = 'https://gcp.cnn.us.prd.media.max.com/787fd6ba-27c0-4734-ad8b-c057af06e066/0_de9f0a_fallback.mpd';

    const makeVodSsai = () => JSON.stringify({
      cdn: { provider: 'media_free_global_amer' },
      videos: [{ duration: 268.835, type: 'main' }],
      ssaiInfo: {
        forecastTimeline: [{ event: { action: 'start', schema: 'adBreak' } }],
        vendorAttributes: { breaks: [{ ads: [{ adId: '86839644' }] }] }
      },
      manifest: { type: 'ssai', streamMode: 'vod', url: vodSsaiUrl },
      fallback: {
        manifest: { type: 'single-video', streamMode: 'vod', url: vodFallbackUrl },
        ssaiInfo: {
          forecastTimeline: [{ event: { action: 'start', schema: 'playback' } }],
          vendorAttributes: { breaks: [] }
        },
        videos: [{ duration: 268.835, type: 'main' }],
        cdn: { provider: 'media_free_global_amer' },
        capabilities: [{ name: 'pause-ads', enabled: false }]
      }
    });

    const makeLiveSsai = () => JSON.stringify({
      cdn: { provider: 'cloudfront_cnn_na' },
      drm: { schemes: { widevine: { licenseUrl: liveDrmUrl } } },
      ssaiInfo: {
        forecastTimeline: [{ event: { action: 'start', schema: 'adBreak' } }],
        vendorAttributes: { breaks: [{ ads: [{ adId: '11581704' }] }] }
      },
      manifest: { type: 'ssai', streamMode: 'live', url: liveSsaiUrl },
      fallback: {
        manifest: { type: 'single-video', streamMode: 'live', url: liveFallbackUrl },
        ssaiInfo: {
          forecastTimeline: [{ event: { action: 'start', schema: 'playback' } }],
          vendorAttributes: { breaks: [] }
        },
        drm: { schemes: { widevine: { licenseUrl: liveDrmUrl } } },
        videos: [{ duration: -1, type: 'main' }],
        cdn: { provider: 'cloudfront_cnn_na' },
        capabilities: [{ name: 'pause-ads', enabled: false }]
      }
    });

    const makeNaturalClean = () => JSON.stringify({
      ssaiInfo: { vendorAttributes: { breaks: [] } },
      manifest: { type: 'single-video', streamMode: 'vod', url: naturalUrl },
      fallback: {
        manifest: { type: 'single-video', streamMode: 'vod', url: naturalFallbackUrl },
        ssaiInfo: { vendorAttributes: { breaks: [] } }
      }
    });

    for (const host of ['www.cnn.com', 'cnn.com', 'notcnn.com', 'cnn.com.example']) {
      const shouldProtect = host === 'www.cnn.com' || host === 'cnn.com';
      class MockResponse {
        constructor(body) { this._body = body; }
        async json() { return JSON.parse(this._body); }
      }
      const { sandbox } = page(host, { Response: MockResponse });

      sandbox.__vodRaw = makeVodSsai();
      sandbox.__liveRaw = makeLiveSsai();
      sandbox.__naturalRaw = makeNaturalClean();

      const vodParsed = plain(vm.runInContext('JSON.parse(__vodRaw)', sandbox));
      const vodResp = plain(await vm.runInContext('new Response(__vodRaw).json()', sandbox));
      const liveParsed = plain(vm.runInContext('JSON.parse(__liveRaw)', sandbox));
      const liveResp = plain(await vm.runInContext('new Response(__liveRaw).json()', sandbox));
      const naturalResp = plain(await vm.runInContext('new Response(__naturalRaw).json()', sandbox));

      if (shouldProtect) {
        for (const r of [vodParsed, vodResp]) {
          assert.strictEqual(r.manifest.type, 'single-video', `${host} VOD manifest.type`);
          assert.strictEqual(r.manifest.url, vodFallbackUrl, `${host} VOD manifest.url`);
          assert.strictEqual(r.ssaiInfo.vendorAttributes.breaks.length, 0, `${host} VOD breaks cleared`);
          assert.ok(r.fallback && r.fallback.ssaiInfo, `${host} VOD fallback.ssaiInfo preserved for Bolt H(e,t)`);
        }
        for (const r of [liveParsed, liveResp]) {
          assert.strictEqual(r.manifest.type, 'single-video', `${host} Live manifest.type`);
          assert.strictEqual(r.manifest.url, liveFallbackUrl, `${host} Live manifest.url`);
          assert.strictEqual(r.ssaiInfo.vendorAttributes.breaks.length, 0, `${host} Live breaks cleared`);
          assert.strictEqual(r.drm.schemes.widevine.licenseUrl, liveDrmUrl, `${host} Live Widevine DRM preserved`);
          assert.ok(r.fallback && r.fallback.ssaiInfo, `${host} Live fallback.ssaiInfo preserved for Bolt H(e,t)`);
        }
        assert.strictEqual(naturalResp.manifest.url, naturalUrl, `${host} natural single-video URL unchanged`);
      } else {
        for (const r of [vodParsed, vodResp]) {
          assert.strictEqual(r.manifest.type, 'ssai', `${host} VOD manifest.type untouched`);
          assert.strictEqual(r.manifest.url, vodSsaiUrl, `${host} VOD manifest.url untouched`);
          assert.strictEqual(r.ssaiInfo.vendorAttributes.breaks.length, 1, `${host} VOD breaks untouched`);
        }
        for (const r of [liveParsed, liveResp]) {
          assert.strictEqual(r.manifest.type, 'ssai', `${host} Live manifest.type untouched`);
          assert.strictEqual(r.manifest.url, liveSsaiUrl, `${host} Live manifest.url untouched`);
          assert.strictEqual(r.ssaiInfo.vendorAttributes.breaks.length, 1, `${host} Live breaks untouched`);
        }
      }
    }
  });

  await t.test('Weather.com rules defuse Admiral v4 bootstrap without touching Next.js RSC chunks, scope domain blocks, and hide Ad/Taboola placeholders', () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    for (const urlFilter of ['||bigpawdesigns.com^', '||succeedscene.com^']) {
      const rule = parsedList.networkRules.find(r =>
        r.condition?.urlFilter === urlFilter &&
        r.condition?.initiatorDomains?.includes('weather.com')
      );
      assert.ok(rule, `must block ${urlFilter} on weather.com`);
      assert.strictEqual(rule.action?.type, 'block');
      assert.deepStrictEqual(plain(rule.condition?.initiatorDomains), ['weather.com']);
    }

    const cosmeticSelectors = parsedList.cosmeticRules
      .filter(r => r.domains?.includes('weather.com'))
      .map(r => r.selector);
    for (const sel of [
      '[data-block-type="Ad"]',
      '[data-block-type="Taboola"]',
      'section.adContainer[aria-label="Advertisement"]'
    ]) {
      assert.ok(cosmeticSelectors.includes(sel), `must hide ${sel} on weather.com`);
    }

    const weatherScriptlets = parsedList.scriptletRules
      .filter(r => r.domains?.includes('weather.com'))
      .map(r => r.name);
    assert.ok(!weatherScriptlets.includes('rmnt'), 'must not use rmnt on weather.com (preserves Next.js __next_f)');
    assert.ok(!weatherScriptlets.includes('remove-node-text'), 'must not use remove-node-text on weather.com (preserves Next.js __next_f)');

    for (const host of ['weather.com', 'www.weather.com', 'notweather.com', 'weather.com.example']) {
      const shouldProtect = host === 'weather.com' || host === 'www.weather.com';
      const doc = {
        currentScript: null,
        createElement(tag) { return { tagName: tag.toUpperCase() }; }
      };
      const { sandbox } = page(host, { document: doc });

      if (shouldProtect) {
        assert.strictEqual(vm.runInContext('typeof window.admiral', sandbox), 'function', `${host} admiral type`);
        assert.strictEqual(vm.runInContext('window.admrlLoaded', sandbox), true, `${host} admrlLoaded`);
        let cbCalled = false;
        sandbox.__cb = () => { cbCalled = true; };
        vm.runInContext('window.admiral = function() { __cb(); }; window.admiral("after", "measure.detected", __cb);', sandbox);
        assert.strictEqual(cbCalled, false, `${host} admiral noop ignores reassignment and callbacks`);
      } else {
        assert.strictEqual(vm.runInContext('window.admiral', sandbox), undefined, `${host} admiral untouched`);
        assert.strictEqual(vm.runInContext('window.admrlLoaded', sandbox), undefined, `${host} admrlLoaded untouched`);
      }

      const runWithCurrentScript = (textContent, code) => {
        sandbox.document.currentScript = { src: '', textContent };
        try {
          vm.runInContext(code, sandbox);
          return false;
        } catch (err) {
          return true;
        } finally {
          sandbox.document.currentScript = null;
        }
      };

      const admiralAborted = runWithCurrentScript(
        'h="https://bigpawdesigns.com/build/j4cjbhzal/kuf"; /* succeedscene.com __apEarlyInstalled purpose:failsafe */',
        'document.createElement("script")'
      );
      const nextFAborted = runWithCurrentScript(
        'self.__next_f.push([1,"bigpawdesigns.com"])',
        'window.__next_f = []; window.__next_f.push([1, "bigpawdesigns.com"]);'
      );
      const ordinaryAborted = runWithCurrentScript(
        'const card = document.createElement("div");',
        'document.createElement("div")'
      );

      assert.strictEqual(admiralAborted, shouldProtect, `${host} Admiral bootstrap inline script`);
      assert.strictEqual(nextFAborted, false, `${host} Next.js __next_f RSC chunk untouched`);
      assert.strictEqual(ordinaryAborted, false, `${host} ordinary script untouched`);
    }
  });

  await t.test('Yahoo rules stop Ad-Shield across subdomains without touching Next.js RSC/benjiSSRContext chunks and block s.yimg.com/du/site/', () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    const duSiteRule = parsedList.networkRules.find(r => r.condition?.urlFilter === '||s.yimg.com/du/site/');
    assert.ok(duSiteRule, 'must block ||s.yimg.com/du/site/');
    assert.strictEqual(duSiteRule.action?.type, 'block');
    assert.deepStrictEqual(plain(duSiteRule.condition?.resourceTypes), ['script']);
    assert.deepStrictEqual(plain(duSiteRule.condition?.initiatorDomains), ['yahoo.com']);

    for (const safePattern of ['du/benji/', 'manifest.prod.boltdns.net', 'video-api.yql.yahoo.com']) {
      assert.ok(
        !parsedList.networkRules.some(r =>
          String(r.condition?.urlFilter || '').includes(safePattern) &&
          (!r.condition?.initiatorDomains || r.condition.initiatorDomains.includes('yahoo.com'))
        ),
        `must not block ${safePattern} on yahoo.com`
      );
    }

    for (const host of ['sports.yahoo.com', 'www.yahoo.com', 'finance.yahoo.com', 'notyahoo.com', 'yahoo.com.example']) {
      const shouldProtect = host === 'sports.yahoo.com' || host === 'www.yahoo.com' || host === 'finance.yahoo.com';
      const doc = {
        documentElement: { nodeType: 1 },
        readyState: 'loading',
        currentScript: null,
        createElement(tag) { return { tagName: tag.toUpperCase() }; },
        createTreeWalker() { return { nextNode: () => null }; },
        addEventListener() {}
      };
      const { sandbox } = page(host, {
        document: doc,
        fetch: () => Promise.resolve({ ok: true }),
        NodeFilter: { SHOW_ELEMENT: 1 },
        MutationObserver: class { observe() {} disconnect() {} }
      });

      const runWithCurrentScript = (textContent, code) => {
        sandbox.document.currentScript = { src: '', textContent };
        try {
          vm.runInContext(code, sandbox);
          return false;
        } catch (err) {
          return err && err.name === 'ReferenceError';
        } finally {
          sandbox.document.currentScript = null;
        }
      };

      const adShieldBody = '!function(){"use strict";const o=window.fetch;(window["__benjiAdblockTimings"]={});const t="https://s.yimg.com/du/site/ojomnvhcnyingtay.js";}();';
      const readFetch = '(() => { const d = Object.getOwnPropertyDescriptor(window, "fetch"); return d && d.get ? d.get.call(window) : window.fetch; })()';
      const fetchAborted = runWithCurrentScript(adShieldBody, readFetch);
      const createAborted = runWithCurrentScript(adShieldBody, 'document.createElement("script");');
      const ordinaryFetchAborted = runWithCurrentScript('window.fetch("/api/scores");', readFetch);
      const ordinaryCreateAborted = runWithCurrentScript('document.createElement("div");', 'document.createElement("div");');

      assert.strictEqual(fetchAborted, shouldProtect, `${host} ad-shield fetch read`);
      assert.strictEqual(createAborted, shouldProtect, `${host} ad-shield createElement`);
      assert.strictEqual(ordinaryFetchAborted, false, `${host} ordinary fetch untouched`);
      assert.strictEqual(ordinaryCreateAborted, false, `${host} ordinary createElement untouched`);
    }
  });

  await t.test('Rumble rules prune embedJS/feed RAC ads, block rac/creatives, and hide empty RAC banner slots', async () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    const blockRacCreatives = parsedList.networkRules.find(
      rule => rule.condition?.urlFilter === '||hugh.cdn.rumble.cloud/rac/creatives/'
    );
    assert.ok(blockRacCreatives, 'must block ||hugh.cdn.rumble.cloud/rac/creatives/');
    assert.strictEqual(blockRacCreatives.action?.type, 'block');
    assert.deepStrictEqual(plain(blockRacCreatives.condition?.initiatorDomains), ['rumble.com']);

    for (const safePattern of [
      'hugh.cdn.rumble.cloud/video/',
      'hugh.cdn.rumble.cloud/live/',
      'hugh.cdn.rumble.cloud/s/',
      'rumble.com/live-hls-dvr/',
      'rumble.com/hls-vod/',
      'global.ketchcdn.com'
    ]) {
      assert.ok(
        !parsedList.networkRules.some(r =>
          String(r.condition?.urlFilter || '').includes(safePattern) &&
          (!r.condition?.initiatorDomains || r.condition.initiatorDomains.includes('rumble.com'))
        ),
        `must not block ${safePattern} on rumble.com`
      );
    }

    const cosmeticSelectors = parsedList.cosmeticRules
      .filter(rule => rule.domains?.includes('rumble.com') && !rule.isException)
      .map(rule => rule.selector);
    for (const sel of [
      '[data-zone-id].js-rac-desktop-container',
      '[data-zone-id].js-rac-tablet-container',
      '[data-zone-id].js-rac-mobile-container',
      'rum-rac-ad'
    ]) {
      assert.ok(cosmeticSelectors.includes(sel), `must hide ${sel} on rumble.com`);
    }

    const vodEmbedPayload = {
      live: 0,
      duration: 38,
      u: { mp4: { url: 'https://hugh.cdn.rumble.cloud/video/test.mp4' } },
      a: {
        timeout: -1,
        u: '3',
        aden: [1, 0, 1],
        ov: false,
        ads: [{ timecode: 0, waterfall: [{ url: 'https://a.ads.rmbl.ws/video?a=15' }] }],
        pause_ads_params: { zone: 469 }
      }
    };
    const expectedVodEmbedPruned = {
      live: 0,
      duration: 38,
      u: { mp4: { url: 'https://hugh.cdn.rumble.cloud/video/test.mp4' } },
      a: { timeout: -1, u: '3', aden: [1, 0, 1], ov: false }
    };

    const liveEmbedPayload = {
      live: 2,
      livestream_has_dvr: true,
      u: { hls: { url: 'https://rumble.com/live-hls-dvr/AlDZUYoMucQ/playlist.m3u8' } },
      a: {
        timeout: -1,
        u: '3',
        ads: [{ timecode: 0 }],
        ls_midroll: { waterfall: [{ url: 'https://a.ads.rmbl.ws/video?a=15' }] },
        pause_ads_params: { zone: 469 }
      }
    };
    const expectedLiveEmbedPruned = {
      live: 2,
      livestream_has_dvr: true,
      u: { hls: { url: 'https://rumble.com/live-hls-dvr/AlDZUYoMucQ/playlist.m3u8' } },
      a: { timeout: -1, u: '3' }
    };

    const homepageClaimPayload = {
      user: { logged_in: false },
      data: {
        kind: 'mixed_content',
        items: [
          { id: 1, title: 'Organic Video' },
          { id: 2, title: 'Null Boosted', boosted: null },
          {
            id: 3,
            title: 'Boosted Ad',
            boosted: {
              type: 1,
              impression: 'https://d4.ads.rmbl.ws/i?tid=1',
              asset: 'https://hugh.cdn.rumble.cloud/rac/creatives/0e/ca/49776/3a/176470.jpg'
            }
          }
        ]
      }
    };
    const expectedHomepageClaimPruned = {
      user: { logged_in: false },
      data: {
        kind: 'mixed_content',
        items: [
          { id: 1, title: 'Organic Video' },
          { id: 2, title: 'Null Boosted', boosted: null }
        ]
      }
    };

    const autoplayPayload = {
      data: {
        videos: [
          { id: 10, boosted: { type: 1, impression: 'https://d4.ads.rmbl.ws/i?tid=2' } },
          { id: 11, title: 'Related Organic' }
        ]
      }
    };
    const expectedAutoplayPruned = {
      data: {
        videos: [{ id: 11, title: 'Related Organic' }]
      }
    };

    const homepageLayoutPayload = {
      data: {
        sections: [
          {
            id: 'mixed_content',
            kind: 'mixed_content',
            params: null,
            items: [
              { id: 101, title: 'Organic Section Item' },
              { id: 102, title: 'Null Boosted Section Item', boosted: null },
              {
                id: 103,
                title: 'Inline Boosted Ad',
                boosted: {
                  type: 1,
                  impression: 'https://d4.ads.rmbl.ws/i?tid=10',
                  asset: 'https://hugh.cdn.rumble.cloud/rac/creatives/73/0b/50571/40/176474.jpg'
                }
              }
            ]
          },
          { id: 'ad_block', kind: 'ad_block', params: { desktop_zone_id: 40, mobile_zone_id: 41 } },
          {
            id: 'mixed_content:2',
            kind: 'mixed_content',
            params: null,
            items: [
              { id: 201, title: 'Second Organic Item' },
              {
                id: 202,
                title: 'Second Inline Boosted Ad',
                boosted: {
                  type: 1,
                  impression: 'https://d4.ads.rmbl.ws/i?tid=11',
                  asset: 'https://hugh.cdn.rumble.cloud/rac/creatives/2f/2d/50118/74/176364.jpg'
                }
              }
            ]
          },
          { id: 'shorts_videos', kind: 'shorts', params: null, items: [] }
        ]
      }
    };
    const expectedHomepageLayoutPruned = {
      data: {
        sections: [
          {
            id: 'mixed_content',
            kind: 'mixed_content',
            params: null,
            items: [
              { id: 101, title: 'Organic Section Item' },
              { id: 102, title: 'Null Boosted Section Item', boosted: null }
            ]
          },
          {
            id: 'mixed_content:2',
            kind: 'mixed_content',
            params: null,
            items: [
              { id: 201, title: 'Second Organic Item' }
            ]
          },
          { id: 'shorts_videos', kind: 'shorts', params: null, items: [] }
        ]
      }
    };

    for (const host of ['rumble.com', 'www.rumble.com', 'notrumble.com', 'rumble.com.example']) {
      const shouldPrune = host === 'rumble.com' || host === 'www.rumble.com';
      class MockResponse {
        constructor(data) { this._data = data; }
        async json() { return JSON.parse(JSON.stringify(this._data)); }
      }
      const { sandbox } = page(host, { Response: MockResponse });

      for (const [label, before, after] of [
        ['embedJS VOD', vodEmbedPayload, expectedVodEmbedPruned],
        ['embedJS Live', liveEmbedPayload, expectedLiveEmbedPruned],
        ['homepage/claim', homepageClaimPayload, expectedHomepageClaimPruned],
        ['video.autoplay', autoplayPayload, expectedAutoplayPruned],
        ['homepage/layout', homepageLayoutPayload, expectedHomepageLayoutPruned]
      ]) {
        sandbox.input = JSON.stringify(before);
        assert.deepStrictEqual(
          plain(vm.runInContext('JSON.parse(input)', sandbox)),
          shouldPrune ? after : before,
          `${host} JSON.parse ${label}`
        );

        sandbox.rawPayload = before;
        const viaResponse = await vm.runInContext('new Response(rawPayload).json()', sandbox);
        assert.deepStrictEqual(
          plain(viaResponse),
          shouldPrune ? after : before,
          `${host} Response.json ${label}`
        );
      }
    }
  });

  await t.test('PBS rules hide SponsorshipUnit slots and strip in-flow ad class without touching credits, SSR units, or player hosts', () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    const hideRule = parsedList.cosmeticRules.find(rule =>
      rule.selector === '[data-sentry-component="SponsorshipUnit"]' &&
      rule.domains?.includes('pbs.org') &&
      !rule.isException
    );
    assert.ok(hideRule, 'must hide [data-sentry-component="SponsorshipUnit"] on pbs.org');

    const removeAttrRule = parsedList.scriptletRules.find(rule =>
      rule.scriptlet === 'remove-attr' &&
      rule.domains?.includes('pbs.org')
    );
    assert.ok(removeAttrRule, 'must include remove-attr scriptlet on pbs.org');
    assert.deepStrictEqual(
      plain(removeAttrRule.args),
      ['class', '[data-sentry-component="SponsorshipUnit"][class*="sponsorship_unit__in_flow"]']
    );

    assert.ok(
      !parsedList.scriptletRules.some(rule =>
        rule.scriptlet === 'google-ima' &&
        (rule.domains?.includes('pbs.org') || rule.domains?.includes('player.pbs.org'))
      ),
      'must not add google-ima stub on pbs.org or player.pbs.org'
    );

    for (const safeHost of [
      'player.pbs.org',
      'vjs.zencdn.net',
      'ga.pbs-video.pbs.org',
      'lls.pbs.org',
      'proxy.drm.pbs.org',
      'urs.pbs.org'
    ]) {
      assert.ok(
        !parsedList.networkRules.some(r =>
          String(r.condition?.urlFilter || '').includes(safeHost) &&
          (!r.condition?.initiatorDomains || r.condition.initiatorDomains.includes('pbs.org'))
        ),
        `must not block ${safeHost} on pbs.org`
      );
    }

    const makeEl = (attrs) => {
      const map = new Map(Object.entries(attrs));
      return {
        hasAttribute(name) { return map.has(name); },
        getAttribute(name) { return map.has(name) ? map.get(name) : null; },
        setAttribute(name, val) { map.set(name, String(val)); },
        removeAttribute(name) { map.delete(name); }
      };
    };

    const matchesTarget = (el, sel) => {
      if (sel !== '[data-sentry-component="SponsorshipUnit"][class*="sponsorship_unit__in_flow"]') return false;
      return el.getAttribute('data-sentry-component') === 'SponsorshipUnit' &&
        String(el.getAttribute('class') || '').includes('sponsorship_unit__in_flow');
    };

    for (const host of ['pbs.org', 'www.pbs.org', 'notpbs.org', 'pbs.org.example']) {
      const shouldProtect = host === 'pbs.org' || host === 'www.pbs.org';
      const inFlowUnit = makeEl({
        'data-sentry-component': 'SponsorshipUnit',
        class: 'fSHMQW_sponsorship_unit fSHMQW_sponsorship_unit__in_flow'
      });
      const lateInFlowUnit = makeEl({
        'data-sentry-component': 'SponsorshipUnit',
        class: 'fSHMQW_sponsorship_unit'
      });
      const ssrBillboardUnit = makeEl({
        'data-sentry-component': 'SponsorshipUnit',
        class: 'fSHMQW_sponsorship_unit fSHMQW_sponsorship_unit__full_width'
      });
      const credits = makeEl({
        'data-sentry-component': 'SponsorshipText',
        class: 'sUywgG_sponsorship_text visible_above_sm'
      });
      const helpRow = makeEl({
        class: 'f-EKcW_sponsorship_video_help_row sponsorship_row__top'
      });
      const allEls = [inFlowUnit, lateInFlowUnit, ssrBillboardUnit, credits, helpRow];

      const observers = [];
      const rafQueue = [];
      const doc = {
        documentElement: { nodeType: 1 },
        querySelectorAll(sel) { return allEls.filter(el => matchesTarget(el, sel)); }
      };
      class MockObserver {
        constructor(cb) { this.cb = cb; observers.push(this); }
        observe() {}
        disconnect() {}
      }

      page(host, {
        document: doc,
        MutationObserver: MockObserver,
        requestAnimationFrame(cb) { rafQueue.push(cb); }
      });

      assert.strictEqual(inFlowUnit.hasAttribute('class'), !shouldProtect, `${host} initial in-flow unit`);
      assert.strictEqual(lateInFlowUnit.hasAttribute('class'), true, `${host} pre-hydration unit untouched`);
      assert.strictEqual(ssrBillboardUnit.hasAttribute('class'), true, `${host} SSR billboard unit untouched`);
      assert.strictEqual(credits.hasAttribute('class'), true, `${host} SponsorshipText untouched`);
      assert.strictEqual(helpRow.hasAttribute('class'), true, `${host} help row untouched`);

      // Simulate post-hydration addition of *_sponsorship_unit__in_flow
      lateInFlowUnit.setAttribute('class', 'fSHMQW_sponsorship_unit fSHMQW_sponsorship_unit__in_flow');
      for (const obs of observers) obs.cb();
      while (rafQueue.length > 0) rafQueue.shift()();

      assert.strictEqual(lateInFlowUnit.hasAttribute('class'), !shouldProtect, `${host} late in-flow unit`);
      assert.strictEqual(ssrBillboardUnit.hasAttribute('class'), true, `${host} SSR billboard still untouched`);
      assert.strictEqual(credits.hasAttribute('class'), true, `${host} SponsorshipText still untouched`);
      assert.strictEqual(helpRow.hasAttribute('class'), true, `${host} help row still untouched`);
    }
  });

  await t.test('ChatGPT rules disable Bazaar ad Statsig gates without touching SSE/suppress_ads probes or core endpoints', async () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    const scriptletRule = parsedList.scriptletRules.find(rule =>
      rule.scriptlet === 'chatgpt-no-ads' &&
      rule.domains?.includes('chatgpt.com')
    );
    assert.ok(scriptletRule, 'must include chatgpt-no-ads scriptlet on chatgpt.com');

    for (const expectedFilter of [
      '||chatgpt.com/backend-api/bazaar/',
      '||chatgpt.com/backend-api/conversations/*/message_supplements',
      '||chatgpt.com/backend-api/ads-manager/sidebar/'
    ]) {
      const rule = parsedList.networkRules.find(r =>
        r.action?.type === 'block' &&
        r.condition?.urlFilter === expectedFilter &&
        r.condition?.initiatorDomains?.includes('chatgpt.com') &&
        r.condition?.resourceTypes?.includes('xmlhttprequest')
      );
      assert.ok(rule, `must block ${expectedFilter} XHR on chatgpt.com`);
    }

    for (const safeUrl of [
      '/backend-api/f/conversation',
      '/backend-api/settings/user',
      '/backend-api/me',
      'images.openai.com'
    ]) {
      assert.ok(
        !parsedList.networkRules.some(r =>
          String(r.condition?.urlFilter || '').includes(safeUrl) &&
          (!r.condition?.initiatorDomains || r.condition.initiatorDomains.includes('chatgpt.com'))
        ),
        `must not block ${safeUrl} on chatgpt.com`
      );
    }

    const buildColumnsPayload = () => JSON.stringify([
      'statsig-columns-v1',
      { time: 1798613718838, has_updates: true, hash_used: 'djb2' },
      [[
        1,
        ['id_type', 'rule_id', 'secondary_exposures', 'version', 'value'],
        ['1357702419', '665873859', '912212197', '1250100759', '1968468115', '999999999'],
        ['userID', 'userID', 'userID', 'userID', 'userID', 'userID'],
        ['r1', 'r2', 'r3', 'r4', 'r5', 'r6'],
        [[], [], [], [], [], []],
        [3, 122, 10, 17, 5, 1],
        [true, true, true, true, true, true]
      ]],
      [],
      [[
        1,
        ['explicit_parameters', 'id_type', 'is_device_based', 'rule_id', 'secondary_exposures', 'undelegated_secondary_exposures', 'version', 'value'],
        ['1402002035', '1648954249'],
        [[], []],
        ['ads_segment_id', 'userID'],
        [false, false],
        ['default', 'default'],
        [[], []],
        [[], []],
        [63, 42],
        [
          {
            enabled: true,
            conversation_ads_hydration_enabled: true,
            enable_image_gen_render_while_streaming: true,
            multi_ad_navigation_enabled: true
          },
          {
            suppress_ads: false,
            suppress_upsell: false
          }
        ]
      ]]
    ]);

    const bootstrapRaw = JSON.stringify({
      statsigPayloadEncoding: 'columns-v1',
      statsigPayload: buildColumnsPayload()
    });
    const columnsRaw = buildColumnsPayload();
    const standardStatsigRaw = JSON.stringify({
      feature_gates: {
        '1357702419': { value: true },
        '665873859': { value: true },
        '912212197': { value: true },
        '1250100759': { value: true },
        '1968468115': { value: true },
        '999999999': { value: true }
      },
      layer_configs: {
        '1402002035': {
          value: {
            enabled: true,
            conversation_ads_hydration_enabled: true,
            enable_image_gen_render_while_streaming: true,
            multi_ad_navigation_enabled: true
          }
        },
        '1648954249': {
          value: { suppress_ads: false }
        }
      }
    });
    const sseAdRaw = JSON.stringify({
      type: 'ads',
      placement_name: 'conversational_bottom',
      visibility: { status: 'allowed' },
      content: { ads_request_id: 'req-1', carousel_cards: [{ ad_data_token: 'tok-1' }] }
    });

    for (const host of ['chatgpt.com', 'www.chatgpt.com', 'notchatgpt.com', 'chatgpt.com.example']) {
      const shouldDisable = host === 'chatgpt.com' || host === 'www.chatgpt.com';
      const expectedAdFlag = !shouldDisable;

      const { sandbox } = page(host, {
        Response: class MockResponse {
          constructor(body) { this._body = body; }
          json() { return Promise.resolve(JSON.parse(this._body)); }
        }
      });

      const result = vm.runInContext(`(async () => {
        // Test 1: client-bootstrap + columns-v1 + reviver structuredClone bypass
        const boot = JSON.parse(${JSON.stringify(bootstrapRaw)});
        let captured;
        JSON.parse(boot.statsigPayload, (k, v) => {
          if (k === '') captured = JSON.parse(JSON.stringify(v));
          return v;
        });

        // Test 2: direct JSON.parse(columnsV1Str, reviver)
        let directCaptured;
        JSON.parse(${JSON.stringify(columnsRaw)}, (k, v) => {
          if (k === '') directCaptured = JSON.parse(JSON.stringify(v));
          return v;
        });

        // Test 3: standard Statsig JSON via JSON.parse (with & without reviver) and Response.prototype.json
        const stdNoReviver = JSON.parse(${JSON.stringify(standardStatsigRaw)});
        let stdReviverCaptured;
        JSON.parse(${JSON.stringify(standardStatsigRaw)}, (k, v) => {
          if (k === '') stdReviverCaptured = JSON.parse(JSON.stringify(v));
          return v;
        });
        const stdResp = await new Response(${JSON.stringify(standardStatsigRaw)}).json();

        // Test 4: A5YA.c SSE reviver bypass MUST stay completely untouched
        let extractedSse;
        const dummy = {};
        const sseRet = JSON.parse(${JSON.stringify(sseAdRaw)}, function(k, v) {
          return k === '' && v && typeof v === 'object' && v.type === 'ads' ? (extractedSse = v, dummy) : v;
        });
        const sseObj = extractedSse ?? sseRet;

        const gateValues = (tbl) => Object.fromEntries(tbl[2].map((id, i) => [id, tbl[3 + tbl[1].indexOf('value')][i]]));
        const layerMap = (tbl) => Object.fromEntries(tbl[2].map((id, i) => [id, tbl[3 + tbl[1].indexOf('value')][i]]));

        return {
          bootGates: gateValues(captured[2][0]),
          bootLayers: layerMap(captured[4][0]),
          directGates: gateValues(directCaptured[2][0]),
          directLayers: layerMap(directCaptured[4][0]),
          stdNoReviver,
          stdReviverCaptured,
          stdResp,
          sseObj
        };
      })()`, sandbox);

      const resolved = await result;
      for (const gateId of ['1357702419', '665873859', '912212197', '1250100759', '1968468115']) {
        assert.strictEqual(resolved.bootGates[gateId], expectedAdFlag, `${host} boot gate ${gateId}`);
        assert.strictEqual(resolved.directGates[gateId], expectedAdFlag, `${host} direct gate ${gateId}`);
        assert.strictEqual(resolved.stdNoReviver.feature_gates[gateId].value, expectedAdFlag, `${host} stdNoReviver gate ${gateId}`);
        assert.strictEqual(resolved.stdReviverCaptured.feature_gates[gateId].value, expectedAdFlag, `${host} stdReviver gate ${gateId}`);
        assert.strictEqual(resolved.stdResp.feature_gates[gateId].value, expectedAdFlag, `${host} stdResp gate ${gateId}`);
      }

      assert.strictEqual(resolved.bootGates['999999999'], true, `${host} boot non-ad gate`);
      assert.strictEqual(resolved.directGates['999999999'], true, `${host} direct non-ad gate`);
      assert.strictEqual(resolved.stdNoReviver.feature_gates['999999999'].value, true, `${host} stdNoReviver non-ad gate`);
      assert.strictEqual(resolved.stdResp.feature_gates['999999999'].value, true, `${host} stdResp non-ad gate`);

      for (const flag of ['enabled', 'conversation_ads_hydration_enabled', 'enable_image_gen_render_while_streaming']) {
        assert.strictEqual(resolved.bootLayers['1402002035'][flag], expectedAdFlag, `${host} boot layer ${flag}`);
        assert.strictEqual(resolved.directLayers['1402002035'][flag], expectedAdFlag, `${host} direct layer ${flag}`);
        assert.strictEqual(resolved.stdNoReviver.layer_configs['1402002035'].value[flag], expectedAdFlag, `${host} stdNoReviver layer ${flag}`);
        assert.strictEqual(resolved.stdReviverCaptured.layer_configs['1402002035'].value[flag], expectedAdFlag, `${host} stdReviver layer ${flag}`);
        assert.strictEqual(resolved.stdResp.layer_configs['1402002035'].value[flag], expectedAdFlag, `${host} stdResp layer ${flag}`);
      }

      assert.strictEqual(resolved.bootLayers['1402002035'].multi_ad_navigation_enabled, true, `${host} boot multi_ad_navigation_enabled`);
      assert.strictEqual(resolved.bootLayers['1648954249'].suppress_ads, false, `${host} boot suppress_ads untouched`);
      assert.strictEqual(resolved.stdNoReviver.layer_configs['1648954249'].value.suppress_ads, false, `${host} std suppress_ads untouched`);

      assert.strictEqual(resolved.sseObj.visibility.status, 'allowed', `${host} SSE visibility.status untouched`);
      assert.strictEqual(resolved.sseObj.content.carousel_cards.length, 1, `${host} SSE carousel_cards untouched`);
    }
  });

  await t.test('SoundCloud rules block first-party audio-ads and promoted XHRs and hide display ad slots without touching streaming endpoints', () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    for (const expectedFilter of [
      '||api-v2.soundcloud.com/audio-ads',
      '||api-v2.soundcloud.com/promoted/'
    ]) {
      const rule = parsedList.networkRules.find(r =>
        r.action?.type === 'block' &&
        r.condition?.urlFilter === expectedFilter &&
        r.condition?.initiatorDomains?.includes('soundcloud.com') &&
        r.condition?.resourceTypes?.includes('xmlhttprequest')
      );
      assert.ok(rule, `must block ${expectedFilter} XHR on soundcloud.com`);
    }

    for (const selector of ['.bannerAd', '#div-gpt-ad-interstitial']) {
      const hideRule = parsedList.cosmeticRules.find(rule =>
        rule.selector === selector &&
        rule.domains?.includes('soundcloud.com') &&
        !rule.isException
      );
      assert.ok(hideRule, `must hide ${selector} on soundcloud.com`);
    }

    for (const safePattern of [
      '/media/',
      '/tracks',
      '/playlists',
      '/me/suggested/users/who_to_follow',
      'playback.media-streaming.soundcloud.cloud',
      'i1.sndcdn.com',
      'wave.sndcdn.com'
    ]) {
      assert.ok(
        !parsedList.networkRules.some(r =>
          String(r.condition?.urlFilter || '').includes(safePattern) &&
          (!r.condition?.initiatorDomains || r.condition.initiatorDomains.includes('soundcloud.com'))
        ),
        `must not block ${safePattern} on soundcloud.com`
      );
    }
  });

  await t.test('OP.GG rules block opgg.beer ad stack and hide ad slots without touching Next.js or stats CDNs', () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    const beerRule = parsedList.networkRules.find(r =>
      r.action?.type === 'block' &&
      r.condition?.urlFilter === '||opgg.beer^' &&
      r.condition?.initiatorDomains?.includes('op.gg')
    );
    assert.ok(beerRule, 'must block ||opgg.beer^ on op.gg');

    for (const selector of ['[data-opgg-ad-slot]', '[data-reviq-sticky-ad]']) {
      const hideRule = parsedList.cosmeticRules.find(rule =>
        rule.selector === selector &&
        rule.domains?.includes('op.gg') &&
        !rule.isException
      );
      assert.ok(hideRule, `must hide ${selector} on op.gg`);
    }

    for (const safeHost of [
      'c-lol-web.op.gg',
      's-opgg-kit.op.gg',
      's-stats-platform-cdn.op.gg',
      's-qwer.op.gg',
      'opgg-static.akamaized.net',
      'meta-static.op.gg',
      'opgg.rybbit.com'
    ]) {
      assert.ok(
        !parsedList.networkRules.some(r =>
          String(r.condition?.urlFilter || '').includes(safeHost) &&
          (!r.condition?.initiatorDomains || r.condition.initiatorDomains.includes('op.gg'))
        ),
        `must not block ${safeHost} on op.gg`
      );
    }
  });

  await t.test('U.GG rules neutralize Ad-Shield and Freestar inline recovery without breaking ordinary scripts or core hosts', () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    const uggScriptlets = parsedList.scriptletRules.filter(rule => rule.domains?.includes('u.gg'));
    assert.strictEqual(uggScriptlets.length, 5, 'must have 5 u.gg scriptlet rules');
    assert.ok(uggScriptlets.some(r => r.scriptlet === 'rmnt' && r.args[0] === 'script' && r.args[1].includes('Collectors')));
    assert.ok(uggScriptlets.some(r => r.scriptlet === 'rmnt' && r.args[0] === 'script' && r.args[1].includes('fs\\.adb')));
    for (const prop of ['btoa', 'document.createElement', 'atob']) {
      assert.ok(uggScriptlets.some(r => r.scriptlet === 'acs' && r.args[0] === prop), `must include acs trap for ${prop}`);
    }

    for (const expectedFilter of [
      '||html-load.cc^',
      '||bestborder.biz^',
      '||quietmaple.info^',
      '||quietmaple.mobi^',
      '||modesthill.info^',
      '||config.config-factory.com^',
      '||config.content-settings.com^',
      '||config.site-config.com^',
      '||config.frfigures.com^',
      '||site-config.com/v2/abr'
    ]) {
      const rule = parsedList.networkRules.find(r =>
        r.action?.type === 'block' &&
        r.condition?.urlFilter === expectedFilter &&
        r.condition?.initiatorDomains?.includes('u.gg')
      );
      assert.ok(rule, `must block ${expectedFilter} on u.gg`);
    }

    for (const selector of ['[data-ad-unit^="u-gg_"]', '[data-house-ad]', '.fs-sticky-footer', '#oop-flex', '[data-primis-wrapper]']) {
      assert.ok(
        parsedList.cosmeticRules.some(r => r.selector === selector && r.domains?.includes('u.gg') && !r.isException),
        `must hide ${selector} on u.gg`
      );
    }

    for (const safeHost of ['static-bigbrain.u.gg', 'static.bigbrain.gg', 'stats2.u.gg', 'wp-prod.bigbrain.gg', 'auth.u.gg', 'u.gg/api']) {
      assert.ok(
        !parsedList.networkRules.some(r =>
          String(r.condition?.urlFilter || '').includes(safeHost) &&
          (!r.condition?.initiatorDomains || r.condition.initiatorDomains.includes('u.gg'))
        ),
        `must not block ${safeHost} on u.gg`
      );
    }

    for (const host of ['u.gg', 'www.u.gg', 'notu.gg', 'u.gg.example']) {
      const shouldAbort = host === 'u.gg' || host === 'www.u.gg';
      const currentScript = { src: '', textContent: '' };
      const { sandbox } = page(host, {
        btoa: (s) => Buffer.from(String(s)).toString('base64'),
        atob: (s) => Buffer.from(String(s), 'base64').toString('utf8'),
        NodeFilter: { SHOW_ELEMENT: 1 },
        MutationObserver: class { observe() {} disconnect() {} },
        document: {
          documentElement: { nodeType: 1 },
          readyState: 'loading',
          currentScript,
          createElement: (tag) => ({ tagName: String(tag).toUpperCase() }),
          createTreeWalker: () => ({ nextNode: () => null }),
          querySelectorAll: () => [],
          addEventListener() {}
        }
      });

      const runInline = (code, body) => {
        currentScript.textContent = code;
        try {
          body();
          return true;
        } catch (err) {
          if (err && err.name === 'ReferenceError') return false;
          throw err;
        }
      };

      const adShieldCode = 'const Collectors={HTMLIFrameElement_contentWindow:()=>1}; const k="__sa_"+window.btoa(location.href); window.__as_ready_resolve=[]; atob("aHRtbC1sb2FkLmNj");';
      const adShieldCompleted = runInline(adShieldCode, () => {
        sandbox.btoa('https://u.gg/');
        sandbox.__as_ready_resolve = [];
        sandbox.atob('aHRtbC1sb2FkLmNj');
      });
      assert.strictEqual(adShieldCompleted, !shouldAbort, `${host} Ad-Shield inline script`);
      assert.strictEqual(Array.isArray(sandbox.__as_ready_resolve), !shouldAbort, `${host} __as_ready_resolve`);

      const freestarCode = 'localStorage.setItem("fs.adb","1"); document.createElement("style"); fetch("https://config.site-config.com/u-gg.json");';
      const freestarCompleted = runInline(freestarCode, () => {
        sandbox.document.createElement('style');
      });
      assert.strictEqual(freestarCompleted, !shouldAbort, `${host} Freestar recovery inline script`);

      const ordinaryCode = 'window.__REACTN_PRELOADED_STATE__ = {}; window.btoa("ok"); document.createElement("div"); window.atob("b2s=");';
      const ordinaryCompleted = runInline(ordinaryCode, () => {
        sandbox.__REACTN_PRELOADED_STATE__ = {};
        assert.strictEqual(sandbox.btoa('ok'), 'b2s=');
        assert.strictEqual(sandbox.document.createElement('div').tagName, 'DIV');
        assert.strictEqual(sandbox.atob('b2s='), 'ok');
      });
      assert.strictEqual(ordinaryCompleted, true, `${host} ordinary SSR/app script must succeed`);
    }
  });

  await t.test('removeAttr asap mode strips onload/onerror synchronously inside MutationObserver without rAF', () => {
    let observerCb = null;
    let observedTarget = null;
    let rafCalls = 0;
    const attrs = new Map([['onload', 'window.bad()'], ['onerror', 'window.bad()']]);
    const el = {
      tagName: 'SCRIPT',
      nodeType: 1,
      onload: () => {},
      onerror: () => {},
      hasAttribute: (k) => attrs.has(k),
      removeAttribute: (k) => { attrs.delete(k); }
    };
    const elements = [];
    const doc = {
      documentElement: { nodeType: 1 },
      querySelectorAll: (sel) => sel.includes('html-load.com') ? elements : []
    };
    const sandbox = {
      document: doc,
      window: {
        requestAnimationFrame: () => { rafCalls++; return 1; }
      },
      MutationObserver: class {
        constructor(cb) { observerCb = cb; }
        observe(target) { observedTarget = target; }
        disconnect() {}
      },
      setTimeout,
      console
    };
    sandbox.window.document = doc;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(`${libCode}\nremoveAttr(['onload onerror', 'script[src*="html-load.com"]', 'asap']);`, sandbox);

    assert.strictEqual(observedTarget, doc, 'asap mode must observe document directly');
    assert.strictEqual(typeof observerCb, 'function');
    elements.push(el);
    observerCb([]);
    assert.strictEqual(attrs.size, 0, 'asap mode must remove attributes synchronously on mutation');
    assert.strictEqual(el.onload, null, 'asap mode must clear el.onload property');
    assert.strictEqual(el.onerror, null, 'asap mode must clear el.onerror property');
    assert.strictEqual(rafCalls, 0, 'asap mode must not defer via requestAnimationFrame');
  });

  await t.test('rmnt stay mode clears dynamically inserted matching scripts before native appendChild/insertBefore runs', () => {
    const inserted = [];
    class MockNode {
      appendChild(node) { inserted.push(['appendChild', node.textContent]); return node; }
      insertBefore(node) { inserted.push(['insertBefore', node.textContent]); return node; }
    }
    class MockElement extends MockNode {
      append(...nodes) { for (const n of nodes) inserted.push(['append', n.textContent]); }
      prepend(...nodes) { for (const n of nodes) inserted.push(['prepend', n.textContent]); }
    }
    const sandbox = {
      Node: MockNode,
      Element: MockElement,
      NodeFilter: { SHOW_ELEMENT: 1 },
      MutationObserver: class { observe() {} disconnect() {} takeRecords() { return []; } },
      document: {
        currentScript: null,
        readyState: 'loading',
        createTreeWalker: () => ({ nextNode: () => null }),
        addEventListener() {},
        removeEventListener() {}
      },
      console
    };
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(`${libCode}\nremoveNodeText(['script', '/\\\\(async\\\\(\\\\)\\\\=>\\\\{[\\\\s\\\\S]{0,400}new\\\\(0,/', 'stay', '1']);`, sandbox);

    const host = new MockElement();
    const bad1 = { nodeType: 1, nodeName: 'SCRIPT', textContent: '(async()=>{new(0,window.Function)("x")()})()' };
    const bad2 = { nodeType: 1, nodeName: 'SCRIPT', textContent: '((e,h)=>{(async()=>{n=h.X,new(0,h.X)("x")})()})()' };
    const bad3 = { nodeType: 1, nodeName: 'SCRIPT', textContent: '(async()=>{new(0,window.Function)("append")()})()' };
    const good = { nodeType: 1, nodeName: 'SCRIPT', textContent: 'window.__ok = true;' };
    host.appendChild(bad1);
    host.insertBefore(bad2, null);
    host.append(bad3, good);

    assert.deepStrictEqual(inserted, [
      ['appendChild', ''],
      ['insertBefore', ''],
      ['append', ''],
      ['append', 'window.__ok = true;']
    ]);
  });

  await t.test('PC Gamer rules strip Ad-Shield handlers, clear Tag 2 inline evaluator, disable Bordeaux, and preserve futurecdn content', () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    const pcgScriptlets = parsedList.scriptletRules.filter(rule => rule.domains?.includes('pcgamer.com'));
    assert.strictEqual(pcgScriptlets.length, 6, 'must have 6 pcgamer.com scriptlet rules');
    assert.ok(pcgScriptlets.some(r =>
      r.scriptlet === 'remove-attr' &&
      r.args[0] === 'onload onerror' &&
      r.args[1] === 'script[src*="html-load.com"]' &&
      r.args[2] === 'asap'
    ));
    assert.ok(pcgScriptlets.some(r =>
      r.scriptlet === 'remove-attr' &&
      r.args[0] === 'onload onerror' &&
      r.args[1] === 'script[data-sdk][data-cfasync="false"][nowprocket]' &&
      r.args[2] === 'asap'
    ));
    const rmntRule = pcgScriptlets.find(r => r.scriptlet === 'rmnt' && r.args[0] === 'script');
    assert.ok(rmntRule, 'must include rmnt rule for PC Gamer Tag 2');
    assert.strictEqual(rmntRule.args[2], 'stay', 'PC Gamer rmnt must use stay mode');
    assert.strictEqual(rmntRule.args[3], '1', 'PC Gamer rmnt must pass stay=1');
    assert.ok(pcgScriptlets.some(r => r.scriptlet === 'set-constant' && r.args[0] === 'disableBordeaux' && r.args[1] === 'true'));
    assert.ok(pcgScriptlets.some(r => r.scriptlet === 'prevent-innerhtml-clear'));
    assert.ok(pcgScriptlets.some(r => r.scriptlet === 'release-scroll-lock'));
    assert.ok(!pcgScriptlets.some(r => r.scriptlet === 'acs' && r.args[0] === 'eval'),
      'must not use acs on eval for PC Gamer Tag 2 (async rejection falls through to redirect)');

    for (const expectedFilter of ['||d3ltremmfnj4zh.cloudfront.net^', '||bordeaux.futurecdn.net^', '||champagne.futurecdn.net^']) {
      assert.ok(parsedList.networkRules.some(r =>
        r.action?.type === 'block' &&
        r.condition?.urlFilter === expectedFilter &&
        r.condition?.initiatorDomains?.includes('pcgamer.com')
      ), `must block ${expectedFilter} on pcgamer.com`);
    }

    for (const safeHost of ['cdn.mos.cms.futurecdn.net', 'vanilla.futurecdn.net', 'cdn.viafoura.net', 'cdn.jwplayer.com', 'hawky.pcgamer.com']) {
      assert.ok(!parsedList.networkRules.some(r =>
        String(r.condition?.urlFilter || '').includes(safeHost) &&
        (!r.condition?.initiatorDomains || r.condition.initiatorDomains.includes('pcgamer.com'))
      ), `must not block ${safeHost} on pcgamer.com`);
    }

    for (const selector of ['.bordeaux-slot', '.bordeaux-generated-spacer', '.sponsored-post', '.sponsored-post--placeholder', '.jw-flag-floating', '#ad-unit-1', '#ad-unit-2']) {
      assert.ok(parsedList.cosmeticRules.some(r => r.selector === selector && r.domains?.includes('pcgamer.com') && !r.isException),
        `must hide ${selector} on pcgamer.com`);
    }

    const match = rmntRule.args[1].match(/^\/([\s\S]+)\/([dgimsuvy]*)$/);
    assert.ok(match, 'PC Gamer rmnt pattern must be a valid regex literal');
    const rmntRe = new RegExp(match[1], match[2]);
    const tag2Sample = '((e,t,r)=>{var a=(y,n)=>{return y};(async()=>{n=r.k[a(r.r)],new(0,r.k[a(t.b)])(r.t,n(a(t.R)))})(),Y||(r.k.location.href="https://report.error-report.com/modal")})({})';
    const ordinarySample = 'window.__PCG_INIT__ = { route: "news" }; (async () => { const res = await fetch("/api/nav"); return res.json(); })();';
    assert.ok(rmntRe.test(tag2Sample), 'PC Gamer rmnt regex must match Tag 2 obfuscated evaluator');
    assert.ok(!rmntRe.test(ordinarySample), 'PC Gamer rmnt regex must not match ordinary async scripts');

    class MockElement {
      get innerHTML() { return this._html || ''; }
      set innerHTML(v) { this._html = v; }
      remove() {}
      replaceChildren() {}
    }
    const { sandbox } = page('www.pcgamer.com', {
      Element: MockElement,
      NodeFilter: { SHOW_ELEMENT: 1 },
      MutationObserver: class { observe() {} disconnect() {} },
      document: {
        documentElement: { nodeType: 1, style: { overflow: '', overflowY: '', removeProperty() {} } },
        readyState: 'loading',
        currentScript: null,
        createTreeWalker: () => ({ nextNode: () => null }),
        querySelectorAll: () => [],
        addEventListener() {}
      }
    });
    assert.strictEqual(sandbox.disableBordeaux, true, 'disableBordeaux constant must be true on www.pcgamer.com');
  });

  await t.test('Fandom rules clear Ad-Shield v3 proxy bootstrapper, strip Tag 2 handlers, block Odyssey/Morpheus/recovery, and preserve wiki assets', () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    const fandomScriptlets = parsedList.scriptletRules.filter(rule => rule.domains?.includes('fandom.com'));
    assert.strictEqual(fandomScriptlets.length, 5, 'must have 5 fandom.com scriptlet rules');
    const rmntRule = fandomScriptlets.find(r => r.scriptlet === 'rmnt' && r.args[0] === 'script');
    assert.ok(rmntRule, 'must include rmnt rule for Fandom Ad-Shield Tag 1');
    assert.strictEqual(rmntRule.args[2], 'stay', 'Fandom rmnt must use stay mode');
    assert.strictEqual(rmntRule.args[3], '1', 'Fandom rmnt must pass stay=1');
    assert.ok(fandomScriptlets.some(r =>
      r.scriptlet === 'remove-attr' &&
      r.args[0] === 'onload onerror' &&
      r.args[1] === 'script[data-sdk][data-cfasync="false"][nowprocket]' &&
      r.args[2] === 'asap'
    ));
    assert.ok(fandomScriptlets.some(r =>
      r.scriptlet === 'remove-attr' &&
      r.args[0] === 'onload onerror' &&
      r.args[1] === 'script[src*="html-load.com"]' &&
      r.args[2] === 'asap'
    ));
    assert.ok(fandomScriptlets.some(r => r.scriptlet === 'prevent-innerhtml-clear'));
    assert.ok(fandomScriptlets.some(r => r.scriptlet === 'release-scroll-lock'));
    assert.ok(!fandomScriptlets.some(r => r.scriptlet === 'acs'),
      'must not use acs on fandom.com (Ad-Shield Tag 1 catch falls through to error-report modal)');

    for (const expectedFilter of [
      '||usefullilac.com^',
      '||html-load.com^',
      '||content-loader.com^',
      '||wikia.nocookie.net/fandom-ae-assets/odyssey/',
      '||wikia.nocookie.net/fandom-ae-assets/intentiq/',
      '||wikia.nocookie.net/fandom-ae-assets/morpheus/video-engine/',
      '||ats-wrapper.privacymanager.io^',
      '||cdn.hadronid.net^',
      '||static.anonm.io^',
      '||sli.fandom.com^',
      '||cds.connatix.com^'
    ]) {
      assert.ok(parsedList.networkRules.some(r =>
        r.action?.type === 'block' &&
        r.condition?.urlFilter === expectedFilter &&
        r.condition?.initiatorDomains?.includes('fandom.com')
      ), `must block ${expectedFilter} on fandom.com`);
    }

    for (const safeHost of [
      'static.wikia.nocookie.net/fandom-ae-assets/fonts/',
      'scriptlr.wikia.nocookie.net',
      'auth.fandom.com',
      'services.fandom.com',
      'cdn.cookielaw.org',
      'dev.fandom.com'
    ]) {
      assert.ok(!parsedList.networkRules.some(r =>
        String(r.condition?.urlFilter || '').includes(safeHost) &&
        (!r.condition?.initiatorDomains || r.condition.initiatorDomains.includes('fandom.com'))
      ), `must not block ${safeHost} on fandom.com`);
    }

    for (const selector of [
      '.top_leaderboard-odyssey-wrapper',
      '.fandom-ad-wrapper',
      '.fandom-ad-placeholder',
      '.fandom-ad-sticky-container',
      '.fandom-ad-label',
      '#rail-boxad-wrapper',
      'fandom-ad',
      'fandom-video-ad'
    ]) {
      assert.ok(parsedList.cosmeticRules.some(r => r.selector === selector && r.domains?.includes('fandom.com') && !r.isException),
        `must hide ${selector} on fandom.com`);
    }

    const match = rmntRule.args[1].match(/^\/([\s\S]+)\/([dgimsuvy]*)$/);
    assert.ok(match, 'Fandom rmnt pattern must be a valid regex literal');
    const rmntRe = new RegExp(match[1], match[2]);
    const tag1Sample = '(()=>{var e="_1tfc3nk0itwqdy1ugt9t4";var i={HTMLIFrameElement_contentWindow:()=>Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype,"contentWindow")};var E="html-load.com";let t="https://report.error-report.com/modal?error="+E;window.adshield&&!window.adshield.isAdBlockerDetected;})()';
    const mwSample = 'document.documentElement.className="client-js";RLCONF={"wgPageName":"House_of_the_Dragon","wgTitle":"House of the Dragon"};';
    assert.ok(rmntRe.test(tag1Sample), 'Fandom rmnt regex must match Ad-Shield v3 Tag 1');
    assert.ok(!rmntRe.test(mwSample), 'Fandom rmnt regex must not match MediaWiki RLCONF script');

    for (const host of ['gameofthrones.fandom.com', 'fandom.com.example']) {
      const shouldRun = host === 'gameofthrones.fandom.com';
      const makeScript = (text, attrs = {}) => {
        const attrMap = { ...attrs };
        const handlers = { onload: attrs.onload ?? null, onerror: attrs.onerror ?? null };
        const el = {
          nodeType: 1,
          tagName: 'SCRIPT',
          nodeName: 'SCRIPT',
          textContent: text,
          get onload() { return handlers.onload; },
          set onload(v) { handlers.onload = v; },
          get onerror() { return handlers.onerror; },
          set onerror(v) { handlers.onerror = v; },
          hasAttribute: name => Object.prototype.hasOwnProperty.call(attrMap, name),
          getAttribute: name => attrMap[name] ?? null,
          removeAttribute: name => { delete attrMap[name]; },
          matches(selector) {
            if (selector === 'script[data-sdk][data-cfasync="false"][nowprocket]') {
              return el.hasAttribute('data-sdk') && el.getAttribute('data-cfasync') === 'false' && el.hasAttribute('nowprocket');
            }
            if (selector === 'script[src*="html-load.com"]') {
              return String(el.getAttribute('src') || '').includes('html-load.com');
            }
            return selector === 'script';
          }
        };
        return el;
      };
      const tag1 = makeScript(tag1Sample, { 'data-cfasync': 'false', nowprocket: '' });
      const tag2 = makeScript('', {
        'data-sdk': 'wp-ls/di-v3-hb3b-1798552936260',
        'data-cfasync': 'false',
        nowprocket: '',
        onload: 'OdKJhPWuuzaBE(event)',
        onerror: 'OdKJhPWuuzaBE(event)'
      });
      const wikiScript = makeScript(mwSample);
      const nodes = [tag1, tag2, wikiScript];
      const doc = {
        documentElement: { nodeType: 1, style: { overflow: '', overflowY: '', removeProperty() {} } },
        readyState: 'loading',
        currentScript: null,
        createTreeWalker: () => {
          let i = 0;
          return { nextNode: () => nodes[i++] || null };
        },
        querySelectorAll: selector => nodes.filter(n => n.matches(selector)),
        addEventListener() {}
      };
      class MockElement {
        get innerHTML() { return this._html || ''; }
        set innerHTML(v) { this._html = v; }
        remove() {}
        replaceChildren() {}
      }
      page(host, {
        Element: MockElement,
        NodeFilter: { SHOW_ELEMENT: 1 },
        MutationObserver: class { observe() {} disconnect() {} },
        document: doc
      });
      assert.strictEqual(tag1.textContent, shouldRun ? '' : tag1Sample, `Tag 1 text on ${host}`);
      assert.strictEqual(tag2.hasAttribute('onload'), !shouldRun, `Tag 2 onload on ${host}`);
      assert.strictEqual(tag2.hasAttribute('onerror'), !shouldRun, `Tag 2 onerror on ${host}`);
      assert.strictEqual(wikiScript.textContent, mwSample, `MediaWiki RLCONF intact on ${host}`);
    }
  });

  await t.test('setAttr sets safe attributes immediately and on mutations while rejecting dangerous attributes', () => {
    const libCode = fs.readFileSync(path.join(__dirname, '../extension/scriptlets/lib.js'), 'utf8')
      .replace(/^export /gm, '');
    const attrMap = new Map([['data-ads-disabled', '0']]);
    const el = {
      getAttribute: k => (attrMap.has(k) ? attrMap.get(k) : null),
      setAttribute: (k, v) => { attrMap.set(k, String(v)); }
    };
    let observerCb = null;
    const observed = [];
    const sandbox = {
      document: {
        querySelectorAll: sel => (sel === '.wp-block-gamespot-blocks-video-embed[data-player-type="jw"]' ? [el] : [])
      },
      MutationObserver: class {
        constructor(cb) { observerCb = cb; }
        observe(target, opts) { observed.push({ target, opts }); }
      }
    };
    vm.createContext(sandbox);
    vm.runInContext(`${libCode}
      setAttr(['.wp-block-gamespot-blocks-video-embed[data-player-type="jw"]', 'data-ads-disabled', '1']);
      for (const bad of ['onload', 'onerror', 'ONCLICK', 'src', 'srcdoc', 'href', 'xlink:href', 'action', 'formaction', 'integrity', 'nonce', 'style']) {
        setAttr(['.wp-block-gamespot-blocks-video-embed[data-player-type="jw"]', bad, 'bad-value']);
      }
    `, sandbox);

    assert.strictEqual(el.getAttribute('data-ads-disabled'), '1', 'must set safe attribute immediately');
    assert.strictEqual(observed.length, 1, 'must only attach observer for safe attribute');
    assert.strictEqual(observed[0].target, sandbox.document);
    assert.deepEqual(observed[0].opts.attributeFilter, ['data-ads-disabled']);
    for (const bad of ['onload', 'onerror', 'ONCLICK', 'src', 'srcdoc', 'href', 'xlink:href', 'action', 'formaction', 'integrity', 'nonce', 'style']) {
      assert.strictEqual(el.getAttribute(bad), null, `must reject dangerous attribute ${bad}`);
    }

    attrMap.set('data-ads-disabled', '0');
    observerCb();
    assert.strictEqual(el.getAttribute('data-ads-disabled'), '1', 'must re-apply on MutationObserver callback');
  });

  await t.test('GameSpot rules set data-ads-disabled="1" on JW blocks, block Odyssey/IntentIQ/Morpheus, hide display wrappers, and preserve JW Player/YouTube', () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    const gsScriptlets = parsedList.scriptletRules.filter(rule => rule.domains?.includes('gamespot.com'));
    assert.strictEqual(gsScriptlets.length, 1, 'must have 1 gamespot.com scriptlet rule');
    const setAttrRule = gsScriptlets[0];
    assert.strictEqual(setAttrRule.scriptlet, 'set-attr');
    assert.deepEqual(plain(setAttrRule.args), [
      '.wp-block-gamespot-blocks-video-embed[data-player-type="jw"]',
      'data-ads-disabled',
      '1'
    ]);

    for (const expectedFilter of [
      '||wikia.nocookie.net/fandom-ae-assets/odyssey/',
      '||wikia.nocookie.net/fandom-ae-assets/intentiq/',
      '||wikia.nocookie.net/fandom-ae-assets/morpheus/video-engine/'
    ]) {
      assert.ok(parsedList.networkRules.some(r =>
        r.action?.type === 'block' &&
        r.condition?.urlFilter === expectedFilter &&
        r.condition?.initiatorDomains?.includes('gamespot.com')
      ), `must block ${expectedFilter} on gamespot.com`);
    }

    for (const safeHost of ['cdn.jwplayer.com', 'ssl.p.jwpcdn.com', 'videos-cloudfront-usp.jwpsrv.com', 'assets-jpcust.jwpsrv.com', 'youtube.com', 'cdn.cookielaw.org', 'www.gamespot.com']) {
      assert.ok(!parsedList.networkRules.some(r =>
        String(r.condition?.urlFilter || '').includes(safeHost) &&
        (!r.condition?.initiatorDomains || r.condition.initiatorDomains.includes('gamespot.com'))
      ), `must not block ${safeHost} on gamespot.com`);
    }

    for (const selector of [
      '.fandom-ad-wrapper',
      '.fandom-ad-placeholder',
      '.fandom-ad-sticky-container',
      '.fandom-ad-label',
      'fandom-ad',
      'fandom-video-ad'
    ]) {
      assert.ok(parsedList.cosmeticRules.some(r => r.selector === selector && r.domains?.includes('gamespot.com') && !r.isException),
        `must hide ${selector} on gamespot.com`);
    }

    for (const host of ['www.gamespot.com', 'gamespot.com.example']) {
      const shouldSet = host === 'www.gamespot.com';
      const makeEmbed = (playerType) => {
        const attrs = { 'data-player-type': playerType, 'data-ads-disabled': '0' };
        return {
          getAttribute: k => (Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null),
          setAttribute: (k, v) => { attrs[k] = String(v); }
        };
      };
      const jwEl = makeEmbed('jw');
      const ytEl = makeEmbed('youtube');
      page(host, {
        MutationObserver: class { observe() {} disconnect() {} },
        document: {
          querySelectorAll: sel => (sel === '.wp-block-gamespot-blocks-video-embed[data-player-type="jw"]' ? [jwEl] : [])
        }
      });
      assert.strictEqual(jwEl.getAttribute('data-ads-disabled'), shouldSet ? '1' : '0', `JW block on ${host}`);
      assert.strictEqual(ytEl.getAttribute('data-ads-disabled'), '0', `YouTube block untouched on ${host}`);
    }
  });

  await t.test('Recipe rules migrate all 21 domains cleanly without hiding body.adthrive-* or recipe cards', () => {
    const parsedList = parser.parseList(fs.readFileSync(
      path.join(__dirname, '../extension/subscriptions/chroma-lib.txt'), 'utf8'));

    const allRecipeDomains = [
      'bellyfull.net', 'allrecipes.com', 'foodnetwork.com', 'epicurious.com',
      'bbcgoodfood.com', 'thekitchn.com', 'seriouseats.com', 'recipetineats.com',
      'smittenkitchen.com', 'budgetbytes.com', 'pinchofyum.com',
      'sallysbakingaddiction.com', 'minimalistbaker.com', 'thewoksoflife.com',
      'americastestkitchen.com', 'cooking.nytimes.com', 'weelicious.com',
      'therecipecritic.com', 'acozykitchen.com', 'twopeasandtheirpod.com',
      'halfbakedharvest.com'
    ];
    for (const domain of allRecipeDomains) {
      for (const name of ['protect-stylesheets', 'prevent-innerhtml-clear', 'release-scroll-lock', 'set-cookie', 'rmnt', 'acs']) {
        assert.ok(parsedList.scriptletRules.some(r => r.scriptlet === name && r.domains?.includes(domain)),
          `expected ${name} scriptlet rule on ${domain}`);
      }
      const adthriveRule = parsedList.cosmeticRules.find(r =>
        r.domains?.includes(domain) && r.selector === '.adthrive:not(html):not(body)' && !r.isException);
      assert.ok(adthriveRule, `expected :not(html):not(body) guard on .adthrive for ${domain}`);
    }

    const recipeCosmetics = parsedList.cosmeticRules.filter(r =>
      r.domains?.some(d => allRecipeDomains.includes(d)) && !r.isException);
    for (const badSelector of [
      '[class*="sponsored"]',
      '[id^="ad-"]',
      '[data-testid="paywall"]',
      '[class*="paywall"]'
    ]) {
      assert.ok(!recipeCosmetics.some(r => r.selector === badSelector),
        `recipe cosmetics must not include overly broad/paywall selector ${badSelector}`);
    }

    for (const expectedFilter of ['||rapt-c-0.net^', '||rapt-c-1.net^', '||pbs-raptive-us.ay.delivery^', '||bd.raptivecdn.com^']) {
      const rule = parsedList.networkRules.find(r =>
        r.action?.type === 'block' &&
        r.condition?.urlFilter === expectedFilter &&
        r.condition?.initiatorDomains?.includes('bellyfull.net') &&
        r.condition?.initiatorDomains?.includes('sallysbakingaddiction.com')
      );
      assert.ok(rule, `must block ${expectedFilter} on Raptive recipe domains`);
    }

    const arScriptlets = parsedList.scriptletRules.filter(r => r.domains?.includes('allrecipes.com'));
    assert.ok(arScriptlets.some(r =>
      r.scriptlet === 'remove-attr' &&
      r.args[0] === 'onload onerror' &&
      r.args[1] === 'script[src*="html-load.com"]' &&
      r.args[2] === 'asap'
    ), 'allrecipes.com must strip onload/onerror on html-load.com scripts asap');
    assert.ok(arScriptlets.some(r =>
      r.scriptlet === 'remove-attr' &&
      r.args[0] === 'onload onerror' &&
      r.args[1] === 'script[data-sdk][data-cfasync="false"][nowprocket]' &&
      r.args[2] === 'asap'
    ), 'allrecipes.com must strip onload/onerror on data-sdk Ad-Shield scripts asap');
    assert.ok(arScriptlets.some(r =>
      r.scriptlet === 'rmnt' &&
      r.args[0] === 'script' &&
      r.args[1].includes('new\\(0,') &&
      r.args[2] === 'stay' &&
      r.args[3] === '1'
    ), 'allrecipes.com must include rmnt stay,1 for dynamic Ad-Shield Tag 2 scripts');
    for (const expectedFilter of ['||df0wuqg8e68zm.cloudfront.net^', '||excitedcanoe.com^']) {
      assert.ok(parsedList.networkRules.some(r =>
        r.action?.type === 'block' &&
        r.condition?.urlFilter === expectedFilter &&
        r.condition?.initiatorDomains?.includes('allrecipes.com') &&
        r.condition?.initiatorDomains?.includes('seriouseats.com')
      ), `must block ${expectedFilter} on Dotdash Meredith recipe domains`);
    }

    for (const host of ['bellyfull.net', 'sallysbakingaddiction.com']) {
      const currentScript = { src: '', textContent: '' };
      class MockNode { removeChild(c) { return c; } }
      class MockElement extends MockNode {
        get innerHTML() { return this._html || ''; }
        set innerHTML(v) { this._html = v; }
        remove() {}
        replaceChildren() {}
      }
      const { sandbox } = page(host, {
        Node: MockNode,
        Element: MockElement,
        NodeFilter: { SHOW_ELEMENT: 1 },
        MutationObserver: class { observe() {} disconnect() {} },
        document: {
          documentElement: { nodeType: 1, style: { overflow: '', overflowY: '', removeProperty() {} } },
          readyState: 'loading',
          currentScript,
          cookie: '',
          createElement: (tag) => ({ tagName: String(tag).toUpperCase() }),
          createTreeWalker: () => ({ nextNode: () => null }),
          querySelectorAll: () => [],
          addEventListener() {}
        }
      });
      assert.strictEqual(sandbox.document.cookie, '__adblocker=false; path=/', `${host} must set __adblocker=false cookie`);
      currentScript.textContent = 'function addLightScripts() { const e = document.createElement("script"); e.src = "https://html-load.com/bundle.js"; }';
      assert.throws(() => sandbox.document.createElement('script'), /ReferenceError|not defined|aborted/i,
        `${host} must abort Raptive addLightScripts loader`);
      currentScript.textContent = 'function renderRecipeCard() { return document.createElement("div"); }';
      assert.strictEqual(sandbox.document.createElement('div').tagName, 'DIV',
        `${host} ordinary recipe script must succeed`);
    }
  });

  await t.test('streaming mirrors and embedded players block popunders, aclib, and iframe window.open', () => {
    for (const host of [
      'totalsportekl.is',
      'live4.totalsportek.today',
      'live.totalsportek.gives',
      'maindesign.pw',
      'ehgembxe.cfd',
      'embedcenter.st',
      's3.vertex.st',
      'nizar.nexa.st',
      'lineagest.click',
      'example.com'
    ]) {
      let realOpens = 0;
      let realChildOpens = 0;
      function EventTarget() {}
      EventTarget.prototype.addEventListener = function addEventListener() {};
      const winTarget = new EventTarget();
      const childWin = {
        open: function open() { realChildOpens++; return { closed: false }; }
      };
      function HTMLIFrameElement() {}
      Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
        get: function contentWindow() { return childWin; },
        configurable: true
      });
      const iframe = new HTMLIFrameElement();

      const { sandbox } = page(host, {
        EventTarget,
        HTMLIFrameElement,
        iframe,
        winTarget,
        MutationObserver: class { observe() {} takeRecords() { return []; } disconnect() {} },
        NodeFilter: { SHOW_ELEMENT: 1 },
        open: function open() { realOpens++; return { closed: false }; },
        document: {
          nodeType: 9,
          readyState: 'complete',
          currentScript: null,
          createElement: tag => ({ tag }),
          createTreeWalker: () => ({ nextNode: () => null }),
          addEventListener: () => {},
          removeEventListener: () => {}
        }
      });

      const protectedHost = host !== 'example.com';
      if (protectedHost) {
        assert.deepStrictEqual(plain(vm.runInContext('window.aclib', sandbox)), {}, host);

        sandbox.document.currentScript = { textContent: 'const cfg = [["popundersPerIP", "0"]]; document.createElement("script");' };
        assert.throws(() => vm.runInContext('document.createElement("script")', sandbox), /ReferenceError/, host);

        sandbox.document.currentScript = { textContent: 'https://llvpn.com/tag.min.js' };
        assert.throws(() => vm.runInContext('document.createElement("script")', sandbox), /ReferenceError/, host);

        sandbox.document.currentScript = { textContent: '/* adserverDomain */' };
        assert.throws(() => vm.runInContext('winTarget.addEventListener("click", () => {})', sandbox), /ReferenceError/, host);

        sandbox.document.currentScript = { textContent: 'localStorage.setItem("unloaded_at", "1");' };
        assert.throws(() => vm.runInContext('winTarget.addEventListener("unload", () => {})', sandbox), /ReferenceError/, host);

        sandbox.document.currentScript = { textContent: 'console.log("normal player");' };
        assert.doesNotThrow(() => vm.runInContext('document.createElement("video")', sandbox), host);

        const topPop = vm.runInContext('window.open("https://ads.example/pop", "_blank", "width=800,height=600")', sandbox);
        const childPop = vm.runInContext('iframe.contentWindow.open("about:blank", "pop", "width=800,height=600")', sandbox);
        assert.strictEqual(topPop.closed, true, host);
        assert.strictEqual(childPop.closed, true, host);
        assert.strictEqual(realOpens, 0, host);
        assert.strictEqual(realChildOpens, 0, host);
      } else {
        assert.strictEqual(sandbox.aclib, undefined);
        const topPop = vm.runInContext('window.open("https://ads.example/pop", "_blank")', sandbox);
        const childPop = vm.runInContext('iframe.contentWindow.open("about:blank", "pop")', sandbox);
        assert.strictEqual(topPop.closed, false);
        assert.strictEqual(childPop.closed, false);
        assert.strictEqual(realOpens, 1);
        assert.strictEqual(realChildOpens, 1);
      }
    }
  });

  await t.test('nflbite and totalsportek mirrors defuse mousedown shown_at hijack and set shown_at timestamp', () => {
    for (const host of ['links.nflbite.run', 'nflbite.is', 'live.totalsportek.gives', 'live5.totalsportek.vg']) {
      const storage = {};
      const listeners = [];
      function EventTarget() {}
      EventTarget.prototype.addEventListener = function addEventListener(type, fn) {
        listeners.push({ type, fn });
      };
      const { sandbox } = page(host, {
        EventTarget,
        MutationObserver: class { observe() {} takeRecords() { return []; } disconnect() {} },
        NodeFilter: { SHOW_ELEMENT: 1 },
        document: {
          nodeType: 9,
          readyState: 'complete',
          currentScript: null,
          createElement: tag => ({ tag }),
          createTreeWalker: () => ({ nextNode: () => null }),
          addEventListener: () => {},
          removeEventListener: () => {}
        },
        localStorage: {
          getItem: (k) => storage[k] ?? null,
          setItem: (k, v) => { storage[k] = String(v); }
        }
      });
      assert.strictEqual(storage.shown_at, '9999999999999', host);

      const target = new EventTarget();
      const adMousedownListener = function r() {
        if (!localStorage.getItem('shown_at') || Date.now() - Number(localStorage.getItem('shown_at')) > 36e5) {
          window.open('https://ad.example');
        }
      };
      target.addEventListener('mousedown', adMousedownListener);
      assert.strictEqual(listeners.some(l => l.fn === adMousedownListener), false, host);
    }
  });
});

test('remove-node-text clears matching text promptly without deleting nodes', async () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('', { runScripts: 'outside-only' });
  const { window } = dom;
  try {
    // Injection can precede the document element.
    window.document.documentElement.remove();
    window.eval(libCode + ';window.removeNodeText = removeNodeText;');
    window.removeNodeText(['script', '/adserverDomain/gi', 'stay', '1']);
    const html = window.document.createElement('html');
    html.innerHTML = `<head>
      <script id="one">ADSERVERDOMAIN</script><script id="two">adserverDomain</script>
      <script id="player">playVideo()</script></head><body>
      <p id="text">adserverDomain</p>
      <template><script>adserverDomain</script></template></body>`;
    window.document.append(html);
    await new Promise(resolve => setImmediate(resolve));
    for (const id of ['one', 'two']) assert.strictEqual(window.document.getElementById(id).textContent, '');
    assert.strictEqual(window.document.getElementById('player').textContent, 'playVideo()');
    assert.strictEqual(window.document.getElementById('text').textContent, 'adserverDomain');
    assert.strictEqual(window.document.querySelector('template').content.querySelector('script').textContent, '');
    const later = window.document.createElement('script');
    later.textContent = 'adserverDomain';
    window.document.body.append(later);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(later.textContent, '');
    assert.strictEqual(later.isConnected, true);
    // Live HTTP responses can deliver the tag and its text in separate chunks.
    const streamed = window.document.createElement('script');
    window.document.head.append(streamed);
    await new Promise(resolve => setImmediate(resolve));
    const chunk = window.document.createTextNode('adserver');
    streamed.append(chunk);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(streamed.textContent, 'adserver');
    chunk.appendData('Domain');
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(streamed.textContent, '');
    // Discard the remaining chunks too, even without another signature.
    streamed.append(window.document.createTextNode('window.open("late-ad")'));
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(streamed.textContent, '');
    const secondChunk = window.document.createTextNode('adserverDomain');
    streamed.append(secondChunk);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(streamed.textContent, '');
  } finally { window.close(); }
});

test('remove-node-text stops after parsing unless stay is requested', async () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('', { runScripts: 'outside-only' });
  const { window } = dom;
  try {
    window.eval(libCode + ';window.removeNodeText = removeNodeText;');
    window.removeNodeText(['script', 'adserverDomain']);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(window.document.readyState, 'complete');
    const later = window.document.createElement('script');
    later.textContent = 'adserverDomain';
    window.document.body.append(later);
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(later.textContent, 'adserverDomain');
    assert.doesNotThrow(() => window.removeNodeText(['script', '/[/']));
  } finally { window.close(); }
});

test('json-prune path operators', async (t) => {
  function parse(paths, value) {
    const sandbox = runScriptlet('jsonPrune', [paths]);
    sandbox.input = JSON.stringify(value);
    return plain(vm.runInContext('JSON.parse(input)', sandbox));
  }

  await t.test('keeps exact-path deletion and adds array/object traversal', () => {
    assert.deepStrictEqual(parse('adSlots nested.ad nested.items.[].ad objects.*.ad', {
      adSlots: [], nested: { ad: 1, keep: true, items: [{ ad: 1, id: 1 }, null, { id: 2 }] },
      objects: { first: { ad: 1, keep: 1 }, second: { keep: 2 } }
    }), { nested: { keep: true, items: [{ id: 1 }, null, { id: 2 }] },
      objects: { first: { keep: 1 }, second: { keep: 2 } } });
  });

  await t.test('removes whole matching entries and compacts arrays, using property presence', () => {
    assert.deepStrictEqual(parse('items.[-].ad entries.{-}.ad', {
      items: [{ ad: 'a' }, { ad: null }, { id: 1 }, null, 42, { ad: false }, { ad: 'b' }],
      entries: { a: { ad: 1 }, b: { id: 2 }, c: null }
    }), { items: [{ id: 1 }, null, 42], entries: { b: { id: 2 }, c: null } });
  });

  await t.test('checks nested predicates without editing surviving entries', () => {
    const keep = { children: [{ metadata: {} }, null] };
    assert.deepStrictEqual(parse('items.[-].children.[].metadata.ad', {
      items: [{ children: [{ metadata: { ad: 1 } }] }, keep]
    }), { items: [keep] });
  });

  await t.test('leaves missing paths, wrong container types and primitive JSON unchanged', () => {
    for (const value of [null, 7, 'text', [], { items: { ad: 1 }, entries: [{ ad: 1 }] }]) {
      assert.deepStrictEqual(parse('missing.ad items.[-].ad entries.{-}.ad', value), value);
    }
  });

  await t.test('honors revivers and preserves native parse errors', () => {
    const sandbox = runScriptlet('jsonPrune', ['items.[-].ad']);
    const result = vm.runInContext(`JSON.parse('{"items":[{"id":1,"ad":true},{"id":2}]}',
      (key, value) => key === 'id' ? value * 10 : value)`, sandbox);
    assert.deepStrictEqual(plain(result), { items: [{ id: 20 }] });
    assert.throws(() => vm.runInContext('JSON.parse("invalid")', sandbox), { name: 'SyntaxError' });
    assert.throws(() => vm.runInContext('JSON.parse("{}", () => { throw new Error("reviver"); })', sandbox), /reviver/);
    assert.doesNotThrow(() => vm.runInContext(`JSON.parse('{"items":[{"ad":true}]}',
      (key, value) => value && typeof value === 'object' ? Object.freeze(value) : value)`, sandbox));
  });

  await t.test('does not traverse inherited properties or match inherited ad markers', () => {
    const sandbox = runScriptlet('jsonPrune', ['constructor.prototype.keep items.[-].ad']);
    const result = vm.runInContext(`
      Object.prototype.keep = true;
      Object.prototype.ad = true;
      JSON.parse('{"items":[{"id":1},{"ad":true}]}');
    `, sandbox);
    assert.deepStrictEqual(plain(result), { items: [{ id: 1 }] });
    assert.strictEqual(vm.runInContext('Object.prototype.keep', sandbox), true);
  });

  await t.test('wraps Response.prototype.json with path pruning and preserves errors and metadata', async () => {
    function createMockResponse(resolveValue, rejectError) {
      class MockResponse {
        constructor(value, err) { this._value = value; this._err = err; }
        json() {
          if (this._err) return Promise.reject(this._err);
          return Promise.resolve(this._value);
        }
      }
      return { MockResponse, origToString: MockResponse.prototype.json.toString() };
    }

    const { MockResponse, origToString } = createMockResponse();
    const sandbox = runScriptlet('jsonPrune', ['MediaContainer.Metadata.[].Ad'], { Response: MockResponse });
    assert.strictEqual(vm.runInContext('Response.prototype.json.name', sandbox), 'json');
    assert.strictEqual(vm.runInContext('Response.prototype.json.toString()', sandbox), origToString);

    sandbox.payload = {
      MediaContainer: {
        playQueueID: 'pq-1',
        Metadata: [{ id: '1', Ad: [{ type: 'vmap' }], Media: [{ id: 'm1' }] }]
      }
    };
    const pruned = await vm.runInContext('new Response(payload).json()', sandbox);
    assert.deepStrictEqual(plain(pruned), {
      MediaContainer: {
        playQueueID: 'pq-1',
        Metadata: [{ id: '1', Media: [{ id: 'm1' }] }]
      }
    });

    for (const value of [null, 7, 'text', {}, { MediaContainer: { Metadata: 'wrong' } }]) {
      sandbox.primitive = value;
      assert.deepStrictEqual(await vm.runInContext('new Response(primitive).json()', sandbox), value);
    }

    const frozen = Object.freeze({ MediaContainer: Object.freeze({ Metadata: Object.freeze([Object.freeze({ Ad: [1], keep: true })]) }) });
    sandbox.frozen = frozen;
    assert.deepStrictEqual(plain(await vm.runInContext('new Response(frozen).json()', sandbox)), {
      MediaContainer: { Metadata: [{ Ad: [1], keep: true }] }
    });

    sandbox.badErr = new SyntaxError('Unexpected token');
    await assert.rejects(
      () => vm.runInContext('new Response(null, badErr).json()', sandbox),
      { name: 'SyntaxError', message: 'Unexpected token' }
    );

    assert.doesNotThrow(() => runScriptlet('jsonPrune', ['MediaContainer.Metadata.[].Ad'], { Response: undefined }));
  });
});

test('abort-on-property-read', async (t) => {
  await t.test('follows late and replaced publisher namespaces without fabricating them', () => {
    const sandbox = runScriptlet('abortOnPropertyRead', ['_sp_._networkListenerData']);
    assert.strictEqual(vm.runInContext('window._sp_', sandbox), undefined);
    for (const value of ['{}', 'null', '42', 'function publisher() {}', '{ consent: true }']) {
      vm.runInContext(`window._sp_ = ${value}`, sandbox);
      if (value === 'null' || value === '42') continue;
      assert.throws(() => vm.runInContext('window._sp_._networkListenerData', sandbox), /ReferenceError/);
    }
    assert.strictEqual(vm.runInContext('window._sp_.consent', sandbox), true);
  });

  await t.test('preserves existing accessors and protects deeper replacements', () => {
    let publisher = { nested: { unrelated: 7 } };
    const win = makeWindow();
    Object.defineProperty(win, '_sp_', {
      configurable: true,
      get: () => publisher,
      set: value => { publisher = value; }
    });
    // runScriptlet spreads its overrides; install accessors inside the realm.
    const sandbox = runScriptlet('abortOnPropertyRead', ['unused']);
    sandbox.publisher = win;
    vm.runInContext(`
      Object.defineProperty(window, '_sp_', Object.getOwnPropertyDescriptor(publisher, '_sp_'));
      abortOnPropertyRead(['_sp_.nested.detect']);
    `, sandbox);
    assert.strictEqual(vm.runInContext('_sp_.nested.unrelated', sandbox), 7);
    assert.throws(() => vm.runInContext('_sp_.nested.detect', sandbox), /ReferenceError/);
    vm.runInContext('_sp_ = { nested: { unrelated: 9 } }', sandbox);
    assert.strictEqual(publisher.nested.unrelated, 9);
    vm.runInContext('_sp_.nested = {}', sandbox);
    assert.throws(() => vm.runInContext('_sp_.nested.detect', sandbox), /ReferenceError/);
  });

  await t.test('does not eagerly evaluate configurable intermediate getters at install time', () => {
    const sandbox = runScriptlet('abortOnPropertyRead', ['unused']);
    vm.runInContext(`
      var getterCalls = 0;
      var ready = false;
      Object.defineProperty(window, 'lazyNs', {
        configurable: true,
        get() {
          getterCalls++;
          if (!ready) throw new Error('not ready yet');
          return { detect: 'blocked', safe: 'ok' };
        }
      });
      abortOnPropertyRead(['lazyNs.detect']);
    `, sandbox);

    assert.strictEqual(vm.runInContext('getterCalls', sandbox), 0);
    vm.runInContext('ready = true', sandbox);
    assert.strictEqual(vm.runInContext('lazyNs.safe', sandbox), 'ok');
    assert.throws(() => vm.runInContext('lazyNs.detect', sandbox), /ReferenceError/);
  });

  await t.test('leaves non-configurable properties usable', () => {
    const root = {};
    Object.defineProperty(root, 'locked', { value: 7, configurable: false });
    const sandbox = runScriptlet('abortOnPropertyRead', ['root.locked'], { root });
    assert.strictEqual(vm.runInContext('root.locked', sandbox), 7);
  });

  await t.test('throws when target property is accessed', () => {
    const sandbox = runScriptlet('abortOnPropertyRead', ['adsbygoogle']);
    assert.throws(() => {
      vm.runInContext('window.adsbygoogle', sandbox);
    }, /ReferenceError/);
  });

  await t.test('does not throw for unrelated properties', () => {
    const sandbox = runScriptlet('abortOnPropertyRead', ['adsbygoogle']);
    assert.doesNotThrow(() => {
      vm.runInContext('window.location', sandbox);
    });
  });
});

// ─── ABORT-ON-PROPERTY-WRITE ─────
test('abort-on-property-write', async (t) => {
  await t.test('throws when target property is written', () => {
    const sandbox = runScriptlet('abortOnPropertyWrite', ['adblock_detected']);
    assert.throws(() => {
      vm.runInContext('window.adblock_detected = true', sandbox);
    }, /ReferenceError/);
  });

  await t.test('traverses function constructors and prototypes', () => {
    function CustomCtor() {}
    const sandbox = runScriptlet('abortOnPropertyWrite', ['CustomCtor.prototype.adFlag'], { CustomCtor });
    assert.throws(() => {
      vm.runInContext('CustomCtor.prototype.adFlag = true', sandbox);
    }, /ReferenceError/);
    vm.runInContext("abortOnPropertyWrite(['CustomCtor.staticFlag'])", sandbox);
    assert.throws(() => {
      vm.runInContext('CustomCtor.staticFlag = 1', sandbox);
    }, /ReferenceError/);
  });
});

// ─── ABORT-CURRENT-SCRIPT ─────
test('abort-current-script', async (t) => {
  await t.test('stacks multiple rules on the same property without overwriting earlier ones', () => {
    const originalWrite = () => 'ok';
    const doc = {
      write: originalWrite,
      currentScript: null,
      querySelectorAll: () => [],
      documentElement: { setAttribute: () => {}, getAttribute: () => null }
    };
    const sandbox = runScriptlet('abortCurrentScript', ['document.write', 'adblock'], { document: doc });
    vm.runInContext(`abortCurrentScript(['document.write', 'consentWall'])`, sandbox);

    doc.currentScript = { textContent: 'window.adblock = true;' };
    assert.throws(() => vm.runInContext('document.write', sandbox), /ReferenceError/);

    doc.currentScript = { textContent: 'consentWall();' };
    assert.throws(() => vm.runInContext('document.write', sandbox), /ReferenceError/);

    doc.currentScript = { textContent: 'renderArticle();' };
    assert.strictEqual(vm.runInContext('document.write', sandbox), originalWrite);
  });

  await t.test('preserves prototype accessors like document.cookie across writes and stacked rules', () => {
    const jar = ['seed=1'];
    const DocumentProto = {};
    Object.defineProperty(DocumentProto, 'cookie', {
      configurable: true,
      enumerable: true,
      get() {
        return jar.join('; ');
      },
      set(value) {
        jar.push(String(value));
      }
    });
    const doc = Object.create(DocumentProto);
    doc.currentScript = null;
    doc.querySelectorAll = () => [];
    doc.documentElement = { setAttribute: () => {}, getAttribute: () => null };

    const sandbox = runScriptlet('abortCurrentScript', ['document.cookie', 'trackerA'], { document: doc });
    vm.runInContext(`abortCurrentScript(['document.cookie', 'trackerB'])`, sandbox);

    assert.strictEqual(Object.prototype.propertyIsEnumerable.call(doc, 'cookie'), false);

    doc.currentScript = { src: 'https://cdn.example.com/app.js' };
    assert.strictEqual(vm.runInContext('document.cookie', sandbox), 'seed=1');
    vm.runInContext("document.cookie = 'session=ok'", sandbox);
    assert.deepStrictEqual(jar, ['seed=1', 'session=ok']);
    jar.push('server=2');
    assert.strictEqual(vm.runInContext('document.cookie', sandbox), 'seed=1; session=ok; server=2');

    doc.currentScript = { src: 'https://trackerA.example.com/detect.js' };
    assert.throws(() => vm.runInContext('document.cookie', sandbox), /ReferenceError/);

    doc.currentScript = { textContent: 'if (trackerB) check();' };
    assert.throws(() => vm.runInContext('document.cookie', sandbox), /ReferenceError/);
  });

  await t.test('handles wrapping document.currentScript without infinite recursion', () => {
    let activeScript = { textContent: 'normalInit();' };
    const DocumentProto = {};
    Object.defineProperty(DocumentProto, 'currentScript', {
      configurable: true,
      get() {
        return activeScript;
      }
    });
    const doc = Object.create(DocumentProto);
    doc.querySelectorAll = () => [];
    doc.documentElement = { setAttribute: () => {}, getAttribute: () => null };

    const sandbox = runScriptlet('abortCurrentScript', ['document.currentScript', 'selfTrap'], { document: doc });
    assert.strictEqual(vm.runInContext('document.currentScript', sandbox), activeScript);

    activeScript = { textContent: 'selfTrap();' };
    assert.throws(() => vm.runInContext('document.currentScript', sandbox), /ReferenceError/);
  });
});

// ─── REGEX FLAG SUPPORT ACROSS SCRIPTLETS ─────
test('regex-accepting scriptlets honor regex flags cleanly', async (t) => {
  await t.test('all 10 scriptlets preserve case-insensitive and repeated-call matching under /pattern/flags', async () => {
    // 1. noSetTimeoutIf (/gi should match case-insensitively and repeatedly)
    const timerCalls = [];
    const stSandbox = runScriptlet('noSetTimeoutIf', ['/adTimer/gi'], {
      setTimeout: fn => { timerCalls.push(fn.name); return 42; }
    });
    assert.strictEqual(vm.runInContext('setTimeout(function ADTIMER() {}, 10)', stSandbox), -1);
    assert.strictEqual(vm.runInContext('setTimeout(function ADTIMER() {}, 10)', stSandbox), -1);
    assert.strictEqual(vm.runInContext('setTimeout(function normalTimer() {}, 10)', stSandbox), 42);
    assert.deepStrictEqual(timerCalls, ['normalTimer']);

    // 2. noSetIntervalIf
    const intervalCalls = [];
    const siSandbox = runScriptlet('noSetIntervalIf', ['/adTick/gi'], {
      setInterval: fn => { intervalCalls.push(fn.name); return 7; }
    });
    assert.strictEqual(vm.runInContext('setInterval(function ADTICK() {}, 10)', siSandbox), -1);
    assert.strictEqual(vm.runInContext('setInterval(function ADTICK() {}, 10)', siSandbox), -1);
    assert.strictEqual(vm.runInContext('setInterval(function okTick() {}, 10)', siSandbox), 7);
    assert.deepStrictEqual(intervalCalls, ['okTick']);

    // 3. preventFetch
    const fetchUrls = [];
    const fetchSandbox = runScriptlet('preventFetch', ['/ads\\.example/i'], {
      fetch: url => { fetchUrls.push(url); return Promise.resolve({ ok: true, allowed: true }); }
    });
    const blockedFetch = await vm.runInContext("fetch('https://ADS.EXAMPLE/pixel.js')", fetchSandbox);
    assert.strictEqual(blockedFetch.status, 200);
    await vm.runInContext("fetch('https://cdn.example/app.js')", fetchSandbox);
    assert.deepStrictEqual(fetchUrls, ['https://cdn.example/app.js']);

    // 4. preventXhr
    const openedUrls = [];
    class MockXHR {
      open(_m, u) { openedUrls.push(u); }
      send() {}
    }
    const xhrSandbox = runScriptlet('preventXhr', ['/beacon\\.example/i'], { XMLHttpRequest: MockXHR });
    vm.runInContext("var x1 = new XMLHttpRequest(); x1.open('GET', 'https://BEACON.EXAMPLE/ping'); x1.send();", xhrSandbox);
    vm.runInContext("var x2 = new XMLHttpRequest(); x2.open('GET', 'https://api.example/data'); x2.send();", xhrSandbox);
    assert.deepStrictEqual(openedUrls, ['https://api.example/data']);

    // 5. preventAddEventListener
    const addedListeners = [];
    class MockEventTarget {
      addEventListener(type, fn) { addedListeners.push([type, fn]); }
    }
    const aelSandbox = runScriptlet(
      'preventAddEventListener',
      ['/CLICK/i', '/trackAd/i'],
      { EventTarget: MockEventTarget }
    );
    vm.runInContext(
      "new EventTarget().addEventListener('click', function TrackAd() {}); new EventTarget().addEventListener('click', function allowClick() {});",
      aelSandbox
    );
    assert.strictEqual(addedListeners.length, 1);
    assert.strictEqual(addedListeners[0][1].name, 'allowClick');

    // 6. preventWindowOpen
    const openedWindows = [];
    const woSandbox = runScriptlet('preventWindowOpen', ['/popup\\.bad/i'], {
      open: url => { openedWindows.push(url); return { closed: false }; }
    });
    assert.strictEqual(vm.runInContext("open('https://POPUP.BAD/offer').closed", woSandbox), true);
    assert.strictEqual(vm.runInContext("open('https://app.example/help').closed", woSandbox), false);
    assert.deepStrictEqual(openedWindows, ['https://app.example/help']);

    // 7. preventRequestAnimationFrame
    const rafCalls = [];
    const rafSandbox = runScriptlet('preventRequestAnimationFrame', ['/loopAd/i'], {
      requestAnimationFrame: fn => { rafCalls.push(fn.name); return 9; }
    });
    assert.strictEqual(vm.runInContext('requestAnimationFrame(function LOOPAD() {})', rafSandbox), 0);
    assert.strictEqual(vm.runInContext('requestAnimationFrame(function renderUi() {})', rafSandbox), 9);
    assert.deepStrictEqual(rafCalls, ['renderUi']);

    // 8. abortCurrentScript
    const acsDoc = { probe: 'ok', currentScript: { textContent: 'DETECTAD()' } };
    const acsSandbox = runScriptlet('abortCurrentScript', ['document.probe', '/detectAd/gi'], { document: acsDoc });
    assert.throws(() => vm.runInContext('document.probe', acsSandbox), /ReferenceError/);
    assert.throws(() => vm.runInContext('document.probe', acsSandbox), /ReferenceError/);

    // 9. preventElementSrcLoading
    const mediaSets = [];
    class MockHTMLVideoElement {
      set src(v) { mediaSets.push(v); }
      get src() { return mediaSets[mediaSets.length - 1] || ''; }
    }
    class MockElement {
      setAttribute(name, v) { mediaSets.push(name + ":" + v); }
    }
    const bmSandbox = runScriptlet('preventElementSrcLoading', ['video', '/adVideo\\.mp4/i'], {
      HTMLVideoElement: MockHTMLVideoElement,
      Element: MockElement
    });
    vm.runInContext("var v = new HTMLVideoElement(); v.src = 'https://cdn.test/ADVIDEO.MP4'; v.src = 'https://cdn.test/movie.mp4';", bmSandbox);
    assert.deepStrictEqual(mediaSets, ['https://cdn.test/movie.mp4']);

    // 10. noEvalIf
    const evalCalls = [];
    const evalSandbox = runScriptlet('noEvalIf', ['/adEval/i'], {
      eval: code => { evalCalls.push(code); return 'ran'; }
    });
    assert.strictEqual(vm.runInContext("eval('ADEVAL()')", evalSandbox), undefined);
    assert.strictEqual(vm.runInContext("eval('safeCall()')", evalSandbox), 'ran');
    assert.deepStrictEqual(evalCalls, ['safeCall()']);

    // 11. cookieRemover (/gi and /y must not skip alternating matching cookies)
    for (const pattern of ['/^_ga/gi', '/^_ga/y']) {
      const expired = new Set();
      const doc = {
        get cookie() {
          return pattern === '/^_ga/y'
            ? '_ga=1; _ga_123=2; _ga_456=3; _ga_789=4; session=keep'
            : '_ga=1; _GA_123=2; _ga_456=3; _ga_789=4; session=keep';
        },
        set cookie(v) {
          expired.add(decodeURIComponent(v.split('=')[0]));
        }
      };
      runScriptlet('cookieRemover', [pattern], {
        document: doc,
        location: { hostname: 'example.com', pathname: '/' }
      });
      const expected = pattern === '/^_ga/y'
        ? ['_ga', '_ga_123', '_ga_456', '_ga_789']
        : ['_ga', '_GA_123', '_ga_456', '_ga_789'];
      assert.deepStrictEqual([...expired].sort(), expected.sort());
      assert.strictEqual(expired.has('session'), false);
    }
  });
});

// ─── SET-CONSTANT ─────
test('set-constant', async (t) => {
  await t.test('sets boolean true', () => {
    const sandbox = runScriptlet('setConstant', ['myFlag', 'true']);
    const val = vm.runInContext('window.myFlag', sandbox);
    assert.strictEqual(val, true);
  });

  await t.test('sets boolean false', () => {
    const sandbox = runScriptlet('setConstant', ['myFlag', 'false']);
    const val = vm.runInContext('window.myFlag', sandbox);
    assert.strictEqual(val, false);
  });

  await t.test('sets numeric value', () => {
    const sandbox = runScriptlet('setConstant', ['myCount', '42']);
    const val = vm.runInContext('window.myCount', sandbox);
    assert.strictEqual(val, 42);
  });

  await t.test('value cannot be overwritten after set', () => {
    const sandbox = runScriptlet('setConstant', ['myFlag', 'false']);
    vm.runInContext('window.myFlag = true', sandbox); // Should be silently ignored
    const val = vm.runInContext('window.myFlag', sandbox);
    assert.strictEqual(val, false);
  });

  await t.test('sets noopFunc as a function', () => {
    const sandbox = runScriptlet('setConstant', ['myFunc', 'noopFunc']);
    const type = vm.runInContext('typeof window.myFunc', sandbox);
    assert.strictEqual(type, 'function');
  });

  await t.test('traverses function constructors and prototypes', () => {
    function Notification() {}
    Notification.permission = 'default';
    function Element() {}
    Element.prototype.scrollIntoView = function orig() { return 'ran'; };
    const sandbox = runScriptlet('setConstant', ['Notification.permission', 'denied'], { Notification, Element });
    vm.runInContext("setConstant(['Element.prototype.scrollIntoView', 'noopFunc'])", sandbox);
    assert.strictEqual(vm.runInContext('Notification.permission', sandbox), 'denied');
    assert.strictEqual(vm.runInContext('Element.prototype.scrollIntoView()', sandbox), undefined);
  });
});

// ─── NO-SETTIMEOUT-IF ─────
test('no-setTimeout-if', async (t) => {
  await t.test('blocks matching setTimeout handler', () => {
    let callCount = 0;
    const win = makeWindow();
    win.setTimeout = (fn, d) => {
      callCount++;
      try { fn(); } catch(e) {}
      return 1;
    };
    const sandbox = runScriptlet('noSetTimeoutIf', ['adblockCheck'], win);
    vm.runInContext('window.setTimeout(function adblockCheck() {}, 1000)', sandbox);
    assert.strictEqual(callCount, 0, 'Matching setTimeout should be blocked');
  });

  await t.test('allows non-matching setTimeout handler', () => {
    let callCount = 0;
    const win = makeWindow();
    win.setTimeout = (fn, d) => { callCount++; return 1; };
    const sandbox = runScriptlet('noSetTimeoutIf', ['adblockCheck'], win);
    vm.runInContext('window.setTimeout(function unrelated() {}, 1000)', sandbox);
    assert.strictEqual(callCount, 1, 'Non-matching setTimeout should pass through');
  });
});

// ─── PREVENT-FETCH ─────
test('prevent-fetch', async (t) => {
  await t.test('blocks fetch to matching URL', async () => {
    let fetchCalled = false;
    const win = makeWindow();
    win.fetch = (url) => { fetchCalled = true; return Promise.resolve({}); };
    const sandbox = runScriptlet('preventFetch', ['analytics.example.com'], win);
    await vm.runInContext('window.fetch("https://analytics.example.com/track")', sandbox);
    assert.strictEqual(fetchCalled, false, 'Original fetch should not be called');
  });

  await t.test('allows fetch to non-matching URL', async () => {
    let fetchCalled = false;
    const win = makeWindow();
    win.fetch = (url) => { fetchCalled = true; return Promise.resolve({}); };
    const sandbox = runScriptlet('preventFetch', ['analytics.example.com'], win);
    await vm.runInContext('window.fetch("https://cdn.other.com/asset.js")', sandbox);
    assert.strictEqual(fetchCalled, true, 'Non-matching fetch should pass through');
  });

  await t.test('treats multi-slash paths like /ads/img as literal substrings instead of RegExp("ads", "img")', async () => {
    const fetchUrls = [];
    const win = makeWindow();
    win.fetch = (url) => { fetchUrls.push(url); return Promise.resolve({}); };
    const sandbox = runScriptlet('preventFetch', ['/ads/img'], win);
    await vm.runInContext('window.fetch("https://example.com/ads/img/logo.png")', sandbox);
    await vm.runInContext('window.fetch("https://example.com/uploads/photo.png")', sandbox);
    assert.deepStrictEqual(fetchUrls, ['https://example.com/uploads/photo.png']);
  });
});

test('replace-node-text handles slash paths and malformed regex literals safely', () => {
  const scriptNode = { textContent: 'load("/ads/sdk.js"); keep();' };
  const win = makeWindow();
  win.document = {
    documentElement: null,
    querySelectorAll: () => [],
    getElementsByTagName: (tag) => (tag === 'script' ? [scriptNode] : [])
  };
  runScriptlet('replaceNodeText', ['script', '/ads/sdk.js', '"/safe.js"'], win);
  assert.strictEqual(scriptNode.textContent, 'load(""/safe.js""); keep();');

  assert.doesNotThrow(() => runScriptlet('replaceNodeText', ['script', '/invalid[/', ''], win));
});

// ─── NO-EVAL-IF ─────
test('no-eval-if', async (t) => {
  await t.test('blocks eval containing pattern', () => {
    let evalCalled = false;
    const win = makeWindow();
    win.eval = (code) => { evalCalled = true; return code; };
    const sandbox = runScriptlet('noEvalIf', ['adblock'], win);
    const result = vm.runInContext('window.eval("checkadblock()")', sandbox);
    assert.strictEqual(evalCalled, false);
    assert.strictEqual(result, undefined);
  });

  await t.test('allows eval not containing pattern', () => {
    let evalCalled = false;
    const win = makeWindow();
    win.eval = (code) => { evalCalled = true; return code; };
    const sandbox = runScriptlet('noEvalIf', ['adblock'], win);
    vm.runInContext('window.eval("doSomethingElse()")', sandbox);
    assert.strictEqual(evalCalled, true);
  });
});

test('scriptlet native wrapper camouflage', async (t) => {
  await t.test('preserves function names for patched globals', () => {
    const cases = [
      {
        scriptlet: 'noSetTimeoutIf',
        args: ['adblockCheck'],
        win: {
          setTimeout: function setTimeout(fn) { try { fn(); } catch (e) {} return 1; }
        },
        expr: 'window.setTimeout.name',
        expected: 'setTimeout'
      },
      {
        scriptlet: 'noSetIntervalIf',
        args: ['adblockCheck'],
        win: {
          setInterval: function setInterval() { return 1; }
        },
        expr: 'window.setInterval.name',
        expected: 'setInterval'
      },
      {
        scriptlet: 'preventFetch',
        args: ['analytics.example.com'],
        win: {
          fetch: function fetch() { return Promise.resolve({}); }
        },
        expr: 'window.fetch.name',
        expected: 'fetch'
      },
      {
        scriptlet: 'preventWindowOpen',
        args: ['ads.example.com'],
        win: {
          open: function open() { return { focus() {} }; }
        },
        expr: 'window.open.name',
        expected: 'open'
      },
      {
        scriptlet: 'preventRequestAnimationFrame',
        args: ['adblockCheck'],
        win: {
          requestAnimationFrame: function requestAnimationFrame() { return 1; }
        },
        expr: 'window.requestAnimationFrame.name',
        expected: 'requestAnimationFrame'
      },
      {
        scriptlet: 'noEvalIf',
        args: ['adblock'],
        win: {
          eval: function evalNative(code) { return code; }
        },
        expr: 'window.eval.name',
        expected: 'evalNative'
      }
    ];

    for (const c of cases) {
      const sandbox = runScriptlet(c.scriptlet, c.args, c.win);
      assert.strictEqual(vm.runInContext(c.expr, sandbox), c.expected, c.scriptlet);
    }
  });

  await t.test('preserves XMLHttpRequest constructor name, source, and static constants', () => {
    const win = makeWindow();
    win.XMLHttpRequest = class XMLHttpRequest { open() {} send() {} };
    win.XMLHttpRequest.UNSENT = 0;
    win.XMLHttpRequest.OPENED = 1;
    win.XMLHttpRequest.HEADERS_RECEIVED = 2;
    win.XMLHttpRequest.LOADING = 3;
    win.XMLHttpRequest.DONE = 4;
    const origSource = win.XMLHttpRequest.toString();

    const sandbox = runScriptlet('preventXhr', ['analytics.example.com'], win);

    assert.strictEqual(vm.runInContext('window.XMLHttpRequest.name', sandbox), 'XMLHttpRequest');
    assert.strictEqual(vm.runInContext('window.XMLHttpRequest.toString()', sandbox), origSource);
    assert.strictEqual(vm.runInContext('window.XMLHttpRequest.UNSENT', sandbox), 0);
    assert.strictEqual(vm.runInContext('window.XMLHttpRequest.OPENED', sandbox), 1);
    assert.strictEqual(vm.runInContext('window.XMLHttpRequest.HEADERS_RECEIVED', sandbox), 2);
    assert.strictEqual(vm.runInContext('window.XMLHttpRequest.LOADING', sandbox), 3);
    assert.strictEqual(vm.runInContext('window.XMLHttpRequest.DONE', sandbox), 4);
    assert.strictEqual(vm.runInContext('new window.XMLHttpRequest().open.name', sandbox), 'open');
    assert.strictEqual(vm.runInContext('new window.XMLHttpRequest().send.name', sandbox), 'send');
  });

  await t.test('preserves m3u-prune patched fetch and XHR names and static constants', () => {
    const win = makeWindow();
    win.fetch = function fetch() {
      return Promise.resolve({ clone() {}, text() {} });
    };
    win.XMLHttpRequest = class XMLHttpRequest {
      open() {}
      send() {}
      addEventListener() {}
    };
    win.XMLHttpRequest.UNSENT = 0;
    win.XMLHttpRequest.OPENED = 1;
    win.XMLHttpRequest.HEADERS_RECEIVED = 2;
    win.XMLHttpRequest.LOADING = 3;
    win.XMLHttpRequest.DONE = 4;

    const sandbox = runScriptlet('m3uPrune', ['ad-segment'], win);

    assert.strictEqual(vm.runInContext('window.fetch.name', sandbox), 'fetch');
    assert.strictEqual(vm.runInContext('window.XMLHttpRequest.name', sandbox), 'XMLHttpRequest');
    assert.strictEqual(vm.runInContext('window.XMLHttpRequest.UNSENT', sandbox), 0);
    assert.strictEqual(vm.runInContext('window.XMLHttpRequest.DONE', sandbox), 4);
    assert.strictEqual(vm.runInContext('new window.XMLHttpRequest().open.name', sandbox), 'open');
  });

  await t.test('m3u-prune rejects invalid URL regex without broadening playlist matching', () => {
    const win = makeWindow();
    const originalFetch = win.fetch;

    const sandbox = runScriptlet('m3uPrune', ['ad-segment', '/playlist[/'], win);

    assert.strictEqual(sandbox.window.fetch, originalFetch);
  });

  await t.test('m3u-prune strips /g and /y flags so consecutive ad segments and playlists match reliably', async () => {
    const playlistBody = '#EXTM3U\n#EXTINF:5,\nad1.ts\n#EXTINF:5,\nad2.ts\n#EXTINF:5,\nAD3.ts\n#EXTINF:5,\ncontent.ts\n';
    class FakeResponse {
      constructor(body, init = {}) {
        this._body = body;
        this.status = init.status || 200;
        this.statusText = init.statusText || 'OK';
        this.headers = init.headers || {};
      }
      clone() { return new FakeResponse(this._body, this); }
      async text() { return this._body; }
    }

    const win = makeWindow();
    win.Response = FakeResponse;
    win.fetch = async () => new FakeResponse(playlistBody);
    win.XMLHttpRequest = class {
      constructor() { this._listeners = {}; this.readyState = 0; this.responseText = ''; }
      open() {}
      addEventListener(type, fn) { (this._listeners[type] = this._listeners[type] || []).push(fn); }
      send() {
        this.readyState = 4;
        this.responseText = playlistBody;
        for (const fn of this._listeners.readystatechange || []) fn();
      }
    };

    const sandbox = runScriptlet('m3uPrune', ['/ad\\d+\\.ts/gi', '/playlist\\.m3u8/gy'], win);

    const expected = '#EXTM3U\n#EXTINF:5,\ncontent.ts\n';
    const r1 = await vm.runInContext('window.fetch("playlist.m3u8").then(r => r.text())', sandbox);
    const r2 = await vm.runInContext('window.fetch("playlist.m3u8").then(r => r.text())', sandbox);
    assert.strictEqual(r1, expected);
    assert.strictEqual(r2, expected);

    const xhrText = vm.runInContext(`(() => {
      const xhr = new window.XMLHttpRequest();
      xhr.open('GET', 'playlist.m3u8');
      xhr.send();
      return xhr.responseText;
    })()`, sandbox);
    assert.strictEqual(xhrText, expected);
  });

  await t.test('prevent-xhr and m3u-prune reset per-request state when an XHR instance is reused', () => {
    const sentUrls = [];
    class ReusedProtoXHR {
      constructor() {
        this.readyState = 0;
        this._rawText = '';
        this._listeners = {};
      }
      get responseText() { return this._rawText; }
      get response() { return this._rawText; }
      open(method, url) {
        this._url = url;
        this.readyState = 1;
      }
      addEventListener(type, fn) {
        (this._listeners[type] = this._listeners[type] || []).push(fn);
      }
      send() {
        sentUrls.push(this._url);
        this.readyState = 4;
        for (const fn of this._listeners.readystatechange || []) fn.call(this);
      }
    }

    const xhrSandbox = runScriptlet('preventXhr', ['/ads/'], { XMLHttpRequest: ReusedProtoXHR });
    vm.runInContext(`(() => {
      const xhr = new window.XMLHttpRequest();
      xhr.open('GET', 'https://example.com/ads/pixel');
      xhr.send();
      xhr.open('GET', 'https://example.com/api/legit');
      xhr.send();
    })()`, xhrSandbox);
    assert.deepStrictEqual(sentUrls, ['https://example.com/api/legit']);

    const m3uSandbox = runScriptlet('m3uPrune', ['/ad-seg/'], { XMLHttpRequest: ReusedProtoXHR });
    const responses = vm.runInContext(`(() => {
      const xhr = new window.XMLHttpRequest();
      xhr._rawText = '#EXTM3U\\n#EXTINF:5,\\nhttps://cdn.example/ad-seg/1.ts\\n#EXTINF:5,\\nhttps://cdn.example/live/1.ts';
      xhr.open('GET', 'https://example.com/live.m3u8?seq=1');
      xhr.send();
      const first = xhr.responseText;

      xhr._rawText = '#EXTM3U\\n#EXTINF:5,\\nhttps://cdn.example/live/2.ts';
      xhr.open('GET', 'https://example.com/live.m3u8?seq=2');
      xhr.send();
      const second = xhr.responseText;

      xhr._rawText = '{"ok":true}';
      xhr.open('GET', 'https://example.com/api/status');
      xhr.send();
      const third = xhr.responseText;
      return { first, second, third };
    })()`, m3uSandbox);
    assert.deepStrictEqual(plain(responses), {
      first: '#EXTM3U\n#EXTINF:5,\nhttps://cdn.example/live/1.ts',
      second: '#EXTM3U\n#EXTINF:5,\nhttps://cdn.example/live/2.ts',
      third: '{"ok":true}'
    });
  });

  await t.test('preserves patched prototype method names', () => {
    function EventTarget() {}
    EventTarget.prototype.addEventListener = function addEventListener() {};

    function Element() {}
    Element.prototype.setAttribute = function setAttribute() {};
    Element.prototype.getBoundingClientRect = function getBoundingClientRect() {
      return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 };
    };

    function HTMLImageElement() {}
    HTMLImageElement.prototype = Object.create(Element.prototype);
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      get() { return this._src || ''; },
      set(value) { this._src = value; },
      configurable: true
    });

    let sandbox = runScriptlet('preventAddEventListener', ['click'], { EventTarget });
    assert.strictEqual(vm.runInContext('EventTarget.prototype.addEventListener.name', sandbox), 'addEventListener');

    sandbox = runScriptlet('preventElementSrcLoading', ['img', 'ad.png'], { Element, HTMLImageElement });
    assert.strictEqual(vm.runInContext('Element.prototype.setAttribute.name', sandbox), 'setAttribute');

    sandbox = runScriptlet('spoofCss', ['*', 'width', '10'], { Element });
    assert.strictEqual(vm.runInContext('Element.prototype.getBoundingClientRect.name', sandbox), 'getBoundingClientRect');
  });

  await t.test('preserves JSON.parse wrapper name', () => {
    const sandbox = runScriptlet('jsonPrune', ['adSlots']);
    assert.strictEqual(vm.runInContext('JSON.parse.name', sandbox), 'parse');
  });

  await t.test('m3u-prune prunes playlists fetched with URL instances', async () => {
    const playlist = '#EXTM3U\n#EXTINF:5,\nad-seg-1.ts\n#EXTINF:5,\ncontent-1.ts';
    class FakeResponse {
      constructor(body, init = {}) {
        this._body = String(body);
        this.status = init.status || 200;
        this.statusText = init.statusText || 'OK';
        this.headers = init.headers || {};
      }
      clone() { return new FakeResponse(this._body, { status: this.status, statusText: this.statusText, headers: this.headers }); }
      async text() { return this._body; }
    }
    const sandbox = runScriptlet('m3uPrune', ['ad-seg'], {
      URL,
      Response: FakeResponse,
      fetch: async () => new FakeResponse(playlist, { status: 200 })
    });
    const pruned = await vm.runInContext(
      'window.fetch(new URL("https://cdn.example/live/playlist.m3u8")).then(r => r.text())',
      sandbox
    );
    assert.strictEqual(pruned, '#EXTM3U\n#EXTINF:5,\ncontent-1.ts');
  });

  await t.test('mpd-prune handles static multi-period DASH manifests, guards, headers, and metadata', async () => {
    class FakeResponse {
      constructor(body, init = {}) {
        this._body = String(body);
        this.status = init.status || 200;
        this.statusText = init.statusText || 'OK';
        this.ok = this.status >= 200 && this.status < 300;
        this.headers = init.headers;
        this.url = init.url || '';
      }
      clone() {
        return new FakeResponse(this._body, {
          status: this.status, statusText: this.statusText, headers: this.headers, url: this.url
        });
      }
      text() { return Promise.resolve(this._body); }
    }

    const staticMpd = [
      '<MPD type="static" mediaPresentationDuration="PT95.000S">',
      '<Period id="c1" duration="PT50.000S" start="PT0S"><BaseURL>clip/1/</BaseURL></Period>',
      '<Period id="a1" duration="PT15.000S" start="PT50.000S"><BaseURL>id3(p=clik,id=1)</BaseURL></Period>',
      '<Period id="a2" duration="PT10.000S" start="PT65.000S"><BaseURL>ad%2Fcreative%2F2</BaseURL></Period>',
      '<Period id="c2" duration="PT20.000S"><BaseURL>clip/2/</BaseURL></Period>',
      '</MPD>'
    ].join('');
    const dynamicMpd = '<MPD type="dynamic"><Period id="a1" duration="PT15.000S" start="PT0S"><BaseURL>id3(p=clik,id=1)</BaseURL></Period></MPD>';
    const allAdMpd = '<MPD type="static" mediaPresentationDuration="PT15.000S"><Period id="a1" duration="PT15.000S" start="PT0S"><BaseURL>id3(p=clik,id=1)</BaseURL></Period></MPD>';
    const noDurMpd = '<MPD type="static" mediaPresentationDuration="PT45.000S"><Period id="c1" start="PT0S"><BaseURL>clip/1/</BaseURL></Period><Period id="a1" duration="PT15.000S" start="PT30.000S"><BaseURL>id3(p=clik,id=1)</BaseURL></Period></MPD>';

    const map = {
      'https://example.com/vod/main.mpd': { body: staticMpd, status: 200 },
      'https://example.com/live/main.mpd': { body: dynamicMpd, status: 200 },
      'https://example.com/all-ad/main.mpd': { body: allAdMpd, status: 200 },
      'https://example.com/no-dur/main.mpd': { body: noDurMpd, status: 200 },
      'https://example.com/err/main.mpd': { body: staticMpd, status: 500 }
    };

    const origFetch = async function fetch(url) {
      const entry = map[String(url)];
      return new FakeResponse(entry.body, {
        status: entry.status,
        url: String(url),
        headers: { 'content-type': 'application/dash+xml', 'content-length': String(entry.body.length), 'content-encoding': 'gzip' }
      });
    };
    const origFetchToString = origFetch.toString();

    const sandbox = runScriptlet('mpdPrune', ['/id3\\(p=clik\\b|ad%2Fcreative%2F/gi', '/\\.mpd(?:\\?|$)/gy'], {
      Response: FakeResponse,
      Headers,
      fetch: origFetch
    });
    assert.strictEqual(vm.runInContext('window.fetch.name', sandbox), 'fetch');
    assert.strictEqual(vm.runInContext('window.fetch.toString()', sandbox), origFetchToString);

    const vodRes1 = await vm.runInContext('window.fetch("https://example.com/vod/main.mpd").then(async r => ({ text: await r.text(), url: r.url, cl: r.headers.get("content-length"), ce: r.headers.get("content-encoding"), ct: r.headers.get("content-type") }))', sandbox);
    const vodRes2 = await vm.runInContext('window.fetch("https://example.com/vod/main.mpd").then(r => r.text())', sandbox);
    assert.ok(vodRes1.text.includes('mediaPresentationDuration="PT70.000S"'));
    assert.ok(vodRes1.text.includes('<Period id="c1" duration="PT50.000S" start="PT0S">'));
    assert.ok(vodRes1.text.includes('<Period id="c2" duration="PT20.000S" start="PT50.000S">'));
    assert.ok(!vodRes1.text.includes('id="a1"') && !vodRes1.text.includes('id="a2"'));
    assert.strictEqual(vodRes1.url, 'https://example.com/vod/main.mpd');
    assert.strictEqual(vodRes1.cl, null);
    assert.strictEqual(vodRes1.ce, null);
    assert.strictEqual(vodRes1.ct, 'application/dash+xml');
    assert.strictEqual(vodRes2, vodRes1.text);

    assert.strictEqual(await vm.runInContext('window.fetch("https://example.com/vod/main.mpd", { method: "HEAD" }).then(r => r.text())', sandbox), staticMpd);
    assert.strictEqual(await vm.runInContext('window.fetch("https://example.com/live/main.mpd").then(r => r.text())', sandbox), dynamicMpd);
    assert.strictEqual(await vm.runInContext('window.fetch("https://example.com/all-ad/main.mpd").then(r => r.text())', sandbox), allAdMpd);
    assert.strictEqual(await vm.runInContext('window.fetch("https://example.com/no-dur/main.mpd").then(r => r.text())', sandbox), noDurMpd);
    assert.strictEqual(await vm.runInContext('window.fetch("https://example.com/err/main.mpd").then(r => r.text())', sandbox), staticMpd);

    const noopWin = makeWindow();
    const untouchedFetch = noopWin.fetch;
    const badSandbox = runScriptlet('mpdPrune', ['clik', '/bad[/'], noopWin);
    assert.strictEqual(badSandbox.window.fetch, untouchedFetch);

    class MockXHR {
      static UNSENT = 0;
      static OPENED = 1;
      static HEADERS_RECEIVED = 2;
      static LOADING = 3;
      static DONE = 4;
      constructor() { this.readyState = 0; this.status = 200; this.responseType = ''; this._ls = []; }
      open(method, url) { this._method = method; this._url = url; }
      addEventListener(type, fn) { if (type === 'readystatechange') this._ls.push(fn); }
      send() {
        this.readyState = 4;
        const body = map[this._url].body;
        if (this.responseType === 'arraybuffer') {
          this.response = new TextEncoder().encode(body).buffer;
        } else {
          this.responseText = body;
          this.response = body;
        }
        for (const fn of this._ls) fn();
      }
    }
    const xhrSandbox = runScriptlet('mpdPrune', ['/id3\\(p=clik\\b|ad%2Fcreative%2F/gi', '/\\.mpd(?:\\?|$)/gy'], {
      XMLHttpRequest: MockXHR,
      TextDecoder,
      TextEncoder
    });
    assert.strictEqual(vm.runInContext('window.XMLHttpRequest.name', xhrSandbox), 'MockXHR');
    assert.strictEqual(vm.runInContext('window.XMLHttpRequest.DONE', xhrSandbox), 4);

    const xhrText = vm.runInContext(`(() => {
      const x = new window.XMLHttpRequest();
      x.open('GET', 'https://example.com/vod/main.mpd');
      x.responseType = 'text';
      x.send();
      const first = x.responseText;
      x.open('GET', 'https://example.com/live/main.mpd');
      x.send();
      return { first, reused: x.responseText };
    })()`, xhrSandbox);
    assert.ok(xhrText.first.includes('mediaPresentationDuration="PT70.000S"'));
    assert.ok(!xhrText.first.includes('id="a1"'));
    assert.strictEqual(xhrText.reused, dynamicMpd);

    const xhrBypass = vm.runInContext(`(() => {
      const x = new window.XMLHttpRequest();
      x.open('POST', 'https://example.com/vod/main.mpd');
      x.responseType = 'text';
      x.send();
      return x.responseText;
    })()`, xhrSandbox);
    assert.strictEqual(xhrBypass, staticMpd);

    const xhrBuf = vm.runInContext(`(() => {
      const x = new window.XMLHttpRequest();
      x.open('GET', 'https://example.com/vod/main.mpd');
      x.responseType = 'arraybuffer';
      x.send();
      return new TextDecoder('utf-8').decode(x.response);
    })()`, xhrSandbox);
    assert.ok(xhrBuf.includes('mediaPresentationDuration="PT70.000S"'));
    assert.ok(!xhrBuf.includes('id="a1"') && !xhrBuf.includes('id="a2"'));
  });

  await t.test('pluto-vod-session clears episode adBreaks, removes creative/promo clips, and preserves live sessions and errors', async () => {
    class MockResponse {
      constructor(value, err) { this._value = value; this._err = err; }
      json() {
        if (this._err) return Promise.reject(this._err);
        return Promise.resolve(this._value);
      }
    }
    const origToString = MockResponse.prototype.json.toString();
    const sandbox = runScriptlet('plutoVodSession', [], { Response: MockResponse });
    assert.strictEqual(vm.runInContext('Response.prototype.json.name', sandbox), 'json');
    assert.strictEqual(vm.runInContext('Response.prototype.json.toString()', sandbox), origToString);

    sandbox.vod = {
      streamStartTime: '2026-12-20T01:00:00.000Z',
      streamInfo: { streamType: 'episode' },
      adBreaks: [{ adBreakDuration: 30000 }],
      clips: [
        { type: 'clip', clipID: 'main', name: 'Feature', startTime: '2026-12-20T01:00:00.000Z', endTime: '2026-12-20T01:02:00.000Z', thumbnails: [{ width: 240 }] },
        { type: 'creative', clipID: 'ad1', name: 'Feature', startTime: '2026-12-20T01:02:00.000Z', endTime: '2026-12-20T01:02:30.000Z' },
        { type: 'clip', clipID: 'main', name: 'Feature', startTime: '2026-12-20T01:02:30.000Z', endTime: '2026-12-20T01:04:00.000Z' },
        { type: 'clip', clipID: 'bumper', name: 'Show Bumper 15s', startTime: '2026-12-20T01:04:00.000Z', endTime: '2026-12-20T01:04:15.000Z' }
      ]
    };
    const cleanedVod = plain(await vm.runInContext('new Response(vod).json()', sandbox));
    assert.deepStrictEqual(cleanedVod.adBreaks, []);
    assert.strictEqual(cleanedVod.clips.length, 2);
    assert.deepStrictEqual(cleanedVod.clips[0].thumbnails, [{ width: 240 }]);
    assert.strictEqual(cleanedVod.clips[0].startTime, '2026-12-20T01:00:00.000Z');
    assert.strictEqual(cleanedVod.clips[0].endTime, '2026-12-20T01:02:00.000Z');
    assert.strictEqual(cleanedVod.clips[1].startTime, '2026-12-20T01:02:00.000Z');
    assert.strictEqual(cleanedVod.clips[1].endTime, '2026-12-20T01:03:30.000Z');

    const live = {
      streamInfo: { streamType: 'channel' },
      adBreaks: [{ adBreakDuration: 180000 }],
      clips: [{ type: 'clip', clipID: 'live1', name: 'Live Channel' }]
    };
    sandbox.live = plain(live);
    assert.deepStrictEqual(plain(await vm.runInContext('new Response(live).json()', sandbox)), live);

    sandbox.other = { hello: 'world' };
    assert.deepStrictEqual(plain(await vm.runInContext('new Response(other).json()', sandbox)), { hello: 'world' });

    sandbox.badErr = new SyntaxError('Unexpected end of JSON');
    await assert.rejects(
      () => vm.runInContext('new Response(null, badErr).json()', sandbox),
      { name: 'SyntaxError', message: 'Unexpected end of JSON' }
    );
  });

  await t.test('sling-vod-ssai rewrites VOD manifests via JSON.parse and Response.json while preserving live, DVR, malformed, frozen, and error cases', async () => {
    class MockResponse {
      constructor(value, err) { this._value = value; this._err = err; }
      json() {
        if (this._err) return Promise.reject(this._err);
        return Promise.resolve(this._value);
      }
    }
    const origRespToString = MockResponse.prototype.json.toString();
    const origParseToString = JSON.parse.toString();
    const sandbox = runScriptlet('slingVodSsai', [], { Response: MockResponse, URL });
    assert.strictEqual(vm.runInContext('JSON.parse.name', sandbox), 'parse');
    assert.strictEqual(vm.runInContext('JSON.parse.toString()', sandbox), origParseToString);
    assert.strictEqual(vm.runInContext('Response.prototype.json.name', sandbox), 'json');
    assert.strictEqual(vm.runInContext('Response.prototype.json.toString()', sandbox), origRespToString);

    const tvodPayload = {
      ssai_manifest: 'https://dynaman-nv-4.slg.dishtech.org/manifest/vod/abc123/widevine/master.m3u8?supports_slot_template=sltp&brand=sling',
      ad_manifest: 'https://p-dynaman.movetv.com/manifest/ad/master.m3u8',
      qvt: {
        playback_info: {
          content_type: 'tvod',
          dai_vod_enable: true,
          ad_info: { ads_service_url: 'https://p-adapt.movetv.com/fw' }
        }
      }
    };
    sandbox.input = JSON.stringify(tvodPayload);
    const parsedTvod = plain(vm.runInContext('JSON.parse(input)', sandbox));
    const tvodUrl = new URL(parsedTvod.ssai_manifest);
    assert.strictEqual(tvodUrl.searchParams.get('dai_vod_enable'), 'false');
    assert.strictEqual(tvodUrl.searchParams.has('supports_slot_template'), false);
    assert.strictEqual(tvodUrl.searchParams.get('brand'), 'sling');
    assert.strictEqual(parsedTvod.ad_manifest, null);
    assert.strictEqual(parsedTvod.qvt.playback_info.dai_vod_enable, false);
    assert.strictEqual(Object.prototype.hasOwnProperty.call(parsedTvod.qvt.playback_info, 'ad_info'), false);

    sandbox.vodResp = plain(tvodPayload);
    const respTvod = plain(await vm.runInContext('new Response(vodResp).json()', sandbox));
    assert.deepStrictEqual(respTvod, parsedTvod);

    // Recording content_type must stay untouched even if URL path contains /manifest/vod/.
    const recordingWithVodPath = {
      ssai_manifest: 'https://p-dynaman.movetv.com/manifest/vod/rec1/widevine/master.m3u8?supports_slot_template=sltp',
      ad_manifest: 'https://p-dynaman.movetv.com/manifest/ad/master.m3u8',
      qvt: {
        playback_info: {
          content_type: 'recording',
          dai_vod_enable: true,
          ad_info: { channel_name: 'dvr' }
        }
      }
    };
    sandbox.input = JSON.stringify(recordingWithVodPath);
    assert.deepStrictEqual(plain(vm.runInContext('JSON.parse(input)', sandbox)), recordingWithVodPath);

    // Live TV and DVR paths stay untouched.
    const livePayload = {
      ssai_manifest: 'https://p-dynaman.movetv.com/manifest/live/ch1/widevine/master.m3u8?supports_slot_template=sltp',
      ad_manifest: 'https://p-dynaman.movetv.com/manifest/ad/master.m3u8',
      qvt: { playback_info: { content_type: 'linear', ad_info: { channel_name: 'live' } } }
    };
    sandbox.liveResp = plain(livePayload);
    assert.deepStrictEqual(plain(await vm.runInContext('new Response(liveResp).json()', sandbox)), livePayload);

    const dvrPayload = {
      ssai_manifest: 'https://p-dynaman.movetv.com/manifest/dvr/d1/widevine/master.m3u8?supports_slot_template=sltp',
      qvt: { playback_info: { content_type: 'recording', ad_info: { channel_name: 'dvr' } } }
    };
    sandbox.input = JSON.stringify(dvrPayload);
    assert.deepStrictEqual(plain(vm.runInContext('JSON.parse(input)', sandbox)), dvrPayload);

    // Malformed ssai_manifest strings must not throw.
    const malformed = { ssai_manifest: 'not-a-valid-url', ad_manifest: 'keep-me' };
    sandbox.input = JSON.stringify(malformed);
    assert.deepStrictEqual(plain(vm.runInContext('JSON.parse(input)', sandbox)), malformed);

    // Frozen objects returned by a JSON.parse reviver must not throw.
    sandbox.input = JSON.stringify(tvodPayload);
    const frozenOut = plain(vm.runInContext('JSON.parse(input, (k, v) => (v && typeof v === "object" ? Object.freeze(v) : v))', sandbox));
    assert.strictEqual(frozenOut.ssai_manifest, tvodPayload.ssai_manifest);
    assert.strictEqual(frozenOut.ad_manifest, tvodPayload.ad_manifest);

    // Rejected Response.prototype.json() promises must propagate.
    sandbox.badErr = new SyntaxError('Unexpected token');
    await assert.rejects(
      () => vm.runInContext('new Response(null, badErr).json()', sandbox),
      { name: 'SyntaxError', message: 'Unexpected token' }
    );
  });

  await t.test('google-ima preserves existing google namespace, respects existing AdsLoader, and dispatches clean AD_ERROR flows', async () => {
    // Existing google.ima.AdsLoader must not be overwritten.
    const existingLoader = function ExistingLoader() {};
    const existingSandbox = runScriptlet('googleIma', [], {
      google: { cast: { ok: true }, ima: { AdsLoader: existingLoader } }
    });
    assert.strictEqual(existingSandbox.google.ima.AdsLoader, existingLoader);
    assert.strictEqual(existingSandbox.google.cast.ok, true);

    const sandbox = runScriptlet('googleIma', [], { google: { cast: { ok: true } } });
    assert.strictEqual(sandbox.google.cast.ok, true);

    const mgrResult = await vm.runInContext(`new Promise((resolve) => {
      const ima = window.google.ima;
      const loader = new ima.AdsLoader(new ima.AdDisplayContainer({}, {}));
      const events = [];
      const ignored = () => events.push('should-not-fire');
      loader.addEventListener(ima.AdsManagerLoadedEvent.Type.ADS_MANAGER_LOADED, ignored);
      loader.removeEventListener(ima.AdsManagerLoadedEvent.Type.ADS_MANAGER_LOADED, ignored);
      loader.addEventListener(ima.AdsManagerLoadedEvent.Type.ADS_MANAGER_LOADED, (evt) => {
        const mgr = evt.getAdsManager();
        mgr.setVolume(0.25);
        mgr.addEventListener(ima.AdErrorEvent.Type.AD_ERROR, (errEvt) => {
          events.push(errEvt.getError().getErrorCode());
          resolve({
            volume: mgr.getVolume(),
            cuePoints: mgr.getCuePoints(),
            remaining: mgr.getRemainingTime(),
            events
          });
        });
        mgr.init(640, 360);
        mgr.start();
      });
      loader.requestAds(new ima.AdsRequest(), {});
    })`, sandbox);
    assert.deepStrictEqual(plain(mgrResult), {
      volume: 0.25,
      cuePoints: [],
      remaining: 0,
      events: [1009]
    });

    // Fallback AD_ERROR when no ADS_MANAGER_LOADED listener is registered.
    const fallbackCode = await vm.runInContext(`new Promise((resolve) => {
      const ima = window.google.ima;
      const loader = new ima.AdsLoader(new ima.AdDisplayContainer({}, {}));
      loader.addEventListener(ima.AdErrorEvent.Type.AD_ERROR, (errEvt) => {
        resolve(errEvt.getError().getErrorCode());
      });
      loader.requestAds(new ima.AdsRequest(), {});
    })`, sandbox);
    assert.strictEqual(fallbackCode, 1009);
  });

  await t.test('gumgum-hls-unwrap unwraps GumGum fetch/XHR playlists, preserves metadata, real keys, and non-matching URLs', async () => {
    const segUrl = 'https://dove-cineverse.cdn-gc.matchpoint.tv/cinedigm/1000000062932/hls/media/375_000035.ts';
    const wrapped = [
      '#EXTM3U',
      '#EXT-X-DISCONTINUITY',
      '#EXT-X-KEY:METHOD=NONE',
      '#EXTINF:10.01,',
      `https://ssai.gumgum.com/gs/segment/ad3/id/cineverse/1/0/35/0/0/segment/video/1?gg.content=${encodeURIComponent(segUrl)}`,
      '#EXT-X-DISCONTINUITY',
      '#EXTINF:10.01,',
      'https://dove-cineverse.cdn-gc.matchpoint.tv/cinedigm/1000000062932/hls/media/375_000036.ts'
    ].join('\n');
    const expected = [
      '#EXTM3U',
      '#EXTINF:10.01,',
      segUrl,
      '#EXTINF:10.01,',
      'https://dove-cineverse.cdn-gc.matchpoint.tv/cinedigm/1000000062932/hls/media/375_000036.ts'
    ].join('\n');
    const encryptedWrapped = [
      '#EXTM3U',
      '#EXT-X-KEY:METHOD=AES-128,URI="https://example.com/key"',
      '#EXT-X-DISCONTINUITY',
      '#EXT-X-KEY:METHOD=NONE',
      '#EXTINF:10.01,',
      `https://ssai.gumgum.com/gs/segment/ad3/id/cineverse/1/0/35/0/0/segment/video/1?gg.content=${encodeURIComponent(segUrl)}`,
      '#EXT-X-DISCONTINUITY'
    ].join('\n');
    const unsafeWrapped = [
      '#EXTM3U',
      '#EXTINF:10.01,',
      'https://ssai.gumgum.com/gs/segment/ad3/id/1?gg.content=javascript%3Aalert(1)',
      '#EXTINF:10.01,',
      'https://ssai.gumgum.com/gs/segment/ad3/id/2?gg.content=https%3A%2F%2Fssai.gumgum.com%2Floop'
    ].join('\n');

    class MockResponse {
      constructor(body, init = {}) {
        this._body = body;
        this.status = init.status || 200;
        this.statusText = init.statusText || 'OK';
        this.headers = init.headers || {};
        this.url = init.url || '';
      }
      clone() { return new MockResponse(this._body, { status: this.status, statusText: this.statusText, headers: this.headers, url: this.url }); }
      text() { return Promise.resolve(this._body); }
    }
    class MockXHR {
      constructor() { this.readyState = 0; this.responseType = ''; this._ls = []; }
      open(method, url) { this._url = url; }
      addEventListener(type, fn) { if (type === 'readystatechange') this._ls.push(fn); }
      send(body) {
        this.readyState = 4;
        this.responseText = body;
        this.response = body;
        for (const fn of this._ls) fn();
      }
    }
    MockXHR.DONE = 4;
    const origFetch = function fetch(url) {
      if (url.includes('encrypted')) return Promise.resolve(new MockResponse(encryptedWrapped, { url }));
      if (url.includes('unsafe')) return Promise.resolve(new MockResponse(unsafeWrapped, { url }));
      return Promise.resolve(new MockResponse(wrapped, { url }));
    };
    const origFetchToString = origFetch.toString();
    const origXhrToString = MockXHR.toString();

    const sandbox = runScriptlet('gumgumHlsUnwrap', [], {
      URL,
      Response: MockResponse,
      fetch: origFetch,
      XMLHttpRequest: MockXHR
    });
    assert.strictEqual(vm.runInContext('window.fetch.name', sandbox), 'fetch');
    assert.strictEqual(vm.runInContext('window.fetch.toString()', sandbox), origFetchToString);
    assert.strictEqual(vm.runInContext('window.XMLHttpRequest.name', sandbox), 'MockXHR');
    assert.strictEqual(vm.runInContext('window.XMLHttpRequest.toString()', sandbox), origXhrToString);
    assert.strictEqual(vm.runInContext('window.XMLHttpRequest.DONE', sandbox), 4);

    // fetch unwraps matching playlist and preserves resp.url
    const fetchOut = await vm.runInContext(
      'window.fetch("https://streaming.cineverse.com/api/cine-media/playlist?f=1").then(async r => ({ text: await r.text(), url: r.url }))',
      sandbox
    );
    assert.strictEqual(fetchOut.text, expected);
    assert.strictEqual(fetchOut.url, 'https://streaming.cineverse.com/api/cine-media/playlist?f=1');

    // non-playlist fetch stays untouched
    const nonPlaylist = await vm.runInContext(
      'window.fetch("https://streaming.cineverse.com/api/other").then(r => r.text())',
      sandbox
    );
    assert.strictEqual(nonPlaylist, wrapped);

    // real AES-128 key keeps #EXT-X-KEY:METHOD=NONE intact while still unwrapping URI
    const encOut = await vm.runInContext(
      'window.fetch("https://streaming.cineverse.com/encrypted.m3u8").then(r => r.text())',
      sandbox
    );
    assert.ok(encOut.includes('#EXT-X-KEY:METHOD=NONE'));
    assert.ok(encOut.includes(segUrl));
    assert.ok(!encOut.includes('ssai.gumgum.com'));

    // unsafe/looping gg.content targets are ignored cleanly
    const unsafeOut = await vm.runInContext(
      'window.fetch("https://streaming.cineverse.com/unsafe.m3u8").then(r => r.text())',
      sandbox
    );
    assert.strictEqual(unsafeOut, unsafeWrapped);

    // XHR reuse across open() clears prior response overrides
    sandbox.wrappedBody = wrapped;
    sandbox.plainBody = '#EXTM3U\n#EXTINF:10,\nhttps://cdn.example/a.ts';
    const reused = plain(vm.runInContext(`(() => {
      const x = new XMLHttpRequest();
      x.open('GET', '/api/cine-media/playlist?f=gumgum');
      x.send(wrappedBody);
      const first = x.responseText;
      x.open('GET', '/api/other');
      x.send(plainBody);
      return { first, second: x.responseText };
    })()`, sandbox));
    assert.strictEqual(reused.first, expected);
    assert.strictEqual(reused.second, '#EXTM3U\n#EXTINF:10,\nhttps://cdn.example/a.ts');
  });

  await t.test('videojs-no-ads skips contrib-ads waits via direct or ancestor player and re-applies on contentchanged', async () => {
    const listeners = new Map();
    const doc = {
      addEventListener(type, fn, capture) {
        assert.strictEqual(capture, true, `listener for ${type} should be capture-phase`);
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, target) {
        for (const fn of listeners.get(type) || []) fn({ target });
      }
    };
    runScriptlet('videojsNoAds', [], { document: doc });

    assert.deepStrictEqual([...listeners.keys()].sort(), ['ended', 'loadstart', 'play']);

    const makeMockPlayer = (adsOverrides = {}) => {
      const triggers = [];
      const handlers = new Map();
      const player = {
        ads: {
          settings: { timeout: 5000 },
          nopreroll_: false,
          nopostroll_: false,
          inAdBreak: () => false,
          isContentResuming: () => false,
          ...adsOverrides
        },
        on(type, fn) {
          if (!handlers.has(type)) handlers.set(type, []);
          handlers.get(type).push(fn);
        },
        trigger(type) {
          triggers.push(type);
          if (type === 'nopreroll') this.ads.nopreroll_ = true;
          if (type === 'nopostroll') this.ads.nopostroll_ = true;
          if (type === 'contentchanged') {
            this.ads.nopreroll_ = false;
            this.ads.nopostroll_ = false;
          }
          for (const fn of handlers.get(type) || []) fn();
        },
        get triggers() { return triggers; },
        get contentChangedListenerCount() { return (handlers.get('contentchanged') || []).length; }
      };
      return player;
    };

    // Direct target.player on loadstart, no duplicate triggers on play/ended when flags remain set
    const directPlayer = makeMockPlayer();
    const directVideo = { player: directPlayer };
    doc.dispatch('loadstart', directVideo);
    doc.dispatch('play', directVideo);
    doc.dispatch('ended', directVideo);
    assert.strictEqual(directPlayer.ads.settings.prerollTimeout, 0);
    assert.strictEqual(directPlayer.ads.settings.postrollTimeout, 0);
    assert.strictEqual(directPlayer.ads.nopreroll_, true);
    assert.strictEqual(directPlayer.ads.nopostroll_, true);
    assert.deepStrictEqual(directPlayer.triggers, ['nopreroll', 'nopostroll']);
    assert.strictEqual(directPlayer.contentChangedListenerCount, 1);

    // contentchanged resets flags and re-applies cleanly without double-hooking
    directPlayer.trigger('contentchanged');
    await Promise.resolve();
    assert.strictEqual(directPlayer.ads.nopreroll_, true);
    assert.strictEqual(directPlayer.ads.nopostroll_, true);
    assert.deepStrictEqual(directPlayer.triggers, [
      'nopreroll', 'nopostroll', 'contentchanged', 'nopreroll', 'nopostroll'
    ]);
    assert.strictEqual(directPlayer.contentChangedListenerCount, 1);

    // Ancestor <video-js> resolution via closest('video-js, .video-js')
    const ancestorPlayer = makeMockPlayer();
    const nestedVideo = { closest: (sel) => (sel === 'video-js, .video-js' ? { player: ancestorPlayer } : null) };
    doc.dispatch('play', nestedVideo);
    assert.strictEqual(ancestorPlayer.ads.settings.prerollTimeout, 0);
    assert.strictEqual(ancestorPlayer.ads.settings.postrollTimeout, 0);
    assert.deepStrictEqual(ancestorPlayer.triggers, ['nopreroll', 'nopostroll']);

    // Uninitialized contrib-ads plugin function and players without ads are untouched
    const uninitPlayer = { ads() {}, trigger() { throw new Error('must not trigger'); }, on() { throw new Error('must not hook'); } };
    const noAdsPlayer = { trigger() { throw new Error('must not trigger'); }, on() { throw new Error('must not hook'); } };
    doc.dispatch('loadstart', { player: uninitPlayer });
    doc.dispatch('loadstart', { player: noAdsPlayer });

    // Does not trigger nopreroll/nopostroll while inAdBreak() or isContentResuming() is true
    const inBreakPlayer = makeMockPlayer({ inAdBreak: () => true });
    doc.dispatch('loadstart', { player: inBreakPlayer });
    assert.deepStrictEqual(inBreakPlayer.triggers, []);
    assert.strictEqual(inBreakPlayer.ads.settings.prerollTimeout, 0);
    assert.strictEqual(inBreakPlayer.ads.settings.postrollTimeout, 0);

    const resumingPlayer = makeMockPlayer({ isContentResuming: () => true });
    doc.dispatch('ended', { player: resumingPlayer });
    assert.deepStrictEqual(resumingPlayer.triggers, []);
    assert.strictEqual(resumingPlayer.ads.settings.prerollTimeout, 0);
    assert.strictEqual(resumingPlayer.ads.settings.postrollTimeout, 0);
  });

  await t.test('spoof-css spoofs camelCase and kebab-case computed style reads for hyphenated properties', () => {
    const baseStyle = {
      pointerEvents: 'none',
      'pointer-events': 'none',
      zIndex: '1',
      'z-index': '1',
      clipPath: 'inset(10px)',
      'clip-path': 'inset(10px)',
      getPropertyValue(name) {
        return this[String(name || '').toLowerCase()] || '';
      }
    };
    const sandbox = runScriptlet('spoofCss', ['.ad', 'pointer-events', 'auto'], {
      getComputedStyle: () => baseStyle
    });
    vm.runInContext("spoofCss(['.ad', 'z-index', '999'])", sandbox);
    vm.runInContext("spoofCss(['.ad', 'clip-path', 'none'])", sandbox);

    const adEl = { nodeType: 1, matches: (sel) => sel === '.ad' };
    const cs = sandbox.getComputedStyle(adEl);
    assert.strictEqual(cs.pointerEvents, 'auto');
    assert.strictEqual(cs['pointer-events'], 'auto');
    assert.strictEqual(cs.getPropertyValue('pointer-events'), 'auto');
    assert.strictEqual(cs.zIndex, '999');
    assert.strictEqual(cs['z-index'], '999');
    assert.strictEqual(cs.getPropertyValue('z-index'), '999');
    assert.strictEqual(cs.clipPath, 'none');
    assert.strictEqual(cs['clip-path'], 'none');
    assert.strictEqual(cs.getPropertyValue('clip-path'), 'none');
  });
});

test('prevent-window-open blocks window.open and iframe contentWindow.open', async (t) => {
  function setupOpenEnv(patternArgs) {
    const calls = [];
    const childWin = {
      open: function open(url, target, features) {
        calls.push(['child', url, target, features]);
        return { closed: false };
      }
    };
    const frameWin = {
      open: function open(url, target, features) {
        calls.push(['frame', url, target, features]);
        return { closed: false };
      }
    };
    function HTMLIFrameElement() {}
    function contentWindowGetter() { return childWin; }
    Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
      get: contentWindowGetter,
      configurable: true,
      enumerable: true
    });
    function HTMLFrameElement() {}
    Object.defineProperty(HTMLFrameElement.prototype, 'contentWindow', {
      get() { return frameWin; },
      configurable: true,
      enumerable: true
    });
    const iframe = new HTMLIFrameElement();
    const frame = new HTMLFrameElement();
    const sandbox = runScriptlet('preventWindowOpen', patternArgs, {
      HTMLIFrameElement,
      HTMLFrameElement,
      iframe,
      frame,
      open: function open(url, target, features) {
        calls.push(['top', url, target, features]);
        return { closed: false };
      }
    });
    return { sandbox, calls, origGetterStr: contentWindowGetter.toString() };
  }

  await t.test('blocks top and iframe contentWindow.open including dimension popups', () => {
    const { sandbox, calls, origGetterStr } = setupOpenEnv([]);
    const result = vm.runInContext(`
      const topWin = window.open('https://ads.example/pop', '_blank', 'width=800,height=600,toolbar=1');
      const childWin = iframe.contentWindow.open('about:blank', 'pop', 'top=0,left=0,width=800,height=600');
      const frameWin = frame.contentWindow.open('https://ads.example/popunder', '_blank', 'width=800,height=600');
      childWin.focus();
      childWin.document.open();
      childWin.document.write('hi');
      childWin.location.replace('https://ads.example/');
      const desc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
      ({
        topClosed: topWin.closed,
        childClosed: childWin.closed,
        frameClosed: frameWin.closed,
        childOpenName: iframe.contentWindow.open.name,
        getterName: desc.get.name,
        getterStr: desc.get.toString()
      });
    `, sandbox);
    assert.strictEqual(result.topClosed, true);
    assert.strictEqual(result.childClosed, true);
    assert.strictEqual(result.frameClosed, true);
    assert.strictEqual(result.childOpenName, 'open');
    assert.strictEqual(result.getterName, 'contentWindowGetter');
    assert.strictEqual(result.getterStr, origGetterStr);
    assert.deepStrictEqual(calls, []);
  });

  await t.test('honors URL pattern filter for both window.open and iframe.contentWindow.open', () => {
    const { sandbox, calls } = setupOpenEnv(['ads.example']);
    const result = vm.runInContext(`
      const blockedTop = window.open('https://ads.example/pop', '_blank');
      const blockedChild = iframe.contentWindow.open('https://ads.example/sub', '_blank');
      const allowedTop = window.open('https://player.example/embed', '_blank');
      const allowedChild = iframe.contentWindow.open('https://player.example/inner', '_blank');
      ({
        blockedTopClosed: blockedTop.closed,
        blockedChildClosed: blockedChild.closed,
        allowedTopClosed: allowedTop.closed,
        allowedChildClosed: allowedChild.closed
      });
    `, sandbox);
    assert.deepStrictEqual(plain(result), {
      blockedTopClosed: true,
      blockedChildClosed: true,
      allowedTopClosed: false,
      allowedChildClosed: false
    });
    assert.deepStrictEqual(calls, [
      ['top', 'https://player.example/embed', '_blank', undefined],
      ['child', 'https://player.example/inner', '_blank', undefined]
    ]);
  });
});

test('persistent observer scriptlets', async (t) => {
  await t.test('coalesce mutation bursts into one scheduled DOM sweep', () => {
    let observerCallback = null;
    const rafCallbacks = [];
    let queryCount = 0;
    const target = {
      style: {
        display: '',
        setProperty(name, value) {
          if (name === 'display') this.display = value;
        }
      }
    };
    const win = makeWindow();
    win.requestAnimationFrame = (cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    };
    win.MutationObserver = class {
      constructor(cb) {
        observerCallback = cb;
      }
      observe() {}
    };
    win.document = {
      documentElement: {},
      querySelectorAll: () => {
        queryCount++;
        return [target];
      }
    };

    runScriptlet('hideElement', ['.ad-slot'], win);

    assert.strictEqual(queryCount, 1);
    observerCallback();
    observerCallback();
    observerCallback();
    assert.strictEqual(queryCount, 1, 'mutation burst should not run repeated synchronous sweeps');
    assert.strictEqual(rafCallbacks.length, 1);

    rafCallbacks.shift()();
    assert.strictEqual(queryCount, 2);
  });

  await t.test('observer scriptlets fall back to document when documentElement is null at document_start', () => {
    const observedTargets = [];
    const doc = {
      documentElement: null,
      body: null,
      querySelectorAll: () => [],
      getElementsByTagName: () => []
    };
    for (const [name, args] of [
      ['hideElement', ['.ad-slot']],
      ['releaseScrollLock', []],
      ['hideUpward', ['.ad-slot', 'div']],
      ['removeClass', ['noscroll']],
      ['removeAttr', ['disabled']],
      ['setAttr', ['div', 'data-test', '1']],
      ['replaceNodeText', ['#text', 'a', 'b']]
    ]) {
      const win = makeWindow();
      win.document = doc;
      win.MutationObserver = class {
        observe(target) {
          if (!target || typeof target !== 'object') {
            throw new TypeError("Failed to execute 'observe' on 'MutationObserver': parameter 1 is not of type 'Node'.");
          }
          observedTargets.push({ name, target });
        }
      };
      runScriptlet(name, args, win);
    }

    assert.strictEqual(observedTargets.length, 7);
    assert.ok(observedTargets.every(entry => entry.target === doc));
  });
});

test('reddit-promoted-ads', async (t) => {
  await t.test('crawls from promoted marker and hides the containing post', () => {
    const makeElement = ({ tag = 'div', id = '', className = '', text = '' } = {}) => ({
      nodeType: 1,
      tagName: tag.toUpperCase(),
      id,
      className,
      textContent: text,
      parentElement: null,
      children: [],
      attrs: {},
      style: {
        display: '',
        setProperty(name, value) {
          if (name === 'display') this.display = value;
        }
      },
      appendChild(child) {
        child.parentElement = this;
        this.children.push(child);
        return child;
      },
      getAttribute(name) {
        return this.attrs[name] || null;
      },
      setAttribute(name, value) {
        this.attrs[name] = String(value);
      },
      matches(selector) {
        return selector === '.promoted-name-container, [class*="promoted-name-container"]'
          && this.className.includes('promoted-name-container');
      },
      closest(selector) {
        let current = this;
        while (current) {
          if (selector.includes('shreddit-post') && current.tagName === 'SHREDDIT-POST') return current;
          if (selector.includes('[id^="t3_"]') && current.id.startsWith('t3_')) return current;
          current = current.parentElement;
        }
        return null;
      },
      querySelectorAll(selector) {
        const out = [];
        const walk = (node) => {
          for (const child of node.children) {
            if (child.matches(selector)) out.push(child);
            walk(child);
          }
        };
        walk(this);
        return out;
      },
      querySelector(selector) {
        let found = null;
        const walk = (node) => {
          if (found) return;
          if (selector.startsWith('#') && node.id === selector.slice(1)) {
            found = node;
            return;
          }
          for (const child of node.children) walk(child);
        };
        walk(this);
        return found;
      }
    });

    const documentElement = makeElement({ tag: 'html' });
    const body = documentElement.appendChild(makeElement({ tag: 'body' }));
    const promotedPost = body.appendChild(makeElement({ tag: 'shreddit-post', id: 't3_promoted' }));
    const wrapper = promotedPost.appendChild(makeElement({ className: 'flex' }));
    wrapper.appendChild(makeElement({ className: 'promoted-name-container flex', text: 'Promoted' }));
    const regularPost = body.appendChild(makeElement({ tag: 'shreddit-post', id: 't3_regular' }));
    regularPost.appendChild(makeElement({ className: 'title', text: 'Regular post' }));

    const document = {
      nodeType: 9,
      documentElement,
      body,
      querySelectorAll: selector => documentElement.querySelectorAll(selector),
      querySelector: selector => documentElement.querySelector(selector),
      addEventListener: () => {}
    };

    const sandbox = runScriptlet('redditPromotedAds', [], {
      document,
      MutationObserver: class { observe() {} },
      setTimeout
    });

    const promoted = sandbox.document.querySelector('#t3_promoted');
    const regular = sandbox.document.querySelector('#t3_regular');

    assert.strictEqual(promoted.getAttribute('data-chroma-reddit-promoted'), '1');
    assert.strictEqual(promoted.getAttribute('aria-hidden'), 'true');
    assert.strictEqual(promoted.style.display, 'none');
    assert.notStrictEqual(regular.style.display, 'none');
  });
});

function loadScriptletEngine(storageState, options = {}) {
  const registered = plain(options.initialUserScripts || []);
  const userScriptRegisterCalls = [];
  const userScriptUnregisterCalls = [];
  let duplicateRegistrationAttempts = 0;
  const registeredContentScripts = [];
  const unregisteredContentScriptIds = [];
  let changeListener = null;
  const userScripts = Object.prototype.hasOwnProperty.call(options, 'userScripts')
    ? options.userScripts
    : {
      getScripts: async () => registered.slice(),
      unregister: async ({ ids } = {}) => {
        const removeIds = Array.isArray(ids) ? ids : registered.map(script => script.id);
        userScriptUnregisterCalls.push(removeIds.slice());
        for (const id of removeIds) {
          const index = registered.findIndex(script => script.id === id);
          if (index !== -1) registered.splice(index, 1);
        }
      },
      register: async scripts => {
        userScriptRegisterCalls.push(plain(scripts));
        const ids = scripts.map(script => script.id);
        if (new Set(ids).size !== ids.length || ids.some(id => registered.some(existing => existing.id === id))) {
          duplicateRegistrationAttempts++;
          throw new Error(`Duplicate userScript id in batch: ${ids.join(',')}`);
        }
        registered.push(...scripts);
      }
    };
  const sandbox = {
    SCRIPTLET_MAP: new Map([
      ['set-constant', function setConstant() {}]
    ]),
    chrome: {
      storage: {
        local: {
          get: async (keys) => {
            const out = {};
            const requested = Array.isArray(keys) ? keys : [keys];
            for (const key of requested) out[key] = storageState[key];
            return out;
          }
        },
        onChanged: {
          addListener: fn => { changeListener = fn; }
        }
      },
      userScripts,
      scripting: options.scripting || {
        getRegisteredContentScripts: async (query = {}) => {
          if (Array.isArray(query.ids)) {
            return registeredContentScripts.filter(script => query.ids.includes(script.id));
          }
          return registeredContentScripts.slice();
        },
        unregisterContentScripts: async (query = {}) => {
          const ids = Array.isArray(query.ids) ? query.ids : registeredContentScripts.map(script => script.id);
          unregisteredContentScriptIds.push(...ids);
          for (const id of ids) {
            const index = registeredContentScripts.findIndex(script => script.id === id);
            if (index !== -1) registeredContentScripts.splice(index, 1);
          }
        },
        registerContentScripts: async scripts => { registeredContentScripts.push(...scripts); },
        updateContentScripts: async scripts => {
          for (const script of scripts) {
            const index = registeredContentScripts.findIndex(existing => existing.id === script.id);
            if (index === -1) registeredContentScripts.push(script);
            else registeredContentScripts[index] = { ...registeredContentScripts[index], ...script };
          }
        }
      }
    },
    console,
    Promise,
    URL,
    setTimeout,
    clearTimeout
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(engineCode, sandbox);
  return {
    sandbox,
    registered,
    registeredContentScripts,
    unregisteredContentScriptIds,
    userScriptRegisterCalls,
    userScriptUnregisterCalls,
    get duplicateRegistrationAttempts() { return duplicateRegistrationAttempts; },
    getChangeListener: () => changeListener
  };
}

test('scriptlet engine whitelist hardening', async (t) => {
  await t.test('duplicate scriptlets register once across lists, preserving arguments, scope, and timing', async () => {
    const shared = {
      scriptlet: 'set-constant', args: ['flag', 'true'],
      domains: ['example.org', 'example.com'], excludedDomains: ['skip.example.org'], sourceId: 'first'
    };
    const duplicate = {
      ...shared, domains: ['EXAMPLE.COM', 'example.org', 'example.com'],
      excludedDomains: ['skip.example.org', 'skip.example.org'], runAt: 'document_start', sourceId: 'second'
    };
    const storage = {
      subscriptionScriptletRules: [shared, shared, duplicate,
        { ...shared, args: ['flag', 'false'] },
        { ...shared, args: ['true', 'flag'] },
        { ...shared, domains: ['example.net'] },
        { ...shared, excludedDomains: ['other.example.org'] },
        { ...shared, runAt: 'document_end' }
      ],
      config: {}
    };
    const { sandbox, registered } = loadScriptletEngine(storage);
    await sandbox.initScriptletEngine();
    assert.strictEqual(registered.length, 6);
    assert.deepStrictEqual(registered.map(script => script.id), Array.from({ length: 6 }, (_, i) => `scriptlet_${i + 1}`));
    assert.strictEqual(await sandbox.recoverUserScriptsIfNeeded(), false);

    storage.subscriptionScriptletRules = [duplicate];
    await sandbox.syncUserScripts();
    assert.strictEqual(registered.length, 1, 'the surviving list must still supply its scriptlet');
    assert.match(registered[0].js[0].code, /\["flag","true"\]/);
  });

  await t.test('bundled aliases and repeated user-resource rules share their effective registration', async () => {
    const shared = { scriptlet: 'set-constant', args: ['flag', 'true'], domains: ['example.com'] };
    const { sandbox, registered } = loadScriptletEngine({
      subscriptionScriptletRules: [shared, { ...shared, scriptlet: 'set' }],
      userScriptletRules: [
        { ...shared, scriptlet: 'custom' },
        { ...shared, scriptlet: 'custom.js' },
        { ...shared, scriptlet: 'custom', args: ['flag', 'false'] }
      ],
      userScriptletResources: { custom: { code: 'window.flag = scriptletArgs[1];' } },
      config: {}
    });
    sandbox.SCRIPTLET_MAP.set('set', sandbox.SCRIPTLET_MAP.get('set-constant'));
    await sandbox.initScriptletEngine();
    assert.deepStrictEqual(registered.map(script => script.id), ['scriptlet_1', 'user_scriptlet_1', 'user_scriptlet_2']);
  });

  await t.test('adds main whitelist excludeMatches to subscription userScripts', async () => {
    const { sandbox, registered } = loadScriptletEngine({
      subscriptionScriptletRules: [{ scriptlet: 'set-constant', args: ['foo', 'true'], domains: ['example.org'] }],
      whitelist: ['example.com'],
      config: {},
      fprWhitelist: []
    });

    await sandbox.initScriptletEngine();

    assert.strictEqual(registered.length, 1);
    assert.deepStrictEqual(plain(registered[0].excludeMatches), [
      '*://example.com/*',
      '*://*.example.com/*'
    ]);
  });

  await t.test('exclusion-only subscription scriptlets run globally except on negated domains', async () => {
    const { sandbox, registered } = loadScriptletEngine({
      subscriptionScriptletRules: [null, {
        scriptlet: 'set-constant',
        args: ['foo', 'true'],
        domains: null,
        excludedDomains: ['example.org']
      }],
      whitelist: ['whitelisted.example'],
      config: {},
      fprWhitelist: []
    });

    await sandbox.initScriptletEngine();

    assert.strictEqual(registered.length, 1);
    assert.deepStrictEqual(plain(registered[0].matches), ['<all_urls>']);
    assert.deepStrictEqual(plain(registered[0].excludeMatches), [
      '*://whitelisted.example/*',
      '*://*.whitelisted.example/*',
      '*://example.org/*',
      '*://*.example.org/*'
    ]);
  });

  await t.test('malformed cached scriptlet exclusions fail closed instead of broadening', async () => {
    const { sandbox, registered } = loadScriptletEngine({
      subscriptionScriptletRules: [{
        scriptlet: 'set-constant',
        args: ['foo', 'true'],
        domains: null,
        excludedDomains: ['bad/domain']
      }, {
        scriptlet: 'set-constant',
        args: ['bar', 'true'],
        domains: null,
        excludedDomains: 'example.com'
      }, {
        scriptlet: 'set-constant',
        args: ['baz', 'true'],
        domains: null,
        excludedDomains: [123]
      }, {
        scriptlet: 'set-constant',
        args: ['empty', 'true'],
        domains: [],
        excludedDomains: null
      }, {
        scriptlet: 'set-constant',
        args: ['valid', 'true'],
        domains: ['VALID.EXAMPLE'],
        excludedDomains: null
      }],
      whitelist: [],
      config: {},
      fprWhitelist: []
    });

    await sandbox.initScriptletEngine();

    assert.strictEqual(registered.length, 1);
    assert.deepStrictEqual(plain(registered[0].matches), [
      '*://valid.example/*',
      '*://*.valid.example/*'
    ]);
  });

  await t.test('subscription and remote resource wrappers report runs and synchronous errors', () => {
    const { sandbox } = loadScriptletEngine({});
    const runs = [
      [sandbox.buildSubscriptionScriptletCode(function noOp() {}, []), 'hit'],
      [sandbox.buildSubscriptionScriptletCode(function fails() { throw new Error('private'); }, [], true), 'error'],
      [sandbox.buildUserResourceCode({ code: 'return;' }, []), 'hit'],
      [sandbox.buildUserResourceCode({ code: 'throw new Error("private");' }, [], true), 'error']
    ];
    for (const [code, expected] of runs) {
      const events = [];
      vm.runInNewContext(code, {
        document: { dispatchEvent: event => events.push(event) },
        CustomEvent: class { constructor(type, init) { this.type = type; this.detail = init.detail; } }
      });
      assert.deepStrictEqual(plain(events), [{ type: '__CHROMA_SCRIPTLET_STATS__', detail: { type: expected } }]);
    }
  });

  await t.test('registered telemetry does not expose scriptlet metadata to the page', async () => {
    const { sandbox, registered } = loadScriptletEngine({
      subscriptionScriptletRules: [{
        scriptlet: 'set-constant',
        sourceId: 'private-list-id',
        args: ['foo', 'true'],
        domains: ['example.org']
      }],
      whitelist: [],
      config: {},
      fprWhitelist: []
    });

    await sandbox.initScriptletEngine();

    assert.strictEqual(registered.length, 1);
    const code = registered[0].js[0].code;
    assert.match(code, /__CHROMA_SCRIPTLET_STATS__/);
    assert.match(code, /detail:\s*\{\s*type:\s*'hit'\s*\}/);
    assert.match(code, /detail:\s*\{\s*type:\s*'error'\s*\}/);
    assert.doesNotMatch(code, /private-list-id/);
    assert.doesNotMatch(code, /sourceId|source:/);
    assert.doesNotMatch(code, /scriptlet:/);
    assert.doesNotMatch(code, /err\.message|err\.name|String\(err\)/);
  });

  await t.test('quiet console records scriptlet telemetry without throwing into page DevTools', async () => {
    const { sandbox, registered } = loadScriptletEngine({
      subscriptionScriptletRules: [{
        scriptlet: 'set-constant',
        args: ['foo', 'true'],
        domains: ['example.org']
      }],
      whitelist: [],
      config: { quietConsole: true },
      fprWhitelist: []
    });

    await sandbox.initScriptletEngine();

    assert.strictEqual(registered.length, 1);
    const code = registered[0].js[0].code;
    assert.match(code, /detail:\s*\{\s*type:\s*'error'\s*\}/);
    assert.match(code, /if\s*\(false\)\s*throw err/);
    assert.doesNotMatch(code, /if\s*\(true\)\s*throw err/);
  });

  await t.test('quiet console registers the FPR quiet bootstrap before the FPR script', async () => {
    const { sandbox, registeredContentScripts } = loadScriptletEngine({
      subscriptionScriptletRules: [],
      userScriptletRules: [],
      whitelist: [],
      config: { enabled: true, fingerprintRandomization: true, quietConsole: true },
      fprWhitelist: []
    });

    await sandbox.initScriptletEngine();

    const fpr = registeredContentScripts.find(script => script.id === 'chroma_fpr');
    assert.ok(fpr);
    assert.deepStrictEqual(plain(fpr.js), [
      'scriptlets/fingerprintConsoleQuiet.js',
      'scriptlets/fingerprintRandomization.js'
    ]);
  });

  await t.test('default FPR registration does not need a console bootstrap', async () => {
    const { sandbox, registeredContentScripts } = loadScriptletEngine({
      subscriptionScriptletRules: [],
      userScriptletRules: [],
      whitelist: [],
      config: { enabled: true, fingerprintRandomization: true, quietConsole: false },
      fprWhitelist: []
    });

    await sandbox.initScriptletEngine();

    const fpr = registeredContentScripts.find(script => script.id === 'chroma_fpr');
    assert.ok(fpr);
    assert.strictEqual(fpr.allFrames, true);
    assert.strictEqual(fpr.matchOriginAsFallback, true);
    assert.deepStrictEqual(plain(fpr.js), [
      'scriptlets/fingerprintRandomization.js'
    ]);
    assert.strictEqual(registeredContentScripts.some(script => script.id === 'chroma_quiet_console'), false);
  });

  await t.test('quiet console page helper is not registered when quiet console is off', async () => {
    const { sandbox, registeredContentScripts } = loadScriptletEngine({
      subscriptionScriptletRules: [],
      userScriptletRules: [],
      whitelist: [],
      config: { enabled: true, quietConsole: false },
      fprWhitelist: []
    });

    await sandbox.initScriptletEngine();

    assert.strictEqual(registeredContentScripts.some(script => script.id === 'chroma_quiet_console'), false);
  });

  await t.test('quiet console page helper is not registered when master protection is off', async () => {
    const { sandbox, registeredContentScripts } = loadScriptletEngine({
      subscriptionScriptletRules: [],
      userScriptletRules: [],
      whitelist: [],
      config: { enabled: false, quietConsole: true },
      fprWhitelist: []
    });

    await sandbox.initScriptletEngine();

    assert.strictEqual(registeredContentScripts.some(script => script.id === 'chroma_quiet_console'), false);
  });

  await t.test('quiet console page helper registers only when quiet console is on', async () => {
    const { sandbox, registeredContentScripts } = loadScriptletEngine({
      subscriptionScriptletRules: [],
      userScriptletRules: [],
      whitelist: ['example.com'],
      config: { enabled: true, quietConsole: true },
      fprWhitelist: []
    });

    await sandbox.initScriptletEngine();

    const quiet = registeredContentScripts.find(script => script.id === 'chroma_quiet_console');
    assert.ok(quiet);
    assert.deepStrictEqual(plain(quiet.js), ['content/quiet_console.js']);
    assert.strictEqual(quiet.world, 'MAIN');
    assert.strictEqual(quiet.runAt, 'document_start');
    assert.strictEqual(quiet.allFrames, true);
    assert.deepStrictEqual(plain(quiet.excludeMatches), [
      '*://example.com/*',
      '*://*.example.com/*'
    ]);
  });

  await t.test('quiet console page helper unregisters when quiet console turns off', async () => {
    const { sandbox, registeredContentScripts, unregisteredContentScriptIds, getChangeListener } = loadScriptletEngine({
      subscriptionScriptletRules: [],
      userScriptletRules: [],
      whitelist: [],
      config: { enabled: true, quietConsole: true },
      fprWhitelist: []
    });

    await sandbox.initScriptletEngine();
    assert.ok(registeredContentScripts.some(script => script.id === 'chroma_quiet_console'));

    sandbox.chrome.storage.local.get = async (keys) => {
      const source = {
        subscriptionScriptletRules: [],
        userScriptletRules: [],
        userScriptletResources: {},
        whitelist: [],
        fprWhitelist: [],
        config: { enabled: true, quietConsole: false }
      };
      const out = {};
      for (const key of (Array.isArray(keys) ? keys : [keys])) out[key] = source[key];
      return out;
    };
    getChangeListener()({
      config: {
        oldValue: { enabled: true, quietConsole: true },
        newValue: { enabled: true, quietConsole: false }
      }
    }, 'local');
    await new Promise(resolve => setImmediate(resolve));

    assert.ok(unregisteredContentScriptIds.includes('chroma_quiet_console'));
    assert.strictEqual(registeredContentScripts.some(script => script.id === 'chroma_quiet_console'), false);
  });

  await t.test('quiet console page helper unregisters when master protection turns off', async () => {
    const { sandbox, registeredContentScripts, unregisteredContentScriptIds, getChangeListener } = loadScriptletEngine({
      subscriptionScriptletRules: [],
      userScriptletRules: [],
      whitelist: [],
      config: { enabled: true, quietConsole: true },
      fprWhitelist: []
    });

    await sandbox.initScriptletEngine();
    assert.ok(registeredContentScripts.some(script => script.id === 'chroma_quiet_console'));

    sandbox.chrome.storage.local.get = async (keys) => {
      const source = {
        subscriptionScriptletRules: [],
        userScriptletRules: [],
        userScriptletResources: {},
        whitelist: [],
        fprWhitelist: [],
        config: { enabled: false, quietConsole: true }
      };
      const out = {};
      for (const key of (Array.isArray(keys) ? keys : [keys])) out[key] = source[key];
      return out;
    };
    getChangeListener()({
      config: {
        oldValue: { enabled: true, quietConsole: true },
        newValue: { enabled: false, quietConsole: true }
      }
    }, 'local');
    await new Promise(resolve => setImmediate(resolve));

    assert.ok(unregisteredContentScriptIds.includes('chroma_quiet_console'));
    assert.strictEqual(registeredContentScripts.some(script => script.id === 'chroma_quiet_console'), false);
  });

  await t.test('FPR and Quiet Console clear stale excludeMatches when sites leave the whitelist', async () => {
    const storage = {
      subscriptionScriptletRules: [],
      userScriptletRules: [],
      userScriptletResources: {},
      whitelist: ['example.com'],
      fprWhitelist: ['fpr-only.example'],
      config: { enabled: true, fingerprintRandomization: true, quietConsole: true }
    };
    const { sandbox, registeredContentScripts, getChangeListener } = loadScriptletEngine(storage);

    sandbox.chrome.storage.local.get = async (keys) => {
      const out = {};
      for (const key of (Array.isArray(keys) ? keys : [keys])) out[key] = storage[key];
      return out;
    };

    await sandbox.initScriptletEngine();

    const fprBefore = registeredContentScripts.find(script => script.id === 'chroma_fpr');
    const quietBefore = registeredContentScripts.find(script => script.id === 'chroma_quiet_console');
    assert.deepStrictEqual(plain(fprBefore.excludeMatches), [
      '*://example.com/*',
      '*://*.example.com/*',
      '*://fpr-only.example/*',
      '*://*.fpr-only.example/*'
    ]);
    assert.deepStrictEqual(plain(quietBefore.excludeMatches), [
      '*://example.com/*',
      '*://*.example.com/*'
    ]);

    storage.whitelist = [];
    storage.fprWhitelist = [];
    getChangeListener()({
      whitelist: { oldValue: ['example.com'], newValue: [] },
      fprWhitelist: { oldValue: ['fpr-only.example'], newValue: [] }
    }, 'local');
    await new Promise(resolve => setImmediate(resolve));

    const fprAfter = registeredContentScripts.find(script => script.id === 'chroma_fpr');
    const quietAfter = registeredContentScripts.find(script => script.id === 'chroma_quiet_console');
    assert.deepStrictEqual(plain(fprAfter.excludeMatches), []);
    assert.deepStrictEqual(plain(quietAfter.excludeMatches), []);
  });

  await t.test('preserves single-label whitelisted hosts like localhost in excludeMatches while still dropping bare filter-list entity names', async () => {
    const { sandbox, registered, registeredContentScripts } = loadScriptletEngine({
      subscriptionScriptletRules: [
        { scriptlet: 'set-constant', args: ['globalFlag', 'true'], domains: null, excludedDomains: null },
        { scriptlet: 'set-constant', args: ['entityFlag', 'true'], domains: ['google', '*.google'], excludedDomains: null }
      ],
      userScriptletRules: [],
      userScriptletResources: {},
      whitelist: ['localhost', '12345', 'bad/host'],
      fprWhitelist: ['intranet', 'localhost'],
      config: { enabled: true, fingerprintRandomization: true, quietConsole: true }
    });

    await sandbox.initScriptletEngine();

    assert.strictEqual(registered.length, 1);
    assert.deepStrictEqual(plain(registered[0].matches), ['<all_urls>']);
    assert.deepStrictEqual(plain(registered[0].excludeMatches), [
      '*://localhost/*',
      '*://*.localhost/*'
    ]);

    const fpr = registeredContentScripts.find(script => script.id === 'chroma_fpr');
    const quiet = registeredContentScripts.find(script => script.id === 'chroma_quiet_console');
    assert.deepStrictEqual(plain(fpr.excludeMatches), [
      '*://localhost/*',
      '*://*.localhost/*',
      '*://intranet/*',
      '*://*.intranet/*'
    ]);
    assert.deepStrictEqual(plain(quiet.excludeMatches), [
      '*://localhost/*',
      '*://*.localhost/*'
    ]);
  });

  await t.test('youtube accelerator registers dynamically in ISOLATED world only when enabled and acceleration is on', async () => {
    const off = loadScriptletEngine({
      subscriptionScriptletRules: [],
      userScriptletRules: [],
      whitelist: [],
      fprWhitelist: [],
      config: { enabled: true, acceleration: false }
    });
    await off.sandbox.initScriptletEngine();
    assert.strictEqual(off.registeredContentScripts.some(s => s.id === 'chroma_yt_accelerator'), false);

    const masterOff = loadScriptletEngine({
      subscriptionScriptletRules: [],
      userScriptletRules: [],
      whitelist: [],
      fprWhitelist: [],
      config: { enabled: false, acceleration: true }
    });
    await masterOff.sandbox.initScriptletEngine();
    assert.strictEqual(masterOff.registeredContentScripts.some(s => s.id === 'chroma_yt_accelerator'), false);

    const injectedTabs = [];
    const on = loadScriptletEngine({
      subscriptionScriptletRules: [],
      userScriptletRules: [],
      whitelist: ['music.youtube.com'],
      fprWhitelist: [],
      config: { enabled: true, acceleration: true }
    });
    on.sandbox.chrome.tabs = {
      query: async () => [
        { id: 1, url: 'https://www.youtube.com/watch?v=abc' },
        { id: 2, url: 'https://music.youtube.com/watch?v=def' }
      ]
    };
    on.sandbox.chrome.scripting.executeScript = async details => { injectedTabs.push(plain(details)); };
    await on.sandbox.initScriptletEngine();

    const accel = on.registeredContentScripts.find(s => s.id === 'chroma_yt_accelerator');
    assert.ok(accel);
    assert.deepStrictEqual(plain(accel.js), ['content/yt_accelerator.js']);
    assert.deepStrictEqual(plain(accel.matches), ['*://*.youtube.com/*']);
    assert.strictEqual(accel.world, 'ISOLATED');
    assert.strictEqual(accel.runAt, 'document_start');
    assert.strictEqual(accel.allFrames, true);
    assert.strictEqual(accel.persistAcrossSessions, true);
    assert.deepStrictEqual(plain(accel.excludeMatches), [
      '*://music.youtube.com/*',
      '*://*.music.youtube.com/*'
    ]);
    assert.deepStrictEqual(injectedTabs, [{
      target: { tabId: 1, allFrames: true },
      world: 'ISOLATED',
      files: ['content/yt_accelerator.js']
    }]);

    // Update excludeMatches on whitelist change
    on.sandbox.chrome.storage.local.get = async keys => {
      const source = {
        subscriptionScriptletRules: [],
        userScriptletRules: [],
        userScriptletResources: {},
        whitelist: ['youtube.com'],
        fprWhitelist: [],
        config: { enabled: true, acceleration: true }
      };
      return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(k => [k, source[k]]));
    };
    on.getChangeListener()({ whitelist: { oldValue: ['music.youtube.com'], newValue: ['youtube.com'] } }, 'local');
    await new Promise(resolve => setImmediate(resolve));
    const updated = on.registeredContentScripts.find(s => s.id === 'chroma_yt_accelerator');
    assert.deepStrictEqual(plain(updated.excludeMatches), ['*://youtube.com/*', '*://*.youtube.com/*']);

    // Adding an unrelated domain to whitelist must NOT re-inject open YouTube tabs
    const injectionsBeforeUnrelated = injectedTabs.length;
    on.sandbox.chrome.storage.local.get = async keys => {
      const source = {
        subscriptionScriptletRules: [],
        userScriptletRules: [],
        userScriptletResources: {},
        whitelist: ['youtube.com', 'example.com'],
        fprWhitelist: [],
        config: { enabled: true, acceleration: true }
      };
      return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(k => [k, source[k]]));
    };
    on.getChangeListener()({ whitelist: { oldValue: ['youtube.com'], newValue: ['youtube.com', 'example.com'] } }, 'local');
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(injectedTabs.length, injectionsBeforeUnrelated);

    // Un-whitelisting youtube.com while already registered injects into open YouTube tabs
    on.sandbox.chrome.storage.local.get = async keys => {
      const source = {
        subscriptionScriptletRules: [],
        userScriptletRules: [],
        userScriptletResources: {},
        whitelist: [],
        fprWhitelist: [],
        config: { enabled: true, acceleration: true }
      };
      return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(k => [k, source[k]]));
    };
    on.getChangeListener()({ whitelist: { oldValue: ['youtube.com', 'example.com'], newValue: [] } }, 'local');
    await new Promise(resolve => setImmediate(resolve));
    assert.strictEqual(injectedTabs.length, injectionsBeforeUnrelated + 2);
    assert.deepStrictEqual(injectedTabs.slice(injectionsBeforeUnrelated).map(i => i.target.tabId), [1, 2]);

    // Unregister when acceleration turns off
    on.sandbox.chrome.storage.local.get = async keys => {
      const source = {
        subscriptionScriptletRules: [],
        userScriptletRules: [],
        userScriptletResources: {},
        whitelist: [],
        fprWhitelist: [],
        config: { enabled: true, acceleration: false }
      };
      return Object.fromEntries((Array.isArray(keys) ? keys : [keys]).map(k => [k, source[k]]));
    };
    on.getChangeListener()({
      config: { oldValue: { enabled: true, acceleration: true }, newValue: { enabled: true, acceleration: false } }
    }, 'local');
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(on.unregisteredContentScriptIds.includes('chroma_yt_accelerator'));
    assert.strictEqual(on.registeredContentScripts.some(s => s.id === 'chroma_yt_accelerator'), false);
  });

  await t.test('expands twitch.tv FPR whitelist entries to also exclude twitchcdn.net without affecting other layers or lookalike domains', async () => {
    for (const scenario of [
      {
        label: 'fprWhitelist twitch.tv',
        whitelist: [],
        fprWhitelist: ['twitch.tv'],
        expectedFpr: ['*://twitch.tv/*', '*://*.twitch.tv/*', '*://twitchcdn.net/*', '*://*.twitchcdn.net/*'],
        expectedQuiet: []
      },
      {
        label: 'fprWhitelist www.twitch.tv',
        whitelist: [],
        fprWhitelist: ['www.twitch.tv'],
        expectedFpr: ['*://www.twitch.tv/*', '*://*.www.twitch.tv/*', '*://twitchcdn.net/*', '*://*.twitchcdn.net/*'],
        expectedQuiet: []
      },
      {
        label: 'main whitelist twitch.tv',
        whitelist: ['twitch.tv'],
        fprWhitelist: [],
        expectedFpr: ['*://twitch.tv/*', '*://*.twitch.tv/*', '*://twitchcdn.net/*', '*://*.twitchcdn.net/*'],
        expectedQuiet: ['*://twitch.tv/*', '*://*.twitch.tv/*']
      },
      {
        label: 'lookalike domain does not expand',
        whitelist: [],
        fprWhitelist: ['evil-twitch.tv'],
        expectedFpr: ['*://evil-twitch.tv/*', '*://*.evil-twitch.tv/*'],
        expectedQuiet: []
      },
      {
        label: 'non-twitch domain does not expand',
        whitelist: ['example.com'],
        fprWhitelist: [],
        expectedFpr: ['*://example.com/*', '*://*.example.com/*'],
        expectedQuiet: ['*://example.com/*', '*://*.example.com/*']
      }
    ]) {
      const { sandbox, registeredContentScripts } = loadScriptletEngine({
        subscriptionScriptletRules: [],
        userScriptletRules: [],
        userScriptletResources: {},
        whitelist: scenario.whitelist,
        fprWhitelist: scenario.fprWhitelist,
        config: { enabled: true, fingerprintRandomization: true, quietConsole: true }
      });

      await sandbox.initScriptletEngine();

      const fpr = registeredContentScripts.find(script => script.id === 'chroma_fpr');
      const quiet = registeredContentScripts.find(script => script.id === 'chroma_quiet_console');
      assert.deepStrictEqual(plain(fpr.excludeMatches), scenario.expectedFpr, scenario.label);
      assert.deepStrictEqual(plain(quiet.excludeMatches), scenario.expectedQuiet, scenario.label);
    }
  });

  await t.test('user resource scriptlets use MAIN world, all frames, and coarse telemetry', async () => {
    const { sandbox, registered } = loadScriptletEngine({
      subscriptionScriptletRules: [],
      userScriptletRules: [{
        scriptlet: 'resource-name.js',
        args: ['needle'],
        domains: ['example.net'],
        excludedDomains: ['ads.example.net']
      }],
      userScriptletResources: {
        'resource-name': {
          name: 'resource-name',
          displayName: 'resource-name.js',
          sourceId: 'private-source-id',
          code: '(function() { window.__needle = "{{1}}"; })();'
        }
      },
      whitelist: ['excluded.example'],
      config: {},
      fprWhitelist: []
    });

    await sandbox.initScriptletEngine();

    assert.strictEqual(registered.length, 1);
    assert.strictEqual(registered[0].id, 'user_scriptlet_1');
    assert.strictEqual(registered[0].world, 'MAIN');
    assert.strictEqual(registered[0].allFrames, true);
    assert.deepStrictEqual(plain(registered[0].matches), ['*://example.net/*', '*://*.example.net/*']);
    assert.deepStrictEqual(plain(registered[0].excludeMatches), [
      '*://excluded.example/*',
      '*://*.excluded.example/*',
      '*://ads.example.net/*',
      '*://*.ads.example.net/*'
    ]);
    const code = registered[0].js[0].code;
    assert.match(code, /window\.__needle = "needle"/);
    assert.match(code, /__CHROMA_SCRIPTLET_STATS__/);
    assert.doesNotMatch(code, /private-source-id/);
    assert.doesNotMatch(code, /sourceId|scriptlet:/);
  });

  await t.test('user resource {{args}} preserves dollar replacement sequences and avoids double-interpolation', async () => {
    const { sandbox, registered } = loadScriptletEngine({
      subscriptionScriptletRules: [],
      userScriptletRules: [{
        scriptlet: 'dollar-args.js',
        args: ['foo$$bar', '$&', '{{1}}'],
        domains: ['example.net']
      }],
      userScriptletResources: {
        'dollar-args': {
          name: 'dollar-args',
          displayName: 'dollar-args.js',
          code: 'window.__allArgs = {{args}}; window.__first = "{{1}}";'
        }
      },
      whitelist: [],
      config: {},
      fprWhitelist: []
    });

    await sandbox.initScriptletEngine();

    assert.strictEqual(registered.length, 1);
    const code = registered[0].js[0].code;
    const win = {};
    vm.runInNewContext(code, {
      window: win,
      document: { dispatchEvent() {} },
      CustomEvent: class {}
    });
    assert.deepStrictEqual(plain(win.__allArgs), ['foo$$bar', '$&', '{{1}}']);
    assert.strictEqual(win.__first, 'foo$$bar');
  });

  await t.test('whitelist changes update subscription and advanced exclusions while enabled', async () => {
    const storageState = {
      subscriptionScriptletRules: [{ scriptlet: 'set-constant', args: ['foo', 'true'] }],
      userScriptletRules: [{ scriptlet: 'custom-resource', args: [] }],
      userScriptletResources: {
        'custom-resource': { code: '(function() { window.__custom = true; })();' }
      },
      whitelist: [],
      config: { enabled: true },
      fprWhitelist: []
    };
    const { sandbox, registered, getChangeListener } = loadScriptletEngine(storageState);
    await sandbox.initScriptletEngine();
    assert.deepStrictEqual(registered.map(script => script.id), ['scriptlet_1', 'user_scriptlet_1']);

    storageState.whitelist = ['example.com'];
    getChangeListener()({ whitelist: { oldValue: [], newValue: ['example.com'] } }, 'local');
    await new Promise(resolve => setTimeout(resolve, 20));

    assert.strictEqual(registered.length, 2);
    for (const script of registered) {
      assert.deepStrictEqual(plain(script.excludeMatches), [
        '*://example.com/*',
        '*://*.example.com/*'
      ]);
    }
  });
});

test('scriptlet engine isolates failures within 100-script registration batches', async () => {
  const userScriptletRules = [];
  const userScriptletResources = {};
  for (let index = 1; index <= 101; index++) {
    const name = `advanced-resource-${index}`;
    userScriptletRules.push({
      scriptlet: name,
      args: [],
      domains: [`site-${index}.example`]
    });
    userScriptletResources[name] = {
      name,
      code: `globalThis.__advancedResource${index} = true;`
    };
  }

  const accepted = [];
  const registrationCalls = [];
  const failingId = 'user_scriptlet_50';
  const { sandbox } = loadScriptletEngine({
    subscriptionScriptletRules: [],
    userScriptletRules,
    userScriptletResources,
    whitelist: [],
    config: { enabled: true },
    fprWhitelist: []
  }, {
    userScripts: {
      getScripts: async () => [],
      unregister: async () => {},
      register: async scripts => {
        registrationCalls.push(scripts.map(script => script.id));
        if (scripts.some(script => script.id === failingId)) {
          throw new Error('malformed registration');
        }
        accepted.push(...scripts);
      }
    }
  });

  const result = await sandbox.syncUserScripts();

  assert.strictEqual(registrationCalls[0].length, 100);
  assert.ok(registrationCalls.slice(1).every(batch => batch.length === 1));
  assert.strictEqual(result.ok, false);
  assert.strictEqual(result.registered, 100);
  assert.strictEqual(result.expected, 101);
  assert.strictEqual(accepted.length, 100);
  assert.strictEqual(accepted.some(script => script.id === failingId), false);
  assert.strictEqual(accepted.some(script => script.id === 'user_scriptlet_101'), true);
});

test('scriptlet engine master lifecycle', async (t) => {
  function lifecycleStorage(enabled) {
    return {
      subscriptionScriptletRules: [{
        scriptlet: 'set-constant',
        args: ['subscriptionFlag', 'true'],
        domains: ['subscription.example']
      }],
      userScriptletRules: [{
        scriptlet: 'advanced-resource.js',
        args: ['advanced'],
        domains: ['advanced.example']
      }],
      userScriptletResources: {
        'advanced-resource': {
          name: 'advanced-resource',
          code: '(function() { window.__advanced = "{{1}}"; })();'
        }
      },
      whitelist: ['excluded.example'],
      fprWhitelist: [],
      config: { enabled }
    };
  }

  const waitForSync = () => new Promise(resolve => setTimeout(resolve, 25));

  await t.test('existing subscription and advanced registrations are removed when master turns off', async () => {
    const storageState = lifecycleStorage(true);
    const harness = loadScriptletEngine(storageState);
    await harness.sandbox.initScriptletEngine();
    assert.deepStrictEqual(harness.registered.map(script => script.id), ['scriptlet_1', 'user_scriptlet_1']);

    storageState.config = { enabled: false };
    harness.getChangeListener()({
      config: { oldValue: { enabled: true }, newValue: { enabled: false } }
    }, 'local');
    await waitForSync();

    assert.deepStrictEqual(harness.registered, []);
    assert.deepStrictEqual(harness.userScriptUnregisterCalls.at(-1), ['scriptlet_1', 'user_scriptlet_1']);
  });

  await t.test('stored rule and resource changes while off never register scripts', async () => {
    const storageState = lifecycleStorage(false);
    storageState.subscriptionScriptletRules = [];
    storageState.userScriptletRules = [];
    storageState.userScriptletResources = {};
    const harness = loadScriptletEngine(storageState);
    await harness.sandbox.initScriptletEngine();

    storageState.subscriptionScriptletRules = [{ scriptlet: 'set-constant', args: ['offFlag', 'true'] }];
    harness.getChangeListener()({ subscriptionScriptletRules: { oldValue: [], newValue: storageState.subscriptionScriptletRules } }, 'local');
    storageState.userScriptletResources = lifecycleStorage(false).userScriptletResources;
    storageState.userScriptletRules = lifecycleStorage(false).userScriptletRules;
    harness.getChangeListener()({
      userScriptletResources: { oldValue: {}, newValue: storageState.userScriptletResources },
      userScriptletRules: { oldValue: [], newValue: storageState.userScriptletRules }
    }, 'local');
    await waitForSync();

    assert.deepStrictEqual(harness.registered, []);
    assert.strictEqual(harness.userScriptRegisterCalls.length, 0);
  });

  await t.test('worker recovery with master off purges only stale managed registrations', async () => {
    const storageState = lifecycleStorage(false);
    const harness = loadScriptletEngine(storageState, {
      initialUserScripts: [
        { id: 'scriptlet_1' },
        { id: 'user_scriptlet_1' },
        { id: 'unmanaged_helper' }
      ]
    });

    assert.strictEqual(await harness.sandbox.recoverUserScriptsIfNeeded(), true);
    assert.deepStrictEqual(harness.registered.map(script => script.id), ['unmanaged_helper']);
    assert.deepStrictEqual(harness.userScriptUnregisterCalls, [[
      'scriptlet_1',
      'user_scriptlet_1'
    ]]);
    assert.strictEqual(harness.userScriptRegisterCalls.length, 0);

    const emptyHarness = loadScriptletEngine(storageState);
    assert.strictEqual(await emptyHarness.sandbox.recoverUserScriptsIfNeeded(), false);
    assert.deepStrictEqual(emptyHarness.registered, []);
    assert.strictEqual(emptyHarness.userScriptRegisterCalls.length, 0);
  });

  await t.test('worker recovery clears orphaned managed registrations with an empty active cache', async () => {
    const storageState = lifecycleStorage(true);
    storageState.subscriptionScriptletRules = [];
    storageState.userScriptletRules = [];
    const harness = loadScriptletEngine(storageState, {
      initialUserScripts: [{ id: 'scriptlet_1' }, { id: 'unmanaged_helper' }]
    });

    assert.strictEqual(await harness.sandbox.recoverUserScriptsIfNeeded(), true);
    assert.deepStrictEqual(harness.registered.map(script => script.id), ['unmanaged_helper']);
    assert.strictEqual(harness.userScriptRegisterCalls.length, 0);
  });

  await t.test('worker recovery repairs a partial active subscription and advanced registry', async () => {
    const storageState = lifecycleStorage(true);
    const expectedHarness = loadScriptletEngine(storageState);
    await expectedHarness.sandbox.initScriptletEngine();
    const partialRegistry = plain([expectedHarness.registered[0]]);
    const harness = loadScriptletEngine(storageState, {
      initialUserScripts: [...partialRegistry, { id: 'unmanaged_helper' }]
    });

    assert.strictEqual(await harness.sandbox.recoverUserScriptsIfNeeded(), true);
    assert.deepStrictEqual(harness.registered.map(script => script.id), [
      'unmanaged_helper',
      'scriptlet_1',
      'user_scriptlet_1'
    ]);
    assert.deepStrictEqual(harness.userScriptUnregisterCalls, [['scriptlet_1']]);
    assert.strictEqual(harness.duplicateRegistrationAttempts, 0);
  });

  await t.test('re-enable restores the exact cached subscription and advanced registry', async () => {
    const storageState = lifecycleStorage(false);
    const harness = loadScriptletEngine(storageState);
    await harness.sandbox.initScriptletEngine();
    assert.deepStrictEqual(harness.registered, []);

    storageState.config = { enabled: true };
    harness.getChangeListener()({
      config: { oldValue: { enabled: false }, newValue: { enabled: true } }
    }, 'local');
    await waitForSync();

    assert.deepStrictEqual(harness.registered.map(script => script.id), ['scriptlet_1', 'user_scriptlet_1']);
    const [subscription, advanced] = harness.registered;
    assert.deepStrictEqual(plain(subscription.matches), [
      '*://subscription.example/*',
      '*://*.subscription.example/*'
    ]);
    assert.strictEqual(subscription.runAt, 'document_start');
    assert.strictEqual(subscription.world, 'MAIN');
    assert.strictEqual(subscription.allFrames, true);
    assert.match(subscription.js[0].code, /subscriptionFlag/);

    assert.deepStrictEqual(plain(advanced.matches), [
      '*://advanced.example/*',
      '*://*.advanced.example/*'
    ]);
    assert.strictEqual(advanced.runAt, 'document_start');
    assert.strictEqual(advanced.world, 'MAIN');
    assert.strictEqual(advanced.allFrames, true);
    assert.match(advanced.js[0].code, /window\.__advanced = \"advanced\"/);

    for (const script of [subscription, advanced]) {
      assert.deepStrictEqual(plain(script.excludeMatches), [
        '*://excluded.example/*',
        '*://*.excluded.example/*'
      ]);
    }
  });

  await t.test('rapid repeated toggles converge without duplicate registrations', async () => {
    const storageState = lifecycleStorage(true);
    const harness = loadScriptletEngine(storageState);
    await harness.sandbox.initScriptletEngine();

    for (const enabled of [false, true, false, true]) {
      const oldValue = storageState.config;
      storageState.config = { enabled };
      harness.getChangeListener()({ config: { oldValue, newValue: storageState.config } }, 'local');
    }
    await waitForSync();
    assert.deepStrictEqual(harness.registered.map(script => script.id), ['scriptlet_1', 'user_scriptlet_1']);
    assert.strictEqual(new Set(harness.registered.map(script => script.id)).size, 2);
    assert.strictEqual(harness.duplicateRegistrationAttempts, 0);

    for (const enabled of [false, true, false]) {
      const oldValue = storageState.config;
      storageState.config = { enabled };
      harness.getChangeListener()({ config: { oldValue, newValue: storageState.config } }, 'local');
    }
    await waitForSync();
    assert.deepStrictEqual(harness.registered, []);
    assert.strictEqual(harness.duplicateRegistrationAttempts, 0);
  });

  await t.test('an in-flight active sync drains a newer off request before its callers resolve', async () => {
    const storageState = lifecycleStorage(true);
    const registry = [];
    let releaseRegistration;
    let registrationReached;
    let firstRegistration = true;
    const registrationBlocked = new Promise(resolve => { releaseRegistration = resolve; });
    const reachedRegistration = new Promise(resolve => { registrationReached = resolve; });
    const userScripts = {
      getScripts: async () => registry.slice(),
      unregister: async ({ ids }) => {
        for (const id of ids) {
          const index = registry.findIndex(script => script.id === id);
          if (index !== -1) registry.splice(index, 1);
        }
      },
      register: async scripts => {
        if (firstRegistration) {
          firstRegistration = false;
          registrationReached();
          await registrationBlocked;
        }
        registry.push(...plain(scripts));
      }
    };
    const harness = loadScriptletEngine(storageState, { userScripts });

    const activeSync = harness.sandbox.syncUserScripts();
    await reachedRegistration;
    storageState.config = { enabled: false };
    const offSync = harness.sandbox.syncUserScripts();
    assert.strictEqual(activeSync, offSync);

    releaseRegistration();
    await activeSync;
    assert.deepStrictEqual(registry, []);
  });

  await t.test('FPR and Quiet Console retain their documented master lifecycle', async () => {
    const storageState = lifecycleStorage(true);
    storageState.config = { enabled: true, fingerprintRandomization: true, quietConsole: true };
    const harness = loadScriptletEngine(storageState);
    await harness.sandbox.initScriptletEngine();
    assert.deepStrictEqual(
      harness.registeredContentScripts.map(script => script.id).sort(),
      ['chroma_fpr', 'chroma_quiet_console']
    );

    storageState.config = { enabled: false, fingerprintRandomization: true, quietConsole: true };
    harness.getChangeListener()({
      config: {
        oldValue: { enabled: true, fingerprintRandomization: true, quietConsole: true },
        newValue: storageState.config
      }
    }, 'local');
    await waitForSync();
    assert.deepStrictEqual(harness.registered, []);
    assert.deepStrictEqual(harness.registeredContentScripts, []);

    const oldValue = storageState.config;
    storageState.config = { enabled: true, fingerprintRandomization: true, quietConsole: true };
    harness.getChangeListener()({ config: { oldValue, newValue: storageState.config } }, 'local');
    await waitForSync();
    assert.deepStrictEqual(harness.registered.map(script => script.id), ['scriptlet_1', 'user_scriptlet_1']);
    assert.deepStrictEqual(
      harness.registeredContentScripts.map(script => script.id).sort(),
      ['chroma_fpr', 'chroma_quiet_console']
    );
  });

  await t.test('syncFpr and syncQuietConsole drain queued changes before resolving callers', async () => {
    const storageState = lifecycleStorage(true);
    storageState.config = { enabled: true, fingerprintRandomization: true, quietConsole: true };
    const harness = loadScriptletEngine(storageState);

    let releaseFpr;
    let releaseQuiet;
    let blockFpr = true;
    let blockQuiet = true;
    let fprStarted;
    let quietStarted;
    const fprBlocked = new Promise(resolve => { releaseFpr = resolve; });
    const quietBlocked = new Promise(resolve => { releaseQuiet = resolve; });
    const fprAtRegister = new Promise(resolve => { fprStarted = resolve; });
    const quietAtRegister = new Promise(resolve => { quietStarted = resolve; });

    const origRegister = harness.sandbox.chrome.scripting.registerContentScripts;
    harness.sandbox.chrome.scripting.registerContentScripts = async (scripts) => {
      for (const script of scripts) {
        if (script.id === 'chroma_fpr' && blockFpr) {
          blockFpr = false;
          fprStarted();
          await fprBlocked;
        }
        if (script.id === 'chroma_quiet_console' && blockQuiet) {
          blockQuiet = false;
          quietStarted();
          await quietBlocked;
        }
      }
      return origRegister(scripts);
    };

    const initialSync = harness.sandbox.initScriptletEngine();
    await Promise.all([fprAtRegister, quietAtRegister]);

    const oldConfig = storageState.config;
    storageState.config = { enabled: true, fingerprintRandomization: false, quietConsole: false };
    harness.getChangeListener()({ config: { oldValue: oldConfig, newValue: storageState.config } }, 'local');
    const secondSync = harness.sandbox.initScriptletEngine();

    releaseFpr();
    releaseQuiet();
    await Promise.all([initialSync, secondSync]);

    assert.deepStrictEqual(
      harness.registeredContentScripts.map(script => script.id),
      []
    );
  });
});

test('initScriptletEngine removes any legacy chroma_yahoo_recipe registration and never re-registers it', async () => {
  const waitForSync = () => new Promise(resolve => setImmediate(resolve));
  const storage = { config: { enabled: true }, whitelist: [] };
  const harness = loadScriptletEngine(storage);
  harness.registeredContentScripts.push({
    id: 'chroma_yahoo_recipe',
    js: ['content/recipes.js'],
    matches: ['*://yahoo.com/*', '*://www.yahoo.com/*'],
    world: 'MAIN',
    runAt: 'document_start',
    persistAcrossSessions: true
  });

  await harness.sandbox.initScriptletEngine();
  assert.strictEqual(
    harness.registeredContentScripts.find(script => script.id === 'chroma_yahoo_recipe'),
    undefined,
    'legacy chroma_yahoo_recipe must be unregistered on init'
  );

  storage.whitelist = ['yahoo.com'];
  harness.getChangeListener()({ whitelist: { oldValue: [], newValue: storage.whitelist } }, 'local');
  await waitForSync();
  assert.strictEqual(
    harness.registeredContentScripts.find(script => script.id === 'chroma_yahoo_recipe'),
    undefined,
    'whitelist change must not re-register chroma_yahoo_recipe'
  );

  storage.config = { enabled: false };
  harness.getChangeListener()({ config: { oldValue: { enabled: true }, newValue: storage.config } }, 'local');
  await waitForSync();
  storage.config = { enabled: true };
  harness.getChangeListener()({ config: { oldValue: { enabled: false }, newValue: storage.config } }, 'local');
  await waitForSync();
  assert.strictEqual(
    harness.registeredContentScripts.find(script => script.id === 'chroma_yahoo_recipe'),
    undefined,
    're-enabling master protection must not re-register chroma_yahoo_recipe'
  );
});

test('scriptlet engine userScripts API availability', async (t) => {
  await t.test('missing chrome.userScripts does not throw during init', async () => {
    const { sandbox, registered } = loadScriptletEngine({
      subscriptionScriptletRules: [{ scriptlet: 'set-constant', args: ['foo', 'true'] }],
      whitelist: [],
      config: {},
      fprWhitelist: []
    }, {
      userScripts: undefined
    });

    await assert.doesNotReject(() => sandbox.initScriptletEngine());
    assert.strictEqual(registered.length, 0);
  });

  await t.test('partial chrome.userScripts object is treated as unavailable', async () => {
    let getScriptsCalled = false;
    let registerCalled = false;
    const cases = [
      {
        register: async () => {
          registerCalled = true;
        }
      },
      {
        getScripts: async () => {
          getScriptsCalled = true;
          return [];
        },
        register: async () => {
          registerCalled = true;
        }
      }
    ];

    for (const userScripts of cases) {
      const { sandbox, registered } = loadScriptletEngine({
        subscriptionScriptletRules: [{ scriptlet: 'set-constant', args: ['foo', 'true'] }],
        whitelist: [],
        config: {},
        fprWhitelist: []
      }, { userScripts });

      await assert.doesNotReject(() => sandbox.initScriptletEngine());
      assert.strictEqual(registered.length, 0);
    }

    assert.strictEqual(getScriptsCalled, false);
    assert.strictEqual(registerCalled, false);
  });

  await t.test('syncUserScripts registers stored rules after API becomes available', async () => {
    const { sandbox, registered } = loadScriptletEngine({
      subscriptionScriptletRules: [{ scriptlet: 'set-constant', args: ['foo', 'true'] }],
      whitelist: [],
      config: {},
      fprWhitelist: []
    }, {
      userScripts: undefined
    });

    await sandbox.initScriptletEngine();
    assert.strictEqual(registered.length, 0);

    sandbox.chrome.userScripts = {
      getScripts: async () => [],
      unregister: async () => {},
      register: async scripts => { registered.push(...scripts); }
    };

    await sandbox.syncUserScripts();

    assert.strictEqual(registered.length, 1);
    assert.strictEqual(registered[0].id, 'scriptlet_1');
  });

  await t.test('syncUserScripts reports unavailable and partial registry failures', async () => {
    const unavailable = loadScriptletEngine({
      subscriptionScriptletRules: [{ scriptlet: 'set-constant', args: ['foo', 'true'] }],
      whitelist: [],
      config: {},
      fprWhitelist: []
    }, { userScripts: undefined });

    const unavailableResult = await unavailable.sandbox.syncUserScripts();
    assert.strictEqual(unavailableResult.ok, false);
    assert.strictEqual(unavailableResult.unavailable, true);
    assert.match(unavailableResult.error, /unavailable/i);

    const partial = loadScriptletEngine({
      subscriptionScriptletRules: [{ scriptlet: 'set-constant', args: ['foo', 'true'] }],
      whitelist: [],
      config: {},
      fprWhitelist: []
    }, {
      userScripts: {
        getScripts: async () => [],
        unregister: async () => {},
        register: async () => { throw new Error('registration rejected'); }
      }
    });

    const partialResult = await partial.sandbox.syncUserScripts();
    assert.strictEqual(partialResult.ok, false);
    assert.strictEqual(partialResult.registered, 0);
    assert.strictEqual(partialResult.expected, 1);
  });

  await t.test('recoverUserScriptsIfNeeded only syncs an empty registry with stored rules', async () => {
    const { sandbox, registered } = loadScriptletEngine({
      subscriptionScriptletRules: [{ scriptlet: 'set-constant', args: ['foo', 'true'] }],
      whitelist: [],
      config: {},
      fprWhitelist: []
    });

    const recovered = await sandbox.recoverUserScriptsIfNeeded();

    assert.strictEqual(recovered, true);
    assert.strictEqual(registered.length, 1);
  });

  await t.test('recoverUserScriptsIfNeeded skips an exact healthy registry', async () => {
    const harness = loadScriptletEngine({
      subscriptionScriptletRules: [{ scriptlet: 'set-constant', args: ['foo', 'true'] }],
      whitelist: [],
      config: {},
      fprWhitelist: []
    });
    await harness.sandbox.initScriptletEngine();
    const registerCallCount = harness.userScriptRegisterCalls.length;
    const unregisterCallCount = harness.userScriptUnregisterCalls.length;

    const recovered = await harness.sandbox.recoverUserScriptsIfNeeded();

    assert.strictEqual(recovered, false);
    assert.strictEqual(harness.userScriptRegisterCalls.length, registerCallCount);
    assert.strictEqual(harness.userScriptUnregisterCalls.length, unregisterCallCount);
  });

  await t.test('syncUserScripts clears both scriptletRegistration and userScriptsRecovery on success', async () => {
    const harness = loadScriptletEngine({
      subscriptionScriptletRules: [{ scriptlet: 'set-constant', args: ['foo', 'true'] }],
      whitelist: [],
      config: { enabled: true },
      fprWhitelist: []
    });
    const cleared = [];
    harness.sandbox.clearHealthDiagnostic = async id => { cleared.push(id); };

    const result = await harness.sandbox.syncUserScripts();

    assert.strictEqual(result.ok, true);
    assert.deepStrictEqual(cleared, ['scriptletRegistration', 'userScriptsRecovery']);
  });
});

test('fingerprint randomization language normalization', async (t) => {
  await t.test('does not create page-visible storage artifacts', () => {
    const sandbox = runFingerprintRandomization();

    assert.deepStrictEqual(sandbox.__storageAccesses, []);
  });

  await t.test('uses full hostname instead of rough public suffix collapsing', () => {
    const first = runFingerprintRandomization({ hostname: 'shop.example.co.uk', exposeSeedForTest: true });
    const second = runFingerprintRandomization({ hostname: 'news.other.co.uk', exposeSeedForTest: true });

    assert.strictEqual(first.__chromaFprTestSeedScope, 'shop.example.co.uk');
    assert.strictEqual(second.__chromaFprTestSeedScope, 'news.other.co.uk');
    assert.notStrictEqual(first.__chromaFprTestSeed, second.__chromaFprTestSeed);
  });

  await t.test('rotates the seed when a fresh document salt is generated', () => {
    const first = runFingerprintRandomization({
      hostname: 'shop.example.com',
      saltBytes: [1, 2, 3, 4, 5, 6, 7, 8],
      exposeSeedForTest: true
    });
    const second = runFingerprintRandomization({
      hostname: 'shop.example.com',
      saltBytes: [8, 7, 6, 5, 4, 3, 2, 1],
      exposeSeedForTest: true
    });

    assert.strictEqual(first.__chromaFprTestSeedScope, 'shop.example.com');
    assert.strictEqual(second.__chromaFprTestSeedScope, 'shop.example.com');
    assert.notStrictEqual(first.__chromaFprTestSeed, second.__chromaFprTestSeed);
  });

  await t.test('does not hard-spoof WebGL vendor or renderer values', () => {
    assert.doesNotMatch(fingerprintRandomizationCode, /SPOOFED_VENDOR|SPOOFED_RENDERER|UNMASKED_VENDOR_WEBGL|UNMASKED_RENDERER_WEBGL/);
    assert.doesNotMatch(fingerprintRandomizationCode, /Google Inc\. \(Intel\)|ANGLE \(Intel/);
    assert.doesNotMatch(fingerprintRandomizationCode, /replaceProtoMethod\(GL[12]\.prototype, 'getParameter'/);
  });

  await t.test('reports the top preferred language plus base language', () => {
    const sandbox = runFingerprintRandomization({
      language: 'EN_us',
      languages: ['EN_us', 'ko-KR', 'es-ES']
    });

    assert.strictEqual(vm.runInContext('navigator.language', sandbox), 'en-US');
    assert.deepStrictEqual(plain(vm.runInContext('navigator.languages', sandbox)), ['en-US', 'en']);
    assert.strictEqual(vm.runInContext('Object.isFrozen(navigator.languages)', sandbox), true);
  });

  await t.test('preserves Function.prototype.toString identity across self-inspection', () => {
    const sandbox = runFingerprintRandomization();

    assert.strictEqual(
      vm.runInContext('Function.prototype.toString.call(Function.prototype.toString)', sandbox),
      'function toString() { [native code] }'
    );
    assert.strictEqual(
      vm.runInContext('Function.prototype.toString.toString()', sandbox),
      'function toString() { [native code] }'
    );
  });

  await t.test('keeps single base-language preferences collapsed to one value', () => {
    const sandbox = runFingerprintRandomization({
      language: 'fr',
      languages: ['fr', 'en-US']
    });

    assert.strictEqual(vm.runInContext('navigator.language', sandbox), 'fr');
    assert.deepStrictEqual(plain(vm.runInContext('navigator.languages', sandbox)), ['fr']);
  });
});

test('protectStylesheets preserves real stylesheets while allowing removal of empty probe elements', () => {
  const { JSDOM } = require('jsdom');
  const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
    url: 'https://www.allrecipes.com/'
  });
  const { window } = dom;
  const { document } = window;

  const sandbox = {
    window,
    document,
    Node: window.Node,
    Element: window.Element,
    console,
    Array
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(libCode, sandbox);
  vm.runInContext('protectStylesheets()', sandbox);

  const probeLink = document.createElement('link');
  probeLink.setAttribute('rel', 'stylesheet');
  probeLink.setAttribute('type', 'text/css');
  document.head.appendChild(probeLink);
  probeLink.remove();
  assert.strictEqual(document.head.contains(probeLink), false, 'empty probe <link rel="stylesheet"> without href should be removable');

  const emptyStyle = document.createElement('style');
  document.head.appendChild(emptyStyle);
  document.head.removeChild(emptyStyle);
  assert.strictEqual(document.head.contains(emptyStyle), false, 'empty probe <style> should be removable');

  const realLink = document.createElement('link');
  realLink.setAttribute('rel', 'stylesheet');
  realLink.setAttribute('href', 'https://www.allrecipes.com/static/site.css');
  document.head.appendChild(realLink);
  realLink.remove();
  assert.strictEqual(document.head.contains(realLink), true, 'real <link rel="stylesheet" href="..."> must stay protected');
  document.head.removeChild(realLink);
  assert.strictEqual(document.head.contains(realLink), true, 'removeChild must also preserve real stylesheet links');

  const realStyle = document.createElement('style');
  realStyle.textContent = 'body { color: #111; }';
  document.head.appendChild(realStyle);
  realStyle.remove();
  assert.strictEqual(document.head.contains(realStyle), true, 'non-empty <style> must stay protected');
  document.head.replaceChildren();
  assert.strictEqual(document.head.contains(realLink), true);
  assert.strictEqual(document.head.contains(realStyle), true);
});

test('Bug 8 scriptlet stealth and determinism regressions', async (t) => {
  await t.test('abort-on-property-read does not leave enumerable properties for absent parents', () => {
    const sandbox = runScriptlet('abortOnPropertyRead', ['absentNs.detect']);
    assert.strictEqual(Object.keys(sandbox).includes('absentNs'), false);
    assert.strictEqual(vm.runInContext('Object.getOwnPropertyDescriptor(window, "absentNs").enumerable', sandbox), false);
    vm.runInContext('window.absentNs = {}', sandbox);
    assert.throws(() => vm.runInContext('window.absentNs.detect', sandbox), /ReferenceError/);
  });

  await t.test('set-constant keeps empty string values as empty string instead of 0', () => {
    const sandbox = runScriptlet('setConstant', ['emptyFlag', '']);
    assert.strictEqual(vm.runInContext('window.emptyFlag', sandbox), '');
  });

  await t.test('prevent-fetch matches URL objects and cloaks Function.prototype.toString without own .toString', async () => {
    let called = false;
    const win = makeWindow();
    win.URL = URL;
    win.fetch = function fetch() { called = true; return Promise.resolve({ ok: true }); };
    const sandbox = runScriptlet('preventFetch', ['blocked.example'], win);
    const res = await vm.runInContext('window.fetch(new URL("https://blocked.example/beacon"))', sandbox);
    assert.strictEqual(called, false);
    assert.strictEqual(res.status, 200);
    assert.strictEqual(vm.runInContext('Object.prototype.hasOwnProperty.call(window.fetch, "toString")', sandbox), false);
    assert.match(vm.runInContext('Function.prototype.toString.call(window.fetch)', sandbox), /function fetch/);
  });

  await t.test('prevent-xhr preserves constructor/prototype identity, cloaks methods, and suppresses blocked setRequestHeader', () => {
    const opened = [];
    const sent = [];
    const headers = [];
    class BaseXHR {
      constructor() {
        this.readyState = 0;
      }
      open(_m, u) {
        this.readyState = 1;
        opened.push(u);
      }
      setRequestHeader(k, v) {
        if (this.readyState !== 1) throw new Error('InvalidStateError');
        headers.push([k, v]);
      }
      send() {
        sent.push(true);
      }
    }
    const sandbox = runScriptlet('preventXhr', ['/ads/'], { XMLHttpRequest: BaseXHR });
    const checks = vm.runInContext(`(() => {
      const xhr = new window.XMLHttpRequest();
      const ctorOk = xhr.constructor === window.XMLHttpRequest;
      const instOk = xhr instanceof window.XMLHttpRequest;
      const hasOwnOpen = Object.prototype.hasOwnProperty.call(xhr, 'open');
      const hasOwnSend = Object.prototype.hasOwnProperty.call(xhr, 'send');
      const protoOpenStr = Function.prototype.toString.call(window.XMLHttpRequest.prototype.open);
      xhr.open('GET', 'https://example.com/ads/px');
      xhr.setRequestHeader('X-Ad', '1');
      xhr.send();
      xhr.open('GET', 'https://example.com/api/ok');
      xhr.setRequestHeader('X-Ok', '2');
      xhr.send();
      return { ctorOk, instOk, hasOwnOpen, hasOwnSend, protoOpenStr };
    })()`, sandbox);
    assert.strictEqual(checks.ctorOk, true);
    assert.strictEqual(checks.instOk, true);
    assert.strictEqual(checks.hasOwnOpen, false);
    assert.strictEqual(checks.hasOwnSend, false);
    assert.match(checks.protoOpenStr, /open\(/);
    assert.deepStrictEqual(opened, ['https://example.com/api/ok']);
    assert.deepStrictEqual(headers, [['X-Ok', '2']]);
    assert.deepStrictEqual(sent, [true]);
  });

  await t.test('protectStylesheets keeps prototype descriptors configurable and writable', () => {
    const { JSDOM } = require('jsdom');
    const dom = new JSDOM('<!doctype html><html><head></head><body></body></html>', {
      url: 'https://www.allrecipes.com/'
    });
    const { window } = dom;
    const sandbox = {
      window,
      document: window.document,
      Node: window.Node,
      Element: window.Element,
      console,
      Array
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(libCode, sandbox);
    vm.runInContext('protectStylesheets()', sandbox);

    for (const [proto, prop] of [
      [window.Node.prototype, 'removeChild'],
      [window.Element.prototype, 'remove'],
      [window.Element.prototype, 'replaceChildren']
    ]) {
      const desc = Object.getOwnPropertyDescriptor(proto, prop);
      assert.strictEqual(desc.configurable, true);
      assert.strictEqual(desc.writable, true);
    }
  });

  await t.test('replace-node-text with wildcard updates text nodes without wiping DOM elements', () => {
    const { JSDOM } = require('jsdom');
    const dom = new JSDOM('<!doctype html><html><head><title>ad_title</title></head><body><div id="wrap"><span>ad_banner</span><button id="keep">OK</button></div></body></html>');
    const { window } = dom;
    const sandbox = {
      window,
      document: window.document,
      NodeFilter: window.NodeFilter,
      MutationObserver: window.MutationObserver,
      console,
      setTimeout: (fn) => { fn(); return 1; }
    };
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(libCode, sandbox);
    vm.runInContext('replaceNodeText(["*", "ad_banner", "clean"])', sandbox);

    assert.ok(window.document.head);
    assert.ok(window.document.body);
    assert.ok(window.document.getElementById('keep'));
    assert.strictEqual(window.document.querySelector('#wrap span').textContent, 'clean');
  });

  await t.test('fingerprintRandomization does not drift AudioBuffer channel data across repeated reads', () => {
    const sandbox = {
      console,
      location: { hostname: 'audio.example.com' },
      crypto: {
        getRandomValues: buf => {
          for (let i = 0; i < buf.length; i++) buf[i] = (i + 3) & 0xff;
          return buf;
        }
      },
      Uint8Array,
      Uint8ClampedArray
    };
    sandbox.self = sandbox;
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(`
      class AudioBuffer {
        constructor() { this._channels = [new Float32Array(2048), new Float32Array(2048)]; }
        getChannelData(ch = 0) { return this._channels[ch | 0]; }
        copyFromChannel(dest, ch = 0) { dest.set(this._channels[ch | 0].subarray(0, dest.length)); }
      }
      self.AudioBuffer = AudioBuffer;
    `, sandbox);
    vm.runInContext(fingerprintRandomizationCode, sandbox);

    const results = vm.runInContext(`(() => {
      const ab = new AudioBuffer();
      const first = Array.from(ab.getChannelData(0));
      const second = Array.from(ab.getChannelData(0));
      const copy0 = new Float32Array(2048);
      ab.copyFromChannel(copy0, 0);
      const copy1 = new Float32Array(2048);
      ab.copyFromChannel(copy1, 1);

      const fresh = new AudioBuffer();
      const freshCopy = new Float32Array(2048);
      fresh.copyFromChannel(freshCopy, 0);
      const freshDirect = Array.from(fresh.getChannelData(0));

      return {
        nonZero: first.some(v => v !== 0),
        drift: first.some((v, i) => v !== second[i]),
        copy0Mismatch: first.some((v, i) => v !== copy0[i]),
        copy1Farbled: Array.from(copy1).some(v => v !== 0),
        copy1Matches: first.every((v, i) => v === copy1[i]),
        freshFarbled: Array.from(freshCopy).some(v => v !== 0),
        freshMatches: freshDirect.every((v, i) => v === freshCopy[i])
      };
    })()`, sandbox);
    assert.strictEqual(results.nonZero, true);
    assert.strictEqual(results.drift, false);
    assert.strictEqual(results.copy0Mismatch, false);
    assert.strictEqual(results.copy1Farbled, true);
    assert.strictEqual(results.copy1Matches, true);
    assert.strictEqual(results.freshFarbled, true);
    assert.strictEqual(results.freshMatches, true);
  });

  await t.test('fingerprintRandomization farbles Canvas 2D pixels deterministically and restores after encoding', () => {
    function makeCanvasSandbox(saltBytes) {
      const backing = new Uint8ClampedArray(64 * 4);
      for (let i = 0; i < backing.length; i++) backing[i] = (i * 17 + 5) & 255;
      const original = new Uint8ClampedArray(backing);
      const encodedSnapshots = [];

      const sandbox = {
        console,
        location: { hostname: 'canvas.example.com' },
        crypto: {
          getRandomValues: buf => {
            for (let i = 0; i < buf.length; i++) buf[i] = saltBytes[i % saltBytes.length];
            return buf;
          }
        },
        Uint8Array,
        Uint8ClampedArray
      };
      sandbox.self = sandbox;
      sandbox.window = sandbox;
      sandbox.globalThis = sandbox;
      vm.createContext(sandbox);
      sandbox.__backing = backing;
      sandbox.__encodedSnapshots = encodedSnapshots;
      vm.runInContext(`
        class CanvasRenderingContext2D {
          getImageData(_x, _y, w, h) {
            return { width: w, height: h, data: new Uint8ClampedArray(self.__backing) };
          }
          putImageData(img) {
            self.__backing.set(img.data);
          }
        }
        const sharedCtx = new CanvasRenderingContext2D();
        class HTMLCanvasElement {
          constructor() { this.width = 64; this.height = 1; }
          getContext(type) { return type === '2d' ? sharedCtx : null; }
          toDataURL() {
            const snap = Array.from(self.__backing);
            self.__encodedSnapshots.push(snap);
            return snap.join(',');
          }
        }
        self.CanvasRenderingContext2D = CanvasRenderingContext2D;
        self.HTMLCanvasElement = HTMLCanvasElement;
      `, sandbox);
      vm.runInContext(fingerprintRandomizationCode, sandbox);
      return { sandbox, backing, original, encodedSnapshots };
    }

    const first = makeCanvasSandbox([1, 2, 3, 4, 5, 6, 7, 8]);
    const read1 = vm.runInContext('Array.from(new HTMLCanvasElement().getContext("2d").getImageData(0, 0, 64, 1).data)', first.sandbox);
    const read2 = vm.runInContext('Array.from(new HTMLCanvasElement().getContext("2d").getImageData(0, 0, 64, 1).data)', first.sandbox);

    assert.deepStrictEqual(read1, read2);
    let rgbDiffs = 0;
    for (let i = 0; i < first.original.length; i++) {
      if ((i & 3) === 3) {
        assert.strictEqual(read1[i], first.original[i], 'alpha channel must remain untouched');
      } else {
        const delta = read1[i] ^ first.original[i];
        assert.ok(delta === 0 || delta === 1, 'RGB perturbation must be at most 1 LSB');
        if (delta === 1) rgbDiffs++;
      }
    }
    assert.ok(rgbDiffs > 0, 'Canvas 2D getImageData must perturb at least one RGB byte');

    const encoded1 = vm.runInContext('new HTMLCanvasElement().toDataURL()', first.sandbox);
    const encoded2 = vm.runInContext('new HTMLCanvasElement().toDataURL()', first.sandbox);
    assert.strictEqual(encoded1, encoded2);
    assert.deepStrictEqual(first.encodedSnapshots[0], read1);
    assert.deepStrictEqual(Array.from(first.backing), Array.from(first.original), 'canvas backing buffer must be restored after encoding');

    const second = makeCanvasSandbox([8, 7, 6, 5, 4, 3, 2, 1]);
    const otherRead = vm.runInContext('Array.from(new HTMLCanvasElement().getContext("2d").getImageData(0, 0, 64, 1).data)', second.sandbox);
    assert.notDeepStrictEqual(otherRead, read1);
  });

  await t.test('fingerprintRandomization consumes and deletes __CHROMA_QUIET_CONSOLE__ while keeping warnings quiet', () => {
    const quietFlagCode = fs.readFileSync(
      path.join(__dirname, '..', 'extension', 'scriptlets', 'fingerprintConsoleQuiet.js'),
      'utf8'
    );
    const warnings = [];
    const sandbox = {
      console: { warn: (...args) => warnings.push(args) },
      location: { hostname: 'quiet.example.com' },
      crypto: { getRandomValues: buf => buf.fill(7) },
      Uint8Array,
      Uint8ClampedArray
    };
    sandbox.self = sandbox;
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);

    vm.runInContext(quietFlagCode, sandbox);
    assert.strictEqual(vm.runInContext('Object.keys(self).includes("__CHROMA_QUIET_CONSOLE__")', sandbox), false);
    assert.strictEqual(vm.runInContext('self.__CHROMA_QUIET_CONSOLE__', sandbox), true);

    // Navigator is intentionally absent so the navigator vector hits warn(), verifying quietConsole still suppresses it.
    vm.runInContext(fingerprintRandomizationCode, sandbox);
    assert.strictEqual(warnings.length, 0);
    assert.strictEqual(vm.runInContext('"__CHROMA_QUIET_CONSOLE__" in self', sandbox), false);
    assert.strictEqual(vm.runInContext('Object.getOwnPropertyDescriptor(self, "__CHROMA_QUIET_CONSOLE__")', sandbox), undefined);
  });

  await t.test('fingerprintRandomization preserves blank/solid canary canvases and keeps sub-rect getImageData coordinate-consistent', () => {
    function make2DGridSandbox(width, height, pixelInit, saltBytes) {
      const backing = new Uint8ClampedArray(width * height * 4);
      pixelInit(backing, width, height);
      const original = new Uint8ClampedArray(backing);
      let putCount = 0;

      const sandbox = {
        console: { warn() {} },
        location: { hostname: 'canary.example.com' },
        crypto: {
          getRandomValues: buf => {
            for (let i = 0; i < buf.length; i++) buf[i] = saltBytes[i % saltBytes.length];
            return buf;
          }
        },
        Uint8Array,
        Uint8ClampedArray
      };
      sandbox.self = sandbox;
      sandbox.window = sandbox;
      sandbox.globalThis = sandbox;
      vm.createContext(sandbox);
      sandbox.__backing = backing;
      sandbox.__width = width;
      sandbox.__height = height;
      sandbox.__bumpPut = () => { putCount++; };
      vm.runInContext(`
        class CanvasRenderingContext2D {
          getImageData(sx, sy, sw, sh) {
            let x0 = sx | 0, y0 = sy | 0;
            let w = sw | 0, h = sh | 0;
            if (w < 0) { x0 += w; w = -w; }
            if (h < 0) { y0 += h; h = -h; }
            const out = new Uint8ClampedArray(w * h * 4);
            for (let y = 0; y < h; y++) {
              for (let x = 0; x < w; x++) {
                const gx = x0 + x, gy = y0 + y;
                if (gx < 0 || gy < 0 || gx >= self.__width || gy >= self.__height) continue;
                const src = (gy * self.__width + gx) * 4;
                const dst = (y * w + x) * 4;
                out[dst] = self.__backing[src];
                out[dst + 1] = self.__backing[src + 1];
                out[dst + 2] = self.__backing[src + 2];
                out[dst + 3] = self.__backing[src + 3];
              }
            }
            return { width: w, height: h, data: out };
          }
          putImageData(img) {
            self.__bumpPut();
            self.__backing.set(img.data);
          }
        }
        const sharedCtx = new CanvasRenderingContext2D();
        class HTMLCanvasElement {
          constructor() { this.width = self.__width; this.height = self.__height; }
          getContext(type) { return type === '2d' ? sharedCtx : null; }
          toDataURL() { return Array.from(self.__backing).join(','); }
        }
        self.CanvasRenderingContext2D = CanvasRenderingContext2D;
        self.HTMLCanvasElement = HTMLCanvasElement;
      `, sandbox);
      vm.runInContext(fingerprintRandomizationCode, sandbox);
      return { sandbox, backing, original, getPutCount: () => putCount };
    }

    // 1. Blank (fully transparent) canvas: untouched and skips putImageData.
    const blank = make2DGridSandbox(16, 16, () => {}, [1, 2, 3, 4, 5, 6, 7, 8]);
    const blankImg = plain(vm.runInContext('Array.from(new HTMLCanvasElement().getContext("2d").getImageData(0, 0, 16, 16).data)', blank.sandbox));
    assert.deepStrictEqual(blankImg, Array.from(blank.original));
    assert.strictEqual(vm.runInContext('new HTMLCanvasElement().toDataURL()', blank.sandbox), Array.from(blank.original).join(','));
    assert.strictEqual(blank.getPutCount(), 0);

    // 2. Solid opaque canary canvas: untouched and skips putImageData.
    const solid = make2DGridSandbox(16, 16, (buf) => {
      for (let i = 0; i < buf.length; i += 4) {
        buf[i] = 200; buf[i + 1] = 100; buf[i + 2] = 50; buf[i + 3] = 255;
      }
    }, [1, 2, 3, 4, 5, 6, 7, 8]);
    const solidImg = plain(vm.runInContext('Array.from(new HTMLCanvasElement().getContext("2d").getImageData(0, 0, 16, 16).data)', solid.sandbox));
    assert.deepStrictEqual(solidImg, Array.from(solid.original));
    assert.strictEqual(vm.runInContext('new HTMLCanvasElement().toDataURL()', solid.sandbox), Array.from(solid.original).join(','));
    assert.strictEqual(solid.getPutCount(), 0);

    // 3. Textured region inside transparent canvas: transparent pixels stay exact,
    // edge pixels farble, and overlapping sub-rect reads (including negative sw/sh)
    // match the full-canvas read pixel-for-pixel in the interior.
    const mixed = make2DGridSandbox(32, 32, (buf, w, h) => {
      for (let y = 8; y < 24; y++) {
        for (let x = 8; x < 24; x++) {
          const o = (y * w + x) * 4;
          buf[o] = (x * 11 + y * 7) & 255;
          buf[o + 1] = (x * 5 + y * 13) & 255;
          buf[o + 2] = (x * 3 + y * 17) & 255;
          buf[o + 3] = 255;
        }
      }
    }, [9, 8, 7, 6, 5, 4, 3, 2]);
    const full = plain(vm.runInContext('Array.from(new HTMLCanvasElement().getContext("2d").getImageData(0, 0, 32, 32).data)', mixed.sandbox));
    const sub = plain(vm.runInContext('Array.from(new HTMLCanvasElement().getContext("2d").getImageData(6, 6, 20, 20).data)', mixed.sandbox));
    const negSub = plain(vm.runInContext('Array.from(new HTMLCanvasElement().getContext("2d").getImageData(26, 26, -20, -20).data)', mixed.sandbox));

    assert.deepStrictEqual(sub, negSub, 'negative sw/sh sub-rect must match equivalent positive sub-rect');

    let texturedFlips = 0;
    for (let y = 0; y < 32; y++) {
      for (let x = 0; x < 32; x++) {
        const o = (y * 32 + x) * 4;
        if (mixed.original[o + 3] === 0) {
          assert.deepStrictEqual(full.slice(o, o + 4), [0, 0, 0, 0], 'transparent pixels must stay untouched');
        } else if (full[o] !== mixed.original[o] || full[o + 1] !== mixed.original[o + 1] || full[o + 2] !== mixed.original[o + 2]) {
          texturedFlips++;
        }
      }
    }
    assert.ok(texturedFlips > 0, 'textured canvas region must be farbled');

    for (let y = 8; y < 24; y++) {
      for (let x = 8; x < 24; x++) {
        const fo = (y * 32 + x) * 4;
        const so = ((y - 6) * 20 + (x - 6)) * 4;
        assert.deepStrictEqual(
          sub.slice(so, so + 4),
          full.slice(fo, fo + 4),
          `sub-rect pixel (${x},${y}) must match full-canvas read`
        );
      }
    }
  });

  await t.test('fingerprintRandomization farbles WebGL canvas exports via detached 2D staging without mutating source', async () => {
    function makeWebGLCanvasSandbox(saltBytes, { solid = false, tainted = false } = {}) {
      const width = 32;
      const height = 16;
      const sourcePixels = new Uint8ClampedArray(width * height * 4);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const o = (y * width + x) * 4;
          if (solid) {
            sourcePixels[o] = 120; sourcePixels[o + 1] = 120; sourcePixels[o + 2] = 120; sourcePixels[o + 3] = 255;
          } else {
            sourcePixels[o] = (x * 9 + y * 5) & 255;
            sourcePixels[o + 1] = (x * 7 + y * 11) & 255;
            sourcePixels[o + 2] = (x * 13 + y * 3) & 255;
            sourcePixels[o + 3] = 255;
          }
        }
      }
      const originalSource = new Uint8ClampedArray(sourcePixels);
      const blobCalls = [];

      const sandbox = {
        console: { warn() {} },
        location: { hostname: 'webgl-export.example.com' },
        crypto: {
          getRandomValues: buf => {
            for (let i = 0; i < buf.length; i++) buf[i] = saltBytes[i % saltBytes.length];
            return buf;
          }
        },
        Uint8Array,
        Uint8ClampedArray
      };
      sandbox.self = sandbox;
      sandbox.window = sandbox;
      sandbox.globalThis = sandbox;
      vm.createContext(sandbox);
      sandbox.__sourcePixels = sourcePixels;
      sandbox.__tainted = tainted;
      sandbox.__blobCalls = blobCalls;
      vm.runInContext(`
        class CanvasRenderingContext2D {
          constructor(canvas) { this._canvas = canvas; }
          drawImage(src) {
            this._canvas._pixels = new Uint8ClampedArray(src._pixels);
            this._canvas._tainted = !!src._tainted;
          }
          getImageData(_x, _y, w, h) {
            if (this._canvas._tainted) throw new Error('SecurityError: tainted');
            return { width: w, height: h, data: new Uint8ClampedArray(this._canvas._pixels) };
          }
          putImageData(img) {
            this._canvas._pixels = new Uint8ClampedArray(img.data);
          }
        }
        class HTMLCanvasElement {
          constructor(mode = '2d', w = 32, h = 16) {
            this._mode = mode;
            this.width = w;
            this.height = h;
            this._tainted = mode === 'webgl' ? self.__tainted : false;
            this._pixels = mode === 'webgl'
              ? new Uint8ClampedArray(self.__sourcePixels)
              : new Uint8ClampedArray(w * h * 4);
            this._ctx2d = mode === '2d' ? new CanvasRenderingContext2D(this) : null;
          }
          getContext(type) {
            if (type === '2d') return this._mode === '2d' ? this._ctx2d : null;
            if (type === 'webgl') return this._mode === 'webgl' ? { isWebGL: true } : null;
            return null;
          }
          toDataURL(type = 'image/png', quality) {
            if (this._tainted) throw new Error('SecurityError: native toDataURL');
            return type + ':' + String(quality ?? '') + ':' + Array.from(this._pixels).join(',');
          }
          toBlob(cb, type = 'image/png', quality) {
            self.__blobCalls.push({ type, quality, mode: this._mode });
            cb({ type, pixels: Array.from(this._pixels) });
          }
        }
        class OffscreenCanvasRenderingContext2D extends CanvasRenderingContext2D {}
        class OffscreenCanvas {
          constructor(w = 32, h = 16, mode = '2d') {
            this._mode = mode;
            this.width = w;
            this.height = h;
            this._pixels = mode === 'webgl2'
              ? new Uint8ClampedArray(self.__sourcePixels)
              : new Uint8ClampedArray(w * h * 4);
            this._ctx2d = mode === '2d' ? new OffscreenCanvasRenderingContext2D(this) : null;
          }
          getContext(type) {
            if (type === '2d') return this._mode === '2d' ? this._ctx2d : null;
            if (type === 'webgl2') return this._mode === 'webgl2' ? { isWebGL2: true } : null;
            return null;
          }
          convertToBlob(opts = {}) {
            return Promise.resolve({ type: opts.type || 'image/png', pixels: Array.from(this._pixels) });
          }
        }
        class Document {
          createElement(tag) {
            if (tag === 'canvas') return new HTMLCanvasElement('2d', 0, 0);
            throw new Error('unexpected tag ' + tag);
          }
        }
        self.CanvasRenderingContext2D = CanvasRenderingContext2D;
        self.HTMLCanvasElement = HTMLCanvasElement;
        self.OffscreenCanvasRenderingContext2D = OffscreenCanvasRenderingContext2D;
        self.OffscreenCanvas = OffscreenCanvas;
        self.Document = Document;
        self.document = new Document();
      `, sandbox);
      vm.runInContext(fingerprintRandomizationCode, sandbox);
      return { sandbox, originalSource, blobCalls };
    }

    const run1 = makeWebGLCanvasSandbox([1, 2, 3, 4, 5, 6, 7, 8]);
    const out1a = vm.runInContext('new HTMLCanvasElement("webgl").toDataURL("image/webp", 0.8)', run1.sandbox);
    const out1b = vm.runInContext('new HTMLCanvasElement("webgl").toDataURL("image/webp", 0.8)', run1.sandbox);
    const rawExpected = 'image/webp:0.8:' + Array.from(run1.originalSource).join(',');

    assert.strictEqual(out1a, out1b, 'WebGL toDataURL must be deterministic within the same document');
    assert.notStrictEqual(out1a, rawExpected, 'WebGL toDataURL must farble rendered pixels');

    // Source WebGL canvas pixel buffer must remain untouched.
    const webglCanvasCheck = plain(vm.runInContext(`(() => {
      const c = new HTMLCanvasElement('webgl');
      c.toDataURL();
      return Array.from(c._pixels);
    })()`, run1.sandbox));
    assert.deepStrictEqual(webglCanvasCheck, Array.from(run1.originalSource));

    // toBlob forwards type/quality and runs against the detached 2D staging canvas.
    let blobResult = null;
    run1.sandbox.__captureBlob = b => { blobResult = plain(b); };
    vm.runInContext('new HTMLCanvasElement("webgl").toBlob(self.__captureBlob, "image/jpeg", 0.9)', run1.sandbox);
    assert.deepStrictEqual(plain(run1.blobCalls[0]), { type: 'image/jpeg', quality: 0.9, mode: '2d' });
    assert.notDeepStrictEqual(blobResult.pixels, Array.from(run1.originalSource));

    // OffscreenCanvas WebGL2 convertToBlob also stages and farbles cleanly.
    const offBlob1 = plain(await vm.runInContext('new OffscreenCanvas(32, 16, "webgl2").convertToBlob({ type: "image/png" })', run1.sandbox));
    assert.notDeepStrictEqual(offBlob1.pixels, Array.from(run1.originalSource));

    // Fresh document salt rotates both HTMLCanvasElement and OffscreenCanvas WebGL exports.
    const run2 = makeWebGLCanvasSandbox([8, 7, 6, 5, 4, 3, 2, 1]);
    const out2 = vm.runInContext('new HTMLCanvasElement("webgl").toDataURL("image/webp", 0.8)', run2.sandbox);
    const offBlob2 = plain(await vm.runInContext('new OffscreenCanvas(32, 16, "webgl2").convertToBlob({ type: "image/png" })', run2.sandbox));
    assert.notStrictEqual(out2, out1a, 'WebGL toDataURL must rotate on fresh document salt');
    assert.notDeepStrictEqual(offBlob2.pixels, offBlob1.pixels, 'OffscreenCanvas WebGL convertToBlob must rotate on fresh salt');

    // Solid-color WebGL canvas passes through untouched.
    const solidRun = makeWebGLCanvasSandbox([1, 2, 3, 4, 5, 6, 7, 8], { solid: true });
    assert.strictEqual(
      vm.runInContext('new HTMLCanvasElement("webgl").toDataURL("image/png")', solidRun.sandbox),
      'image/png::' + Array.from(solidRun.originalSource).join(',')
    );

    // Tainted WebGL canvas falls back so the authentic native SecurityError is thrown.
    const taintedRun = makeWebGLCanvasSandbox([1, 2, 3, 4, 5, 6, 7, 8], { tainted: true });
    assert.throws(
      () => vm.runInContext('new HTMLCanvasElement("webgl").toDataURL()', taintedRun.sandbox),
      /SecurityError: native toDataURL/
    );
  });

  await t.test('fingerprintRandomization neutralizes high-entropy userAgentData hints in place while preserving coarse UA fields', async () => {
    const sandbox = {
      console,
      location: { hostname: 'uach.example.com' },
      crypto: { getRandomValues: buf => buf.fill(5) },
      Uint8Array,
      Uint8ClampedArray
    };
    sandbox.self = sandbox;
    sandbox.window = sandbox;
    sandbox.globalThis = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(`
      class NavigatorUAData {
        getHighEntropyValues(hints) {
          const all = {
            brands: [
              { brand: 'Chromium', version: '158' },
              { brand: 'Not.A/Brand', version: '24' },
              { brand: 'Google Chrome', version: '158' }
            ],
            mobile: false,
            platform: 'Windows',
            architecture: 'x86',
            bitness: '64',
            model: 'Surface Pro 9',
            platformVersion: '19.0.0',
            wow64: true,
            formFactors: ['Desktop'],
            formFactor: 'Desktop',
            uaFullVersion: '158.0.7999.42',
            fullVersionList: [
              { brand: 'Chromium', version: '158.0.7999.42' },
              { brand: 'Not.A/Brand', version: '24.0.0.0' },
              { brand: 'Google Chrome', version: '158.0.7999.42' }
            ]
          };
          const out = { brands: all.brands, mobile: all.mobile, platform: all.platform };
          for (const h of hints) {
            if (Object.prototype.hasOwnProperty.call(all, h)) out[h] = all[h];
          }
          return Promise.resolve(out);
        }
      }
      class Navigator {
        constructor() { this._uad = new NavigatorUAData(); }
        get userAgentData() { return this._uad; }
        get hardwareConcurrency() { return 16; }
        get deviceMemory() { return 32; }
        get language() { return 'en-US'; }
        get languages() { return ['en-US', 'en']; }
      }
      self.Navigator = Navigator;
      self.navigator = new Navigator();
    `, sandbox);
    vm.runInContext(fingerprintRandomizationCode, sandbox);

    const fullRes = plain(await vm.runInContext(
      `navigator.userAgentData.getHighEntropyValues([
        'architecture', 'bitness', 'model', 'platformVersion',
        'wow64', 'formFactors', 'formFactor', 'uaFullVersion', 'fullVersionList'
      ])`,
      sandbox
    ));

    assert.strictEqual(fullRes.architecture, 'x86', 'coarse architecture already in UA must be preserved');
    assert.strictEqual(fullRes.bitness, '64', 'coarse bitness already in UA must be preserved');
    assert.strictEqual(fullRes.model, '');
    assert.strictEqual(fullRes.platformVersion, '');
    assert.strictEqual(fullRes.wow64, false);
    assert.deepStrictEqual(fullRes.formFactors, []);
    assert.strictEqual(fullRes.formFactor, '');
    assert.strictEqual(fullRes.uaFullVersion, '158.0.0.0');
    assert.deepStrictEqual(fullRes.fullVersionList, [
      { brand: 'Chromium', version: '158.0.0.0' },
      { brand: 'Not.A/Brand', version: '24.0.0.0' },
      { brand: 'Google Chrome', version: '158.0.0.0' }
    ]);

    // Subset request must not inject unrequested keys.
    const subsetRes = plain(await vm.runInContext(
      `navigator.userAgentData.getHighEntropyValues(['architecture'])`,
      sandbox
    ));
    assert.strictEqual(subsetRes.architecture, 'x86');
    assert.strictEqual('model' in subsetRes, false);
    assert.strictEqual('platformVersion' in subsetRes, false);
    assert.strictEqual('formFactors' in subsetRes, false);
    assert.strictEqual('fullVersionList' in subsetRes, false);

    // Native toString camouflage stays intact.
    assert.match(
      vm.runInContext('Function.prototype.toString.call(navigator.userAgentData.getHighEntropyValues)', sandbox),
      /getHighEntropyValues/
    );
  });

  await t.test('fingerprintRandomization propagates same seed to same-origin child iframes without double-patching or breaking cross-origin frames', () => {
    function makeRealmSandbox(saltBytes, hostname = 'frames.example.com') {
      const width = 32;
      const height = 8;
      const backing = new Uint8ClampedArray(width * height * 4);
      for (let i = 0; i < backing.length; i++) backing[i] = (i * 19 + 11) & 255;

      const sandbox = {
        console: { warn() {} },
        location: { hostname },
        crypto: {
          getRandomValues: buf => {
            for (let i = 0; i < buf.length; i++) buf[i] = saltBytes[i % saltBytes.length];
            return buf;
          }
        },
        Uint8Array,
        Uint8ClampedArray
      };
      vm.createContext(sandbox);
      const win = vm.runInContext('this.self = this; this.window = this; this.parent = this; this.frameElement = null; this;', sandbox);
      sandbox.__backing = backing;
      sandbox.__width = width;
      sandbox.__height = height;
      vm.runInContext(`
        class CanvasRenderingContext2D {
          constructor(canvas) { this._canvas = canvas; }
          getImageData(_x, _y, w, h) {
            return { width: w, height: h, data: new Uint8ClampedArray(this._canvas._pixels) };
          }
          putImageData(img) {
            this._canvas._pixels.set(img.data);
          }
        }
        class HTMLCanvasElement {
          constructor() {
            this.width = self.__width;
            this.height = self.__height;
            this._pixels = new Uint8ClampedArray(self.__backing);
            this._ctx = new CanvasRenderingContext2D(this);
          }
          getContext(type) { return type === '2d' ? this._ctx : null; }
          toDataURL() { return Array.from(this._pixels).join(','); }
        }
        class Navigator {
          get hardwareConcurrency() { return 16; }
          get deviceMemory() { return 32; }
          get language() { return 'en-US'; }
          get languages() { return ['en-US', 'en', 'fr']; }
        }
        class HTMLIFrameElement {
          constructor(win) {
            this._win = win;
            this._doc = win ? { defaultView: win } : null;
          }
          get contentWindow() { return this._win; }
          get contentDocument() { return this._doc; }
        }
        self.CanvasRenderingContext2D = CanvasRenderingContext2D;
        self.HTMLCanvasElement = HTMLCanvasElement;
        self.Navigator = Navigator;
        self.navigator = new Navigator();
        self.HTMLIFrameElement = HTMLIFrameElement;
      `, sandbox);
      return { sandbox, win };
    }

    const { sandbox: parent, win: parentWin } = makeRealmSandbox([1, 2, 3, 4, 5, 6, 7, 8]);
    vm.runInContext(fingerprintRandomizationCode, parent);

    // 1. Sandboxed same-origin iframe (allow-same-origin without allow-scripts):
    // FPR never executes inside child directly; parent patches it on contentDocument/contentWindow access.
    const { sandbox: sandboxedChild, win: sandboxedChildWin } = makeRealmSandbox([99, 98, 97, 96, 95, 94, 93, 92]);
    sandboxedChildWin.parent = parentWin;
    parent.__child = sandboxedChildWin;

    const parentCanvas = vm.runInContext('new HTMLCanvasElement().toDataURL()', parent);
    const childViaDoc = vm.runInContext(`(() => {
      const f = new HTMLIFrameElement(self.__child);
      const doc = f.contentDocument;
      return new doc.defaultView.HTMLCanvasElement().toDataURL();
    })()`, parent);
    const childViaWin = vm.runInContext(`(() => {
      const f = new HTMLIFrameElement(self.__child);
      return new f.contentWindow.HTMLCanvasElement().toDataURL();
    })()`, parent);

    assert.strictEqual(childViaDoc, parentCanvas, 'sandboxed child iframe must share exact parent farbling seed');
    assert.strictEqual(childViaWin, parentCanvas, 'repeated child access must remain deterministic without double-farbling');
    assert.strictEqual(vm.runInContext('navigator.hardwareConcurrency', sandboxedChild), 8);
    assert.strictEqual(vm.runInContext('navigator.deviceMemory', sandboxedChild), 8);
    assert.strictEqual(vm.runInContext('navigator.languages instanceof Array && Object.isFrozen(navigator.languages)', sandboxedChild), true);
    assert.deepStrictEqual(plain(vm.runInContext('navigator.languages', sandboxedChild)), ['en-US', 'en']);

    // Cross-realm Function.prototype.toString camouflage works in both directions.
    const crossToString = vm.runInContext(`(() => {
      const f = new HTMLIFrameElement(self.__child);
      const cw = f.contentWindow;
      return {
        childInspectsParent: cw.Function.prototype.toString.call(HTMLCanvasElement.prototype.toDataURL),
        parentInspectsChild: Function.prototype.toString.call(cw.HTMLCanvasElement.prototype.toDataURL),
        cwGetter: Function.prototype.toString.call(Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow').get),
        cdGetter: Function.prototype.toString.call(Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentDocument').get)
      };
    })()`, parent);
    assert.match(crossToString.childInspectsParent, /toDataURL/);
    assert.match(crossToString.parentInspectsChild, /toDataURL/);
    assert.match(crossToString.cwGetter, /contentWindow/);
    assert.match(crossToString.cdGetter, /contentDocument/);

    // No extra Chroma symbols leaked on window.
    assert.deepStrictEqual(plain(vm.runInContext('Object.getOwnPropertySymbols(self)', parent)), []);
    assert.deepStrictEqual(plain(vm.runInContext('Object.getOwnPropertySymbols(self)', sandboxedChild)), []);

    // 2. Re-running FPR inside an already-patched child realm (e.g. about:blank Window reuse)
    // must be a strict no-op (no double-farbling).
    vm.runInContext(fingerprintRandomizationCode, sandboxedChild);
    assert.strictEqual(vm.runInContext('new HTMLCanvasElement().toDataURL()', sandboxedChild), parentCanvas);

    // 3. Script-enabled same-origin child iframe delegates via frameElement.contentWindow
    // to inherit the parent's seed even if it starts with a different salt.
    const { sandbox: scriptedChild, win: scriptedChildWin } = makeRealmSandbox([42, 43, 44, 45, 46, 47, 48, 49]);
    scriptedChildWin.parent = parentWin;
    parent.__scriptedChild = scriptedChildWin;
    scriptedChildWin.frameElement = vm.runInContext('new HTMLIFrameElement(self.__scriptedChild)', parent);
    vm.runInContext(fingerprintRandomizationCode, scriptedChild);
    assert.strictEqual(vm.runInContext('new HTMLCanvasElement().toDataURL()', scriptedChild), parentCanvas);
    assert.strictEqual(vm.runInContext('navigator.hardwareConcurrency', scriptedChild), 8);

    // 4. Cross-origin WindowProxy (throws SecurityError on Function access) fails safely
    // without throwing or caching, and re-patches if the same proxy later navigates same-origin.
    let crossOrigin = true;
    const { win: navigatedRealmWin } = makeRealmSandbox([55, 56, 57, 58, 59, 60, 61, 62]);
    const dynamicProxy = new Proxy({}, {
      get(_t, prop) {
        if (crossOrigin) {
          if (prop === 'postMessage') return () => 'ok';
          throw new Error('SecurityError: blocked cross-origin access');
        }
        return Reflect.get(navigatedRealmWin, prop);
      }
    });
    parent.__dynamicProxy = dynamicProxy;
    const crossResult = vm.runInContext(`(() => {
      const f = new HTMLIFrameElement(self.__dynamicProxy);
      return f.contentWindow.postMessage('ping');
    })()`, parent);
    assert.strictEqual(crossResult, 'ok');

    crossOrigin = false;
    const afterNavCanvas = vm.runInContext(`(() => {
      const f = new HTMLIFrameElement(self.__dynamicProxy);
      return new f.contentWindow.HTMLCanvasElement().toDataURL();
    })()`, parent);
    assert.strictEqual(afterNavCanvas, parentCanvas, 'navigating a formerly cross-origin WindowProxy to same-origin must patch the new realm');

    // 5. Fresh parent document salt rotates both parent and child iframe together.
    const { sandbox: parent2 } = makeRealmSandbox([8, 7, 6, 5, 4, 3, 2, 1]);
    vm.runInContext(fingerprintRandomizationCode, parent2);
    const { win: child2Win } = makeRealmSandbox([99, 98, 97, 96, 95, 94, 93, 92]);
    parent2.__child = child2Win;
    const parent2Canvas = vm.runInContext('new HTMLCanvasElement().toDataURL()', parent2);
    const child2Canvas = vm.runInContext('new (new HTMLIFrameElement(self.__child).contentWindow.HTMLCanvasElement)().toDataURL()', parent2);
    assert.strictEqual(child2Canvas, parent2Canvas);
    assert.notStrictEqual(child2Canvas, parentCanvas);
  });
});
