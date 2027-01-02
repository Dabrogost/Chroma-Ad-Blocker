const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

function createMockElement(tag = 'div') {
  return {
    tagName: tag.toUpperCase(),
    id: '',
    className: '',
    classList: {
      add: function() { this.active = true; },
      remove: function() { this.active = false; },
      contains: function(c) { return !!this.active; }
    },
    style: {
      setProperty: () => {},
      removeProperty: () => {},
      display: '',
      width: '',
      height: '',
      playbackRate: 1
    },
    dataset: {},
    childrenArray: [],
    appendChild: function(child) {
      this.childrenArray.push(child);
      return child;
    },
    attachShadow: function({ mode }) {
      this.shadowRoot = {
        mode,
        childrenArray: [],
        appendChild: function(child) {
          this.childrenArray.push(child);
          return child;
        },
        querySelector: function(sel) {
          return this.childrenArray.find(c => 
            (sel.includes('.') && c.className === sel.split('.')[1]) ||
            (sel.includes('#') && c.id === sel.split('#')[1])
          );
        }
      };
      return this.shadowRoot;
    },
    remove: function() { this.removed = true; },
    closest: (selector) => null,
    contains: (other) => false,
    textContent: '',
    innerHTML: '',
    querySelector: () => null,
    querySelectorAll: () => [],
    parentElement: null,
    getAttribute: () => null,
    setAttribute: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    muted: false,
    volume: 1,
    playbackRate: 1
  };
}

const scriptPath = path.join(__dirname, '..', 'extension', 'content', 'yt_handler.js');
const youtubeJsCode = fs.readFileSync(scriptPath, 'utf8');

// ─── AD FIELD STRIPPING ─────
test('Ad field stripping', async (t) => {
  // Minimal sandbox — stripping functions run synchronously, no DOM needed.
  const createStrippingSandbox = (configOverrides = {}, nativeFetch, hostname = 'www.youtube.com', setupSandbox = null) => {
    const sandbox = {
      window: {
        location: { hostname },
        fetch: nativeFetch || (async () => ({ clone: () => ({ json: async () => ({}) }), status: 200, statusText: 'OK', headers: {} })),
        addEventListener: () => {},
        removeEventListener: () => {},
        innerHeight: 1000, innerWidth: 1000,
        setTimeout: (fn) => fn(),
        setInterval: () => {},
        clearInterval: () => {},
        MutationObserver: class { observe() {} disconnect() {} },
      },
      location: { hostname },
      document: {
        readyState: 'complete',
        createElement: () => ({ style: {}, appendChild: () => {}, attachShadow: () => ({ appendChild: () => {}, querySelector: () => null, childrenArray: [] }) }),
        querySelector: () => null, querySelectorAll: () => [],
        getElementById: () => null,
        head: { appendChild: () => {} },
        body: { style: {}, classList: { add: () => {}, remove: () => {}, contains: () => false } },
        documentElement: { style: {}, classList: { add: () => {}, remove: () => {}, contains: () => false } },
        adoptedStyleSheets: [],
        _listeners: {},
        addEventListener: function(e, cb) { (this._listeners[e] = this._listeners[e] || []).push(cb); },
        removeEventListener: () => {},
        dispatchEvent: function(e) { (this._listeners[e.type] || []).forEach(cb => cb(e)); },
        getElementsByClassName: () => [],
      },
      setInterval: () => {},
      clearInterval: () => {},
      setTimeout: (fn) => fn(),
      requestAnimationFrame: () => {},
      MutationObserver: class { observe() {} disconnect() {} },
      CSSStyleSheet: class { replaceSync() {} },
      CustomEvent: class {
        constructor(type, init = {}) {
          this.type = type;
          this.detail = init.detail;
        }
      },
      Response: class {
        constructor(body, init) { this.body = body; this._init = init; }
        async json() { return JSON.parse(this.body); }
      },
      XMLHttpRequest: class { open() {} send() {} addEventListener() {} },
      console, Object, Array, Number, String, Boolean, Math, Date, Promise, Error, URL, Uint8Array,
      // Give each sandbox its own JSON copy so JSON.parse mutations don't leak between test sandboxes.
      JSON: { parse: JSON.parse, stringify: JSON.stringify },
      __CHROMA_INTERNAL_TEST_STRICT__: true,
    };
    sandbox._nativeJSONParse = sandbox.JSON.parse;
    sandbox._nativeFetch = sandbox.window.fetch;
    sandbox.globalThis = sandbox;
    sandbox.window.__CHROMA_INTERNAL__ = {
      api: {
        querySelector: (s) => sandbox.document.querySelector(s),
        createElement: (t) => sandbox.document.createElement(t),
        setInterval: () => {},
        clearInterval: () => {},
        addDocEventListener: (e, cb) => sandbox.document.addEventListener(e, cb),
        removeDocEventListener: () => {},
        MutationObserver: sandbox.window.MutationObserver,
      },
      config: { enabled: true, stripping: true, acceleration: false, accelerationSpeed: 8, ...configOverrides },
    };
    if (setupSandbox) setupSandbox(sandbox);
    vm.createContext(sandbox);
    vm.runInContext(youtubeJsCode, sandbox);
    return sandbox;
  };

  // ── stripAdFields ──
  await t.test('stripAdFields — returns false for non-objects', (st) => {
    const { stripAdFields } = createStrippingSandbox();
    assert.strictEqual(stripAdFields(null),      false);
    assert.strictEqual(stripAdFields(undefined), false);
    assert.strictEqual(stripAdFields('string'),  false);
    assert.strictEqual(stripAdFields(42),        false);
  });

  await t.test('stripAdFields — returns false when no ad fields present', (st) => {
    const { stripAdFields } = createStrippingSandbox();
    const obj = { title: 'Clean Video', videoDetails: { lengthSeconds: '300' } };
    const result = stripAdFields(obj);
    assert.strictEqual(result, false);
    assert.deepStrictEqual(Object.keys(obj), ['title', 'videoDetails']);
  });

  await t.test('stripAdFields — removes all known ad fields and returns true', (st) => {
    const { stripAdFields } = createStrippingSandbox();
    const obj = {
      adPlacements: [{}],
      adSlots: [{}],
      playerAds: [{}],
      adBreakParams: {},
      adBreakHeartbeatParams: {},
      adInferredBlockingStatus: {},
      videoDetails: { title: 'Keep me' },
    };
    assert.strictEqual(stripAdFields(obj), true);
    assert.strictEqual('adPlacements'              in obj, false);
    assert.strictEqual('adSlots'                   in obj, false);
    assert.strictEqual('playerAds'                 in obj, false);
    assert.strictEqual('adBreakParams'             in obj, false);
    assert.strictEqual('adBreakHeartbeatParams'    in obj, false);
    assert.strictEqual('adInferredBlockingStatus'  in obj, false);
    assert.deepStrictEqual(obj.videoDetails, { title: 'Keep me' });
  });

  await t.test('stripAdFields — returns true when only some ad fields present', (st) => {
    const { stripAdFields } = createStrippingSandbox();
    const obj = { adPlacements: [{}], title: 'Video' };
    assert.strictEqual(stripAdFields(obj), true);
    assert.strictEqual('adPlacements' in obj, false);
    assert.strictEqual(obj.title, 'Video');
  });

  // ── stripResponseAds ──
  await t.test('stripResponseAds — handles null/undefined without throwing', (st) => {
    const { stripResponseAds } = createStrippingSandbox();
    assert.doesNotThrow(() => stripResponseAds(null));
    assert.doesNotThrow(() => stripResponseAds(undefined));
    assert.doesNotThrow(() => stripResponseAds({}));
  });

  await t.test('stripResponseAds — removes promoted items from search results', (st) => {
    const { stripResponseAds } = createStrippingSandbox();
    const data = {
      contents: {
        twoColumnSearchResultsRenderer: {
          primaryContents: {
            sectionListRenderer: {
              contents: [
                { videoRenderer: { videoId: 'abc' } },
                { promotedSparklesTextSearchRenderer: {} },
                { searchPyvRenderer: {} },
                { adSlotRenderer: {} },
                { videoRenderer: { videoId: 'def' } },
              ]
            }
          }
        }
      }
    };
    stripResponseAds(data);
    const contents = data.contents.twoColumnSearchResultsRenderer.primaryContents.sectionListRenderer.contents;
    assert.strictEqual(contents.length, 2);
    assert.ok(contents.every(c => c.videoRenderer), 'Only clean video items should remain');
  });

  await t.test('stripResponseAds — removes nested richItemRenderer ad slots from browse', (st) => {
    const { stripResponseAds } = createStrippingSandbox();
    const data = {
      contents: {
        twoColumnBrowseResultsRenderer: {
          tabs: [{
            tabRenderer: {
              content: {
                richGridRenderer: {
                  contents: [
                    { richItemRenderer: { content: { videoRenderer: {} } } },
                    { richItemRenderer: { content: { adSlotRenderer: {} } } },
                    { richItemRenderer: { content: { videoRenderer: {} } } },
                  ]
                }
              }
            }
          }]
        }
      }
    };
    stripResponseAds(data);
    const contents = data.contents.twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents;
    assert.strictEqual(contents.length, 2);
    assert.ok(contents.every(c => c.richItemRenderer.content.videoRenderer), 'Ad slot item should be removed');
  });

  const createShortsAdItem = () => ({
    command: {
      reelWatchEndpoint: {
        videoId: 'ad-short',
        adClientParams: { isAd: true },
      },
    },
    adsOverlay: {
      adSlotMetadata: {},
      fulfillmentContent: {
        fulfilledLayout: {
          sequenceItemInPlayerAdLayoutRenderer: {
            adLayoutMetadata: {},
          },
        },
      },
    },
  });

  const createCleanShortsItem = () => ({
    command: {
      reelWatchEndpoint: {
        videoId: 'clean-short',
      },
    },
  });

  await t.test('stripResponseAds — removes sponsored Shorts overlay items from reel responses', (st) => {
    const { stripResponseAds } = createStrippingSandbox();
    const data = {
      continuationContents: {
        reelWatchSequenceContinuation: {
          contents: [
            createShortsAdItem(),
            createCleanShortsItem(),
          ]
        }
      }
    };

    assert.strictEqual(stripResponseAds(data), true);
    const contents = data.continuationContents.reelWatchSequenceContinuation.contents;
    assert.deepStrictEqual(contents, [createCleanShortsItem()]);
  });

  await t.test('stripResponseAds — strips standalone Shorts adsOverlay payloads', (st) => {
    const { stripResponseAds } = createStrippingSandbox();
    const data = createShortsAdItem();

    assert.strictEqual(stripResponseAds(data), true);
    assert.strictEqual('adsOverlay' in data, false);
    assert.deepStrictEqual(data.command.reelWatchEndpoint, {
      videoId: 'ad-short',
      adClientParams: { isAd: true },
    });
  });

  await t.test('fetch rewrites responses when only Shorts overlay items are stripped', async (st) => {
    const payload = {
      continuationContents: {
        reelWatchSequenceContinuation: {
          contents: [
            createShortsAdItem(),
            createCleanShortsItem(),
          ]
        }
      }
    };
    const sandbox = createStrippingSandbox({}, async () => ({
      clone: () => ({ json: async () => JSON.parse(JSON.stringify(payload)) }),
      status: 200,
      statusText: 'OK',
      headers: {}
    }));

    const response = await sandbox.window.fetch('https://www.youtube.com/youtubei/v1/reel/reel_item_watch?prettyPrint=false');
    const body = JSON.parse(response.body);
    const contents = body.continuationContents.reelWatchSequenceContinuation.contents;

    assert.deepStrictEqual(contents, [createCleanShortsItem()]);
  });

  await t.test('fetch stats are emitted only when a YouTube payload is modified', async (st) => {
    const cleanPayload = { videoDetails: { title: 'Clean Video' } };
    const cleanSandbox = createStrippingSandbox({}, async () => ({
      clone: () => ({ json: async () => JSON.parse(JSON.stringify(cleanPayload)) }),
      status: 200,
      statusText: 'OK',
      headers: {}
    }));
    const cleanEvents = [];
    cleanSandbox.document.addEventListener('__CHROMA_STATS_EVENT__', event => cleanEvents.push(event.detail));

    await cleanSandbox.window.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false');

    assert.deepStrictEqual(cleanEvents, []);

    const adPayload = { adPlacements: [{}], videoDetails: { title: 'Ad Payload' } };
    const modifiedSandbox = createStrippingSandbox({}, async () => ({
      clone: () => ({ json: async () => JSON.parse(JSON.stringify(adPayload)) }),
      status: 200,
      statusText: 'OK',
      headers: {}
    }));
    const modifiedEvents = [];
    modifiedSandbox.document.addEventListener('__CHROMA_STATS_EVENT__', event => modifiedEvents.push(event.detail));

    await modifiedSandbox.window.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false');

    assert.strictEqual(modifiedEvents.length, 1);
    assert.strictEqual(modifiedEvents[0], 'youtube_payload_modified');
  });

  await t.test('initial payload cleanup emits once for multiple removals and stays quiet on a second pass', () => {
    const sandbox = createStrippingSandbox({ stripping: true });
    const events = [];
    sandbox.document.addEventListener('__CHROMA_STATS_EVENT__', event => events.push(event.detail));
    const payload = {
      adPlacements: [],
      playerAds: [{}],
      contents: [{ adSlotRenderer: {} }, { videoRenderer: { videoId: 'clean' } }]
    };
    sandbox.window.ytInitialData = payload;
    assert.strictEqual('adPlacements' in payload, false);
    assert.strictEqual('playerAds' in payload, false);
    assert.strictEqual(payload.contents.length, 1);
    assert.deepStrictEqual(events, ['youtube_payload_modified']);
    sandbox.window.ytInitialData = payload;
    sandbox.window.ytInitialData = { videoDetails: {} };
    assert.deepStrictEqual(events, ['youtube_payload_modified']);
  });

  await t.test('retroactively strips initial payloads assigned before bridge handshake enables stripping', () => {
    const sandbox = createStrippingSandbox(
      { enabled: false, stripping: false },
      undefined,
      'www.youtube.com',
      (candidate) => {
        candidate.window.__CHROMA_INTERNAL__.revision = 0;
      }
    );
    const events = [];
    sandbox.document.addEventListener('__CHROMA_STATS_EVENT__', event => events.push(event.detail));

    const playerPayload = {
      adPlacements: [{ id: 1 }],
      playerAds: [{ id: 2 }],
      adSlots: [{ id: 3 }],
      videoDetails: { title: 'Main Video' }
    };
    const dataPayload = {
      adSlots: [{ id: 4 }],
      contents: {
        twoColumnBrowseResultsRenderer: {
          tabs: [{
            tabRenderer: {
              content: {
                richGridRenderer: {
                  contents: [
                    { richItemRenderer: { content: { adSlotRenderer: {} } } },
                    { richItemRenderer: { content: { videoRenderer: { videoId: 'keep' } } } }
                  ]
                }
              }
            }
          }]
        }
      }
    };

    // Simulate YouTube inline script assigning globals before handshake completes
    sandbox.window.ytInitialPlayerResponse = playerPayload;
    sandbox.window.ytInitialData = dataPayload;
    assert.ok('adPlacements' in sandbox.window.ytInitialPlayerResponse);
    assert.ok('adSlots' in sandbox.window.ytInitialData);

    // Bridge now delivers active stripping config
    sandbox.window.__CHROMA_INTERNAL__.config = {
      enabled: true,
      stripping: true,
      acceleration: false,
      accelerationSpeed: 8
    };
    sandbox.window.__CHROMA_INTERNAL__.revision = 1;
    sandbox.document.dispatchEvent({ type: '__CHROMA_CONFIG_UPDATE__' });

    assert.strictEqual('adPlacements' in sandbox.window.ytInitialPlayerResponse, false);
    assert.strictEqual('playerAds' in sandbox.window.ytInitialPlayerResponse, false);
    assert.strictEqual('adSlots' in sandbox.window.ytInitialPlayerResponse, false);
    assert.deepStrictEqual(sandbox.window.ytInitialPlayerResponse.videoDetails, { title: 'Main Video' });
    assert.strictEqual('adSlots' in sandbox.window.ytInitialData, false);
    const browseContents = sandbox.window.ytInitialData.contents
      .twoColumnBrowseResultsRenderer.tabs[0].tabRenderer.content.richGridRenderer.contents;
    assert.strictEqual(browseContents.length, 1);
    assert.strictEqual(browseContents[0].richItemRenderer.content.videoRenderer.videoId, 'keep');
    assert.deepStrictEqual(events, ['youtube_payload_modified', 'youtube_payload_modified']);

    // Reading getters again stays quiet and does not duplicate telemetry
    void sandbox.window.ytInitialPlayerResponse;
    void sandbox.window.ytInitialData;
    assert.deepStrictEqual(events, ['youtube_payload_modified', 'youtube_payload_modified']);
  });

  await t.test('preserves and strips pre-existing window.ytInitialPlayerResponse and window.ytInitialData', () => {
    const sandbox = createStrippingSandbox(
      { enabled: true, stripping: true },
      undefined,
      'www.youtube.com',
      (candidate) => {
        candidate.window.__CHROMA_INTERNAL__.revision = 1;
        candidate.window.ytInitialPlayerResponse = {
          adPlacements: [{ id: 'pre-player' }],
          videoDetails: { title: 'Preexisting Player' }
        };
        candidate.window.ytInitialData = {
          adSlots: [{ id: 'pre-data' }],
          contents: [{ promotedSparklesTextSearchRenderer: {} }, { videoRenderer: { videoId: 'ok' } }]
        };
      }
    );

    assert.ok(sandbox.window.ytInitialPlayerResponse);
    assert.strictEqual('adPlacements' in sandbox.window.ytInitialPlayerResponse, false);
    assert.deepStrictEqual(sandbox.window.ytInitialPlayerResponse.videoDetails, { title: 'Preexisting Player' });
    assert.ok(sandbox.window.ytInitialData);
    assert.strictEqual('adSlots' in sandbox.window.ytInitialData, false);
    assert.strictEqual(sandbox.window.ytInitialData.contents.length, 1);
    assert.strictEqual(sandbox.window.ytInitialData.contents[0].videoRenderer.videoId, 'ok');
  });

  await t.test('JSON.parse payload prefilter recognizes ad signals cheaply', (st) => {
    const sandbox = createStrippingSandbox({ stripping: true });

    assert.strictEqual(
      sandbox.mightContainYoutubeAdPayloadSignal(JSON.stringify({ videoDetails: { title: 'Clean Video' } })),
      false
    );
    assert.strictEqual(
      sandbox.mightContainYoutubeAdPayloadSignal(JSON.stringify({ playerResponse: { adPlacements: [{}] } })),
      true
    );
    assert.strictEqual(
      sandbox.mightContainYoutubeAdPayloadSignal(JSON.stringify({ contents: [{ adSlotRenderer: {} }] })),
      true
    );
  });

  await t.test('SABR parses framed policy fields without touching media or opaque bytes', () => {
    const { patchSabrBackoff } = createStrippingSandbox();
    // UMP part 35, 9-byte policy: backoff=12000, then a cookie containing
    // another apparent field-4 tag. Only the actual policy field may change.
    const original = Uint8Array.from([35, 9, 32, 224, 93, 58, 4, 32, 136, 39, 0]);
    const before = original.slice();
    assert.deepStrictEqual(patchSabrBackoff(original), Uint8Array.from([35, 9, 32, 228, 0, 58, 4, 32, 136, 39, 0]));
    assert.deepStrictEqual(original, before, 'input bytes remain intact');
    const otherPart = [57, 3, 32, 224, 93];
    assert.deepStrictEqual(patchSabrBackoff(Uint8Array.from([...otherPart, ...original])).slice(0, 5), Uint8Array.from(otherPart));
    // 137-byte payload uses UMP's 2-byte integer, not protobuf's varint.
    const longPolicy = Uint8Array.from([35, 137, 2, 32, 224, 93, 58, 131, 1, ...Array(131).fill(0)]);
    const patched = patchSabrBackoff(longPolicy);
    assert.ok(patched);
    assert.strictEqual(patched.length, longPolicy.length);
    assert.deepStrictEqual(patched.slice(3, 6), Uint8Array.from([32, 228, 0]));
    for (const bytes of [
      [], [35], [35, 9, 32, 224, 93], [35, 3, 0, 224, 93],
      [35, 2, 32, 128], [35, 2, 32, 100], [35, 3, 40, 224, 93],
      [35, 3, 34, 10, 0], [35, 1, 39], [35, 3, 32, 224, 93, 240],
      [21, 3, 32, 224, 93, ...original], [...original, 20, 0],
      [47, 3, 32, 224, 93], Array(1000).fill(0)
    ]) assert.strictEqual(patchSabrBackoff(Uint8Array.from(bytes)), null, `unchanged malformed/non-policy input ${bytes.slice(0, 15)}`);
  });

  const sabrUrl = 'https://rr1.googlevideo.com/videoplayback?sabr=1&rn=1';
  const backoffBytes = Uint8Array.from([35, 3, 32, 224, 93]);
  const createSabrSandbox = (options = {}) => {
    const calls = [], timers = [], requests = [];
    const video = { readyState: 0, currentTime: 0, buffered: { length: 0 } };
    const response = {
      videoDetails: { videoId: '5URefVYaJrA' }, playabilityStatus: { status: 'OK' },
      playerConfig: { playbackStartConfig: { startSeconds: options.startSeconds || 0 } }
    };
    const videoData = {};
    let playlistId = options.playlist ? 'RD5URefVYaJrA' : null;
    const playlistData = { playlistId, currentIndex: 4, contents: [{ videoId: '5URefVYaJrA' }] };
    const manager = {
      getPlaylistData: () => playlistData,
      setPlaylistData: data => { calls.push(['playlist', data]); playlistId = data.playlistId; },
      setPlayerPlaybackControlData: data => calls.push(['playlist-control', data])
    };
    const player = {
      querySelector: () => video,
      classList: { contains: () => false },
      getPlayerState: () => 3,
      getPlayerResponse: () => response,
      getVideoData: () => videoData,
      getPlaylistId: () => playlistId,
      cancelPlayback: () => calls.push(['cancel']),
      loadVideoById: (...args) => { calls.push(['load', ...args]); playlistId = null; }
    };
    let original;
    const sandbox = createStrippingSandbox(options.config || {}, async (...args) => {
      requests.push(args);
      original = options.fetch ? await options.fetch(...args) : new Response(backoffBytes, { headers: { 'content-type': 'application/vnd.yt-ump' } });
      return original;
    }, options.hostname || 'www.youtube.com', s => {
      s.Response = Response;
      s.Request = Request;
      s.Headers = Headers;
      s.DecompressionStream = DecompressionStream;
      s.CompressionStream = CompressionStream;
      s.TextDecoder = TextDecoder;
      s.XMLHttpRequest.prototype.send = function(body) { this.sentBody = body; };
      s.window.location.href = `https://${options.hostname || 'www.youtube.com'}/watch?v=5URefVYaJrA${options.playlist ? '&list=RD5URefVYaJrA&start_radio=1' : ''}`;
      s.window.setTimeout = (fn, ms) => { const timer = { fn, ms, cancelled: false }; timers.push(timer); return timer; };
      s.window.clearTimeout = timer => { timer.cancelled = true; };
      s.document.querySelector = selector => selector === '#movie_player' ? player : selector === 'yt-playlist-manager' ? manager : null;
    });
    return { sandbox, video, player, response, videoData, calls, requests, timers, manager, playlistData,
      original: () => original,
      runRetry: () => timers.filter(t => t.ms === 1000 && !t.cancelled).splice(0).forEach(t => { t.cancelled = true; t.fn(); }) };
  };

  await t.test('SABR startup patches at most two responses and retries one fresh session', async () => {
    const h = createSabrSandbox({ startSeconds: 42 });
    h.video.currentTime = 42; // Pre-start seek at HAVE_NOTHING is not playback.
    const first = await h.sandbox.window.fetch(sabrUrl);
    assert.deepStrictEqual(new Uint8Array(await first.arrayBuffer()), Uint8Array.from([35, 3, 32, 228, 0]));
    assert.strictEqual(first.headers.get('content-type'), 'application/vnd.yt-ump');
    assert.strictEqual(first.url, h.original().url);
    h.runRetry();
    assert.deepStrictEqual(h.calls, [['cancel'], ['load', '5URefVYaJrA', 42]]);
    assert.strictEqual(h.videoData.isInlinePlaybackNoAd, true);
    await h.sandbox.window.fetch(sabrUrl);
    h.runRetry();
    const third = await h.sandbox.window.fetch(sabrUrl);
    assert.strictEqual(third, h.original(), 'budget exhausted: original response returned');
    assert.strictEqual(h.calls.filter(c => c[0] === 'load').length, 1);
  });

  await t.test('SABR intercepts a cued first request before the reported 16-second backoff', async () => {
    // Synthetic envelope matching the report's 104 bytes and part IDs, with
    // inert context payloads instead of the user's private context/cookie data.
    const control = Uint8Array.from([57, 91, ...Array(91).fill(0), 67, 4, 0, 0, 0, 0, 35, 3, 32, 128, 125]);
    assert.strictEqual(control.length, 104);
    for (const responseState of [5, 3]) {
      const h = createSabrSandbox({ playlist: true, fetch: () => {
        h.player.getPlayerState = () => responseState;
        return new Response(control);
      } });
      h.player.getPlayerState = () => 5;
      const response = await h.sandbox.window.fetch(sabrUrl);
      const patched = new Uint8Array(await response.arrayBuffer());
      assert.deepStrictEqual(patched, Uint8Array.from([...control.slice(0, -2), 228, 0]),
        'first response must be intercepted even when request starts in state 5');
      h.runRetry();
      assert.strictEqual(h.calls.filter(c => c[0] === 'load').length, 1);
      assert.strictEqual(h.videoData.isInlinePlaybackNoAd, true);
      assert.deepStrictEqual(h.calls.find(c => c[0] === 'playlist')[1], h.playlistData);
    }
  });

  await t.test('SABR retry preserves radio context and adds no-ad flag only to its own player request', async () => {
    const h = createSabrSandbox({ playlist: true });
    await h.sandbox.window.fetch(sabrUrl);
    h.runRetry();
    assert.deepStrictEqual(h.calls.map(c => c[0]), ['cancel', 'load', 'playlist', 'playlist-control']);
    assert.deepStrictEqual(h.calls[2][1], h.playlistData);
    assert.notStrictEqual(h.calls[2][1], h.playlistData, 'snapshot survives player-owned data mutation');
    assert.deepStrictEqual(h.calls[3][1].playlistPanelRenderer, h.playlistData);
    const body = JSON.stringify({ videoId: '5URefVYaJrA', playbackContext: { contentPlaybackContext: { signatureTimestamp: 123 } } });
    const init = { method: 'POST', body };
    await h.sandbox.window.fetch('/youtubei/v1/player', init);
    const sent = JSON.parse(h.requests.at(-1)[1].body);
    assert.strictEqual(sent.playbackContext.contentPlaybackContext.isInlinePlaybackNoAd, true);
    assert.strictEqual(sent.playbackContext.contentPlaybackContext.signatureTimestamp, 123);
    assert.strictEqual(init.body, body, 'caller-owned options not mutated');
    await h.sandbox.window.fetch('/youtubei/v1/next', init);
    assert.strictEqual(h.requests.at(-1)[1].body, body);
    await h.sandbox.window.fetch('https://example.com/youtubei/v1/player', init);
    assert.strictEqual(h.requests.at(-1)[1].body, body);
    const different = { ...init, body: body.replace('5URefVYaJrA', 'anotherVideo') };
    await h.sandbox.window.fetch('/youtubei/v1/player', different);
    assert.strictEqual(h.requests.at(-1)[1].body, different.body);
    const xhr = new h.sandbox.XMLHttpRequest();
    xhr.open('POST', '/youtubei/v1/player');
    xhr.send(body);
    assert.strictEqual(JSON.parse(xhr.sentBody).playbackContext.contentPlaybackContext.isInlinePlaybackNoAd, true);
    const request = new Request('https://www.youtube.com/youtubei/v1/player', {
      method: 'POST', body, credentials: 'include', headers: { 'content-type': 'application/json' }
    });
    await h.sandbox.window.fetch(request);
    const forwarded = h.requests.at(-1)[0];
    assert.strictEqual(forwarded.credentials, 'include');
    assert.strictEqual(forwarded.headers.get('content-type'), 'application/json');
    assert.strictEqual(JSON.parse(await forwarded.text()).playbackContext.contentPlaybackContext.isInlinePlaybackNoAd, true);
    assert.strictEqual(await request.text(), body, 'original Request body remains readable');
  });

  await t.test('SABR retry adds the hint to gzip WEB requests while preserving their encoding and caller bodies', async () => {
    const { gzipSync, gunzipSync } = require('node:zlib');
    const h = createSabrSandbox();
    const url = 'https://www.youtube.com/youtubei/v1/player';
    const data = { videoId: '5URefVYaJrA', context: { client: { clientName: 'WEB' } }, playbackContext: { contentPlaybackContext: { signatureTimestamp: 123 } } };
    const body = gzipSync(JSON.stringify(data));
    const saved = Buffer.from(body);
    const headers = { 'content-type': 'application/json', 'content-encoding': 'gzip' };
    const init = { method: 'POST', headers, body };
    await h.sandbox.window.fetch(url, init);
    assert.strictEqual(h.requests.at(-1)[1], init, 'ordinary requests are untouched');
    await h.sandbox.window.fetch(sabrUrl);
    h.runRetry();
    for (const payload of [body, new Blob([body]), body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)]) {
      await h.sandbox.window.fetch(url, { ...init, body: payload });
      const forwarded = h.requests.at(-1)[1];
      const sent = JSON.parse(gunzipSync(forwarded.body));
      assert.deepStrictEqual(sent, { ...data, params: 'eAFgAQ', playbackContext: { contentPlaybackContext: { signatureTimestamp: 123, isInlinePlaybackNoAd: true } } });
      assert.strictEqual(forwarded.headers, headers);
    }
    assert.deepStrictEqual(body, saved);
    const request = new Request(url, { ...init, credentials: 'include' });
    await h.sandbox.window.fetch(request);
    const forwarded = h.requests.at(-1)[0];
    assert.strictEqual(forwarded.credentials, 'include');
    assert.strictEqual(forwarded.headers.get('content-encoding'), 'gzip');
    const requestData = JSON.parse(gunzipSync(Buffer.from(await forwarded.arrayBuffer())));
    assert.strictEqual(requestData.playbackContext.contentPlaybackContext.isInlinePlaybackNoAd, true);
    assert.strictEqual(requestData.params, 'eAFgAQ');
    assert.deepStrictEqual(Buffer.from(await request.arrayBuffer()), saved);
  });

  await t.test('SABR experimental params affect only the matching WEB retry request', async () => {
    const h = createSabrSandbox();
    const url = 'https://www.youtube.com/youtubei/v1/player';
    const payload = { videoId: '5URefVYaJrA', context: { client: { clientName: 'WEB' } }, params: 'original', playbackContext: { contentPlaybackContext: { signatureTimestamp: 123 } } };
    const init = { method: 'POST', body: JSON.stringify(payload) };
    await h.sandbox.window.fetch(url, init);
    assert.strictEqual(h.requests.at(-1)[1], init);
    await h.sandbox.window.fetch(sabrUrl);
    h.runRetry();
    await h.sandbox.window.fetch(url, init);
    assert.strictEqual(JSON.parse(h.requests.at(-1)[1].body).params, 'eAFgAQ');
    assert.strictEqual(JSON.parse(init.body).params, 'original', 'caller data is unchanged');
    for (const clientName of ['WEB_REMIX', 'MWEB', 'TVHTML5', undefined]) {
      const body = JSON.stringify({ ...payload, context: { client: { clientName } } });
      await h.sandbox.window.fetch(url, { ...init, body });
      assert.strictEqual(JSON.parse(h.requests.at(-1)[1].body).params, 'original');
    }
    const different = { ...init, body: JSON.stringify({ ...payload, videoId: 'different' }) };
    await h.sandbox.window.fetch(url, different);
    assert.strictEqual(h.requests.at(-1)[1], different);
    await h.sandbox.window.fetch(url.replace('/player', '/next'), init);
    assert.strictEqual(h.requests.at(-1)[1], init);
    h.sandbox.document.dispatchEvent({ type: 'yt-navigate-start' });
    await h.sandbox.window.fetch(url, init);
    assert.strictEqual(h.requests.at(-1)[1], init);
  });

  await t.test('SABR gzip rewriting fails open on invalid, oversized, unrelated and unavailable compression', async () => {
    const { gzipSync } = require('node:zlib');
    const h = createSabrSandbox();
    await h.sandbox.window.fetch(sabrUrl);
    h.runRetry();
    const headers = { 'content-encoding': 'gzip' };
    const valid = gzipSync(JSON.stringify({ videoId: '5URefVYaJrA', playbackContext: { contentPlaybackContext: {} } }));
    const url = 'https://www.youtube.com/youtubei/v1/player';
    for (const [target, body] of [
      [url, Uint8Array.from([31, 139, 8, 0])],
      [url, gzipSync('invalid JSON')],
      [url, gzipSync('x'.repeat(1000001))],
      [url, new Uint8Array(1000001)],
      [url, gzipSync('{"videoId":"different","playbackContext":{"contentPlaybackContext":{}}}')],
      ['https://example.com/youtubei/v1/player', valid],
      ['https://www.youtube.com/youtubei/v1/next', valid],
      [url, new Response(valid).body]
    ]) {
      const init = { method: 'POST', headers, body };
      await h.sandbox.window.fetch(target, init);
      assert.strictEqual(h.requests.at(-1)[1], init);
      if (body.getReader) assert.strictEqual(body.locked, false, 'caller-owned streams are never consumed');
    }
    h.sandbox.DecompressionStream = undefined;
    const init = { method: 'POST', headers, body: valid };
    await h.sandbox.window.fetch(url, init);
    assert.strictEqual(h.requests.at(-1)[1], init);
  });

  await t.test('SABR gzip preparation stops at its deadline or a navigation change', async () => {
    const { gzipSync } = require('node:zlib');
    const init = { method: 'POST', headers: { 'content-encoding': 'gzip' }, body: gzipSync(JSON.stringify({ videoId: '5URefVYaJrA', playbackContext: { contentPlaybackContext: {} } })) };
    for (const reason of ['timeout', 'navigation']) {
      const h = createSabrSandbox();
      await h.sandbox.window.fetch(sabrUrl);
      h.runRetry();
      if (reason === 'timeout') h.sandbox.DecompressionStream = class {
        constructor() { return new TransformStream({ transform() { return new Promise(() => {}); } }); }
      };
      const pending = h.sandbox.window.fetch('https://www.youtube.com/youtubei/v1/player', init);
      if (reason === 'timeout') h.timers.find(timer => timer.ms === 200 && !timer.cancelled).fn();
      else h.sandbox.document.dispatchEvent({ type: 'yt-navigate-start' });
      await pending;
      assert.strictEqual(h.requests.at(-1)[1], init, reason);
    }
  });

  await t.test('SABR skips session reload if radio context cannot be preserved', async () => {
    const h = createSabrSandbox({ playlist: true });
    h.manager.getPlaylistData = () => null;
    await h.sandbox.window.fetch(sabrUrl);
    h.runRetry();
    assert.deepStrictEqual(h.calls, []);
  });

  await t.test('SABR leaves ordinary playback, ads, excluded clients and malformed bodies alone', async () => {
    const cases = [
      h => { h.sandbox.CONFIG.enabled = false; },
      h => { h.sandbox.CONFIG.stripping = false; },
      h => { h.video.currentTime = 10; },
      h => { h.video.readyState = 3; },
      h => { h.video.buffered.length = 1; },
      h => { h.player.getPlayerState = () => 2; },
      h => { h.player.classList.contains = () => true; },
      h => { h.response.videoDetails.isLive = true; },
      h => { h.response.videoDetails.isLiveContent = true; },
      h => { h.response.videoDetails.videoId = 'differentVideo'; },
      h => { h.response.playabilityStatus.status = 'UNPLAYABLE'; },
      h => { h.sandbox.window.location.href = 'https://music.youtube.com/watch?v=5URefVYaJrA'; },
      h => { h.sandbox.window.location.href = 'https://www.youtube.com/shorts/5URefVYaJrA'; },
      h => { h.sandbox.window.ytInitialData = { topbar: { desktopTopbarRenderer: { logo: { topbarLogoRenderer: { iconImage: { iconType: 'YOUTUBE_PREMIUM_LOGO' } } } } } }; }
    ];
    for (const change of cases) {
      const h = createSabrSandbox();
      change(h);
      assert.strictEqual(await h.sandbox.window.fetch(sabrUrl), h.original());
      h.runRetry();
      assert.deepStrictEqual(h.calls, []);
    }
    for (const bytes of [Uint8Array.from([35, 99, 32, 224, 93]), Uint8Array.from([21, 3, 32, 224, 93]), new Uint8Array(2000)]) {
      const h = createSabrSandbox({ fetch: () => new Response(bytes) });
      const result = await h.sandbox.window.fetch(sabrUrl);
      assert.strictEqual(result, h.original());
      assert.deepStrictEqual(new Uint8Array(await result.arrayBuffer()), bytes);
      h.runRetry();
      assert.deepStrictEqual(h.calls, []);
    }
    for (const url of [sabrUrl.replace('sabr=1', 'sabr=0'), sabrUrl.replace('rr1.googlevideo.com', 'googlevideo.com.evil.test'), sabrUrl.replace('/videoplayback', '/other')]) {
      const h = createSabrSandbox();
      assert.strictEqual(await h.sandbox.window.fetch(url), h.original());
    }
  });

  await t.test('SABR cancels stale retry after navigation, config change, or first playback', async () => {
    for (const change of [
      h => h.sandbox.document.dispatchEvent({ type: 'yt-navigate-start' }),
      h => { h.sandbox.CONFIG.enabled = false; },
      h => { h.sandbox.CONFIG.stripping = false; },
      h => h.sandbox.document.dispatchEvent({ type: 'playing', target: h.video }),
      h => { h.video.readyState = 2; }
    ]) {
      const h = createSabrSandbox();
      await h.sandbox.window.fetch(sabrUrl);
      change(h);
      h.runRetry();
      assert.deepStrictEqual(h.calls, []);
    }
  });

  await t.test('SABR times out an incomplete control response and passes its stream through', async () => {
    let source;
    const stream = new ReadableStream({ start(controller) { source = controller; controller.enqueue(Uint8Array.from([35])); } });
    const h = createSabrSandbox({ fetch: () => new Response(stream) });
    const pending = h.sandbox.window.fetch(sabrUrl);
    await new Promise(resolve => setImmediate(resolve));
    h.timers.find(t => t.ms === 100).fn();
    const result = await pending;
    assert.strictEqual(result, h.original());
    source.enqueue(Uint8Array.from([3, 32, 224, 93]));
    source.close();
    assert.deepStrictEqual(new Uint8Array(await result.arrayBuffer()), backoffBytes);
    assert.deepStrictEqual(h.calls, []);
  });

  await t.test('beacon suppression allows active accelerated ads and uses late bridge querySelector', () => {
    let adShowing = false;
    let bridgeQueries = 0;
    const openedUrls = [];
    const sentUrls = [];
    const sandbox = createStrippingSandbox(
      { enabled: true, stripping: true, acceleration: true },
      undefined,
      'www.youtube.com',
      (s) => {
        s.XMLHttpRequest = class {
          open(method, url) { this._testUrl = url; openedUrls.push(url); }
          send() { sentUrls.push(this._testUrl); }
          addEventListener() {}
        };
        s.document.querySelector = (sel) => (adShowing && sel.includes('.ad-showing') ? {} : null);
      }
    );

    const xhr = new sandbox.XMLHttpRequest();
    xhr.open('GET', 'https://www.youtube.com/ptracking?idle=1');
    xhr.send();
    assert.strictEqual(sentUrls.length, 0, 'suppressed outside active ad playback');

    adShowing = true;
    xhr.open('GET', 'https://www.youtube.com/pcs/activeview?ad=1');
    xhr.send();
    assert.deepStrictEqual(sentUrls, ['https://www.youtube.com/pcs/activeview?ad=1']);

    sandbox.window.__CHROMA_INTERNAL__ = {
      api: {
        querySelector: () => { bridgeQueries++; return null; },
        setInterval: () => 1,
        clearInterval: () => {},
        addDocEventListener: (e, cb) => sandbox.document.addEventListener(e, cb)
      },
      config: { enabled: true, stripping: true, acceleration: true, accelerationSpeed: 8 }
    };
    xhr.open('GET', 'https://www.youtube.com/ptracking?late=1');
    assert.ok(bridgeQueries > 0, 'beacon suppression should resolve late bridge querySelector');
  });

  // ── JSON.parse interceptor respects stripping flag ──
  await t.test('JSON.parse strips ad fields when stripping is enabled', (st) => {
    const sandbox = createStrippingSandbox({ stripping: true });
    const input = JSON.stringify({ adPlacements: [{}], videoDetails: { title: 'Test' } });
    const result = sandbox.JSON.parse(input);
    assert.strictEqual('adPlacements' in result, false, 'adPlacements should be stripped');
    assert.ok(result.videoDetails, 'non-ad fields should be preserved');
  });

  await t.test('JSON.parse passes through when stripping is disabled', (st) => {
    const sandbox = createStrippingSandbox({ stripping: false });
    const input = JSON.stringify({ adPlacements: [{}], videoDetails: { title: 'Test' } });
    const result = sandbox.JSON.parse(input);
    assert.ok('adPlacements' in result, 'adPlacements should not be stripped when stripping is off');
  });

  await t.test('JSON.parse strips nested playerResponse ad fields', (st) => {
    const sandbox = createStrippingSandbox({ stripping: true });
    const input = JSON.stringify({
      playerResponse: { adPlacements: [{}], playerAds: [{}], streamingData: {} },
      videoId: 'abc'
    });
    const result = sandbox.JSON.parse(input);
    assert.strictEqual('adPlacements' in result.playerResponse, false);
    assert.strictEqual('playerAds'    in result.playerResponse, false);
    assert.ok(result.playerResponse.streamingData, 'non-ad fields inside playerResponse preserved');
  });

  await t.test('beacon suppression respects enabled/feature gates and resets on reused XHR', () => {
    const openedUrls = [];
    const sentUrls = [];
    const createXhrSandbox = (configOverrides) => createStrippingSandbox(
      configOverrides,
      undefined,
      'www.youtube.com',
      (s) => {
        s.XMLHttpRequest = class {
          open(method, url) {
            this._testUrl = url;
            openedUrls.push(url);
          }
          send() {
            sentUrls.push(this._testUrl);
          }
          addEventListener() {}
        };
      }
    );

    const disabledSandbox = createXhrSandbox({ enabled: false, stripping: true, acceleration: true });
    for (const url of ['https://www.youtube.com/pcs/activeview?a=1', 'https://www.youtube.com/ptracking?b=2']) {
      const xhr = new disabledSandbox.XMLHttpRequest();
      xhr.open('GET', url);
      xhr.send();
    }
    assert.strictEqual(openedUrls.length, 2, 'must not suppress beacons when Chroma is disabled');
    assert.strictEqual(sentUrls.length, 2);

    openedUrls.length = 0;
    sentUrls.length = 0;
    const inactiveFeaturesSandbox = createXhrSandbox({ enabled: true, stripping: false, acceleration: false });
    const inactiveXhr = new inactiveFeaturesSandbox.XMLHttpRequest();
    inactiveXhr.open('GET', 'https://www.youtube.com/ptracking?c=3');
    inactiveXhr.send();
    assert.deepStrictEqual(openedUrls, ['https://www.youtube.com/ptracking?c=3']);
    assert.deepStrictEqual(sentUrls, ['https://www.youtube.com/ptracking?c=3']);

    openedUrls.length = 0;
    sentUrls.length = 0;
    const activeSandbox = createXhrSandbox({ enabled: true, stripping: true, acceleration: false });
    const reusedXhr = new activeSandbox.XMLHttpRequest();
    reusedXhr.open('GET', 'https://www.youtube.com/ptracking?d=4');
    reusedXhr.send();
    assert.strictEqual(sentUrls.length, 0, 'beacon should be suppressed when active outside ad session');

    reusedXhr.open('GET', 'https://www.youtube.com/api/stats/playback?v=1');
    reusedXhr.send();
    assert.deepStrictEqual(openedUrls, ['https://www.youtube.com/api/stats/playback?v=1']);
    assert.deepStrictEqual(sentUrls, ['https://www.youtube.com/api/stats/playback?v=1']);
  });

  await t.test('reused XHR clears prior stripped response overrides cleanly', () => {
    const sandbox = createStrippingSandbox(
      { enabled: true, stripping: true },
      undefined,
      'www.youtube.com',
      (s) => {
        s.XMLHttpRequest = class {
          constructor() {
            this._listeners = {};
            this._rawResponseText = '';
            this.readyState = 0;
            this.responseType = '';
          }
          get responseText() { return this._rawResponseText; }
          get response() { return this._rawResponseText; }
          open(method, url) {
            this._testUrl = url;
            this.readyState = 1;
          }
          addEventListener(type, fn) {
            (this._listeners[type] = this._listeners[type] || []).push(fn);
          }
          send() {
            this.readyState = 4;
            if (this._testUrl.includes('/youtubei/v1/player')) {
              this._rawResponseText = JSON.stringify({
                adPlacements: [{ id: 1 }],
                videoDetails: { title: this._testUrl }
              });
            } else {
              this._rawResponseText = JSON.stringify({ ok: true, secondRequest: true });
            }
            for (const fn of this._listeners.readystatechange || []) {
              fn.call(this);
            }
          }
        };
      }
    );

    const xhr = new sandbox.XMLHttpRequest();
    xhr.open('POST', 'https://www.youtube.com/youtubei/v1/player?a=1');
    xhr.send();
    const firstParsed = sandbox._nativeJSONParse(xhr.responseText);
    assert.strictEqual('adPlacements' in firstParsed, false);
    assert.strictEqual(firstParsed.videoDetails.title, 'https://www.youtube.com/youtubei/v1/player?a=1');

    // Reusing the same XHR instance for a different request must not freeze or re-corrupt responses
    xhr.open('GET', 'https://www.youtube.com/api/other');
    xhr.send();
    assert.deepStrictEqual(sandbox._nativeJSONParse(xhr.responseText), { ok: true, secondRequest: true });
    assert.deepStrictEqual(sandbox._nativeJSONParse(xhr.response), { ok: true, secondRequest: true });

    // And reusing it for another stripped player response updates both response properties
    xhr.open('POST', 'https://www.youtube.com/youtubei/v1/player?a=2');
    xhr.send();
    const thirdParsed = sandbox._nativeJSONParse(xhr.responseText);
    assert.strictEqual('adPlacements' in thirdParsed, false);
    assert.strictEqual(thirdParsed.videoDetails.title, 'https://www.youtube.com/youtubei/v1/player?a=2');
  });

  await t.test('pre-send readystatechange listeners observe stripped text and json responses without defining responseText on json XHRs', () => {
    const sandbox = createStrippingSandbox(
      { enabled: true, stripping: true },
      undefined,
      'www.youtube.com',
      (s) => {
        s.XMLHttpRequest = class {
          constructor() {
            this._listeners = {};
            this._rawResponseText = '';
            this._rawJson = null;
            this.readyState = 0;
            this.responseType = '';
          }
          get responseText() {
            if (this.responseType === 'json') throw new Error('InvalidStateError');
            return this._rawResponseText;
          }
          get response() {
            return this.responseType === 'json' ? this._rawJson : this._rawResponseText;
          }
          open(method, url) {
            this._testUrl = url;
            this.readyState = 1;
          }
          addEventListener(type, fn) {
            (this._listeners[type] = this._listeners[type] || []).push(fn);
          }
          send() {
            this.readyState = 4;
            const payload = { adPlacements: [{ id: 1 }], videoDetails: { title: 'Clean Video' } };
            this._rawResponseText = JSON.stringify(payload);
            this._rawJson = payload;
            for (const fn of this._listeners.readystatechange || []) {
              fn.call(this);
            }
          }
        };
      }
    );

    const textXhr = new sandbox.XMLHttpRequest();
    textXhr.open('POST', 'https://www.youtube.com/youtubei/v1/player');
    let observedText = null;
    textXhr.addEventListener('readystatechange', function() {
      if (this.readyState === 4) observedText = sandbox._nativeJSONParse(this.responseText);
    });
    textXhr.send();
    assert.strictEqual('adPlacements' in observedText, false);
    assert.strictEqual(observedText.videoDetails.title, 'Clean Video');

    const jsonXhr = new sandbox.XMLHttpRequest();
    jsonXhr.open('POST', 'https://www.youtube.com/youtubei/v1/player');
    jsonXhr.responseType = 'json';
    let observedJson = null;
    jsonXhr.addEventListener('readystatechange', function() {
      if (this.readyState === 4) observedJson = this.response;
    });
    jsonXhr.send();
    assert.strictEqual('adPlacements' in observedJson, false);
    assert.strictEqual(observedJson.videoDetails.title, 'Clean Video');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(jsonXhr, 'responseText'), false);
  });

  await t.test('Function.prototype.toString spoofing cloaks self-inspection without own .toString property', () => {
    const sandbox = createStrippingSandbox({ enabled: true, stripping: true });

    const result = vm.runInContext(`({
      selfCall: Function.prototype.toString.call(Function.prototype.toString),
      propToString: Function.prototype.toString.toString(),
      hasOwnToString: Object.prototype.hasOwnProperty.call(Function.prototype.toString, 'toString'),
      xhrOpen: Function.prototype.toString.call(XMLHttpRequest.prototype.open),
      jsonParse: Function.prototype.toString.call(JSON.parse)
    })`, sandbox);

    assert.strictEqual(result.selfCall, 'function toString() { [native code] }');
    assert.strictEqual(result.propToString, 'function toString() { [native code] }');
    assert.strictEqual(result.hasOwnToString, false);
    assert.strictEqual(result.xhrOpen, 'function open() { [native code] }');
    assert.strictEqual(result.jsonParse, 'function parse() { [native code] }');
  });

  await t.test('non-YouTube host exits before installing broad page hooks', (st) => {
    const sandbox = createStrippingSandbox({ stripping: true }, undefined, 'example.com');
    const result = sandbox.JSON.parse(JSON.stringify({ adPlacements: [{}], videoDetails: { title: 'Test' } }));

    assert.strictEqual(sandbox.JSON.parse, sandbox._nativeJSONParse);
    assert.strictEqual(sandbox.window.fetch, sandbox._nativeFetch);
    assert.ok('adPlacements' in result, 'non-YouTube pages should not get YouTube payload pruning');
    assert.strictEqual(sandbox.CONFIG, undefined, 'test-only exports should not be installed after scope guard exit');
  });

  await t.test('Bug 8 yt_handler stealth and pre-open readystatechange regressions', () => {
    const sandbox = createStrippingSandbox(
      { enabled: true, stripping: true },
      undefined,
      'www.youtube.com',
      (s) => {
        s.XMLHttpRequest = class {
          constructor() {
            this._listeners = {};
            this._rawResponseText = '';
            this._rawJson = null;
            this.readyState = 0;
            this.responseType = '';
          }
          get responseText() {
            if (this.responseType === 'json') throw new Error('InvalidStateError');
            return this._rawResponseText;
          }
          get response() {
            return this.responseType === 'json' ? this._rawJson : this._rawResponseText;
          }
          open(method, url) {
            this._testUrl = url;
            this.readyState = 1;
          }
          addEventListener(type, fn) {
            (this._listeners[type] = this._listeners[type] || []).push(fn);
          }
          send() {
            this.readyState = 4;
            const payload = { adPlacements: [{ id: 1 }], videoDetails: { title: 'PreOpen' } };
            this._rawResponseText = JSON.stringify(payload);
            this._rawJson = payload;
            for (const fn of this._listeners.readystatechange || []) {
              fn.call(this);
            }
          }
        };
      }
    );

    const fetchMeta = vm.runInContext(`({
      tag: Object.prototype.toString.call(window.fetch),
      name: window.fetch.name,
      hasPrototypeOnToString: 'prototype' in Function.prototype.toString
    })`, sandbox);
    assert.strictEqual(fetchMeta.tag, '[object Function]');
    assert.strictEqual(fetchMeta.name, 'fetch');
    assert.strictEqual(fetchMeta.hasPrototypeOnToString, false);

    let thrownStack = '';
    try {
      vm.runInContext('Function.prototype.toString.call(null)', sandbox);
    } catch (err) {
      thrownStack = String(err.stack || '');
    }
    assert.doesNotMatch(thrownStack, /yt_handler\.js/);

    const textXhr = new sandbox.XMLHttpRequest();
    let preOpenText = null;
    textXhr.addEventListener('readystatechange', function() {
      if (this.readyState === 4) preOpenText = sandbox._nativeJSONParse(this.responseText);
    });
    textXhr.open('POST', 'https://www.youtube.com/youtubei/v1/player');
    textXhr.send();
    assert.strictEqual('adPlacements' in preOpenText, false);
    assert.strictEqual(preOpenText.videoDetails.title, 'PreOpen');

    const jsonXhr = new sandbox.XMLHttpRequest();
    jsonXhr.responseType = 'json';
    let preOpenJson = null;
    jsonXhr.addEventListener('readystatechange', function() {
      if (this.readyState === 4) preOpenJson = this.response;
    });
    jsonXhr.open('POST', 'https://www.youtube.com/youtubei/v1/player');
    jsonXhr.send();
    assert.strictEqual('adPlacements' in preOpenJson, false);
    assert.strictEqual(preOpenJson.videoDetails.title, 'PreOpen');
    assert.strictEqual(Object.prototype.hasOwnProperty.call(jsonXhr, 'responseText'), false);
  });
});

// ─── SECURE BRIDGE INITIALIZATION FLOW ─────
test('Secure Bridge Initialization Flow', async (t) => {
  const createBridgeSandbox = () => {
    const sandbox = {
      document: {
        readyState: 'complete',
        createElement: tag => createMockElement(tag),
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: () => null,
        getElementsByClassName: () => [],
        _listeners: {},
        addEventListener(evt, cb) { (this._listeners[evt] = this._listeners[evt] || []).push(cb); },
        removeEventListener: () => {},
        dispatchEvent(e) { (this._listeners[e.type] || []).forEach(cb => cb(e)); }
      },
      window: {
        location: { hostname: 'www.youtube.com' },
        addEventListener: () => {},
        removeEventListener: () => {},
        setTimeout: fn => fn(),
        setInterval: () => 1,
        clearInterval: () => {}
      },
      location: { hostname: 'www.youtube.com' },
      XMLHttpRequest: class { open() {} send() {} },
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: fn => fn(),
      console, Object, Array, Number, String, Boolean, Math, Date, Promise, Error,
      __CHROMA_INTERNAL_TEST_STRICT__: true
    };
    sandbox.globalThis = sandbox;
    sandbox.window.__CHROMA_INTERNAL__ = {
      api: {
        querySelector: s => sandbox.document.querySelector(s),
        setInterval: (f, ms) => sandbox.setInterval(f, ms),
        clearInterval: id => sandbox.clearInterval(id),
        addDocEventListener: (e, f) => sandbox.document.addEventListener(e, f)
      },
      config: null
    };
    vm.createContext(sandbox);
    vm.runInContext(youtubeJsCode, sandbox);
    return sandbox;
  };

  await t.test('yt_handler no longer owns or exports ad acceleration functions', () => {
    const sandbox = createBridgeSandbox();
    assert.strictEqual(sandbox.shouldAccelerate, undefined);
    assert.strictEqual(sandbox.initAdOverlay, undefined);
    assert.strictEqual(sandbox.handleAdAcceleration, undefined);
  });

  await t.test('starts inert and ignores forged public config/init details', async () => {
    const sandbox = createBridgeSandbox();

    assert.strictEqual(sandbox.CONFIG.enabled, false);
    assert.strictEqual(sandbox.CONFIG.stripping, false);
    sandbox.document.dispatchEvent({
      type: '__EXT_INIT__',
      detail: { active: true, stripping: true, acceleration: true }
    });
    sandbox.document.dispatchEvent({
      type: '__CHROMA_CONFIG_UPDATE__',
      detail: { enabled: true, stripping: true, acceleration: true }
    });

    assert.strictEqual(sandbox.CONFIG.enabled, false);
    assert.strictEqual(sandbox.CONFIG.stripping, false);
    assert.strictEqual(sandbox.CONFIG.acceleration, false);
  });

  await t.test('a protected bridge snapshot activates on a detail-free notification', async () => {
    const sandbox = createBridgeSandbox();
    sandbox.window.__CHROMA_INTERNAL__.config = {
      enabled: true,
      stripping: false,
      acceleration: true,
      accelerationSpeed: 12
    };
    sandbox.window.__CHROMA_INTERNAL__.revision = 1;
    sandbox.document.dispatchEvent({ type: '__CHROMA_CONFIG_UPDATE__' });

    assert.strictEqual(sandbox.CONFIG.enabled, true);
    assert.strictEqual(sandbox.CONFIG.stripping, false);
    assert.strictEqual(sandbox.CONFIG.acceleration, true);
    assert.strictEqual(sandbox.CONFIG.accelerationSpeed, 12);

    sandbox.window.__CHROMA_INTERNAL__.config = {
      enabled: false,
      stripping: false,
      acceleration: false,
      accelerationSpeed: 12
    };
    sandbox.window.__CHROMA_INTERNAL__.revision = 2;
    sandbox.document.dispatchEvent({ type: '__CHROMA_CONFIG_UPDATE__' });
    assert.strictEqual(sandbox.CONFIG.enabled, false);
    assert.strictEqual(sandbox.CONFIG.acceleration, false);

    sandbox.document.dispatchEvent({
      type: '__CHROMA_CONFIG_UPDATE__',
      detail: { enabled: true, acceleration: true }
    });
    assert.strictEqual(sandbox.CONFIG.enabled, false, 'same-revision forged signals are ignored');
  });
});

test('YouTube media path is registered in manifest without Prime bridge/handler', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'extension', 'manifest.json'), 'utf8'));
  const entries = manifest.content_scripts || [];
  const protectionIndex = entries.findIndex(entry => entry.js?.includes('content/protection.js'));
  const interceptorIndex = entries.findIndex(entry => entry.js?.includes('content/interceptor.js'));
  const youtubeIndex = entries.findIndex(entry => entry.js?.includes('content/yt_handler.js'));
  const primeIndex = entries.findIndex(entry => entry.js?.includes('content/prm_handler.js'));
  const youtubeMatch = '*://*.youtube.com/*';
  const explicitPrimeBridgeMatches = [protectionIndex, interceptorIndex]
    .flatMap(index => entries[index]?.matches || [])
    .filter(match => /amazon|primevideo/i.test(match));

  assert.strictEqual(primeIndex, -1, 'prm_handler.js must not be registered in manifest.json');
  assert.deepStrictEqual(explicitPrimeBridgeMatches, [], 'Prime hosts must not receive the media bridge');
  assert.ok(protectionIndex > -1, 'YouTube must retain the isolated-world config relay');
  assert.ok(interceptorIndex > protectionIndex, 'YouTube MAIN bridge must follow its config relay');
  assert.ok(youtubeIndex > interceptorIndex, 'YouTube handler must follow its MAIN bridge');

  for (const index of [protectionIndex, interceptorIndex, youtubeIndex]) {
    assert.ok(entries[index].matches.includes(youtubeMatch), `${entries[index].js.join(', ')} must match YouTube`);
  }
  assert.strictEqual(entries[interceptorIndex].world, 'MAIN');
  assert.strictEqual(entries[youtubeIndex].world, 'MAIN');
  assert.strictEqual(entries[youtubeIndex].run_at, 'document_start');
  assert.strictEqual(entries[youtubeIndex].all_frames, true);
});

// ─── 3-TIER SERVER-SIDE /WATCH OVERRIDE ─────
test('3-tier server-side /watch override', async (t) => {
  const { gzipSync } = require('node:zlib');

  const flushMicrotasks = () => new Promise(resolve => setTimeout(resolve, 15));

  const makeYtcfg = () => ({
    data_: {},
    d() { return this.data_; },
    set(...args) {
      if (args.length > 1) this.data_[args[0]] = args[1];
      else Object.assign(this.data_, args[0]);
    }
  });

  const createOverrideHarness = ({
    href = 'https://www.youtube.com/watch?v=_lvztttSpS8',
    hostname = 'www.youtube.com',
    pathname = '/watch',
    cookie = '',
    config = { enabled: true, stripping: true, acceleration: false, accelerationSpeed: 8 },
    strictExports = true,
    mintHtml = '{"encryptedHostFlags":"MINTED_EHF_1","VISITOR_DATA":"MINTED_VD_1"}',
    playerHandler = null,
    setupDoc = null
  } = {}) => {
    const calls = [];
    const timers = [];
    let mintCount = 0;

    const mockFetch = async (input, init) => {
      const isReq = input instanceof Request;
      const url = isReq ? input.url : String(input);
      const method = (init?.method || (isReq ? input.method : 'GET')).toUpperCase();
      const headers = new Headers(init?.headers ?? (isReq ? input.headers : undefined));
      let bodyText = null;
      let bodyRaw = null;
      if (init?.body != null) {
        if (typeof init.body === 'string') bodyText = init.body;
        else bodyRaw = init.body;
      } else if (isReq && method !== 'GET') {
        bodyRaw = await input.clone().arrayBuffer();
      }
      calls.push({ url, method, headers: Object.fromEntries(headers.entries()), bodyText, bodyRaw });

      if (url.includes('/embed/jNQXAC9IVRw?eb=1')) {
        mintCount++;
        const html = typeof mintHtml === 'function' ? mintHtml(mintCount, headers) : mintHtml;
        return new Response(html, { status: 200, headers: { 'Content-Type': 'text/html' } });
      }
      if (playerHandler) {
        return playerHandler({ url, method, headers, bodyText, bodyRaw, calls });
      }
      return new Response(JSON.stringify({ playabilityStatus: { status: 'OK' } }), { status: 200 });
    };

    const loc = { href, hostname, pathname };
    const doc = {
      readyState: 'complete',
      cookie,
      createElement: () => createMockElement('div'),
      querySelector: () => null,
      querySelectorAll: () => [],
      getElementById: () => null,
      getElementsByClassName: () => [],
      head: createMockElement('head'),
      body: createMockElement('body'),
      documentElement: createMockElement('html'),
      adoptedStyleSheets: [],
      _listeners: {},
      addEventListener(e, cb) { (this._listeners[e] = this._listeners[e] || []).push(cb); },
      removeEventListener() {},
      dispatchEvent(e) { (this._listeners[e.type] || []).forEach(cb => cb(e)); }
    };
    if (setupDoc) setupDoc(doc);

    const win = {
      location: loc,
      document: doc,
      fetch: mockFetch,
      crypto: globalThis.crypto,
      addEventListener() {},
      removeEventListener() {},
      innerHeight: 1000,
      innerWidth: 1000,
      setTimeout: (fn, ms) => {
        const timer = { fn, ms, cancelled: false };
        timers.push(timer);
        return timer;
      },
      clearTimeout: timer => { if (timer) timer.cancelled = true; },
      setInterval: () => 1,
      clearInterval: () => {},
      MutationObserver: class { observe() {} disconnect() {} }
    };

    const sandbox = {
      window: win,
      document: doc,
      location: loc,
      console: { debug() {}, log() {}, warn() {}, error() {} },
      URL,
      Headers,
      Request,
      Response,
      Blob,
      TextEncoder,
      TextDecoder,
      DecompressionStream,
      CompressionStream,
      ReadableStream,
      Uint8Array,
      ArrayBuffer,
      Map,
      Set,
      WeakMap,
      WeakSet,
      Object,
      Array,
      Number,
      String,
      Boolean,
      Math,
      Date,
      Promise,
      Error,
      Symbol,
      Proxy,
      JSON: { parse: JSON.parse, stringify: JSON.stringify },
      crypto: globalThis.crypto,
      CSSStyleSheet: class { replaceSync() {} },
      CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
      MutationObserver: class { observe() {} disconnect() {} },
      XMLHttpRequest: class { open() {} send() {} addEventListener() {} },
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: win.setTimeout,
      clearTimeout: win.clearTimeout,
      requestAnimationFrame: () => {}
    };
    if (strictExports) sandbox.__CHROMA_INTERNAL_TEST_STRICT__ = true;
    sandbox.globalThis = sandbox;
    sandbox._nativeFetch = mockFetch;
    sandbox._nativeJSONParse = sandbox.JSON.parse;

    win.__CHROMA_INTERNAL__ = {
      api: {
        querySelector: s => doc.querySelector(s),
        querySelectorAll: s => doc.querySelectorAll(s),
        getElementsByClassName: s => doc.getElementsByClassName(s),
        createElement: t => doc.createElement(t),
        setInterval: () => 1,
        clearInterval: () => {},
        requestAnimationFrame: () => {},
        addDocEventListener: (e, cb) => doc.addEventListener(e, cb),
        removeDocEventListener: () => {},
        createCssStyleSheet: () => new sandbox.CSSStyleSheet(),
        getAdoptedStyleSheets: () => doc.adoptedStyleSheets,
        setAdoptedStyleSheets: sheets => { doc.adoptedStyleSheets = sheets; }
      },
      config: { ...config },
      revision: 0
    };

    vm.createContext(sandbox);
    vm.runInContext(youtubeJsCode, sandbox);
    return {
      sandbox,
      win,
      doc,
      calls,
      timers,
      getMintCount: () => mintCount,
      runRetry: () => timers.filter(tm => tm.ms === 1000 && !tm.cancelled).splice(0).forEach(tm => { tm.cancelled = true; tm.fn(); })
    };
  };

  await t.test('clean-room and stealth invariants hold without leaking __embedBlockerStats', () => {
    assert.strictEqual(youtubeJsCode.includes('trustedTypes.createPolicy'), false);
    assert.strictEqual(youtubeJsCode.includes('window.__embedBlockerStats'), false);
    assert.strictEqual(/\.open\s*\([^)]*,\s*false\s*\)/.test(youtubeJsCode), false);

    const h = createOverrideHarness({ strictExports: false });
    assert.strictEqual(h.win.__embedBlockerStats, undefined);
    const meta = vm.runInContext(`({
      tag: Object.prototype.toString.call(window.fetch),
      name: window.fetch.name,
      toStr: Function.prototype.toString.call(window.fetch)
    })`, h.sandbox);
    assert.strictEqual(meta.tag, '[object Function]');
    assert.strictEqual(meta.name, 'fetch');
    assert.strictEqual(meta.toStr, 'function fetch() { [native code] }');
  });

  await t.test('Tier-1 pre-warms EHF once via ytcfg and reuses it across gzipped SPA player calls preserving adBreakHeartbeatParams', async () => {
    const h = createOverrideHarness({
      playerHandler: () => new Response(JSON.stringify({
        playabilityStatus: { status: 'OK' },
        adBreakHeartbeatParams: 'KEEP_HB_PARAMS',
        streamingData: { serverAbrStreamingUrl: 'https://clean-embed' }
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    });

    h.win.ytcfg = makeYtcfg();
    h.win.ytcfg.set({
      VISITOR_DATA: 'WATCH_VD_123',
      INNERTUBE_CLIENT_VERSION: '2.20261222.00.00',
      STS: 20802
    });
    await flushMicrotasks();
    assert.strictEqual(h.getMintCount(), 1);
    assert.strictEqual(h.calls[0].headers['x-goog-visitor-id'], 'WATCH_VD_123');

    for (const vid of ['_lvztttSpS8', 'qo9NYpDJkSo']) {
      const payload = {
        videoId: vid,
        serviceIntegrityDimensions: { poToken: 'LIVE_PO==' },
        context: { client: { clientName: 'WEB', clientVersion: '2.20261222.00.00', visitorData: 'WATCH_VD_123' } },
        playbackContext: { contentPlaybackContext: { signatureTimestamp: 20802 } }
      };
      const res = await h.win.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers: {
          'Content-Encoding': 'gzip',
          'X-YouTube-Client-Name': '1',
          'x-goog-eom-visitor-id': 'EOM_STALE'
        },
        body: new Uint8Array(gzipSync(JSON.stringify(payload)))
      });
      const data = await res.json();
      assert.strictEqual(data.adBreakHeartbeatParams, 'KEEP_HB_PARAMS');
      assert.strictEqual(data.streamingData.serverAbrStreamingUrl, 'https://clean-embed');
    }

    assert.strictEqual(h.getMintCount(), 1);
    assert.strictEqual(h.calls.length, 3);
    for (const call of h.calls.slice(1)) {
      assert.strictEqual(call.headers['x-youtube-client-name'], '56');
      assert.strictEqual(call.headers['x-goog-visitor-id'], 'WATCH_VD_123');
      assert.strictEqual(call.headers['x-goog-eom-visitor-id'], undefined);
      assert.strictEqual(call.headers['content-encoding'], undefined);
      const sent = JSON.parse(call.bodyText);
      assert.strictEqual(sent.context.client.clientName, 'WEB_EMBEDDED_PLAYER');
      assert.strictEqual(sent.context.client.clientScreen, 'EMBED');
      assert.strictEqual(sent.context.thirdParty.embedUrl, 'https://www.youtube-nocookie.com/');
      assert.strictEqual(sent.playbackContext.contentPlaybackContext.encryptedHostFlags, 'MINTED_EHF_1');
      assert.strictEqual(sent.serviceIntegrityDimensions.poToken, 'LIVE_PO==');
    }
    assert.strictEqual(h.sandbox.__CHROMA_STATE_BRIDGE__.watchOverrideStats.spaEmbedHits, 2);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(h.sandbox.__CHROMA_STATE_BRIDGE__.activeStreamTier)), { videoId: 'qo9NYpDJkSo', tier: 'embed' });
  });

  await t.test('Tier-1 retries once with freshly minted EHF when cached EHF returns ERROR', async () => {
    const h = createOverrideHarness({
      mintHtml: count => `{"encryptedHostFlags":"EHF_${count}","VISITOR_DATA":"VD_1"}`,
      playerHandler: ({ bodyText }) => {
        const ehf = JSON.parse(bodyText).playbackContext?.contentPlaybackContext?.encryptedHostFlags;
        if (ehf === 'EHF_1') {
          return new Response(JSON.stringify({ playabilityStatus: { status: 'ERROR' } }), { status: 200 });
        }
        return new Response(JSON.stringify({ playabilityStatus: { status: 'OK' }, usedEhf: ehf }), { status: 200 });
      }
    });

    h.win.ytcfg = makeYtcfg();
    h.win.ytcfg.set({ VISITOR_DATA: 'VD_1' });
    await flushMicrotasks();

    const res = await h.win.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: { 'X-YouTube-Client-Name': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId: 'qo9NYpDJkSo',
        context: { client: { clientName: 'WEB', visitorData: 'VD_1' } },
        playbackContext: { contentPlaybackContext: { signatureTimestamp: 20802 } }
      })
    });
    const data = await res.json();
    assert.strictEqual(data.usedEhf, 'EHF_2');
    assert.strictEqual(h.getMintCount(), 2);
    assert.strictEqual(h.sandbox.__CHROMA_STATE_BRIDGE__.watchOverrideStats.spaEhfRetries, 1);
  });

  await t.test('Tier-1 get_watch splices ad-free playerResponse, preserves heartbeat & tracking, strips sidebar ads and encoding headers', async () => {
    const h = createOverrideHarness({
      playerHandler: ({ url, headers }) => {
        if (url.includes('/get_watch')) {
          return new Response(JSON.stringify([
            {
              responseType: 'PLAYER',
              playerResponse: {
                responseContext: { mainAppWebResponseContext: { trackingParam: 'GW_TP' } },
                trackingParams: 'GW_TPS',
                playabilityStatus: { status: 'OK' },
                videoDetails: { videoId: 'vYut1Vl9C7k', title: 'SNL' },
                microformat: { playerMicroformatRenderer: { kept: true } },
                playerConfig: { daiConfig: { enableServerStitchedDai: true } },
                adPlacements: [{ a: 1 }],
                playerAds: [{ p: 1 }],
                adSlots: [{ s: 1 }]
              }
            },
            {
              responseType: 'WATCH_NEXT',
              watchNextResponse: {
                contents: [
                  { adSlotRenderer: {} },
                  { compactVideoRenderer: { videoId: 'keep-sidebar' } }
                ]
              }
            }
          ]), {
            status: 200,
            headers: { 'content-type': 'application/json; charset=UTF-8', 'content-encoding': 'br', 'content-length': '999' }
          });
        }
        assert.strictEqual(headers.get('x-youtube-client-name'), '56');
        return new Response(JSON.stringify({
          playabilityStatus: { status: 'OK' },
          adBreakHeartbeatParams: 'EMBED_HB',
          streamingData: { serverAbrStreamingUrl: 'https://clean-gw' },
          playerConfig: {
            embeddedPlayerConfig: { embeddedPlayerMode: 'DEFAULT' },
            mediaCommonConfig: { ucfg: 'EMBED_UCFG' }
          }
        }), { status: 200 });
      }
    });

    const res = await h.win.fetch('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
      method: 'POST',
      headers: { 'Content-Encoding': 'gzip', 'X-YouTube-Client-Name': '1', 'Content-Type': 'application/json' },
      body: new Uint8Array(gzipSync(JSON.stringify({
        context: { client: { clientName: 'WEB', clientVersion: '2.20261222.00.00', visitorData: 'MINTED_VD_1' } },
        playerRequest: {
          videoId: 'vYut1Vl9C7k',
          playbackContext: { contentPlaybackContext: { signatureTimestamp: 20802 } }
        }
      })))
    });

    assert.strictEqual(res.headers.get('content-encoding'), null);
    assert.strictEqual(res.headers.get('content-length'), null);
    const items = await res.json();
    assert.strictEqual(items[0].playerResponse.adPlacements, undefined);
    assert.strictEqual(items[0].playerResponse.playerAds, undefined);
    assert.strictEqual(items[0].playerResponse.adSlots, undefined);
    assert.strictEqual(items[0].playerResponse.adBreakHeartbeatParams, 'EMBED_HB');
    assert.strictEqual(items[0].playerResponse.responseContext.mainAppWebResponseContext.trackingParam, 'GW_TP');
    assert.strictEqual(items[0].playerResponse.trackingParams, 'GW_TPS');
    assert.strictEqual(items[0].playerResponse.playerConfig.daiConfig, undefined);
    assert.strictEqual(items[0].playerResponse.playerConfig.embeddedPlayerConfig, undefined);
    assert.strictEqual(items[0].playerResponse.playerConfig.mediaCommonConfig.ucfg, 'EMBED_UCFG');
    assert.strictEqual(items[0].playerResponse.streamingData.serverAbrStreamingUrl, 'https://clean-gw');
    assert.deepStrictEqual(items[1].watchNextResponse.contents, [{ compactVideoRenderer: { videoId: 'keep-sidebar' } }]);
    assert.strictEqual(h.sandbox.__CHROMA_STATE_BRIDGE__.watchOverrideStats.getWatchEmbedHits, 1);
  });

  await t.test('general YT_API_PATHS fetch stripping deletes content-encoding and content-length headers', async () => {
    const h = createOverrideHarness({
      playerHandler: () => new Response(JSON.stringify({
        adPlacements: [{ a: 1 }],
        contents: [{ promotedSparklesTextSearchRenderer: {} }, { videoRenderer: { videoId: 'ok' } }]
      }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': '1234' }
      })
    });

    const res = await h.win.fetch('https://www.youtube.com/youtubei/v1/search?prettyPrint=false', { method: 'GET' });
    assert.strictEqual(res.headers.get('content-encoding'), null);
    assert.strictEqual(res.headers.get('content-length'), null);
    const data = await res.json();
    assert.strictEqual(data.adPlacements, undefined);
    assert.strictEqual(data.contents.length, 1);
  });

  await t.test('direct /watch hard load Case A and Case B swap via Application.create and loadVideoByPlayerVars', async () => {
    // Case A: resolved before create()
    const caseA = createOverrideHarness({
      playerHandler: () => new Response(JSON.stringify({
        playabilityStatus: { status: 'OK' },
        adBreakHeartbeatParams: 'INIT_HB',
        streamingData: { serverAbrStreamingUrl: 'https://initial-embed' }
      }), { status: 200 })
    });
    caseA.win.ytInitialPlayerResponse = {
      responseContext: { mainAppWebResponseContext: { trackingParam: 'WATCH_TP' } },
      trackingParams: 'TPS',
      playabilityStatus: { status: 'OK' },
      videoDetails: { videoId: '_lvztttSpS8' },
      adPlacements: [{ a: 1 }]
    };
    await flushMicrotasks();

    let receivedA = null;
    caseA.win.yt = { player: { Application: { create(_c, cfg) { receivedA = cfg; return {}; } } } };
    caseA.win.yt.player.Application.create({}, { args: { raw_player_response: caseA.win.ytInitialPlayerResponse } }, {});
    assert.strictEqual(receivedA.args.raw_player_response.adPlacements, undefined);
    assert.strictEqual(receivedA.args.raw_player_response.adBreakHeartbeatParams, 'INIT_HB');
    assert.strictEqual(receivedA.args.raw_player_response.responseContext.mainAppWebResponseContext.trackingParam, 'WATCH_TP');
    assert.strictEqual(receivedA.args.raw_player_response.streamingData.serverAbrStreamingUrl, 'https://initial-embed');
    assert.strictEqual(caseA.sandbox.__CHROMA_STATE_BRIDGE__.watchOverrideStats.initialEmbedHits, 1);

    // Case B: still pending at create()
    let resolveEmbed;
    const gate = new Promise(r => { resolveEmbed = r; });
    const caseB = createOverrideHarness({
      playerHandler: async () => {
        await gate;
        return new Response(JSON.stringify({
          playabilityStatus: { status: 'OK' },
          streamingData: { serverAbrStreamingUrl: 'https://deferred-embed' }
        }), { status: 200 });
      }
    });
    caseB.win.ytInitialPlayerResponse = {
      videoDetails: { videoId: '_lvztttSpS8' },
      adPlacements: [{ a: 1 }],
      playerAds: [{ p: 1 }]
    };
    let createdB = null;
    let loadedB = null;
    caseB.win.yt = {
      player: {
        Application: {
          create(_c, cfg) {
            createdB = cfg;
            return { loadVideoByPlayerVars(args) { loadedB = args; } };
          }
        }
      }
    };
    caseB.win.yt.player.Application.create({}, { args: { raw_player_response: caseB.win.ytInitialPlayerResponse } }, {});
    assert.strictEqual(createdB.args.autoplay, '0');
    assert.strictEqual(createdB.args.raw_player_response.adPlacements, undefined);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(caseB.sandbox.__CHROMA_STATE_BRIDGE__.activeStreamTier)), { videoId: '_lvztttSpS8', tier: 'pending' });

    resolveEmbed();
    await flushMicrotasks();
    assert.strictEqual(loadedB.raw_player_response.streamingData.serverAbrStreamingUrl, 'https://deferred-embed');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(caseB.sandbox.__CHROMA_STATE_BRIDGE__.activeStreamTier)), { videoId: '_lvztttSpS8', tier: 'embed' });
  });

  await t.test('Case-B pending initial override ignores stale resolution after yt-navigate-start', async () => {
    let resolveEmbed;
    const gate = new Promise(r => { resolveEmbed = r; });
    const h = createOverrideHarness({
      playerHandler: async () => {
        await gate;
        return new Response(JSON.stringify({
          playabilityStatus: { status: 'OK' },
          streamingData: { serverAbrStreamingUrl: 'https://stale-embed' }
        }), { status: 200 });
      }
    });
    h.win.ytInitialPlayerResponse = {
      videoDetails: { videoId: 'staleVid1' },
      adPlacements: [{ a: 1 }]
    };
    let loaded = null;
    h.win.yt = {
      player: {
        Application: {
          create() {
            return { loadVideoByPlayerVars(args) { loaded = args; } };
          }
        }
      }
    };
    h.win.yt.player.Application.create({}, { args: { raw_player_response: h.win.ytInitialPlayerResponse } }, {});
    assert.deepStrictEqual(JSON.parse(JSON.stringify(h.sandbox.__CHROMA_STATE_BRIDGE__.activeStreamTier)), { videoId: 'staleVid1', tier: 'pending' });

    h.doc.dispatchEvent({ type: 'yt-navigate-start' });
    resolveEmbed();
    await flushMicrotasks();

    assert.strictEqual(loaded, null, 'stale Case-B override must not call loadVideoByPlayerVars after navigation');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(h.sandbox.__CHROMA_STATE_BRIDGE__.activeStreamTier)), { videoId: '', tier: 'web' });
  });

  await t.test('Tier-1 HTTP 500 HTML on get_watch and SPA player falls through to Tier-2 when signed in or Tier-3 when logged out', async () => {
    // get_watch signed in: 56 -> 500 HTML, falls through to 62
    const gwSignedIn = createOverrideHarness({
      cookie: 'SAPISID=GW_TEST',
      playerHandler: ({ url, headers }) => {
        if (url.includes('/get_watch')) {
          return new Response(JSON.stringify([{
            playerResponse: {
              responseContext: { mainAppWebResponseContext: { trackingParam: 'TP' } },
              videoDetails: { videoId: 'http500Vid' },
              adPlacements: [{ a: 1 }]
            }
          }]), { status: 200 });
        }
        if (headers.get('x-youtube-client-name') === '56') {
          return new Response('<html>500 Error</html>', { status: 500, headers: { 'content-type': 'text/html' } });
        }
        return new Response(JSON.stringify({
          playabilityStatus: { status: 'OK' },
          streamingData: { serverAbrStreamingUrl: 'https://creator-after-500' }
        }), { status: 200 });
      }
    });
    const gwItems = await (await gwSignedIn.win.fetch('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
      method: 'POST',
      headers: { 'X-YouTube-Client-Name': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        context: { client: { clientName: 'WEB', visitorData: 'MINTED_VD_1' } },
        playerRequest: { videoId: 'http500Vid', playbackContext: { contentPlaybackContext: { signatureTimestamp: 20802 } } }
      })
    })).json();
    assert.strictEqual(gwItems[0].playerResponse.streamingData.serverAbrStreamingUrl, 'https://creator-after-500');
    assert.strictEqual(gwSignedIn.sandbox.__CHROMA_STATE_BRIDGE__.watchOverrideStats.getWatchCreatorHits, 1);

    // SPA /player signed in: 56 -> 500 HTML, falls through to 62
    const spaSignedIn = createOverrideHarness({
      cookie: 'SAPISID=SPA_TEST',
      playerHandler: ({ headers }) => {
        if (headers.get('x-youtube-client-name') === '56') {
          return new Response('<html>500 Error</html>', { status: 500, headers: { 'content-type': 'text/html' } });
        }
        return new Response(JSON.stringify({
          playabilityStatus: { status: 'OK' },
          streamingData: { serverAbrStreamingUrl: 'https://spa-creator-after-500' }
        }), { status: 200 });
      }
    });
    const spaRes = await spaSignedIn.win.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: { 'X-YouTube-Client-Name': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId: 'http500Vid',
        context: { client: { clientName: 'WEB', visitorData: 'MINTED_VD_1' } },
        playbackContext: { contentPlaybackContext: { signatureTimestamp: 20802 } }
      })
    });
    assert.strictEqual(spaRes.status, 200);
    assert.strictEqual((await spaRes.json()).streamingData.serverAbrStreamingUrl, 'https://spa-creator-after-500');
    assert.strictEqual(spaSignedIn.sandbox.__CHROMA_STATE_BRIDGE__.watchOverrideStats.spaCreatorHits, 1);

    // SPA /player logged out: 56 -> 500 HTML, never returns 500, falls through to WEB (1)
    const spaLoggedOut = createOverrideHarness({
      cookie: '',
      playerHandler: ({ headers }) => {
        if (headers.get('x-youtube-client-name') === '56') {
          return new Response('<html>500 Error</html>', { status: 500, headers: { 'content-type': 'text/html' } });
        }
        return new Response(JSON.stringify({
          playabilityStatus: { status: 'OK' },
          adPlacements: [{ a: 1 }],
          streamingData: { serverAbrStreamingUrl: 'https://web-after-500' }
        }), { status: 200 });
      }
    });
    const loRes = await spaLoggedOut.win.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: { 'X-YouTube-Client-Name': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId: 'http500Vid',
        context: { client: { clientName: 'WEB', visitorData: 'MINTED_VD_1' } },
        playbackContext: { contentPlaybackContext: { signatureTimestamp: 20802 } }
      })
    });
    assert.strictEqual(loRes.status, 200);
    const loData = await loRes.json();
    assert.strictEqual(loData.adPlacements, undefined);
    assert.strictEqual(loData.streamingData.serverAbrStreamingUrl, 'https://web-after-500');
    assert.deepStrictEqual(JSON.parse(JSON.stringify(spaLoggedOut.sandbox.__CHROMA_STATE_BRIDGE__.activeStreamTier)), { videoId: 'http500Vid', tier: 'web' });
  });

  await t.test('yt-navigate-start preserves activeStreamTier for matching videoId and resets otherwise', async () => {
    const h = createOverrideHarness({
      playerHandler: () => new Response(JSON.stringify({
        playabilityStatus: { status: 'OK' },
        streamingData: { serverAbrStreamingUrl: 'https://embed-stream' }
      }), { status: 200 })
    });
    await h.win.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: { 'X-YouTube-Client-Name': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId: 'keepVid1',
        context: { client: { clientName: 'WEB', visitorData: 'MINTED_VD_1' } },
        playbackContext: { contentPlaybackContext: { signatureTimestamp: 20802 } }
      })
    });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(h.sandbox.__CHROMA_STATE_BRIDGE__.activeStreamTier)), { videoId: 'keepVid1', tier: 'embed' });

    h.doc.dispatchEvent({
      type: 'yt-navigate-start',
      detail: { endpoint: { watchEndpoint: { videoId: 'keepVid1' } } }
    });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(h.sandbox.__CHROMA_STATE_BRIDGE__.activeStreamTier)), { videoId: 'keepVid1', tier: 'embed' });

    h.doc.dispatchEvent({
      type: 'yt-navigate-start',
      detail: { endpoint: { watchEndpoint: { videoId: 'otherVid2' } } }
    });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(h.sandbox.__CHROMA_STATE_BRIDGE__.activeStreamTier)), { videoId: '', tier: 'web' });

    await h.win.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: { 'X-YouTube-Client-Name': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId: 'keepVid1',
        context: { client: { clientName: 'WEB', visitorData: 'MINTED_VD_1' } },
        playbackContext: { contentPlaybackContext: { signatureTimestamp: 20802 } }
      })
    });
    h.doc.dispatchEvent({ type: 'yt-navigate-start' });
    assert.deepStrictEqual(JSON.parse(JSON.stringify(h.sandbox.__CHROMA_STATE_BRIDGE__.activeStreamTier)), { videoId: '', tier: 'web' });
  });

  await t.test('Shorts /youtubei/v1/player requests pass through untouched across pathname, currentUrl, and originalUrl', async () => {
    const cases = [
      { href: 'https://www.youtube.com/shorts/5JNOHJcLqiY', pathname: '/shorts/5JNOHJcLqiY', payload: { videoId: '5JNOHJcLqiY', context: { client: { clientName: 'WEB' } } } },
      { href: 'https://www.youtube.com/', pathname: '/', payload: { videoId: '00vPp9QVjhI', context: { client: { clientName: 'WEB' } }, playbackContext: { contentPlaybackContext: { currentUrl: '/shorts/00vPp9QVjhI' } } } },
      { href: 'https://www.youtube.com/', pathname: '/', payload: { videoId: 'DC67EeHoaao', context: { client: { clientName: 'WEB', originalUrl: 'https://www.youtube.com/shorts/DC67EeHoaao' } } } }
    ];
    for (const tc of cases) {
      const h = createOverrideHarness({ href: tc.href, pathname: tc.pathname });
      await h.win.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        headers: { 'X-YouTube-Client-Name': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify(tc.payload)
      });
      assert.strictEqual(h.calls.length, 1);
      assert.strictEqual(h.calls[0].headers['x-youtube-client-name'], '1');
      assert.strictEqual(h.getMintCount(), 0);
    }
  });

  await t.test('Tier-2 WEB_CREATOR handles logged-in get_watch, direct /watch SAPISIDHASH, and SPA player', async () => {
    // get_watch fallback 56 -> 62 reusing live auth headers and skipping 56 on repeat
    const gw = createOverrideHarness({
      playerHandler: ({ url, headers }) => {
        if (url.includes('/get_watch')) {
          return new Response(JSON.stringify([{
            playerResponse: {
              responseContext: { mainAppWebResponseContext: { trackingParam: 'NFL_TP' } },
              videoDetails: { videoId: '_TACvHnbng8' },
              adPlacements: [{ a: 1 }]
            }
          }]), { status: 200 });
        }
        if (headers.get('x-youtube-client-name') === '56') {
          return new Response(JSON.stringify({ playabilityStatus: { status: 'UNPLAYABLE' } }), { status: 200 });
        }
        return new Response(JSON.stringify({
          playabilityStatus: { status: 'OK' },
          streamingData: { serverAbrStreamingUrl: 'https://creator-gw' }
        }), { status: 200 });
      }
    });
    const sendGw = () => gw.win.fetch('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
      method: 'POST',
      headers: {
        'X-YouTube-Client-Name': '1',
        'X-Goog-AuthUser': '2',
        'X-Goog-PageId': 'LIVE_PAGE_ID',
        Authorization: 'SAPISIDHASH 123_live',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        context: { client: { clientName: 'WEB', clientVersion: '2.20261231.00.00', visitorData: 'MINTED_VD_1' }, thirdParty: { embedUrl: 'https://example.com/' } },
        playerRequest: { videoId: '_TACvHnbng8', playbackContext: { contentPlaybackContext: { signatureTimestamp: 20802 } } }
      })
    });
    const res1 = await (await sendGw()).json();
    assert.strictEqual(res1[0].playerResponse.streamingData.serverAbrStreamingUrl, 'https://creator-gw');
    assert.strictEqual(res1[0].playerResponse.adPlacements, undefined);
    const pCalls1 = gw.calls.filter(c => c.url.includes('/youtubei/v1/player'));
    assert.strictEqual(pCalls1.length, 2);
    assert.strictEqual(pCalls1[1].headers['x-youtube-client-name'], '62');
    assert.strictEqual(pCalls1[1].headers['x-youtube-client-version'], '1.20261231.00.00');
    assert.strictEqual(pCalls1[1].headers.authorization, 'SAPISIDHASH 123_live');
    assert.strictEqual(pCalls1[1].headers['x-goog-authuser'], '2');
    assert.strictEqual(pCalls1[1].headers['x-goog-pageid'], 'LIVE_PAGE_ID');
    const cBody = JSON.parse(pCalls1[1].bodyText);
    assert.strictEqual(cBody.context.client.clientScreen, undefined);
    assert.strictEqual(cBody.context.thirdParty, undefined);
    assert.strictEqual(cBody.playbackContext.contentPlaybackContext.encryptedHostFlags, undefined);

    await sendGw();
    const pCalls2 = gw.calls.filter(c => c.url.includes('/youtubei/v1/player'));
    assert.strictEqual(pCalls2.length, 3);
    assert.strictEqual(pCalls2[2].headers['x-youtube-client-name'], '62');
    assert.strictEqual(gw.sandbox.__CHROMA_STATE_BRIDGE__.watchOverrideStats.getWatchCreatorHits, 2);

    // Direct /watch hard load computes SAPISIDHASH from cookie
    const direct = createOverrideHarness({
      cookie: 'PREF=1; __Secure-3PAPISID=TEST_SAPISID; OTHER=2',
      playerHandler: ({ headers }) => {
        if (headers.get('x-youtube-client-name') === '56') {
          return new Response(JSON.stringify({ playabilityStatus: { status: 'UNPLAYABLE' } }), { status: 200 });
        }
        return new Response(JSON.stringify({
          playabilityStatus: { status: 'OK' },
          streamingData: { serverAbrStreamingUrl: 'https://initial-creator' }
        }), { status: 200 });
      }
    });
    direct.win.ytcfg = makeYtcfg();
    direct.win.ytcfg.set({
      VISITOR_DATA: 'MINTED_VD_1',
      INNERTUBE_CLIENT_VERSION: '2.20261230.01.00',
      SESSION_INDEX: 1,
      DELEGATED_SESSION_ID: 'PAGE_99',
      STS: 20802
    });
    direct.win.ytInitialPlayerResponse = {
      videoDetails: { videoId: '_TACvHnbng8' },
      adPlacements: [{ a: 1 }]
    };
    await flushMicrotasks();
    const cCall = direct.calls.find(c => c.headers['x-youtube-client-name'] === '62');
    assert.ok(cCall);
    assert.match(cCall.headers.authorization, /^SAPISIDHASH \d+_[0-9a-f]{40}$/);
    assert.strictEqual(cCall.headers['x-origin'], 'https://www.youtube.com');
    assert.strictEqual(cCall.headers['x-goog-authuser'], '1');
    assert.strictEqual(cCall.headers['x-goog-pageid'], 'PAGE_99');

    // SPA /youtubei/v1/player Tier-2 hit
    const spa = createOverrideHarness({
      cookie: 'SAPISID=SPA_SAPISID',
      playerHandler: ({ headers }) => {
        if (headers.get('x-youtube-client-name') === '56') {
          return new Response(JSON.stringify({ playabilityStatus: { status: 'UNPLAYABLE' } }), { status: 200 });
        }
        return new Response(JSON.stringify({
          playabilityStatus: { status: 'OK' },
          streamingData: { serverAbrStreamingUrl: 'https://spa-creator' }
        }), { status: 200 });
      }
    });
    const spaData = await (await spa.win.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: { 'X-YouTube-Client-Name': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId: '_TACvHnbng8',
        context: { client: { clientName: 'WEB', visitorData: 'MINTED_VD_1' } },
        playbackContext: { contentPlaybackContext: { signatureTimestamp: 20802 } }
      })
    })).json();
    assert.strictEqual(spaData.streamingData.serverAbrStreamingUrl, 'https://spa-creator');
    assert.strictEqual(spa.sandbox.__CHROMA_STATE_BRIDGE__.watchOverrideStats.spaCreatorHits, 1);
  });

  await t.test('Tier-3 logged-out skips WEB_CREATOR with zero calls and double-failure falls back 56 -> 62 -> 1 with stripping', async () => {
    const loggedOut = createOverrideHarness({
      cookie: '',
      playerHandler: ({ url }) => {
        if (url.includes('/get_watch')) {
          return new Response(JSON.stringify([{
            playerResponse: {
              playabilityStatus: { status: 'OK' },
              videoDetails: { videoId: '_TACvHnbng8' },
              adPlacements: [{ a: 1 }]
            }
          }]), { status: 200 });
        }
        return new Response(JSON.stringify({ playabilityStatus: { status: 'UNPLAYABLE' } }), { status: 200 });
      }
    });
    const loItems = await (await loggedOut.win.fetch('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
      method: 'POST',
      headers: { 'X-YouTube-Client-Name': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        context: { client: { clientName: 'WEB', visitorData: 'MINTED_VD_1' } },
        playerRequest: { videoId: '_TACvHnbng8', playbackContext: { contentPlaybackContext: { signatureTimestamp: 20802 } } }
      })
    })).json();
    assert.strictEqual(loggedOut.calls.some(c => c.headers['x-youtube-client-name'] === '62'), false);
    assert.strictEqual(loItems[0].playerResponse.adPlacements, undefined);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(loggedOut.sandbox.__CHROMA_STATE_BRIDGE__.activeStreamTier)), { videoId: '_TACvHnbng8', tier: 'web' });

    const loggedInMiss = createOverrideHarness({
      cookie: 'SAPISID=S',
      playerHandler: ({ headers }) => {
        if (headers.get('x-youtube-client-name') === '1') {
          return new Response(JSON.stringify({ playabilityStatus: { status: 'OK' }, adPlacements: [{ a: 1 }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ playabilityStatus: { status: 'UNPLAYABLE' } }), { status: 200 });
      }
    });
    const missData = await (await loggedInMiss.win.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: { 'X-YouTube-Client-Name': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId: '_TACvHnbng8',
        context: { client: { clientName: 'WEB', visitorData: 'MINTED_VD_1' } },
        playbackContext: { contentPlaybackContext: { signatureTimestamp: 20802 } }
      })
    })).json();
    const seq = loggedInMiss.calls.filter(c => c.url.includes('/youtubei/v1/player')).map(c => c.headers['x-youtube-client-name']).join(',');
    assert.strictEqual(seq, '56,62,1');
    assert.strictEqual(missData.adPlacements, undefined);
    assert.deepStrictEqual(JSON.parse(JSON.stringify(loggedInMiss.sandbox.__CHROMA_STATE_BRIDGE__.activeStreamTier)), { videoId: '_TACvHnbng8', tier: 'web' });
  });

  await t.test('Brave SABR short-circuits while Tier 1/2 owns video and activates on Tier-3 fallback', async () => {
    const sabrUrl = 'https://rr1.googlevideo.com/videoplayback?sabr=1&rn=1';
    const backoffBytes = Uint8Array.from([35, 3, 32, 224, 93]);
    const playerCalls = [];
    const video = { readyState: 0, currentTime: 0, buffered: { length: 0 } };
    const playerEl = {
      querySelector: () => video,
      classList: { contains: () => false },
      getPlayerState: () => 3,
      getPlayerResponse: () => ({ videoDetails: { videoId: 'sabrVid1' }, playabilityStatus: { status: 'OK' } }),
      getVideoData: () => ({}),
      cancelPlayback: () => playerCalls.push('cancel'),
      loadVideoById: () => playerCalls.push('load')
    };

    // Tier-1 owned: SABR must NOT patch or reload
    const owned = createOverrideHarness({
      href: 'https://www.youtube.com/watch?v=sabrVid1',
      setupDoc: doc => { doc.querySelector = sel => sel === '#movie_player' ? playerEl : null; },
      playerHandler: ({ url }) => {
        if (url.includes('googlevideo.com')) return new Response(backoffBytes, { headers: { 'content-type': 'application/vnd.yt-ump' } });
        return new Response(JSON.stringify({ playabilityStatus: { status: 'OK' }, streamingData: {} }), { status: 200 });
      }
    });
    await owned.win.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: { 'X-YouTube-Client-Name': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId: 'sabrVid1',
        context: { client: { clientName: 'WEB', visitorData: 'VD_1' } },
        playbackContext: { contentPlaybackContext: { signatureTimestamp: 20802 } }
      })
    });
    const ownedSabr = await owned.win.fetch(sabrUrl);
    assert.deepStrictEqual(new Uint8Array(await ownedSabr.arrayBuffer()), backoffBytes);
    owned.runRetry();
    assert.deepStrictEqual(playerCalls, []);

    // Tier-1/2-owned JSON.parse preserves adBreakHeartbeatParams while stripping non-player feed ads
    const parsedOwned = owned.sandbox.JSON.parse(JSON.stringify({
      videoDetails: { videoId: 'sabrVid1' },
      adBreakHeartbeatParams: 'KEEP_ME',
      playabilityStatus: { status: 'OK' }
    }));
    assert.strictEqual(parsedOwned.adBreakHeartbeatParams, 'KEEP_ME');
    const parsedFeed = owned.sandbox.JSON.parse(JSON.stringify({
      contents: [{ adSlotRenderer: {} }, { videoRenderer: { videoId: 'keep' } }]
    }));
    assert.strictEqual(parsedFeed.contents.length, 1);

    // Tier-3 fallback: SABR patches backoff, reloads, and its retry /player bypasses Tier 1/2
    const fbCalls = [];
    const fbPlayer = { ...playerEl, cancelPlayback: () => fbCalls.push('cancel'), loadVideoById: () => fbCalls.push('load') };
    const fb = createOverrideHarness({
      href: 'https://www.youtube.com/watch?v=sabrVid1',
      setupDoc: doc => { doc.querySelector = sel => sel === '#movie_player' ? fbPlayer : null; },
      playerHandler: ({ url }) => {
        if (url.includes('googlevideo.com')) return new Response(backoffBytes, { headers: { 'content-type': 'application/vnd.yt-ump' } });
        return new Response(JSON.stringify({ playabilityStatus: { status: 'UNPLAYABLE' } }), { status: 200 });
      }
    });
    await fb.win.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: { 'X-YouTube-Client-Name': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId: 'sabrVid1',
        context: { client: { clientName: 'WEB', visitorData: 'VD_1' } },
        playbackContext: { contentPlaybackContext: { signatureTimestamp: 20802 } }
      })
    });
    const fbSabr = await fb.win.fetch(sabrUrl);
    assert.deepStrictEqual(new Uint8Array(await fbSabr.arrayBuffer()), Uint8Array.from([35, 3, 32, 228, 0]));
    fb.runRetry();
    assert.deepStrictEqual(fbCalls, ['cancel', 'load']);
    const beforeRetryPlayerCalls = fb.calls.length;
    await fb.win.fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
      method: 'POST',
      headers: { 'X-YouTube-Client-Name': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        videoId: 'sabrVid1',
        context: { client: { clientName: 'WEB' } },
        playbackContext: { contentPlaybackContext: { signatureTimestamp: 20802 } }
      })
    });
    const retrySent = fb.calls.slice(beforeRetryPlayerCalls)[0];
    assert.strictEqual(retrySent.headers['x-youtube-client-name'], '1');
    assert.strictEqual(JSON.parse(retrySent.bodyText).playbackContext.contentPlaybackContext.isInlinePlaybackNoAd, true);
  });

  await t.test('fail-closed CONFIG handshake stays passive until enabled then claims ytInitialPlayerResponse before stripping', async () => {
    const h = createOverrideHarness({
      config: { enabled: false, stripping: false, acceleration: false, accelerationSpeed: 8 },
      playerHandler: () => new Response(JSON.stringify({
        playabilityStatus: { status: 'OK' },
        streamingData: { serverAbrStreamingUrl: 'https://post-handshake' }
      }), { status: 200 })
    });

    h.win.ytcfg = makeYtcfg();
    h.win.ytcfg.set({ VISITOR_DATA: 'EARLY_VD' });
    h.win.ytInitialPlayerResponse = {
      responseContext: { mainAppWebResponseContext: { trackingParam: 'EARLY_TP' } },
      videoDetails: { videoId: 'handshakeVid' },
      adPlacements: [{ a: 1 }]
    };
    await h.win.fetch('https://www.youtube.com/youtubei/v1/get_watch?prettyPrint=false', {
      method: 'POST',
      headers: { 'X-YouTube-Client-Name': '1', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        context: { client: { clientName: 'WEB' } },
        playerRequest: { videoId: 'handshakeVid' }
      })
    });
    await flushMicrotasks();
    assert.strictEqual(h.getMintCount(), 0);
    assert.strictEqual(h.calls.some(c => c.headers['x-youtube-client-name'] === '56'), false);
    assert.strictEqual(h.win.ytInitialPlayerResponse.adPlacements.length, 1);

    // Deliver authenticated config
    h.win.__CHROMA_INTERNAL__.config = { enabled: true, stripping: true, acceleration: false, accelerationSpeed: 8 };
    h.win.__CHROMA_INTERNAL__.revision = 1;
    h.doc.dispatchEvent({ type: '__CHROMA_CONFIG_UPDATE__' });
    await flushMicrotasks();

    assert.strictEqual(h.getMintCount(), 1);
    let received = null;
    h.win.yt = { player: { Application: { create(_c, cfg) { received = cfg; return {}; } } } };
    h.win.yt.player.Application.create({}, { args: { raw_player_response: h.win.ytInitialPlayerResponse } }, {});
    assert.strictEqual(received.args.raw_player_response.streamingData.serverAbrStreamingUrl, 'https://post-handshake');
    assert.strictEqual(received.args.raw_player_response.adPlacements, undefined);
    assert.strictEqual(received.args.raw_player_response.responseContext.mainAppWebResponseContext.trackingParam, 'EARLY_TP');
  });

  await t.test('excludes /embed/*, youtube-nocookie.com, and music.youtube.com from Tier 1/2 while keeping Chroma stripping', async () => {
    for (const target of [
      { hostname: 'www.youtube.com', pathname: '/embed/abc', href: 'https://www.youtube.com/embed/abc' },
      { hostname: 'www.youtube-nocookie.com', pathname: '/embed/abc', href: 'https://www.youtube-nocookie.com/embed/abc' },
      { hostname: 'music.youtube.com', pathname: '/watch', href: 'https://music.youtube.com/watch?v=abc' }
    ]) {
      const h = createOverrideHarness(target);
      h.win.ytcfg = makeYtcfg();
      h.win.ytcfg.set({ VISITOR_DATA: 'EXCLUDED_VD' });
      await h.win.fetch(`https://${target.hostname}/youtubei/v1/player?prettyPrint=false`, {
        method: 'POST',
        headers: { 'X-YouTube-Client-Name': '1', 'Content-Type': 'application/json' },
        body: JSON.stringify({ videoId: 'abc', context: { client: { clientName: 'WEB' } } })
      });
      await flushMicrotasks();
      assert.strictEqual(h.getMintCount(), 0, target.href);
      assert.strictEqual(h.calls.some(c => c.headers['x-youtube-client-name'] === '56' || c.headers['x-youtube-client-name'] === '62'), false, target.href);
      assert.strictEqual(Object.getOwnPropertyDescriptor(h.win, 'ytcfg')?.get, undefined, target.href);
      assert.strictEqual(Object.getOwnPropertyDescriptor(h.win, 'yt')?.get, undefined, target.href);
      // Existing Chroma stripping still works on excluded hosts.
      const stripped = h.sandbox.JSON.parse(JSON.stringify({ adPlacements: [{ a: 1 }], videoDetails: { title: 'Keep' } }));
      assert.strictEqual(stripped.adPlacements, undefined, target.href);
    }
  });
});
