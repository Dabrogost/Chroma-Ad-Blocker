const test = require('node:test');
const assert = require('node:assert/strict');
const {
  attach, closeTarget, createPage, evaluate, openExtensionPage, refreshExtensionWorker, sendRuntimeMessage,
  startExtensionBrowser, waitFor
} = require('./helpers/extension-fixture');

// Real extension registrations execute against deterministic site fixtures.
// No production scripts are substituted or manually injected into the page.
async function fixture(browser, hostname, embedded = false) {
  const { cdp } = browser;
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const sessionId = await attach(cdp, targetId);
  await cdp.send('Page.enable', {}, sessionId);
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    const host = new URL(event.request.url).hostname;
    const mlive = host === 'www.mlive.com';
    const pinterest = host === 'www.pinterest.com';
    const html = `<!doctype html><html><head><script>
      window.__state = { canary: window.__NATIVEADS_CANARY__ === true };
      ${pinterest ? `
        window.__pins = JSON.parse('{"resource_response":{"data":[{"id":"ad","pin_promotion_id":"campaign"},{"id":"organic"}]}}');
      ` : ''}
      window.addEventListener('message', event => {
        if (event.origin === 'https://geo.dailymotion.com') window.__child = event.data;
      });
      ${mlive ? `
        window._sp_ = { consent: 'preserved' };
        try { window._sp_._networkListenerData; window.__state.detectorBlocked = false; }
        catch (_) { window.__state.detectorBlocked = true; }
        window.__state.consent = window._sp_.consent;
        window.__state.loaderStub = typeof window.admiral === 'function' && window.admrlLoaded === true;
      ` : ''}
    </script>
      ${host.startsWith('streame.center') || host.includes('clearstreamdv.com') || host === 'embed.sportspatrika.com' || host === 'embedcenter.st' || host === 'lineagest.click' ? `<script>
        // The live bootstrap tries several unrelated ad domains in succession.
        const options = [["popundersPerIP", "0"]];
        window.__popunderBootstrap = true;
      </script>` : ''}
    </head><body>
      <div class="ad-test" style="height:10px">bait</div>
      <a id="fake-play" href="https://knowacaliforniafarmer.com/4/campaign">Full HD Play Now</a>
      <a id="stream-provider" href="https://hitcast.st/totview.php?src=https://streame.center/embed/ch48.php">Watch</a>
      <div class="WatchingDiscovery__adSection___fixture">display ad</div>
      ${pinterest ? `<main id="feed">
        <div id="organic" data-grid-item="true"><a href="/pin/123/">Sponsored post design ideas</a></div>
        <div id="promoted" data-grid-item="true"><a href="https://example.com/?item=1&amp;epik=campaign">Promoted</a></div>
        <div id="one-tap" data-grid-item="true"><div data-test-pin-id="ad"><div data-test-id="one-tap-desktop-ad"><a href="https://example.com/" rel="nofollow">Ad</a></div></div></div>
        <div id="new-ad" data-grid-item="true"><span data-test-id="x3f8q1">Sponsored</span></div>
        <div id="organic-marker" data-grid-item="true"><span data-test-id="x3f8q1"></span><a href="/pin/456/">Organic pin</a></div>
      </main>` : ''}
      ${embedded && host === hostname ? '<iframe src="https://geo.dailymotion.com/player/chroma-fixture"></iframe>' : ''}
      ${mlive ? `<script>
        // admiral recovery payload
        document.createElement('script'); window.__recoveryRan = true;
      </script>` : ''}
      <script>
        document.createElement('article'); window.__ordinaryScriptRan = true;
        window.__ready = true;
        if (window !== window.top) parent.postMessage(window.__state, '*');
      </script>
    </body></html>`;
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId, responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, sessionId).catch(() => {});
  }, sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-fixture` }, sessionId);
    await waitFor(() => evaluate(cdp, sessionId,
      `window.__ready && ${embedded ? '!!window.__child' : 'true'}`), 'anti-detection fixture');
    return { sessionId, close: async () => { removeListener(); await closeTarget(cdp, targetId); } };
  } catch (error) {
    removeListener();
    await closeTarget(cdp, targetId);
    throw error;
  }
}

// Reduced loader behaviours: parser scripts, delayed config-inserted scripts,
// and popup listeners. Every response is local; no ad destinations are opened.
async function streamingFixture(browser, hostname) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const dynamicAd = `/* adserverDomain */
    document.addEventListener('pointerdown', () => { window.__stream.adClicks++; });
    window.__stream.dynamicAd = true;
    setTimeout(() => { window.__stream.delayedAd = true; }, 0);`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    const url = new URL(event.request.url);
    const child = url.pathname === '/chroma-stream-frame';
    const html = `<!doctype html><html><head><script>
      window.__stream = { parserAd: false, redirectLoader: false, dynamicAd: false,
        delayedAd: false, adClicks: 0, played: 0, opens: 0 };
      window.open = () => { window.__stream.opens++; return null; };
      window.addEventListener('message', event => { window.__frameStream = event.data; });
    </script><script>
      /* adserverDomain */ window.__stream.parserAd = true;
    </script><script>
      /* unloaded_at */ window.__stream.redirectLoader = true;
    </script></head><body>
      <button id="play">Play</button><a id="watch" href="#watch-stream">Watch stream</a>
      ${child ? '' : '<iframe src="/chroma-stream-frame"></iframe>'}
      <script>
        document.getElementById('play').addEventListener('click', () => { window.__stream.played++; });
        document.addEventListener('keydown', () => window.open('about:blank'));
        // As in the captured player, the payload comes from fetch().json(),
        // so the bootstrap script itself does not contain the ad signature.
        window.addEventListener('load', async () => {
          const data = await fetch('/chroma-ad-config').then(r => r.json());
          const script = document.createElement('script');
          script.textContent = data.html;
          document.body.append(script);
          setTimeout(() => {
            document.getElementById('play').click();
            document.getElementById('watch').click();
            document.dispatchEvent(new Event('pointerdown'));
            document.dispatchEvent(new Event('keydown'));
            window.__stream.watch = location.hash === '#watch-stream';
            window.__stream.ready = true;
            if (parent !== window) parent.postMessage(window.__stream, '*');
          }, 30);
        });
      </script></body></html>`;
    const documentRequest = event.resourceType === 'Document';
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId, responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: documentRequest ? 'text/html' : 'application/json' }],
      body: Buffer.from(documentRequest ? html : JSON.stringify({ html: dynamicAd })).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-stream-test` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, 'window.__stream?.ready && window.__frameStream?.ready'),
      'streaming fixtures finish in parent and frame');
    return await evaluate(cdp, page.sessionId, '({ top: __stream, frame: __frameStream })');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function plexFixture(browser, hostname) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const payload = {
    MediaContainer: {
      playQueueID: 'pq-fixture',
      Metadata: [
        {
          ratingKey: '5d9f351368e4c8001fb5e61d',
          Ad: [{ internal: true, type: 'vmap', url: 'https://vod.provider.plex.tv/vmap?fixture=1' }],
          Media: [{ id: 1, Part: [{ key: '/library/parts/fixture.m3u8' }] }]
        }
      ]
    }
  };
  const html = `<!doctype html><html><head></head><body><script>
    fetch('/playQueues').then(r => r.json()).then(data => {
      const item = data?.MediaContainer?.Metadata?.[0];
      window.__plexResult = {
        hasAd: !!(item && Object.prototype.hasOwnProperty.call(item, 'Ad')),
        hasMedia: Array.isArray(item?.Media) && item.Media.length === 1,
        playQueueID: data?.MediaContainer?.playQueueID || null
      };
    }).catch(err => {
      window.__plexResult = { error: String(err) };
    });
  </script></body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    const isDoc = event.resourceType === 'Document';
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: isDoc ? 'text/html' : 'application/json' }],
      body: Buffer.from(isDoc ? html : JSON.stringify(payload)).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-plex-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, '!!window.__plexResult'), 'plex fixture response');
    return await evaluate(cdp, page.sessionId, 'window.__plexResult');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function plutoFixture(browser, hostname) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const vodMpd = [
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
    '</MPD>'
  ].join('');
  const vodSession = {
    streamStartTime: '2026-12-20T02:27:32.000Z',
    streamInfo: { streamType: 'episode', streamID: 'ep1' },
    adBreaks: [{ startTime: '2026-12-20T02:29:32.000Z', adBreakDuration: 45000 }],
    clips: [
      { type: 'clip', clipID: 'movie1', name: 'Bad Santa', startTime: '2026-12-20T02:27:32.000Z', endTime: '2026-12-20T02:29:32.000Z' },
      { type: 'creative', clipID: 'ad1', name: 'Bad Santa', startTime: '2026-12-20T02:29:32.000Z', endTime: '2026-12-20T02:30:17.000Z' },
      { type: 'clip', clipID: 'movie1', name: 'Bad Santa', startTime: '2026-12-20T02:30:17.000Z', endTime: '2026-12-20T02:31:37.000Z' },
      { type: 'clip', clipID: 'promo1', name: 'Dancing Astronaut 15s v1 - Promo', startTime: '2026-12-20T02:31:37.000Z', endTime: '2026-12-20T02:31:47.000Z' }
    ]
  };
  const html = `<!doctype html><html><head></head><body><script>
    (async () => {
      try {
        const vodUrl = location.origin + '/v2/stitch/dash/episode/ep1/main.mpd';
        const vodResp = await fetch(vodUrl);
        const vodText = new TextDecoder().decode(await vodResp.arrayBuffer());
        const liveResp = await fetch(location.origin + '/v2/stitch/dash/channel/ch1/stream.mpd');
        const liveText = new TextDecoder().decode(await liveResp.arrayBuffer());
        const session = await fetch(location.origin + '/v3/session.json').then(r => r.json());
        window.__plutoResult = {
          vodUrlPreserved: vodResp.url === vodUrl,
          vodHasTotal200: vodText.includes('mediaPresentationDuration="PT200.000S"'),
          vodHasMovie1Retimed: vodText.includes('id="movie-1" duration="PT120.000S" start="PT0S"'),
          vodHasMovie2Retimed: vodText.includes('id="movie-2" duration="PT80.000S" start="PT120.000S"'),
          vodRemovedAds: !vodText.includes('id="ad-1"') && !vodText.includes('id="ad-2"') && !vodText.includes('id="bumper"'),
          liveUntouched: liveText.includes('id="live-ad"'),
          adBreaksCount: session.adBreaks.length,
          clipsCount: session.clips.length,
          clip2Start: session.clips[1]?.startTime || null,
          clip2End: session.clips[1]?.endTime || null
        };
      } catch (err) {
        window.__plutoResult = { error: String(err) };
      }
    })();
  </script></body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    const reqUrl = event.request.url;
    let contentType = 'text/html';
    let body = html;
    if (reqUrl.includes('/episode/ep1/main.mpd')) {
      contentType = 'application/dash+xml';
      body = vodMpd;
    } else if (reqUrl.includes('/channel/ch1/stream.mpd')) {
      contentType = 'application/dash+xml';
      body = liveMpd;
    } else if (reqUrl.includes('/v3/session.json')) {
      contentType = 'application/json';
      body = JSON.stringify(vodSession);
    }
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: contentType }],
      body: Buffer.from(body).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-pluto-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, '!!window.__plutoResult'), 'pluto fixture response');
    return await evaluate(cdp, page.sessionId, 'window.__plutoResult');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function primeVideoFixture(browser, hostname) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const payload = {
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
  const html = `<!doctype html><html><head><script>
    const data = JSON.parse(${JSON.stringify(JSON.stringify(payload))});
    const urls = data.vodPlaylistedPlaybackUrls.result.playbackUrls;
    const legacyUrls = data.vodPlaybackUrls.result.playbackUrls;
    window.__primeResult = {
      itemTypes: urls.intraTitlePlaylist.map(item => item.type),
      hasPauseAdsResolution: Object.prototype.hasOwnProperty.call(urls, 'pauseAdsResolution'),
      hasPauseBehavior: Object.prototype.hasOwnProperty.call(urls, 'pauseBehavior'),
      hasLegacyCuepoints: Object.prototype.hasOwnProperty.call(legacyUrls, 'cuepoints'),
      hasTransitionTimecodes: !!data.transitionTimecodes?.result?.skipIntro
    };
  </script></head><body></body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-prime-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, '!!window.__primeResult'), 'prime video fixture result');
    return await evaluate(cdp, page.sessionId, 'window.__primeResult');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function fandangoFixture(browser, hostname) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const advertResponse = {
    _type: 'advertContentResponse',
    advertContent: [{
      _type: 'advertContent',
      advertContentDefinitionId: ['78940'],
      advertContentId: ['3'],
      advertStreamingSessions: [{
        _type: 'advertStreamingSessionList',
        advertStreamingSession: [{ advertId: ['1235102'], advertType: ['preRoll'] }]
      }],
      contentId: ['2302740'],
      midRollSpotSecond: ['681', '1553'],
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
          midRollSpotSecond: ['681', '1553']
        }]
      }]
    }]
  };
  const html = `<!doctype html><html><head><script>
    const stripSecure = s => s.startsWith('/*-secure-') ? s.slice(10, -2) : s;
    const advertResp = JSON.parse(stripSecure(${JSON.stringify(`/*-secure-${JSON.stringify(advertResponse)}*/`)}));
    const midRollResp = JSON.parse(stripSecure(${JSON.stringify(`/*-secure-${JSON.stringify(midRollResponse)}*/`)}));
    const contentResp = JSON.parse(stripSecure(${JSON.stringify(`/*-secure-${JSON.stringify(contentSearchResponse)}*/`)}));
    const ac = advertResp.advertContent[0];
    const def = contentResp.content[0].advertContentDefinitions[0].advertContentDefinition[0];
    window.__fandangoResult = {
      status: advertResp.status[0],
      advertId: ac.advertContentId[0],
      hasAdvertSessions: Object.prototype.hasOwnProperty.call(ac, 'advertStreamingSessions'),
      hasAdvertMidRolls: Object.prototype.hasOwnProperty.call(ac, 'midRollSpotSecond'),
      midRollAdvertId: midRollResp.advertContentId[0],
      hasMidRollSessions: Object.prototype.hasOwnProperty.call(midRollResp, 'advertStreamingSessions'),
      hasMidRollSpots: Object.prototype.hasOwnProperty.call(midRollResp, 'midRollSpotSecond'),
      hasContentDefId: def.advertContentDefinitionId[0] === '78940',
      contentDefMidRollCount: def.midRollSpotSecond.length
    };
  </script></head><body></body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-fandango-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, '!!window.__fandangoResult'), 'fandango fixture result');
    return await evaluate(cdp, page.sessionId, 'window.__fandangoResult');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function slingFixture(browser, hostname) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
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
  const html = `<!doctype html><html><head><script>
    const vod = JSON.parse(${JSON.stringify(JSON.stringify(vodAuth))});
    const live = JSON.parse(${JSON.stringify(JSON.stringify(liveAuth))});
    const vodUrl = new URL(vod.ssai_manifest);
    const liveUrl = new URL(live.ssai_manifest);
    window.__slingResult = {
      vodHasDaiFalse: vodUrl.searchParams.get('dai_vod_enable') === 'false',
      vodHasSlotTemplate: vodUrl.searchParams.has('supports_slot_template'),
      vodAdManifestIsNull: vod.ad_manifest === null,
      vodDaiFlag: vod.qvt.playback_info.dai_vod_enable,
      vodHasAdInfo: Object.prototype.hasOwnProperty.call(vod.qvt.playback_info, 'ad_info'),
      liveHasSlotTemplate: liveUrl.searchParams.has('supports_slot_template'),
      liveHasAdManifest: typeof live.ad_manifest === 'string',
      liveHasAdInfo: Object.prototype.hasOwnProperty.call(live.qvt.playback_info, 'ad_info')
    };
  </script></head><body></body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-sling-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, '!!window.__slingResult'), 'sling fixture result');
    return await evaluate(cdp, page.sessionId, 'window.__slingResult');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function cineverseFamilyFixture(browser, hostname) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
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
  const seg35 = 'https://dove-cineverse.cdn-gc.matchpoint.tv/cinedigm/1000000062932/hls/media/375_000035.ts';
  const wrappedPlaylist = [
    '#EXTM3U',
    '#EXT-X-VERSION:4',
    '#EXT-X-PLAYLIST-TYPE:VOD',
    '#EXTINF:10.01,',
    'https://dove-cineverse.cdn-gc.matchpoint.tv/cinedigm/1000000062932/hls/media/375_000034.ts',
    '#EXT-X-DISCONTINUITY',
    '#EXT-X-KEY:METHOD=NONE',
    '#EXTINF:10.01,',
    `https://ssai.gumgum.com/gs/segment/ad3/id/cineverse/9040499/0/35/0/0/segment/video/1?gg.content=${encodeURIComponent(seg35)}`,
    '#EXT-X-DISCONTINUITY',
    '#EXTINF:10.01,',
    'https://dove-cineverse.cdn-gc.matchpoint.tv/cinedigm/1000000062932/hls/media/375_000036.ts'
  ].join('\n');
  const html = `<!doctype html><html><head><script>
    const parsed = JSON.parse(${JSON.stringify(JSON.stringify(playDetails))});
    const xhr = new XMLHttpRequest();
    xhr.open('GET', '/api/cine-media/playlist?f=gumgum');
    xhr.addEventListener('load', () => {
      const text = xhr.responseText || '';
      const lines = text.split(/\\r?\\n/);
      window.__cineverseResult = {
        title: parsed.title,
        url: parsed.url,
        duration: parsed.duration,
        hasCuepoints: Object.prototype.hasOwnProperty.call(parsed, 'cuepoints'),
        hasPreRoll: Object.prototype.hasOwnProperty.call(parsed, 'pre_roll_url'),
        hasMidRoll: Object.prototype.hasOwnProperty.call(parsed, 'mid_roll_url'),
        hasBumper: Object.prototype.hasOwnProperty.call(parsed, 'bumper_url'),
        unwrappedSegment35: lines.some(l => l.trim() === ${JSON.stringify(seg35)}),
        hasGumgumUrl: text.includes('ssai.gumgum.com'),
        discontinuityCount: lines.filter(l => l.trim() === '#EXT-X-DISCONTINUITY').length
      };
    });
    xhr.send();
  </script></head><body></body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    const isDocument = event.resourceType === 'Document';
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: isDocument ? 'text/html' : 'application/vnd.apple.mpegurl' }],
      body: Buffer.from(isDocument ? html : wrappedPlaylist).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-cineverse-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, '!!window.__cineverseResult'), 'cineverse family fixture result');
    return await evaluate(cdp, page.sessionId, 'window.__cineverseResult');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function filmzieFixture(browser, hostname, expectGptHidden = false) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const html = `<!doctype html><html><head></head><body>
    <div id="chroma-bait" class="pub300x250 pub300x250m pub728x90 text-ad textAd textad textads text-ads text-ad-links" style="width: 1000px !important; height: 1000px !important; position: absolute !important; left: -10000px !important; top: -1000px !important; display: block !important"></div>
    <div id="div-gpt-leaderboard-top" style="width: 728px; height: 90px"></div>
    <script>
      (async () => {
        const readState = () => {
          const bait = document.getElementById('chroma-bait');
          const gpt = document.getElementById('div-gpt-leaderboard-top');
          return {
            baitHidden: !bait || getComputedStyle(bait).display === 'none' || getComputedStyle(bait).visibility === 'hidden' || bait.offsetHeight === 0,
            gptHidden: !gpt || getComputedStyle(gpt).display === 'none'
          };
        };
        let imaStub = false;
        if (window.google && window.google.ima && typeof window.google.ima.AdsLoader === 'function') {
          imaStub = await new Promise((resolve) => {
            const ima = window.google.ima;
            const loader = new ima.AdsLoader(new ima.AdDisplayContainer({}, {}));
            loader.addEventListener(ima.AdsManagerLoadedEvent.Type.ADS_MANAGER_LOADED, (evt) => {
              const mgr = evt.getAdsManager({}, new ima.AdsRenderingSettings());
              mgr.addEventListener(ima.AdErrorEvent.Type.AD_ERROR, () => resolve(true));
              mgr.init(640, 360);
              mgr.start();
            });
            loader.requestAds(new ima.AdsRequest(), {});
            setTimeout(() => resolve(false), 1000);
          });
        }
        window.__filmzieRead = readState;
        window.__filmzieImaStub = imaStub;
      })();
    </script>
  </body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-filmzie-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, 'typeof window.__filmzieRead === "function"'), 'filmzie fixture ready');
    if (expectGptHidden) {
      await waitFor(() => evaluate(cdp, page.sessionId, 'window.__filmzieRead().gptHidden === true'), 'filmzie GPT slot hidden');
    } else {
      await waitFor(() => evaluate(cdp, page.sessionId, 'window.__filmzieRead().baitHidden === true'), 'control bait hidden by generic cosmetics');
    }
    return await evaluate(cdp, page.sessionId, '({ ...window.__filmzieRead(), imaStub: window.__filmzieImaStub })');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function justwatchFixture(browser, hostname, expectMrrHidden = false) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const sraPayload = {
    data: { sendSraBid: { __typename: 'SendSraBidPayload', ad: { bidId: 'b1', campaign: { name: 'CAMP' } } } }
  };
  const getAdPayload = {
    data: { getAd: { bidID: 'b2', ads: [{ bidId: 'b2', campaign: { name: 'CAMP' } }] } }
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
          secureStreamPaths: [{ Path: 'https://video.justwatch.com/p', SignedCookie: 'c=1' }]
        }]
      }
    }
  };
  const html = `<!doctype html><html><head></head><body>
    <div id="organic-layout" class="layout-container"><p>Movie details</p></div>
    <div id="mrr-wrapper" class="layout-container"><a class="mrr-banner-link" href="/us/justwatch-tv"><div class="mrr-banner">Watch Free Now</div></a><div class="removal-container"><button>Remove ads</button></div></div>
    <div id="jw-ad-unit" class="ad-unit">Remove ads</div>
    <script>
      (async () => {
        const sra = JSON.parse(${JSON.stringify(JSON.stringify(sraPayload))});
        const getAd = JSON.parse(${JSON.stringify(JSON.stringify(getAdPayload))});
        const playInfo = await new Response(${JSON.stringify(JSON.stringify(playInfoPayload))}, {
          headers: { 'content-type': 'application/json' }
        }).json();
        const isHidden = (el) => !el || getComputedStyle(el).display === 'none' || getComputedStyle(el).visibility === 'hidden';
        const readDom = () => ({
          mrrHidden: isHidden(document.getElementById('mrr-wrapper')),
          adUnitHidden: isHidden(document.getElementById('jw-ad-unit')),
          organicHidden: isHidden(document.getElementById('organic-layout'))
        });
        window.__jwData = {
          hasSraPrerollAd: Object.prototype.hasOwnProperty.call(sra.data.sendSraBid, 'ad'),
          hasGetAdList: Object.prototype.hasOwnProperty.call(getAd.data.getAd, 'ads'),
          hasVastTag: Object.prototype.hasOwnProperty.call(playInfo.data.getPlayInformation, 'vastTag'),
          hasAvailableAdBreaks: Object.prototype.hasOwnProperty.call(playInfo.data.getPlayInformation, 'availableAdBreaks'),
          hasAdBreaks: Object.prototype.hasOwnProperty.call(playInfo.data.getPlayInformation, 'adBreaks'),
          hasSignedVariants: Object.prototype.hasOwnProperty.call(playInfo.data.getPlayInformation.streams[0], 'manifestUrlSignedVariants'),
          hasManifestContent: !!playInfo.data.getPlayInformation.streams[0].manifestContent,
          hasManifestDash: !!playInfo.data.getPlayInformation.streams[0].manifestUrlDash,
          hasSecurePaths: Array.isArray(playInfo.data.getPlayInformation.streams[0].secureStreamPaths)
        };
        window.__jwReadDom = readDom;
      })();
    </script>
  </body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-justwatch-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, 'typeof window.__jwReadDom === "function"'), 'justwatch fixture ready');
    if (expectMrrHidden) {
      await waitFor(() => evaluate(cdp, page.sessionId, 'window.__jwReadDom().mrrHidden === true'), 'justwatch MrrBanner hidden');
    } else {
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return await evaluate(cdp, page.sessionId, '({ ...window.__jwData, ...window.__jwReadDom() })');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function huluFixture(browser, hostname) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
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
    breaks: [
      { pod: 0, type: 'AdBreakInfo', pos: 0, duration: 30030 },
      { pod: 1, type: 'AdBreakInfo', pos: 836836, duration: 30030 }
    ],
    custom_breaks_data: [{ asset_id: '1', pod: 1, type: 'AD' }],
    pause_ads: { minSecondsBetweenAds: 300, creatives: [{ id: 'p1' }] }
  };
  const html = `<!doctype html><html><head><script>
    (async () => {
      const fetchXhr = (url) => new Promise((resolve) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', url);
        xhr.responseType = 'text';
        xhr.addEventListener('load', () => resolve(xhr.responseText || ''));
        xhr.send();
      });
      const vod = await fetchXhr('/hulu/v2/vod/dash/f530/6480/manifest.mpd?breaks=abc');
      const live = await fetchXhr('/hulu/v2/live/dash/chan1/manifest.mpd');
      const pl = await new Response(${JSON.stringify(JSON.stringify(playlistPayload))}, {
        headers: { 'content-type': 'application/json' }
      }).json();
      const durMatch = /mediaPresentationDuration="([^"]+)"/.exec(vod);
      window.__huluResult = {
        vodHasBumperPeriod: vod.includes('value="bumper"'),
        vodHasAdPeriod: vod.includes('value="ad"'),
        vodHasContent0AtZero: vod.includes('<Period id="content-0" duration="PT836.836S" start="PT0S">'),
        vodHasContent1Retimed: vod.includes('<Period id="content-1" duration="PT691.941S" start="PT836.836S">'),
        vodTotalDuration: durMatch ? durMatch[1] : null,
        liveHasAdPeriod: live.includes('value="ad"'),
        breaksLength: Array.isArray(pl.breaks) ? pl.breaks.length : -1,
        customBreaksLength: Array.isArray(pl.custom_breaks_data) ? pl.custom_breaks_data.length : -1,
        hasPauseAds: Object.prototype.hasOwnProperty.call(pl, 'pause_ads'),
        hasStreamUrl: !!pl.stream_url,
        hasWvServer: !!pl.wv_server
      };
    })();
  </script></head><body></body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    const isDocument = event.resourceType === 'Document';
    const isLive = event.request.url.includes('/live/dash/');
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: isDocument ? 'text/html' : 'application/dash+xml' }],
      body: Buffer.from(isDocument ? html : (isLive ? liveMpd : vodMpd)).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-hulu-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, '!!window.__huluResult'), 'hulu fixture result');
    return await evaluate(cdp, page.sessionId, 'window.__huluResult');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function disneyPlusFixture(browser, hostname) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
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
            content: [{ type: 'AD_SERVICE_CONTENT', playoutRequired: true }]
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
  const html = `<!doctype html><html><head><script>
    (async () => {
      const parsed = JSON.parse(${JSON.stringify(JSON.stringify(ctrRegular))});
      const viaResp = await new Response(${JSON.stringify(JSON.stringify(ctrRegular))}, {
        headers: { 'content-type': 'application/json' }
      }).json();
      const ins = parsed.stream && parsed.stream.insertion;
      const rIns = viaResp.stream && viaResp.stream.insertion;
      window.__dpResult = {
        hasInsertionObject: !!ins && typeof ins === 'object',
        mode: ins ? ins.mode : null,
        hasAdSession: !!ins && Object.prototype.hasOwnProperty.call(ins, 'adSession'),
        pointsLength: ins && Array.isArray(ins.points) ? ins.points.length : -1,
        breaksLength: ins && Array.isArray(ins.breaks) ? ins.breaks.length : -1,
        hasSources: Array.isArray(parsed.stream.sources) && parsed.stream.sources.length === 1,
        hasEditorial: Array.isArray(parsed.stream.editorial) && parsed.stream.editorial.length === 1,
        viaResponsePointsLength: rIns && Array.isArray(rIns.points) ? rIns.points.length : -1,
        viaResponseHasAdSession: !!rIns && Object.prototype.hasOwnProperty.call(rIns, 'adSession')
      };
    })();
  </script></head><body></body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-disneyplus-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, '!!window.__dpResult'), 'disneyplus fixture result');
    return await evaluate(cdp, page.sessionId, 'window.__dpResult');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function buzzfeedTvFixture(browser, hostname) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const html = `<!doctype html><html><head></head><body>
    <video-js id="vjs-host"><video id="vjs-video"></video></video-js>
    <script>
      (() => {
        const host = document.getElementById('vjs-host');
        const video = document.getElementById('vjs-video');
        const handlers = {};
        const triggers = [];
        const player = {
          ads: {
            settings: { timeout: 5000 },
            nopreroll_: false,
            nopostroll_: false,
            inAdBreak: () => false,
            isContentResuming: () => false
          },
          on(type, fn) {
            if (!handlers[type]) handlers[type] = [];
            handlers[type].push(fn);
          },
          trigger(type) {
            triggers.push(type);
            if (type === 'nopreroll') this.ads.nopreroll_ = true;
            if (type === 'nopostroll') this.ads.nopostroll_ = true;
            if (type === 'contentchanged') {
              this.ads.nopreroll_ = false;
              this.ads.nopostroll_ = false;
            }
            for (const fn of handlers[type] || []) fn();
          }
        };
        host.player = player;
        video.dispatchEvent(new Event('loadstart'));
        const afterLoad = {
          prerollTimeout: player.ads.settings.prerollTimeout,
          postrollTimeout: player.ads.settings.postrollTimeout,
          timeout: player.ads.settings.timeout,
          nopreroll: player.ads.nopreroll_,
          nopostroll: player.ads.nopostroll_
        };
        player.trigger('contentchanged');
        Promise.resolve().then(() => {
          window.__bfResult = {
            afterLoad,
            afterContentChanged: {
              nopreroll: player.ads.nopreroll_,
              nopostroll: player.ads.nopostroll_,
              contentChangedHooks: (handlers.contentchanged || []).length
            }
          };
        });
      })();
    </script>
  </body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-buzzfeedtv-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, '!!window.__bfResult'), 'buzzfeedtv fixture result');
    return await evaluate(cdp, page.sessionId, 'window.__bfResult');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function cwtvFixture(browser, hostname) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const html = `<!doctype html><html><head>
    <script>
      window.__admiralV1Ran = false;
      window.__admiralV4Ran = false;
      window.__myCwRan = false;
      window.__playerDisposed = false;
    </script>
    <script>
      /* admiral-engaged */
      const s1 = document.createElement('script');
      s1.src = 'https://honeybutterbliss.com/fake';
      window.__admiralV1Ran = true;
    </script>
    <script>
      /* succeedscene.com Disable Your Adblocker __apEarlyInstalled purpose:failsafe */
      const s2 = document.createElement('script');
      s2.src = 'https://dragonlace.net/fake';
      window.__admiralV4Ran = true;
    </script>
    <script>
      function initMyCWButton() { return document.createElement('div'); }
      initMyCWButton();
      window.__myCwRan = true;
      window.admiral = window.admiral || function() { (window.admiral.q = window.admiral.q || []).push(arguments); };
      window.admiral('after', 'measure.detected', function() {
        window.__playerDisposed = true;
      });
      if (typeof window.admiral === 'function' && window.admiral.q) {
        for (const args of window.admiral.q) {
          if (args[0] === 'after' && args[1] === 'measure.detected' && typeof args[2] === 'function') {
            args[2]({ adblocking: true });
          }
        }
      }
    </script>
    <script>
      window.__cwResult = {
        admiralIsNoop: typeof window.admiral === 'function' && !window.admiral.q,
        admrlLoaded: window.admrlLoaded === true,
        admiralV1Ran: window.__admiralV1Ran,
        admiralV4Ran: window.__admiralV4Ran,
        myCwRan: window.__myCwRan,
        playerDisposed: window.__playerDisposed
      };
    </script>
  </head><body></body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-cwtv-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, '!!window.__cwResult'), 'cwtv fixture result');
    return await evaluate(cdp, page.sessionId, 'window.__cwResult');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function cbsFixture(browser, hostname) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const html = `<!doctype html><html><head>
    <script>
      var presetPlayerParams = JSON.parse('{"partner":"cbs","freeWheelAds":true,"dai":false,"isLive":false,"_contentID":"ALVE01M2KQD498ETTRY98D5V677Q2V"}');
      var liveParams = JSON.parse('{"partner":"cbs","isLive":true,"freeWheelAds":true,"assetURL":"https://dai.google.com/linear/hls/event/bRE69gQJQm2_cW4qnf6okg/master.m3u8","liveStreamMetadata":{"channelName":"Judge Judy Channel","daistreamKey":"bRE69gQJQm2_cW4qnf6okg"},"apiMetadata":{"streamingUrl":"https://dai.google.com/linear/hls/event/bRE69gQJQm2_cW4qnf6okg/master.m3u8","daistreamKey":"bRE69gQJQm2_cW4qnf6okg"}}');
      var fmsEnabled = presetPlayerParams.freeWheelAds !== undefined && presetPlayerParams.freeWheelAds;
      var freeWheelEnabled = !presetPlayerParams.isLive && presetPlayerParams.freeWheelAds === true;
      var liveDaiSdkEnabled = liveParams.isLive === true && Boolean((liveParams.liveStreamMetadata && liveParams.liveStreamMetadata.daistreamKey) || (liveParams.apiMetadata && liveParams.apiMetadata.daistreamKey));
      var liveHlsUrlPreserved = liveParams.isLive === true && liveParams.assetURL === 'https://dai.google.com/linear/hls/event/bRE69gQJQm2_cW4qnf6okg/master.m3u8' && liveParams.apiMetadata && liveParams.apiMetadata.streamingUrl === liveParams.assetURL;
      var __cbCalled = false;
      window.admiral = function() { __cbCalled = true; };
      window.admiral('after', 'measure.detected', function() { __cbCalled = true; });
      window.__cbsResult = {
        freeWheelEnabled,
        fmsEnabled,
        contentId: presetPlayerParams._contentID,
        liveDaiSdkEnabled,
        liveHlsUrlPreserved,
        admiralIsNoop: typeof window.admiral === 'function' && !__cbCalled,
        admrlLoaded: window.admrlLoaded === true
      };
    </script>
  </head><body></body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-cbs-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, '!!window.__cbsResult'), 'cbs fixture result');
    return await evaluate(cdp, page.sessionId, 'window.__cbsResult');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function rumbleFixture(browser, hostname, expectHidden = false) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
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
  const autoplayPayload = {
    data: {
      videos: [
        { id: 10, boosted: { type: 1, impression: 'https://d4.ads.rmbl.ws/i?tid=2' } },
        { id: 11, title: 'Related Organic' }
      ]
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
  const html = `<!doctype html><html><head></head><body>
    <div id="organic-video"><p>Video content</p></div>
    <div id="rac-desc-desktop" class="js-rac-desktop-container h-[90px]" data-zone-id="12" data-section="description">Ad</div>
    <div id="rac-desc-tablet" class="js-rac-tablet-container h-[280px]" data-zone-id="13" data-section="description">Ad</div>
    <div id="rac-desc-mobile" class="js-rac-mobile-container h-[280px]" data-zone-id="13" data-section="description">Ad</div>
    <rum-rac-ad id="rac-home-banner" desktop-zone="40" mobile-zone="41">Ad</rum-rac-ad>
    <script>
      (async () => {
        const vod = JSON.parse(${JSON.stringify(JSON.stringify(vodEmbedPayload))});
        const live = JSON.parse(${JSON.stringify(JSON.stringify(liveEmbedPayload))});
        const claim = await new Response(${JSON.stringify(JSON.stringify(homepageClaimPayload))}, {
          headers: { 'content-type': 'application/json' }
        }).json();
        const autoplay = await new Response(${JSON.stringify(JSON.stringify(autoplayPayload))}, {
          headers: { 'content-type': 'application/json' }
        }).json();
        const layout = await new Response(${JSON.stringify(JSON.stringify(homepageLayoutPayload))}, {
          headers: { 'content-type': 'application/json' }
        }).json();
        const isHidden = (el) => !el || getComputedStyle(el).display === 'none' || getComputedStyle(el).visibility === 'hidden';
        const readDom = () => ({
          racDesktopHidden: isHidden(document.getElementById('rac-desc-desktop')),
          racTabletHidden: isHidden(document.getElementById('rac-desc-tablet')),
          racMobileHidden: isHidden(document.getElementById('rac-desc-mobile')),
          racHomeBannerHidden: isHidden(document.getElementById('rac-home-banner')),
          organicHidden: isHidden(document.getElementById('organic-video'))
        });
        window.__rumbleData = {
          vodHasAds: Object.prototype.hasOwnProperty.call(vod.a, 'ads'),
          vodHasPauseAds: Object.prototype.hasOwnProperty.call(vod.a, 'pause_ads_params'),
          vodHasSettingsU: vod.a.u === '3',
          vodHasStream: vod.u.mp4.url === 'https://hugh.cdn.rumble.cloud/video/test.mp4',
          liveHasAds: Object.prototype.hasOwnProperty.call(live.a, 'ads'),
          liveHasMidroll: Object.prototype.hasOwnProperty.call(live.a, 'ls_midroll'),
          liveHasPauseAds: Object.prototype.hasOwnProperty.call(live.a, 'pause_ads_params'),
          liveHasStream: live.u.hls.url === 'https://rumble.com/live-hls-dvr/AlDZUYoMucQ/playlist.m3u8',
          claimItemIds: claim.data.items.map(i => i.id),
          autoplayVideoIds: autoplay.data.videos.map(v => v.id),
          layoutSectionIds: layout.data.sections.map(s => s.id),
          layoutInlineItemIds: layout.data.sections.flatMap(s => (s.items || []).map(i => i.id))
        };
        window.__rumbleReadDom = readDom;
      })();
    </script>
  </body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-rumble-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, 'typeof window.__rumbleReadDom === "function"'), 'rumble fixture ready');
    if (expectHidden) {
      await waitFor(() => evaluate(cdp, page.sessionId, 'window.__rumbleReadDom().racDesktopHidden === true'), 'rumble RAC banner hidden');
    } else {
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return await evaluate(cdp, page.sessionId, '({ ...window.__rumbleData, ...window.__rumbleReadDom() })');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function pbsFixture(browser, hostname, expectProtected = false) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const html = `<!doctype html><html><head><style>
    .ClNjcG_episodes_tab:has([class*=sponsorship_unit__in_flow]):not(:has(div[data-google-query-id][style="display: none;"])) {
      display: grid;
      grid-template-columns: 1fr 300px;
      gap: 64px;
    }
  </style></head><body>
    <div id="episodes-tab" class="ClNjcG_episodes_tab">
      <div id="episodes-list"><p>Episode 1</p></div>
      <div id="inflow-ad" class="fSHMQW_sponsorship_unit fSHMQW_sponsorship_unit__in_flow" data-sentry-component="SponsorshipUnit" style="min-width:300px;min-height:279px">Ad</div>
    </div>
    <div id="billboard-unit" class="fSHMQW_sponsorship_unit fSHMQW_sponsorship_unit__full_width" data-sentry-component="SponsorshipUnit" style="min-width:970px;min-height:279px"><div id="billboard"></div>Billboard</div>
    <div id="credits" class="sUywgG_sponsorship_text" data-sentry-component="SponsorshipText"><p>Funding provided by...</p></div>
    <div id="help-row" class="f-EKcW_sponsorship_video_help_row"><button>Report a Problem</button></div>
    <script>
      window.__pbsReadDom = () => {
        const isHidden = (el) => !el || getComputedStyle(el).display === 'none' || getComputedStyle(el).visibility === 'hidden';
        const tab = document.getElementById('episodes-tab');
        const inflow = document.getElementById('inflow-ad');
        const billboard = document.getElementById('billboard-unit');
        return {
          inflowHidden: isHidden(inflow),
          billboardHidden: isHidden(billboard),
          inflowHasClassAttr: inflow.hasAttribute('class'),
          billboardHasClassAttr: billboard.hasAttribute('class'),
          episodesGridActive: getComputedStyle(tab).display === 'grid',
          creditsHidden: isHidden(document.getElementById('credits')),
          helpRowHidden: isHidden(document.getElementById('help-row'))
        };
      };
    </script>
  </body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-pbs-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, 'typeof window.__pbsReadDom === "function"'), 'pbs fixture ready');
    if (expectProtected) {
      await waitFor(
        () => evaluate(cdp, page.sessionId, '(() => { const s = window.__pbsReadDom(); return s.inflowHidden === true && s.inflowHasClassAttr === false; })()'),
        'pbs SponsorshipUnit hidden and in-flow class stripped'
      );
    } else {
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return await evaluate(cdp, page.sessionId, 'window.__pbsReadDom()');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function chatgptFixture(browser, hostname) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const columnsPayload = JSON.stringify([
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
  const bootstrapJson = JSON.stringify({
    statsigPayloadEncoding: 'columns-v1',
    statsigPayload: columnsPayload
  }).replace(/</g, '\\u003c');
  const standardStatsigJson = JSON.stringify({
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
      '1648954249': { value: { suppress_ads: false } }
    }
  });
  const sseAdJson = JSON.stringify({
    type: 'ads',
    placement_name: 'conversational_bottom',
    visibility: { status: 'allowed' },
    content: { ads_request_id: 'req-1', carousel_cards: [{ ad_data_token: 'tok-1' }] }
  });
  const html = `<!doctype html><html><head>
    <script id="client-bootstrap" type="application/json">${bootstrapJson}</script>
    <script>
      (async () => {
        const bootEl = document.getElementById('client-bootstrap');
        const l = JSON.parse(bootEl.textContent);
        let captured;
        JSON.parse(l.statsigPayload, (k, v) => {
          if (k === '') captured = structuredClone(v);
          return v;
        });

        let directCaptured;
        JSON.parse(${JSON.stringify(columnsPayload)}, (k, v) => {
          if (k === '') directCaptured = structuredClone(v);
          return v;
        });

        const respJson = await new Response(${JSON.stringify(standardStatsigJson)}, {
          headers: { 'content-type': 'application/json' }
        }).json();

        let extractedSse;
        const dummy = {};
        const sseRet = JSON.parse(${JSON.stringify(sseAdJson)}, function(k, v) {
          return k === '' && v && typeof v === 'object' && v.type === 'ads' ? (extractedSse = v, dummy) : v;
        });
        const sseObj = extractedSse ?? sseRet;

        const gateValues = (tbl) => Object.fromEntries(tbl[2].map((id, i) => [id, tbl[3 + tbl[1].indexOf('value')][i]]));
        const layerValues = (tbl) => Object.fromEntries(tbl[2].map((id, i) => [id, tbl[3 + tbl[1].indexOf('value')][i]]));
        const bootGates = gateValues(captured[2][0]);
        const bootLayers = layerValues(captured[4][0]);
        const directGates = gateValues(directCaptured[2][0]);

        window.__chatgptData = {
          bootstrapGates: {
            '1357702419': bootGates['1357702419'],
            '665873859': bootGates['665873859'],
            '912212197': bootGates['912212197'],
            '1250100759': bootGates['1250100759'],
            '1968468115': bootGates['1968468115']
          },
          bootstrapLayer: {
            enabled: bootLayers['1402002035'].enabled,
            conversation_ads_hydration_enabled: bootLayers['1402002035'].conversation_ads_hydration_enabled,
            enable_image_gen_render_while_streaming: bootLayers['1402002035'].enable_image_gen_render_while_streaming,
            multi_ad_navigation_enabled: bootLayers['1402002035'].multi_ad_navigation_enabled
          },
          nonAdGate: bootGates['999999999'],
          suppressAds: bootLayers['1648954249'].suppress_ads,
          directColumnsGate: directGates['1357702419'],
          responseJsonGate: respJson.feature_gates['1357702419'].value,
          sseVisibilityStatus: sseObj.visibility.status,
          sseCardsCount: sseObj.content.carousel_cards.length
        };
      })();
    </script>
  </head><body><main>ok</main></body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-chatgpt-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, '!!window.__chatgptData'), 'chatgpt fixture ready');
    return await evaluate(cdp, page.sessionId, 'window.__chatgptData');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function shoutTvFixture(browser, hostname) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const html = `<!doctype html><html><head></head><body>
    <div class="dice-player-wrapper">
      <div class="dice-player-background">
        <div id="dice-player"></div>
        <div class="dice-player-overlay ds-ad-ui">
          <div id="ds-ad-container-root"></div>
        </div>
      </div>
    </div>
    <div id="ad-slot-leftover">banner</div>
    <script>
      window.__shoutTestCommit = () => {
        const overlay = document.querySelector('.dice-player-overlay');
        const dsRoot = document.getElementById('ds-ad-container-root');
        const leftover = document.getElementById('ad-slot-leftover');
        let insertBeforeSucceeded = false;
        let playBeforeAdContainer = false;
        if (overlay && dsRoot) {
          try {
            const playBtn = document.createElement('button');
            playBtn.id = 'pause';
            overlay.insertBefore(playBtn, dsRoot);
            insertBeforeSucceeded = true;
            playBeforeAdContainer = playBtn.nextElementSibling === dsRoot;
          } catch (_) {}
        }
        return {
          dsAdContainerConnected: !!(dsRoot && dsRoot.isConnected),
          insertBeforeSucceeded,
          playBeforeAdContainer,
          leftoverRemoved: !leftover
        };
      };
    </script>
  </body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/video/606779` }, page.sessionId);
    await waitFor(
      () => evaluate(cdp, page.sessionId, '!document.getElementById("ad-slot-leftover")'),
      'content.js removes standalone leftover ad slot'
    );
    return await evaluate(cdp, page.sessionId, 'window.__shoutTestCommit()');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function soundcloudFixture(browser, hostname, expectProtected = false) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const html = `<!doctype html><html><head></head><body>
    <div id="leaderboard-ad" class="bannerAd bannerAd--leaderboard">
      <div class="bannerAd__text">Advertisement</div>
      <div id="v2-display-ad"></div>
    </div>
    <div id="div-gpt-ad-interstitial"></div>
    <div id="play-controls" class="playControls"><button>Play</button></div>
    <div id="track-item" class="soundList__item"><p>Organic Track</p></div>
    <script>
      window.__scReadDom = () => {
        const isHidden = (el) => !el || getComputedStyle(el).display === 'none' || getComputedStyle(el).visibility === 'hidden';
        return {
          bannerAdHidden: isHidden(document.getElementById('leaderboard-ad')),
          interstitialHidden: isHidden(document.getElementById('div-gpt-ad-interstitial')),
          playControlsHidden: isHidden(document.getElementById('play-controls')),
          trackItemHidden: isHidden(document.getElementById('track-item'))
        };
      };
    </script>
  </body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-soundcloud-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, 'typeof window.__scReadDom === "function"'), 'soundcloud fixture ready');
    if (expectProtected) {
      await waitFor(
        () => evaluate(cdp, page.sessionId, '(() => { const s = window.__scReadDom(); return s.bannerAdHidden === true && s.interstitialHidden === true; })()'),
        'soundcloud display ad slots hidden'
      );
    } else {
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return await evaluate(cdp, page.sessionId, 'window.__scReadDom()');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function opggFixture(browser, hostname, expectProtected = false) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const html = `<!doctype html><html><head></head><body>
    <div id="opgg-page-takeover-slot" data-opgg-ad-slot="home-billboard" style="min-width:970px;min-height:250px"><div>AD</div></div>
    <div id="left-rail-slot" data-opgg-ad-slot="left-rail-1" style="min-width:300px;min-height:250px"></div>
    <div id="sticky-bar" data-reviq-sticky-ad="">Sticky Ad</div>
    <div id="home-content" data-home-content="true"><p>Summoner Search</p></div>
    <script>
      window.__opggReadDom = () => {
        const isHidden = (el) => !el || getComputedStyle(el).display === 'none' || getComputedStyle(el).visibility === 'hidden';
        return {
          billboardHidden: isHidden(document.getElementById('opgg-page-takeover-slot')),
          railHidden: isHidden(document.getElementById('left-rail-slot')),
          stickyHidden: isHidden(document.getElementById('sticky-bar')),
          homeContentHidden: isHidden(document.getElementById('home-content'))
        };
      };
    </script>
  </body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-opgg-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, 'typeof window.__opggReadDom === "function"'), 'opgg fixture ready');
    if (expectProtected) {
      await waitFor(
        () => evaluate(cdp, page.sessionId, '(() => { const s = window.__opggReadDom(); return s.billboardHidden && s.railHidden && s.stickyHidden; })()'),
        'opgg ad slots hidden'
      );
    } else {
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return await evaluate(cdp, page.sessionId, 'window.__opggReadDom()');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function uggFixture(browser, hostname, expectProtected = false) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const html = `<!doctype html><html><head>
    <script>
      window.__adShieldRan = false;
      window.__freestarAdbRan = false;
      window.__uggAppReady = false;
    </script>
    <script data-cfasync="false" nowprocket>
      (() => {
        const Collectors = { HTMLIFrameElement_contentWindow: () => 1 };
        const safeKey = '__sa_' + window.btoa(location.href);
        window[safeKey] = Collectors;
        window.__as_ready_resolve = [];
        window.__adShieldRan = true;
      })();
    </script>
    <script data-cfasync="false">
      (() => {
        const u = '/u-gg.json';
        const s = document.createElement('style');
        s.dataset.u = u;
        try { localStorage.setItem('fs.adb', '1'); } catch (_) {}
        window.__freestarAdbRan = true;
      })();
    </script>
    <script>
      window.__REACTN_PRELOADED_STATE__ = { language: 'en_US' };
      window.__ordinaryBtoa = window.btoa('ugg');
      window.__ordinaryDiv = document.createElement('div').tagName;
      window.__uggAppReady = true;
    </script>
  </head><body>
    <div id="ad-rail" data-ad-unit="u-gg_left_rail">Ad</div>
    <div id="house-ad" data-house-ad="left-rail">House</div>
    <div id="sticky-footer" class="fs-sticky-footer">Sticky</div>
    <div id="oop-flex" name="u-gg_oop-flex">OOP</div>
    <div id="primis-box" data-primis-wrapper="1">Primis</div>
    <div id="tier-list">Tier List Content</div>
    <script>
      window.__uggReadState = () => {
        const isHidden = (el) => !el || getComputedStyle(el).display === 'none' || getComputedStyle(el).visibility === 'hidden';
        return {
          adShieldRan: window.__adShieldRan === true,
          freestarAdbRan: window.__freestarAdbRan === true,
          ssrStateOk: window.__uggAppReady === true && window.__REACTN_PRELOADED_STATE__?.language === 'en_US',
          ordinaryBtoa: window.__ordinaryBtoa,
          ordinaryDiv: window.__ordinaryDiv,
          adRailHidden: isHidden(document.getElementById('ad-rail')),
          houseAdHidden: isHidden(document.getElementById('house-ad')),
          stickyHidden: isHidden(document.getElementById('sticky-footer')),
          oopHidden: isHidden(document.getElementById('oop-flex')),
          primisHidden: isHidden(document.getElementById('primis-box')),
          tierListHidden: isHidden(document.getElementById('tier-list'))
        };
      };
    </script>
  </body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-ugg-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, 'typeof window.__uggReadState === "function" && window.__uggAppReady === true'), 'ugg fixture ready');
    if (expectProtected) {
      await waitFor(
        () => evaluate(cdp, page.sessionId, '(() => { const s = window.__uggReadState(); return s.adRailHidden && s.houseAdHidden && s.stickyHidden && s.oopHidden && s.primisHidden; })()'),
        'ugg ad slots hidden'
      );
    } else {
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    return await evaluate(cdp, page.sessionId, 'window.__uggReadState()');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function cnnFixture(browser, hostname) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const html = `<!doctype html><html><head>
    <script>
      (async () => {
        const vodRaw = JSON.stringify({
          manifest: { type: 'ssai', streamMode: 'vod', url: 'https://gcp.amer-free.prd.media.cnn.com/global/2f8c2c37/dash.mpd?rtype=s' },
          ssaiInfo: { vendorAttributes: { breaks: [{ ads: [{ adId: '86839644' }] }] } },
          fallback: {
            manifest: { type: 'single-video', streamMode: 'vod', url: 'https://gcp.amer-free.prd.media.cnn.com/global/2f8c2c37/1_d926aa_fallback.mpd' },
            ssaiInfo: { vendorAttributes: { breaks: [] } },
            videos: [{ duration: 268.835 }],
            cdn: { provider: 'media_free_global_amer' },
            capabilities: []
          }
        });
        const liveRaw = JSON.stringify({
          manifest: { type: 'ssai', streamMode: 'live', url: 'https://cf.live.cnn.us.prd.media.max.com/live/use1/644/main.mpd?rtype=s' },
          ssaiInfo: { vendorAttributes: { breaks: [{ ads: [{ adId: '11581704' }] }] } },
          fallback: {
            manifest: { type: 'single-video', streamMode: 'live', url: 'https://cf.live.cnn.us.prd.media.max.com/live/use1/644/fallback.mpd?rtype=admo' },
            ssaiInfo: { vendorAttributes: { breaks: [] } },
            drm: { schemes: { widevine: { licenseUrl: 'https://busy.any-any.prd.api.discomax.com/drm-proxy/any/drm-proxy/drm/license/widevine?x-wbd-tenant=cnn' } } },
            videos: [{ duration: -1 }],
            cdn: { provider: 'cloudfront_cnn_na' },
            capabilities: []
          }
        });
        const naturalRaw = JSON.stringify({
          manifest: { type: 'single-video', streamMode: 'vod', url: 'https://gcp.cnn.us.prd.media.max.com/787fd6ba/dash.mpd?rtype=r' },
          ssaiInfo: { vendorAttributes: { breaks: [] } },
          fallback: {
            manifest: { type: 'single-video', streamMode: 'vod', url: 'https://gcp.cnn.us.prd.media.max.com/787fd6ba/0_de9f0a_fallback.mpd' },
            ssaiInfo: { vendorAttributes: { breaks: [] } }
          }
        });

        const vodParsed = JSON.parse(vodRaw);
        const vodResp = await new Response(vodRaw, { headers: { 'content-type': 'application/json' } }).json();
        const liveResp = await new Response(liveRaw, { headers: { 'content-type': 'application/json' } }).json();
        const naturalResp = await new Response(naturalRaw, { headers: { 'content-type': 'application/json' } }).json();

        window.__cnnResult = {
          vodParsedType: vodParsed.manifest.type,
          vodParsedUrl: vodParsed.manifest.url,
          vodParsedBreaks: vodParsed.ssaiInfo.vendorAttributes.breaks.length,
          vodRespType: vodResp.manifest.type,
          vodRespUrl: vodResp.manifest.url,
          vodRespBreaks: vodResp.ssaiInfo.vendorAttributes.breaks.length,
          vodFallbackKept: Boolean(vodResp.fallback && vodResp.fallback.ssaiInfo),
          liveRespType: liveResp.manifest.type,
          liveRespUrl: liveResp.manifest.url,
          liveRespBreaks: liveResp.ssaiInfo.vendorAttributes.breaks.length,
          liveFallbackKept: Boolean(liveResp.fallback && liveResp.fallback.ssaiInfo),
          liveDrmPreserved: Boolean(liveResp.drm && liveResp.drm.schemes && liveResp.drm.schemes.widevine && liveResp.drm.schemes.widevine.licenseUrl.includes('/drm-proxy/')),
          naturalUrl: naturalResp.manifest.url
        };
      })();
    </script>
  </head><body></body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-cnn-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, '!!window.__cnnResult'), 'cnn fixture result');
    return await evaluate(cdp, page.sessionId, 'window.__cnnResult');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

async function weatherFixture(browser, hostname) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const html = `<!doctype html><html><head>
    <script>
      window.__nextFRan = false;
      window.__admiralBootstrapRan = false;
    </script>
    <script>
      self.__next_f = [];
      self.__next_f.push([1, "escaped bigpawdesigns.com payload"]);
      window.__nextFRan = true;
    </script>
    <script id="admiral-bootstrap">
      /* bigpawdesigns.com succeedscene.com __apEarlyInstalled purpose:failsafe */
      var s = document.createElement('script');
      s.src = 'https://bigpawdesigns.com/build/j4cjbhzal/kuf';
      window.__admiralBootstrapRan = true;
    </script>
    <script>
      var __cbCalled = false;
      window.admiral = function() { __cbCalled = true; };
      window.admiral('after', 'measure.detected', function() { __cbCalled = true; });
      window.__weatherChecks = {
        nextFRan: window.__nextFRan,
        admiralBootstrapRan: window.__admiralBootstrapRan,
        admiralIsNoop: typeof window.admiral === 'function' && !__cbCalled,
        admrlLoaded: window.admrlLoaded === true
      };
    </script>
  </head><body>
    <div id="weather-ad-block" data-block-type="Ad" style="display:contents"><section id="weather-ad-section" class="adContainer" aria-label="Advertisement" style="min-height:250px">Advertisement</section></div>
    <div id="weather-taboola-block" data-block-type="Taboola" style="display:contents"><section class="adContainer" aria-label="Advertisement">Advertisement</section></div>
    <div id="forecast-card" data-block-type="Forecast">72° Sunny</div>
    <script>
      window.__weatherReady = true;
    </script>
  </body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-weather-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, '!!window.__weatherReady'), 'weather fixture ready');
    return {
      page,
      checks: await evaluate(cdp, page.sessionId, 'window.__weatherChecks'),
      async close() {
        removeListener();
        await closeTarget(cdp, page.targetId);
      }
    };
  } catch (err) {
    removeListener();
    await closeTarget(cdp, page.targetId);
    throw err;
  }
}

async function yahooFixture(browser, hostname) {
  const cdp = browser.cdp;
  const page = await createPage(cdp, 'about:blank');
  const html = `<!doctype html><html><head>
    <script>
      window.__benjiSSRContextRan = false;
      window.__nextFRan = false;
      window.__adShieldNextSRan = false;
      window.__dynamicAdShieldFetchReached = false;
      window.__dynamicAdShieldCreateReached = false;
      window.__ordinaryFetchAndDomOk = false;
    </script>
    <script>(self.__next_s=self.__next_s||[]).push([0,{"children":"window.__benjiSSRContextRan = true;","id":"benji-ssr-context"}]);</script>
    <script>(self.__next_s=self.__next_s||[]).push([0,{"children":"!function(){const o=window.fetch;window.__adShieldNextSRan=true;const s=document.createElement('script');s.src='https://s.yimg.com/du/site/ojomnvhcnyingtay.js';}()","id":"ad-shield-container"}]);</script>
    <script>
      self.__next_f = [];
      self.__next_f.push([1, "rsc payload referencing ad-shield-container and s.yimg.com/du/site/"]);
      window.__nextFRan = true;
    </script>
  </head><body>
    <script>
      const adShieldId = 'ad-shield' + '-container';
      const duSite = 'https://s.yimg.com/' + 'du/site/ojomnvhcnyingtay.js';
      const benjiTiming = '__benji' + 'AdblockTimings';
      const queue = self['__next' + '_s'] || [];
      const adShieldNextSCount = queue.filter(([, props]) => props && props.id === adShieldId).length;
      for (const [, props] of queue) {
        if (!props || !props.children) continue;
        const s = document.createElement('script');
        s.id = props.id || '';
        s.textContent = props.children;
        document.head.appendChild(s);
      }

      const dynFetch = document.createElement('script');
      dynFetch.id = adShieldId;
      dynFetch.textContent = '/* ' + benjiTiming + ' ' + duSite + ' */ const o = window.fetch; window.__dynamicAdShieldFetchReached = true;';
      document.head.appendChild(dynFetch);

      const dynCreate = document.createElement('script');
      dynCreate.id = adShieldId;
      dynCreate.textContent = '/* ' + benjiTiming + ' ' + duSite + ' */ const sc = document.createElement("script"); window.__dynamicAdShieldCreateReached = true;';
      document.head.appendChild(dynCreate);

      try {
        const f = window.fetch;
        const d = document.createElement('div');
        window.__ordinaryFetchAndDomOk = typeof f === 'function' && d.tagName === 'DIV';
      } catch (_) {}

      window.__yahooResult = {
        benjiSSRContextRan: window.__benjiSSRContextRan,
        nextFRan: window.__nextFRan,
        adShieldNextSCount,
        adShieldNextSRan: window.__adShieldNextSRan,
        dynamicAdShieldFetchReached: window.__dynamicAdShieldFetchReached,
        dynamicAdShieldCreateReached: window.__dynamicAdShieldCreateReached,
        ordinaryFetchAndDomOk: window.__ordinaryFetchAndDomOk
      };
    </script>
  </body></html>`;
  const removeListener = cdp.on('Fetch.requestPaused', event => {
    cdp.send('Fetch.fulfillRequest', {
      requestId: event.requestId,
      responseCode: 200,
      responseHeaders: [{ name: 'content-type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64')
    }, page.sessionId).catch(() => {});
  }, page.sessionId);
  try {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
    await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-yahoo-fixture` }, page.sessionId);
    await waitFor(() => evaluate(cdp, page.sessionId, '!!window.__yahooResult'), 'yahoo fixture result');
    return await evaluate(cdp, page.sessionId, 'window.__yahooResult');
  } finally {
    removeListener();
    await closeTarget(cdp, page.targetId);
  }
}

test('bundled site rules in Chrome', async (t) => {
  const browser = await startExtensionBrowser();
  let original;
  let popup;
  const scriptsInitiallyEnabled = await evaluate(browser.cdp, browser.workerSession, '!!chrome.userScripts');
  t.after(async () => {
    try {
      if (original && popup) {
        await evaluate(browser.cdp, browser.workerSession, `chrome.storage.local.set({ whitelist: ${JSON.stringify(original.whitelist || [])} })`);
        await sendRuntimeMessage(browser.cdp, popup.sessionId, { type: 'CONFIG_SET', config: original.config });
      }
      if (!scriptsInitiallyEnabled) {
        const settings = await createPage(browser.cdp, 'chrome://extensions/');
        await evaluate(browser.cdp, settings.sessionId,
          `chrome.developerPrivate.updateExtensionConfiguration({ extensionId: '${browser.extensionId}', userScriptsAccess: false })`);
        await closeTarget(browser.cdp, settings.targetId);
      }
      if (popup) await closeTarget(browser.cdp, popup.targetId);
    } finally { await browser.cleanup(); }
  });
  const settings = await createPage(browser.cdp, 'chrome://extensions/');
  // Modern Chrome requires the same per-extension opt-in documented for users.
  // This changes only the disposable test profile.
  await evaluate(browser.cdp, settings.sessionId,
    `chrome.developerPrivate.updateExtensionConfiguration({ extensionId: '${browser.extensionId}', userScriptsAccess: true })`);
  await closeTarget(browser.cdp, settings.targetId);
  await refreshExtensionWorker(browser);
  original = await evaluate(browser.cdp, browser.workerSession,
    `chrome.storage.local.get(['config', 'whitelist'])`);
  popup = await openExtensionPage(browser.cdp, browser.extensionId, 'ui/popup.html');
  const scripts = () => evaluate(browser.cdp, browser.workerSession, 'chrome.userScripts.getScripts()');
  await evaluate(browser.cdp, browser.workerSession,
    `chrome.storage.local.set({ whitelist: [] })`);
  // Wait for onInstalled refreshAllStale() to settle so a background list refresh
  // cannot unregister/re-register chrome.userScripts mid-test.
  await waitFor(async () => {
    const { subscriptions = [] } = await evaluate(browser.cdp, browser.workerSession,
      `chrome.storage.local.get('subscriptions')`);
    return subscriptions.length > 0 && subscriptions.every(
      sub => !sub.enabled || sub.pendingRemoval === true || (sub.lastUpdated || 0) > 0 || !!sub.lastError
    );
  }, 'initial subscription refresh settled', 30000);
  // The permission may just have been enabled after the worker initialized.
  // Cycle protection through the normal UI messages to await registration.
  for (const enabled of [false, true]) {
    const result = await sendRuntimeMessage(browser.cdp, popup.sessionId,
      { type: 'CONFIG_SET', config: { enabled, cosmetic: true } });
    assert.equal(result.ok, true);
  }
  const refreshed = await sendRuntimeMessage(browser.cdp, popup.sessionId,
    { type: 'SUBSCRIPTION_REFRESH', id: 'chroma-lib' });
  assert.equal(refreshed.ok, true);
  await waitFor(async () => (await scripts()).some(script => script.js?.some(source => source.code?.includes('__NATIVEADS_CANARY__'))),
    'bundled scriptlet registration');

  await t.test('canary is present before page scripts in top-level and embedded players', async () => {
    const page = await fixture(browser, 'www.dailymotion.com', true);
    try {
      assert.deepEqual(await evaluate(browser.cdp, page.sessionId, '({ top: __state.canary, frame: __child.canary })'),
        { top: true, frame: true });
      await waitFor(() => evaluate(browser.cdp, page.sessionId,
        `getComputedStyle(document.querySelector('[class^="WatchingDiscovery"]')).display === 'none'`), 'scoped ad hiding');
      assert.equal(await evaluate(browser.cdp, page.sessionId, 'document.querySelector(".ad-test").offsetHeight'), 10);
    } finally { await page.close(); }
  });

  await t.test('MLive late initialization and recovery are contained while article code runs', async () => {
    const page = await fixture(browser, 'www.mlive.com');
    try {
      assert.deepEqual(await evaluate(browser.cdp, page.sessionId,
        '({ detector: __state.detectorBlocked, consent: __state.consent, loader: __state.loaderStub, recovery: !!window.__recoveryRan, ordinary: __ordinaryScriptRan })'),
      { detector: true, consent: 'preserved', loader: true, recovery: false, ordinary: true });
    } finally { await page.close(); }
  });

  await t.test('Pinterest prunes feed data and hides sponsored cards across scrolling and recycling', async () => {
    const page = await fixture(browser, 'www.pinterest.com');
    try {
      assert.deepEqual(await evaluate(browser.cdp, page.sessionId, '__pins.resource_response.data'), [{ id: 'organic' }]);
      await waitFor(() => evaluate(browser.cdp, page.sessionId,
        `['promoted', 'one-tap', 'new-ad'].every(id => getComputedStyle(document.getElementById(id)).display === 'none')`),
      'Pinterest cosmetic fallback');
      assert.equal(await evaluate(browser.cdp, page.sessionId,
        `['feed', 'organic', 'organic-marker'].every(id => getComputedStyle(document.getElementById(id)).display !== 'none')`), true);
      await evaluate(browser.cdp, page.sessionId, `
        const next = document.getElementById('new-ad').cloneNode(true);
        next.id = 'scroll-ad';
        document.getElementById('feed').appendChild(next);
        document.querySelector('#promoted a').href = '/pin/789/';
        window.__laterPins = JSON.parse('{"resource_response":{"data":{"results":[{"id":"organic"},{"id":"ad","pin_promotion_id":"next-campaign"}],"bookmark":"next"}}}');
      `);
      await waitFor(() => evaluate(browser.cdp, page.sessionId,
        `getComputedStyle(document.getElementById('scroll-ad')).display === 'none' &&
         getComputedStyle(document.getElementById('promoted')).display !== 'none'`), 'new and recycled Pinterest cards');
      assert.deepEqual(await evaluate(browser.cdp, page.sessionId, '__laterPins.resource_response.data'),
        { results: [{ id: 'organic' }], bookmark: 'next' });
    } finally { await page.close(); }
  });

  await t.test('Plex prunes VOD Ad descriptors from fetch JSON responses without touching Media', async () => {
    const plex = await plexFixture(browser, 'watch.plex.tv');
    assert.deepEqual(plex, { hasAd: false, hasMedia: true, playQueueID: 'pq-fixture' });
    const control = await plexFixture(browser, 'plex.tv.example');
    assert.deepEqual(control, { hasAd: true, hasMedia: true, playQueueID: 'pq-fixture' });
  });

  await t.test('Pluto TV prunes VOD DASH periods via arrayBuffer and syncs session.json without touching Live TV', async () => {
    const pluto = await plutoFixture(browser, 'pluto.tv');
    assert.deepEqual(pluto, {
      vodUrlPreserved: true,
      vodHasTotal200: true,
      vodHasMovie1Retimed: true,
      vodHasMovie2Retimed: true,
      vodRemovedAds: true,
      liveUntouched: true,
      adBreaksCount: 0,
      clipsCount: 2,
      clip2Start: '2026-12-20T02:29:32.000Z',
      clip2End: '2026-12-20T02:30:52.000Z'
    });
    const control = await plutoFixture(browser, 'pluto.tv.example');
    assert.deepEqual(control, {
      vodUrlPreserved: true,
      vodHasTotal200: false,
      vodHasMovie1Retimed: true,
      vodHasMovie2Retimed: false,
      vodRemovedAds: false,
      liveUntouched: true,
      adBreaksCount: 1,
      clipsCount: 4,
      clip2Start: '2026-12-20T02:29:32.000Z',
      clip2End: '2026-12-20T02:30:17.000Z'
    });
  });

  await t.test('Prime Video prunes ad breaks and pause ads and blocks Regolith ad XHRs narrowly', async () => {
    const prime = await primeVideoFixture(browser, 'www.primevideo.com');
    assert.deepEqual(prime, {
      itemTypes: ['Card', 'Main', 'Main'],
      hasPauseAdsResolution: false,
      hasPauseBehavior: false,
      hasLegacyCuepoints: false,
      hasTransitionTimecodes: true
    });
    const control = await primeVideoFixture(browser, 'primevideo.com.example');
    assert.deepEqual(control, {
      itemTypes: ['Remote', 'Card', 'Main', 'Remote', 'Main'],
      hasPauseAdsResolution: true,
      hasPauseBehavior: true,
      hasLegacyCuepoints: true,
      hasTransitionTimecodes: true
    });

    for (const [url, initiator] of [
      ['https://atv-ps.primevideo.com/cdp/getVideoAds?version=v1', 'https://www.primevideo.com'],
      ['https://atv-ps.amazon.com/cdp/getVideoAds?version=v1', 'https://www.amazon.com'],
      ['https://public-alb.us-east-2.prod.regolith.prime-video.amazon.dev/getAds?version=v1', 'https://www.primevideo.com']
    ]) {
      const result = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: 'xmlhttprequest',
        initiator: ${JSON.stringify(initiator)}, tabId: -1
      })`);
      assert.ok(result.matchedRules.length > 0, `expected block for ${url} from ${initiator}`);
    }

    for (const [url, initiator] of [
      ['https://atv-ps.primevideo.com/playback/prs/GetVodPlaybackResources', 'https://www.primevideo.com'],
      ['https://atv-ps.primevideo.com/cdp/getVideoAds?version=v1', 'https://example.com']
    ]) {
      const result = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: 'xmlhttprequest',
        initiator: ${JSON.stringify(initiator)}, tabId: -1
      })`);
      assert.equal(result.matchedRules.length, 0, `expected allow for ${url} from ${initiator}`);
    }
  });

  await t.test('Fandango at Home prunes AVOD mid-roll spots while preserving pre-roll sessions and definitions', async () => {
    for (const host of ['athome.fandango.com', 'www.vudu.com']) {
      const result = await fandangoFixture(browser, host);
      assert.deepEqual(result, {
        status: 'success',
        advertId: '3',
        hasAdvertSessions: true,
        hasAdvertMidRolls: false,
        midRollAdvertId: '3',
        hasMidRollSessions: true,
        hasMidRollSpots: false,
        hasContentDefId: true,
        contentDefMidRollCount: 2
      }, host);
    }
    for (const host of ['www.fandango.com', 'athome.fandango.com.example']) {
      const result = await fandangoFixture(browser, host);
      assert.deepEqual(result, {
        status: 'success',
        advertId: '3',
        hasAdvertSessions: true,
        hasAdvertMidRolls: true,
        midRollAdvertId: '3',
        hasMidRollSessions: true,
        hasMidRollSpots: true,
        hasContentDefId: true,
        contentDefMidRollCount: 2
      }, host);
    }
  });

  await t.test('Sling TV disables VOD SSAI and pause ads while leaving Live TV untouched', async () => {
    for (const host of ['watch.sling.com', 'sling.com']) {
      const result = await slingFixture(browser, host);
      assert.deepEqual(result, {
        vodHasDaiFalse: true,
        vodHasSlotTemplate: false,
        vodAdManifestIsNull: true,
        vodDaiFlag: false,
        vodHasAdInfo: false,
        liveHasSlotTemplate: true,
        liveHasAdManifest: true,
        liveHasAdInfo: true
      }, host);
    }
    for (const host of ['watch.sling.com.example', 'notsling.com']) {
      const result = await slingFixture(browser, host);
      assert.deepEqual(result, {
        vodHasDaiFalse: false,
        vodHasSlotTemplate: true,
        vodAdManifestIsNull: false,
        vodDaiFlag: true,
        vodHasAdInfo: true,
        liveHasSlotTemplate: true,
        liveHasAdManifest: true,
        liveHasAdInfo: true
      }, host);
    }
  });

  await t.test('Cineverse / Matchpoint family prunes CSAI ad fields and unwraps GumGum SSAI HLS segments', async () => {
    for (const host of ['www.midnightpulp.com', 'streaming.cineverse.com', 'www.asiancrush.com', 'www.retrocrush.tv', 'www.dovechannel.com', 'www.fandor.com', 'www.screambox.com']) {
      const result = await cineverseFamilyFixture(browser, host);
      assert.deepEqual(result, {
        title: 'Jekyll',
        url: '/api/cine-media/master?mdid=abc',
        duration: 5400,
        hasCuepoints: false,
        hasPreRoll: false,
        hasMidRoll: false,
        hasBumper: false,
        unwrappedSegment35: true,
        hasGumgumUrl: false,
        discontinuityCount: 0
      }, host);
    }
    for (const host of ['streaming.cineverse.com.example', 'notasiancrush.com']) {
      const result = await cineverseFamilyFixture(browser, host);
      assert.deepEqual(result, {
        title: 'Jekyll',
        url: '/api/cine-media/master?mdid=abc',
        duration: 5400,
        hasCuepoints: true,
        hasPreRoll: true,
        hasMidRoll: true,
        hasBumper: true,
        unwrappedSegment35: false,
        hasGumgumUrl: true,
        discontinuityCount: 2
      }, host);
    }
  });

  await t.test('Filmzie preserves DetectAdblock bait, stubs Google IMA, hides GPT slots, and scopes network rules', async () => {
    for (const host of ['filmzie.com', 'www.filmzie.com']) {
      const result = await filmzieFixture(browser, host, true);
      assert.deepEqual(result, {
        baitHidden: false,
        gptHidden: true,
        imaStub: true
      }, host);
    }
    const control = await filmzieFixture(browser, 'filmzie.com.example');
    assert.equal(control.imaStub, false);
    assert.equal(control.baitHidden, true);

    const dynamicRules = await evaluate(browser.cdp, browser.workerSession, 'chrome.declarativeNetRequest.getDynamicRules()');
    const ruleActionById = new Map(dynamicRules.map(rule => [rule.id, rule.action?.type]));

    const nuloadBlocked = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://www.nuload.net/filmzie/ad.js', type: 'script',
      initiator: 'https://filmzie.com', tabId: -1
    })`);
    assert.ok(nuloadBlocked.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'), 'expected nuload.net blocked on filmzie.com');

    const vmapBlocked = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://filmzie.com/api/v1/video/stream/abc/ad/vmap?platform=web', type: 'xmlhttprequest',
      initiator: 'https://filmzie.com', tabId: -1
    })`);
    assert.ok(vmapBlocked.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'), 'expected VMAP endpoint blocked on filmzie.com');

    const probeOutcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://filmzie.com/js/ads.js', type: 'script',
      initiator: 'https://filmzie.com', tabId: -1
    })`);
    assert.ok(
      probeOutcome.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'allow'),
      'expected /js/ads.js probe to match allow rule on filmzie.com'
    );

    const nuloadOther = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://www.nuload.net/filmzie/ad.js', type: 'script',
      initiator: 'https://example.com', tabId: -1
    })`);
    assert.ok(
      !nuloadOther.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'),
      'expected Filmzie-scoped nuload.net rule not to block unrelated initiator'
    );
  });

  await t.test('JustWatch prunes SRA/player ad payloads, hides MrrBanner without hiding organic containers, and scopes sr-assets2 block', async () => {
    for (const host of ['www.justwatch.com', 'justwatch.com']) {
      const result = await justwatchFixture(browser, host, true);
      assert.deepEqual(result, {
        hasSraPrerollAd: false,
        hasGetAdList: false,
        hasVastTag: false,
        hasAvailableAdBreaks: false,
        hasAdBreaks: false,
        hasSignedVariants: false,
        hasManifestContent: true,
        hasManifestDash: true,
        hasSecurePaths: true,
        mrrHidden: true,
        adUnitHidden: true,
        organicHidden: false
      }, host);
    }

    const control = await justwatchFixture(browser, 'justwatch.com.example', false);
    assert.equal(control.hasSraPrerollAd, true);
    assert.equal(control.hasGetAdList, true);
    assert.equal(control.hasVastTag, true);
    assert.equal(control.hasAvailableAdBreaks, true);
    assert.equal(control.hasAdBreaks, true);
    assert.equal(control.hasSignedVariants, true);
    assert.equal(control.mrrHidden, false);
    assert.equal(control.organicHidden, false);

    const dynamicRules = await evaluate(browser.cdp, browser.workerSession, 'chrome.declarativeNetRequest.getDynamicRules()');
    const ruleActionById = new Map(dynamicRules.map(rule => [rule.id, rule.action?.type]));

    const srAssetsBlocked = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://sr-assets2.justwatch.com/jw-assets/ad.mp4', type: 'media',
      initiator: 'https://www.justwatch.com', tabId: -1
    })`);
    assert.ok(
      srAssetsBlocked.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'),
      'expected sr-assets2.justwatch.com blocked on justwatch.com'
    );

    const srAssetsOther = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://sr-assets2.justwatch.com/jw-assets/ad.mp4', type: 'media',
      initiator: 'https://example.com', tabId: -1
    })`);
    assert.ok(
      !srAssetsOther.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'),
      'expected sr-assets2.justwatch.com rule not to block unrelated initiator'
    );
  });

  await t.test('Hulu VOD prunes DASH SSAI ad periods over XHR and clears v6/playlist breaks and pause ads without touching Live TV', async () => {
    for (const host of ['www.hulu.com', 'hulu.com']) {
      const result = await huluFixture(browser, host);
      assert.deepEqual(result, {
        vodHasBumperPeriod: false,
        vodHasAdPeriod: false,
        vodHasContent0AtZero: true,
        vodHasContent1Retimed: true,
        vodTotalDuration: 'PT1528.777S',
        liveHasAdPeriod: true,
        breaksLength: 0,
        customBreaksLength: 0,
        hasPauseAds: false,
        hasStreamUrl: true,
        hasWvServer: true
      }, host);
    }
    for (const host of ['hulu.com.example', 'nothulu.com']) {
      const result = await huluFixture(browser, host);
      assert.deepEqual(result, {
        vodHasBumperPeriod: true,
        vodHasAdPeriod: true,
        vodHasContent0AtZero: false,
        vodHasContent1Retimed: false,
        vodTotalDuration: 'PT1593.842S',
        liveHasAdPeriod: true,
        breaksLength: 2,
        customBreaksLength: 1,
        hasPauseAds: true,
        hasStreamUrl: true,
        hasWvServer: true
      }, host);
    }
  });

  await t.test('Disney+ prunes SGAI adSession, insertion points, and break enforcement while keeping stream.insertion intact', async () => {
    for (const host of ['www.disneyplus.com', 'disneyplus.com']) {
      const result = await disneyPlusFixture(browser, host);
      assert.deepEqual(result, {
        hasInsertionObject: true,
        mode: 'SGAI',
        hasAdSession: false,
        pointsLength: 0,
        breaksLength: 0,
        hasSources: true,
        hasEditorial: true,
        viaResponsePointsLength: 0,
        viaResponseHasAdSession: false
      }, host);
    }
    for (const host of ['disneyplus.com.example', 'notdisneyplus.com']) {
      const result = await disneyPlusFixture(browser, host);
      assert.deepEqual(result, {
        hasInsertionObject: true,
        mode: 'SGAI',
        hasAdSession: true,
        pointsLength: 2,
        breaksLength: 2,
        hasSources: true,
        hasEditorial: true,
        viaResponsePointsLength: 2,
        viaResponseHasAdSession: true
      }, host);
    }

    for (const url of [
      'https://us-east-2.ads.digital.disneyadvertising.com/v2.11/sessions/abc/vod',
      'https://eu-central-1.ads.digital.disneyadvertising.com/v2.11/sessions/abc/vod'
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: 'xmlhttprequest',
        initiator: 'https://www.disneyplus.com', tabId: -1
      })`);
      assert.ok(outcome.matchedRules.length > 0, `expected block for ${url}`);
    }
  });

  await t.test('BuzzFeed TV blocks VMAP and Hybrid_Web ad pods, leaves clean streams allowed, and skips contrib-ads waits', async () => {
    for (const host of ['buzzfeedtv.com', 'www.buzzfeedtv.com', 'localnow.com']) {
      const result = await buzzfeedTvFixture(browser, host);
      assert.deepEqual(result, {
        afterLoad: {
          prerollTimeout: 0,
          postrollTimeout: 0,
          timeout: 5000,
          nopreroll: true,
          nopostroll: true
        },
        afterContentChanged: {
          nopreroll: true,
          nopostroll: true,
          contentChangedHooks: 1
        }
      }, host);
    }
    for (const host of ['buzzfeedtv.com.example', 'notbuzzfeedtv.com']) {
      const result = await buzzfeedTvFixture(browser, host);
      assert.deepEqual(result, {
        afterLoad: {
          timeout: 5000,
          nopreroll: false,
          nopostroll: false
        },
        afterContentChanged: {
          nopreroll: false,
          nopostroll: false,
          contentChangedHooks: 0
        }
      }, host);
    }

    const dynamicRules = await evaluate(browser.cdp, browser.workerSession, 'chrome.declarativeNetRequest.getDynamicRules()');
    const ruleActionById = new Map(dynamicRules.map(rule => [rule.id, rule.action?.type]));

    const blockedUrls = [
      'https://data-store-trans-cdn.api.cms.amdvids.com/vmap/8E755AC0-83A5-4571-9CB7-CB8733296E7B/1920/1080?app_bundle=web.localnow',
      'https://prod.localnowapi.com/vod/api/v2/Advertising/GetPreRoll?Video_Id=abc',
      'https://f4ec0529ae9f4a69b66bcf8f18b0db41.mediatailor.us-east-1.amazonaws.com/v1/master/385c85a93929f94966d0fb186fc33b431e6f1eb9/Hybrid_Web/master.m3u8?ads.pos=preroll'
    ];
    for (const initiator of ['https://buzzfeedtv.com', 'https://localnow.com']) {
      for (const url of blockedUrls) {
        const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
          url: ${JSON.stringify(url)}, type: 'xmlhttprequest',
          initiator: ${JSON.stringify(initiator)}, tabId: -1
        })`);
        assert.ok(
          outcome.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'),
          `expected block for ${url} from ${initiator}`
        );
      }
    }

    const allowedChecks = [
      ['https://data-store-trans-cdn.api.cms.amdvids.com/video/play/8E755AC0-83A5-4571-9CB7-CB8733296E7B/1920/1080?app_bundle=web.localnow', 'https://buzzfeedtv.com'],
      ['https://prod.localnowapi.com/vod/api/v2/Video/GetPlayback?AssetId=ilChicago_WeatherToday', 'https://buzzfeedtv.com'],
      ['https://streaming-orig-mcdn.api.cms.amdvids.com/content/pubcontent/vol/8E755AC0/index.m3u8', 'https://buzzfeedtv.com'],
      ...blockedUrls.map(url => [url, 'https://example.com'])
    ];
    for (const [url, initiator] of allowedChecks) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: 'xmlhttprequest',
        initiator: ${JSON.stringify(initiator)}, tabId: -1
      })`);
      assert.ok(
        !outcome.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'),
        `expected allow for ${url} from ${initiator}`
      );
    }
  });

  await t.test('CWTV defuses Admiral loaders and callback without breaking CWPersona and scopes recovery/TrueX blocks', async () => {
    for (const host of ['www.cwtv.com', 'cwtv.com']) {
      const result = await cwtvFixture(browser, host);
      assert.deepEqual(result, {
        admiralIsNoop: true,
        admrlLoaded: true,
        admiralV1Ran: false,
        admiralV4Ran: false,
        myCwRan: true,
        playerDisposed: false
      }, host);
    }
    for (const host of ['cwtv.com.example', 'notcwtv.com']) {
      const result = await cwtvFixture(browser, host);
      assert.deepEqual(result, {
        admiralIsNoop: false,
        admrlLoaded: false,
        admiralV1Ran: true,
        admiralV4Ran: true,
        myCwRan: true,
        playerDisposed: true
      }, host);
    }

    const dynamicRules = await evaluate(browser.cdp, browser.workerSession, 'chrome.declarativeNetRequest.getDynamicRules()');
    const ruleById = new Map(dynamicRules.map(rule => [rule.id, rule]));
    const ruleActionById = new Map(dynamicRules.map(rule => [rule.id, rule.action?.type]));
    const isCwtvScopedBlock = ruleId => {
      const rule = ruleById.get(ruleId);
      return rule?.action?.type === 'block' && Array.isArray(rule?.condition?.initiatorDomains) && rule.condition.initiatorDomains.includes('cwtv.com');
    };

    const dynamicBlockedRequests = [
      ['https://dragonlace.net/dist/k4qhdcpp8/nay', 'script', '||dragonlace.net^'],
      ['https://alchemyjewels.com/bundles/h1asva8on/f3xe0csr.js', 'script', '||alchemyjewels.com^'],
      ['https://succeedscene.com/chunks/k3nlr2q7x/uhy.js', 'script', '||succeedscene.com^']
    ];
    for (const [url, type, urlFilter] of dynamicBlockedRequests) {
      assert.ok(
        dynamicRules.some(rule => isCwtvScopedBlock(rule.id) && rule.condition?.urlFilter === urlFilter),
        `expected cwtv.com-scoped dynamic block rule ${urlFilter} to be registered`
      );
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://www.cwtv.com', tabId: -1
      })`);
      assert.ok(
        outcome.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'),
        `expected dynamic block for ${url} from https://www.cwtv.com`
      );
    }

    // Only GTM-NG34759 is allowed on cwtv.com (it injects bcindex.bundle.js / bc-video-1.js).
    const gtmAllowOutcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://www.googletagmanager.com/gtm.js?id=GTM-NG34759', type: 'script',
      initiator: 'https://www.cwtv.com', tabId: -1
    })`);
    assert.ok(
      gtmAllowOutcome.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'allow'),
      'expected dynamic allow rule for GTM-NG34759 from https://www.cwtv.com'
    );

    for (const [url, initiator] of [
      ['https://www.googletagmanager.com/gtag/js?id=G-M3FSXKX9TQ&cx=c&gtm=4e6cg1', 'https://www.cwtv.com'],
      ['https://www.googletagmanager.com/gtm.js?id=GTM-NG34759', 'https://example.com']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: 'script',
        initiator: ${JSON.stringify(initiator)}, tabId: -1
      })`);
      assert.ok(
        outcome.matchedRules.length > 0 && !outcome.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'allow'),
        `expected block (no allow) for ${url} from ${initiator}`
      );
    }

    // ||truex.com^ is already covered in static rules_oisd_7.json (deduped from dynamic rules).
    const truexOutcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://get.truex.com/b49d9e5347bb772e6be192ab48e58f1ef0a2181e/vast', type: 'xmlhttprequest',
      initiator: 'https://www.cwtv.com', tabId: -1
    })`);
    assert.ok(
      truexOutcome.matchedRules.length > 0,
      'expected block for get.truex.com from https://www.cwtv.com'
    );

    const allowedPlaybackRequests = [
      ['https://players.brightcove.net/6415823816001/eXenNB5Ze_default/index.min.js', 'script', 'https://www.cwtv.com'],
      ['https://manifest.prod.boltdns.net/manifest/v1/dash/live-baseurl/bccenc/6415823816001/abc/2s/manifest.mpd', 'xmlhttprequest', 'https://www.cwtv.com']
    ];
    for (const [url, type, initiator] of allowedPlaybackRequests) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: ${JSON.stringify(initiator)}, tabId: -1
      })`);
      assert.ok(
        !outcome.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'),
        `expected allow for ${url} from ${initiator}`
      );
    }

    // Verify cwtv.com-scoped rules do not leak onto unrelated initiators (independent of global live subscriptions).
    for (const [url, type] of dynamicBlockedRequests) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://example.com', tabId: -1
      })`);
      assert.ok(
        !outcome.matchedRules.some(m => isCwtvScopedBlock(m.ruleId)),
        `expected no cwtv.com-scoped block for ${url} from https://example.com`
      );
    }
  });

  await t.test('CBS rules disable VOD FreeWheel CSAI, neutralize Admiral, and keep DASH/DRM playback allowed', async () => {
    for (const host of ['www.cbs.com', 'cbs.com']) {
      const result = await cbsFixture(browser, host);
      assert.deepEqual(result, {
        freeWheelEnabled: false,
        fmsEnabled: false,
        contentId: 'ALVE01M2KQD498ETTRY98D5V677Q2V',
        liveDaiSdkEnabled: false,
        liveHlsUrlPreserved: true,
        admiralIsNoop: true,
        admrlLoaded: true
      }, host);
    }
    const control = await cbsFixture(browser, 'cbs.com.example');
    assert.deepEqual(control, {
      freeWheelEnabled: true,
      fmsEnabled: true,
      contentId: 'ALVE01M2KQD498ETTRY98D5V677Q2V',
      liveDaiSdkEnabled: true,
      liveHlsUrlPreserved: true,
      admiralIsNoop: false,
      admrlLoaded: false
    }, 'cbs.com.example');

    const dynamicRules = await evaluate(browser.cdp, browser.workerSession, 'chrome.declarativeNetRequest.getDynamicRules()');
    const ruleActionById = new Map(dynamicRules.map(rule => [rule.id, rule.action?.type]));

    const dynamicBlockedRequests = [
      ['https://www.cbs.com/xhr/admiral/bootstrap/', 'script'],
      ['https://ads.play.cbsi.video/p/test.mp4', 'media']
    ];
    for (const [url, type] of dynamicBlockedRequests) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://www.cbs.com', tabId: -1
      })`);
      assert.ok(
        outcome.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'),
        `expected dynamic block for ${url} from https://www.cbs.com`
      );
    }

    // ||7f077.v.fwmrm.net^ is already covered in static rules_oisd_3.json.
    const fwOutcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://7f077.v.fwmrm.net/ad/g/1?prof=520311%3AFWCSAI_v01', type: 'xmlhttprequest',
      initiator: 'https://www.cbs.com', tabId: -1
    })`);
    assert.ok(
      fwOutcome.matchedRules.length > 0,
      'expected block for 7f077.v.fwmrm.net from https://www.cbs.com'
    );

    for (const [url, type] of [
      ['https://dai.google.com/linear/hls/event/bRE69gQJQm2_cW4qnf6okg/master.m3u8', 'xmlhttprequest'],
      ['https://cdn.jsdelivr.net/npm/hls.js@1.6.15/dist/hls.min.js', 'script']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://www.cbs.com', tabId: -1
      })`);
      assert.equal(outcome.matchedRules.length, 0, `expected no block for ${url} from https://www.cbs.com`);
    }

    const allowedRequests = [
      ['https://vod.pplus.paramount.tech/intl_vms/test/stream.mpd', 'xmlhttprequest', 'https://www.cbs.com'],
      ['https://cbsi.live.ott.irdeto.com/widevine/getlicense', 'xmlhttprequest', 'https://www.cbs.com'],
      ['https://cdn.jsdelivr.net/npm/shaka-player@4.16.24/dist/shaka-player.compiled.js', 'script', 'https://www.cbs.com'],
      ...dynamicBlockedRequests.map(([url, type]) => [url, type, 'https://example.com'])
    ];
    for (const [url, type, initiator] of allowedRequests) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: ${JSON.stringify(initiator)}, tabId: -1
      })`);
      assert.ok(
        !outcome.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'),
        `expected allow for ${url} from ${initiator}`
      );
    }
  });

  await t.test('CNN rules promote WBD Bolt single-video fallback and block DiscoMax GMSS without blocking Widevine DRM or media', async () => {
    for (const host of ['www.cnn.com', 'cnn.com']) {
      const result = await cnnFixture(browser, host);
      assert.deepEqual(result, {
        vodParsedType: 'single-video',
        vodParsedUrl: 'https://gcp.amer-free.prd.media.cnn.com/global/2f8c2c37/1_d926aa_fallback.mpd',
        vodParsedBreaks: 0,
        vodRespType: 'single-video',
        vodRespUrl: 'https://gcp.amer-free.prd.media.cnn.com/global/2f8c2c37/1_d926aa_fallback.mpd',
        vodRespBreaks: 0,
        vodFallbackKept: true,
        liveRespType: 'single-video',
        liveRespUrl: 'https://cf.live.cnn.us.prd.media.max.com/live/use1/644/fallback.mpd?rtype=admo',
        liveRespBreaks: 0,
        liveFallbackKept: true,
        liveDrmPreserved: true,
        naturalUrl: 'https://gcp.cnn.us.prd.media.max.com/787fd6ba/dash.mpd?rtype=r'
      }, host);
    }

    const control = await cnnFixture(browser, 'cnn.com.example');
    assert.deepEqual(control, {
      vodParsedType: 'ssai',
      vodParsedUrl: 'https://gcp.amer-free.prd.media.cnn.com/global/2f8c2c37/dash.mpd?rtype=s',
      vodParsedBreaks: 1,
      vodRespType: 'ssai',
      vodRespUrl: 'https://gcp.amer-free.prd.media.cnn.com/global/2f8c2c37/dash.mpd?rtype=s',
      vodRespBreaks: 1,
      vodFallbackKept: true,
      liveRespType: 'ssai',
      liveRespUrl: 'https://cf.live.cnn.us.prd.media.max.com/live/use1/644/main.mpd?rtype=s',
      liveRespBreaks: 1,
      liveFallbackKept: true,
      liveDrmPreserved: false,
      naturalUrl: 'https://gcp.cnn.us.prd.media.max.com/787fd6ba/dash.mpd?rtype=r'
    }, 'cnn.com.example');

    const dynamicRules = await evaluate(browser.cdp, browser.workerSession, 'chrome.declarativeNetRequest.getDynamicRules()');
    const ruleActionById = new Map(dynamicRules.map(rule => [rule.id, rule.action?.type]));

    const dynamicBlockedRequests = [
      ['https://gmss.use1.prd.api.discomax.com/tracker/v1/api/trackers/e/token/abc', 'xmlhttprequest'],
      ['https://gmss.use2.prd.api.discomax.com/global-manifest-stitcher-service/ms-router/s/v1.0.0/data/dash/abc/preroll/data.json', 'xmlhttprequest']
    ];
    for (const [url, type] of dynamicBlockedRequests) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://www.cnn.com', tabId: -1
      })`);
      assert.ok(
        outcome.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'),
        `expected dynamic block for ${url} from https://www.cnn.com`
      );
      const otherOriginOutcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://example.com', tabId: -1
      })`);
      assert.ok(
        !otherOriginOutcome.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'),
        `expected no dynamic block for ${url} from https://example.com`
      );
    }

    for (const [url, type] of [
      ['https://busy.any-any.prd.api.discomax.com/drm-proxy/any/drm-proxy/drm/license/widevine?x-wbd-tenant=cnn', 'xmlhttprequest'],
      ['https://default.any-any.prd.api.bolt.cnn.com/any/playback/v1/playbackInfo', 'xmlhttprequest'],
      ['https://gcp.amer-free.prd.media.cnn.com/global/2f8c2c37-8051-5c14-b34e-6c40eb91a0a3/1_d926aa_fallback.mpd', 'xmlhttprequest'],
      ['https://cf.live.cnn.us.prd.media.max.com/live/use1/644/fallback.mpd?rtype=admo', 'xmlhttprequest']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://www.cnn.com', tabId: -1
      })`);
      assert.equal(outcome.matchedRules.length, 0, `expected zero matched rules for ${url} from https://www.cnn.com`);
    }
  });

  await t.test('Weather.com defuses Admiral v4 without breaking Next.js RSC, hides Ad/Taboola placeholders, and scopes domain blocks', async () => {
    for (const host of ['weather.com', 'www.weather.com']) {
      const fx = await weatherFixture(browser, host);
      try {
        assert.deepEqual(fx.checks, {
          nextFRan: true,
          admiralBootstrapRan: false,
          admiralIsNoop: true,
          admrlLoaded: true
        }, host);
        await waitFor(() => evaluate(browser.cdp, fx.page.sessionId, `
          getComputedStyle(document.getElementById('weather-ad-block')).display === 'none' &&
          getComputedStyle(document.getElementById('weather-taboola-block')).display === 'none' &&
          getComputedStyle(document.getElementById('weather-ad-section')).display === 'none'
        `), `${host} Ad/Taboola placeholders hidden`);
        const forecastDisplay = await evaluate(browser.cdp, fx.page.sessionId, `getComputedStyle(document.getElementById('forecast-card')).display`);
        assert.notEqual(forecastDisplay, 'none', `${host} forecast card remains visible`);
      } finally { await fx.close(); }
    }

    const control = await weatherFixture(browser, 'weather.com.example');
    try {
      assert.deepEqual(control.checks, {
        nextFRan: true,
        admiralBootstrapRan: true,
        admiralIsNoop: false,
        admrlLoaded: false
      }, 'weather.com.example');
      const displays = await evaluate(browser.cdp, control.page.sessionId, `({
        adBlock: getComputedStyle(document.getElementById('weather-ad-block')).display,
        adSection: getComputedStyle(document.getElementById('weather-ad-section')).display
      })`);
      assert.notEqual(displays.adBlock, 'none', 'control weather-ad-block untouched');
      assert.notEqual(displays.adSection, 'none', 'control weather-ad-section untouched');
    } finally { await control.close(); }

    const dynamicRules = await evaluate(browser.cdp, browser.workerSession, 'chrome.declarativeNetRequest.getDynamicRules()');
    const ruleById = new Map(dynamicRules.map(rule => [rule.id, rule]));
    const ruleActionById = new Map(dynamicRules.map(rule => [rule.id, rule.action?.type]));
    const isWeatherScopedBlock = ruleId => {
      const rule = ruleById.get(ruleId);
      return rule?.action?.type === 'block' && Array.isArray(rule?.condition?.initiatorDomains) && rule.condition.initiatorDomains.includes('weather.com');
    };

    for (const [url, type, urlFilter] of [
      ['https://bigpawdesigns.com/build/j4cjbhzal/kuf', 'script', '||bigpawdesigns.com^'],
      ['https://succeedscene.com/build/j4cjbhzal/kuf', 'script', '||succeedscene.com^']
    ]) {
      assert.ok(
        dynamicRules.some(rule => isWeatherScopedBlock(rule.id) && rule.condition?.urlFilter === urlFilter),
        `expected weather.com-scoped dynamic block rule ${urlFilter} to be registered`
      );
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://weather.com', tabId: -1
      })`);
      assert.ok(
        outcome.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'),
        `expected dynamic block for ${url} from https://weather.com`
      );
      const otherOutcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://example.com', tabId: -1
      })`);
      assert.ok(
        !otherOutcome.matchedRules.some(m => isWeatherScopedBlock(m.ruleId)),
        `expected no weather.com-scoped dynamic block for ${url} from https://example.com`
      );
    }

    for (const [url, type] of [
      ['https://s.w-x.co/util/image/w/test.jpg', 'image'],
      ['https://v.w-x.co/v3/video/master.m3u8', 'xmlhttprequest'],
      ['https://ssl.p.jwpcdn.com/player/v/8.51.22/jwpsrv.js', 'script']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://weather.com', tabId: -1
      })`);
      assert.equal(outcome.matchedRules.length, 0, `expected zero matched rules for ${url} from https://weather.com`);
    }
  });

  await t.test('Yahoo rules neutralize Ad-Shield across subdomains without breaking Next.js bootstrap and block s.yimg.com/du/site/', async () => {
    for (const host of ['sports.yahoo.com', 'finance.yahoo.com']) {
      const result = await yahooFixture(browser, host);
      assert.deepEqual(result, {
        benjiSSRContextRan: true,
        nextFRan: true,
        adShieldNextSCount: 0,
        adShieldNextSRan: false,
        dynamicAdShieldFetchReached: false,
        dynamicAdShieldCreateReached: false,
        ordinaryFetchAndDomOk: true
      }, host);
    }

    const control = await yahooFixture(browser, 'yahoo.com.example');
    assert.deepEqual(control, {
      benjiSSRContextRan: true,
      nextFRan: true,
      adShieldNextSCount: 1,
      adShieldNextSRan: true,
      dynamicAdShieldFetchReached: true,
      dynamicAdShieldCreateReached: true,
      ordinaryFetchAndDomOk: true
    }, 'yahoo.com.example');

    const dynamicRules = await evaluate(browser.cdp, browser.workerSession, 'chrome.declarativeNetRequest.getDynamicRules()');
    const ruleActionById = new Map(dynamicRules.map(rule => [rule.id, rule.action?.type]));

    for (const initiator of ['https://sports.yahoo.com', 'https://www.yahoo.com']) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: 'https://s.yimg.com/du/site/ojomnvhcnyingtay.js', type: 'script',
        initiator: ${JSON.stringify(initiator)}, tabId: -1
      })`);
      assert.ok(
        outcome.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'),
        `expected dynamic block for s.yimg.com/du/site/ from ${initiator}`
      );
    }

    const otherOutcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://s.yimg.com/du/site/ojomnvhcnyingtay.js', type: 'script',
      initiator: 'https://example.com', tabId: -1
    })`);
    assert.ok(
      !otherOutcome.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'),
      'expected no dynamic block for s.yimg.com/du/site/ from https://example.com'
    );

    for (const [url, type] of [
      ['https://s.yimg.com/du/benji/benji-2.3.578.js', 'script'],
      ['https://manifest.prod.boltdns.net/manifest/v1/hls/v5/clear/6415665815001/test/rendition.m3u8', 'xmlhttprequest'],
      ['https://video-api.yql.yahoo.com/v1/video/sapi/streams/test', 'xmlhttprequest']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://sports.yahoo.com', tabId: -1
      })`);
      assert.equal(outcome.matchedRules.length, 0, `expected zero matched rules for ${url} from https://sports.yahoo.com`);
    }
  });

  await t.test('Rumble prunes embedJS/feed RAC ads, hides empty RAC slots, and scopes rac/creatives block', async () => {
    for (const host of ['rumble.com', 'www.rumble.com']) {
      const result = await rumbleFixture(browser, host, true);
      assert.deepEqual(result, {
        vodHasAds: false,
        vodHasPauseAds: false,
        vodHasSettingsU: true,
        vodHasStream: true,
        liveHasAds: false,
        liveHasMidroll: false,
        liveHasPauseAds: false,
        liveHasStream: true,
        claimItemIds: [1, 2],
        autoplayVideoIds: [11],
        layoutSectionIds: ['mixed_content', 'mixed_content:2', 'shorts_videos'],
        layoutInlineItemIds: [101, 102, 201],
        racDesktopHidden: true,
        racTabletHidden: true,
        racMobileHidden: true,
        racHomeBannerHidden: true,
        organicHidden: false
      }, host);
    }

    const control = await rumbleFixture(browser, 'rumble.com.example', false);
    assert.deepEqual(control, {
      vodHasAds: true,
      vodHasPauseAds: true,
      vodHasSettingsU: true,
      vodHasStream: true,
      liveHasAds: true,
      liveHasMidroll: true,
      liveHasPauseAds: true,
      liveHasStream: true,
      claimItemIds: [1, 2, 3],
      autoplayVideoIds: [10, 11],
      layoutSectionIds: ['mixed_content', 'ad_block', 'mixed_content:2', 'shorts_videos'],
      layoutInlineItemIds: [101, 102, 103, 201, 202],
      racDesktopHidden: false,
      racTabletHidden: false,
      racMobileHidden: false,
      racHomeBannerHidden: false,
      organicHidden: false
    }, 'rumble.com.example');

    const dynamicRules = await evaluate(browser.cdp, browser.workerSession, 'chrome.declarativeNetRequest.getDynamicRules()');
    const ruleActionById = new Map(dynamicRules.map(rule => [rule.id, rule.action?.type]));

    for (const [url, type] of [
      ['https://hugh.cdn.rumble.cloud/rac/creatives/0e/ca/49776/3a/176470.jpg', 'image'],
      ['https://hugh.cdn.rumble.cloud/rac/creatives/8e/44/6775/00/158405.3963569.mp4', 'media']
    ]) {
      const blocked = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://rumble.com', tabId: -1
      })`);
      assert.ok(
        blocked.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'),
        `expected dynamic block for ${url} from https://rumble.com`
      );

      const other = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://example.com', tabId: -1
      })`);
      assert.ok(
        !other.matchedRules.some(m => ruleActionById.get(m.ruleId) === 'block'),
        `expected no dynamic block for ${url} from https://example.com`
      );
    }

    for (const [url, type] of [
      ['https://hugh.cdn.rumble.cloud/video/fww1/25/s8/2/K/2/b/q/K2bqB.caa.mp4', 'media'],
      ['https://hugh.cdn.rumble.cloud/live/v13wgnv6/live-hls/wl1d-bepj/chunklist_720p_i0_DVR.m3u8', 'xmlhttprequest'],
      ['https://rumble.com/live-hls-dvr/AlDZUYoMucQ/playlist.m3u8', 'xmlhttprequest']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://rumble.com', tabId: -1
      })`);
      assert.equal(outcome.matchedRules.length, 0, `expected zero matched rules for ${url} from https://rumble.com`);
    }
  });

  await t.test('PBS hides SponsorshipUnit slots, collapses in-flow ad grid column, and preserves VOD/Live/DRM playback', async () => {
    for (const host of ['www.pbs.org', 'pbs.org']) {
      const result = await pbsFixture(browser, host, true);
      assert.deepEqual(result, {
        inflowHidden: true,
        billboardHidden: true,
        inflowHasClassAttr: false,
        billboardHasClassAttr: true,
        episodesGridActive: false,
        creditsHidden: false,
        helpRowHidden: false
      }, host);
    }

    const control = await pbsFixture(browser, 'pbs.org.example', false);
    assert.deepEqual(control, {
      inflowHidden: false,
      billboardHidden: false,
      inflowHasClassAttr: true,
      billboardHasClassAttr: true,
      episodesGridActive: true,
      creditsHidden: false,
      helpRowHidden: false
    }, 'pbs.org.example');

    const imaOutcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://imasdk.googleapis.com/js/sdkloader/ima3.js', type: 'script',
      initiator: 'https://player.pbs.org', tabId: -1
    })`);
    assert.ok(imaOutcome.matchedRules.length > 0, 'expected imasdk.googleapis.com/js/sdkloader/ima3.js to match a block rule from https://player.pbs.org');

    for (const [url, type] of [
      ['https://vjs.zencdn.net/8.23.6/video.min.js', 'script'],
      ['https://urs.pbs.org/redirect/test/p/pbs-cs/?format=jsonp', 'script'],
      ['https://ga.pbs-video.pbs.org/p/pbs-cs/sid/test/playlist.m3u8', 'xmlhttprequest'],
      ['https://wgvudt.lls.pbs.org/lls/wgvudt/wgvudt-hls-drm/hls-drm.m3u8', 'xmlhttprequest'],
      ['https://proxy.drm.pbs.org/license/widevine/test-hls', 'xmlhttprequest']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://player.pbs.org', tabId: -1
      })`);
      assert.equal(outcome.matchedRules.length, 0, `expected zero matched rules for ${url} from https://player.pbs.org`);
    }
  });

  await t.test('ChatGPT disables Bazaar ad Statsig gates without tripping SSE/suppress_ads probes and blocks Bazaar XHR endpoints', async () => {
    const protectedResult = await chatgptFixture(browser, 'chatgpt.com');
    assert.deepEqual(protectedResult, {
      bootstrapGates: {
        '1357702419': false,
        '665873859': false,
        '912212197': false,
        '1250100759': false,
        '1968468115': false
      },
      bootstrapLayer: {
        enabled: false,
        conversation_ads_hydration_enabled: false,
        enable_image_gen_render_while_streaming: false,
        multi_ad_navigation_enabled: true
      },
      nonAdGate: true,
      suppressAds: false,
      directColumnsGate: false,
      responseJsonGate: false,
      sseVisibilityStatus: 'allowed',
      sseCardsCount: 1
    }, 'chatgpt.com');

    const controlResult = await chatgptFixture(browser, 'chatgpt.com.example');
    assert.deepEqual(controlResult, {
      bootstrapGates: {
        '1357702419': true,
        '665873859': true,
        '912212197': true,
        '1250100759': true,
        '1968468115': true
      },
      bootstrapLayer: {
        enabled: true,
        conversation_ads_hydration_enabled: true,
        enable_image_gen_render_while_streaming: true,
        multi_ad_navigation_enabled: true
      },
      nonAdGate: true,
      suppressAds: false,
      directColumnsGate: true,
      responseJsonGate: true,
      sseVisibilityStatus: 'allowed',
      sseCardsCount: 1
    }, 'chatgpt.com.example');

    for (const url of [
      'https://chatgpt.com/backend-api/bazaar/conversation/6b34ad27-9ab0-83e8-ada3-3fb1eae8164d/ads',
      'https://chatgpt.com/backend-api/bazaar/visibility',
      'https://chatgpt.com/backend-api/bazaar/event',
      'https://chatgpt.com/backend-api/bazaar/signal-event',
      'https://chatgpt.com/backend-api/bazaar/obi/sync-token',
      'https://chatgpt.com/backend-api/conversations/6b34ad27-9ab0-83e8-ada3-3fb1eae8164d/message_supplements',
      'https://chatgpt.com/backend-api/ads-manager/sidebar/opportunity'
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: 'xmlhttprequest',
        initiator: 'https://chatgpt.com', tabId: -1
      })`);
      assert.ok(outcome.matchedRules.length > 0, `expected block rule match for ${url} from https://chatgpt.com`);
    }

    for (const [url, type] of [
      ['https://chatgpt.com/backend-api/f/conversation', 'xmlhttprequest'],
      ['https://chatgpt.com/backend-api/f/conversation/prepare', 'xmlhttprequest'],
      ['https://chatgpt.com/backend-api/conversations/6b34ad27-9ab0-83e8-ada3-3fb1eae8164d?num_turns=10', 'xmlhttprequest'],
      ['https://chatgpt.com/backend-api/settings/user', 'xmlhttprequest'],
      ['https://chatgpt.com/backend-api/me', 'xmlhttprequest'],
      ['https://images.openai.com/static-rsc-5/example', 'image']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://chatgpt.com', tabId: -1
      })`);
      assert.equal(outcome.matchedRules.length, 0, `expected zero matched rules for ${url} from https://chatgpt.com`);
    }

    const crossOrigin = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://chatgpt.com/backend-api/bazaar/visibility', type: 'xmlhttprequest',
      initiator: 'https://example.com', tabId: -1
    })`);
    assert.equal(crossOrigin.matchedRules.length, 0, 'expected zero matched rules from unrelated initiator https://example.com');
  });

  await t.test('Shout! TV preserves DicePlatform #ds-ad-container-root so React player insertBefore succeeds while removing standalone leftover ad slots', async () => {
    const result = await shoutTvFixture(browser, 'watch.shout-tv.com');
    assert.deepEqual(result, {
      dsAdContainerConnected: true,
      insertBeforeSucceeded: true,
      playBeforeAdContainer: true,
      leftoverRemoved: true
    }, 'watch.shout-tv.com');

    for (const [url, type] of [
      ['https://web.api.onvesper.com/api/v5/manifest/video/621825', 'xmlhttprequest'],
      ['https://5a11c0ebfc8b4f74a97c80194b46747a.mediatailor.us-east-1.amazonaws.com/v1/master/test.m3u8', 'xmlhttprequest'],
      ['https://dve-streams.akamaized.net/ns-003/test/1.ts', 'xmlhttprequest']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://watch.shout-tv.com', tabId: -1
      })`);
      assert.equal(outcome.matchedRules.length, 0, `expected zero matched rules for ${url} from https://watch.shout-tv.com`);
    }
  });

  await t.test('SoundCloud blocks first-party audio-ads and promoted XHRs, hides display ad slots, and preserves track streaming', async () => {
    const protectedDom = await soundcloudFixture(browser, 'soundcloud.com', true);
    assert.deepEqual(protectedDom, {
      bannerAdHidden: true,
      interstitialHidden: true,
      playControlsHidden: false,
      trackItemHidden: false
    }, 'soundcloud.com');

    const controlDom = await soundcloudFixture(browser, 'soundcloud.com.example', false);
    assert.equal(controlDom.playControlsHidden, false, 'soundcloud.com.example playControls');
    assert.equal(controlDom.trackItemHidden, false, 'soundcloud.com.example trackItem');

    const subCosmetics = await evaluate(
      browser.cdp,
      browser.workerSession,
      `chrome.storage.local.get('subscriptionCosmeticRules').then(d => d.subscriptionCosmeticRules || [])`
    );
    for (const selector of ['.bannerAd', '#div-gpt-ad-interstitial']) {
      assert.ok(
        subCosmetics.some(rule =>
          rule &&
          rule.selector === selector &&
          Array.isArray(rule.domains) &&
          rule.domains.includes('soundcloud.com') &&
          !rule.isException
        ),
        `expected soundcloud.com-scoped cosmetic rule for ${selector}`
      );
    }

    for (const url of [
      'https://api-v2.soundcloud.com/audio-ads?sc_a_id=test&device_locale=en&track_id=1166149507',
      'https://api-v2.soundcloud.com/promoted/users?sc_a_id=test&device_locale=en',
      'https://api-v2.soundcloud.com/promoted/upload-takeover'
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: 'xmlhttprequest',
        initiator: 'https://soundcloud.com', tabId: -1
      })`);
      assert.ok(outcome.matchedRules.length > 0, `expected block rule match for ${url} from https://soundcloud.com`);
    }

    for (const url of [
      'https://api-v2.soundcloud.com/media/soundcloud:tracks:1084382086/666aa8c1/stream/hls',
      'https://api-v2.soundcloud.com/tracks?ids=1016874655',
      'https://api-v2.soundcloud.com/me/suggested/users/who_to_follow',
      'https://playback.media-streaming.soundcloud.cloud/5Yorr69L0Zmi/aac_160k/data002.m4s',
      'https://wave.sndcdn.com/waveform.json'
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: 'xmlhttprequest',
        initiator: 'https://soundcloud.com', tabId: -1
      })`);
      assert.equal(outcome.matchedRules.length, 0, `expected zero matched rules for ${url} from https://soundcloud.com`);
    }

    const crossOrigin = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://api-v2.soundcloud.com/audio-ads?track_id=1166149507', type: 'xmlhttprequest',
      initiator: 'https://example.com', tabId: -1
    })`);
    assert.equal(crossOrigin.matchedRules.length, 0, 'expected zero matched rules from unrelated initiator https://example.com');
  });

  await t.test('OP.GG blocks opgg.beer ad stack, hides opgg/reviq ad slots, and preserves Next.js and stats CDNs', async () => {
    const protectedDom = await opggFixture(browser, 'op.gg', true);
    assert.deepEqual(protectedDom, {
      billboardHidden: true,
      railHidden: true,
      stickyHidden: true,
      homeContentHidden: false
    }, 'op.gg');

    const controlDom = await opggFixture(browser, 'op.gg.example', false);
    assert.deepEqual(controlDom, {
      billboardHidden: false,
      railHidden: false,
      stickyHidden: false,
      homeContentHidden: false
    }, 'op.gg.example');

    for (const [url, type] of [
      ['https://js.opgg.beer/', 'script'],
      ['https://js.opgg.beer/gam-D09fQPpx-04c3f6aa-BS71sr3b.js', 'script'],
      ['https://js.opgg.beer/libs/pb-1030-tpbn63.js', 'script'],
      ['https://css.opgg.beer/', 'stylesheet'],
      ['https://e.opgg.beer/event', 'xmlhttprequest']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://op.gg', tabId: -1
      })`);
      assert.ok(outcome.matchedRules.length > 0, `expected block rule match for ${url} from https://op.gg`);
    }

    for (const [url, type] of [
      ['https://c-lol-web.op.gg/app-router/releases/test/_next/static/chunks/app/layout.js', 'script'],
      ['https://s-opgg-kit.op.gg/gnb/config/images/home-banner/test.webp', 'image'],
      ['https://s-stats-platform-cdn.op.gg/data/champions.json', 'xmlhttprequest'],
      ['https://opgg-static.akamaized.net/images/teamLogo/test.png', 'image']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://op.gg', tabId: -1
      })`);
      assert.equal(outcome.matchedRules.length, 0, `expected zero matched rules for ${url} from https://op.gg`);
    }

    const crossOrigin = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://js.opgg.beer/', type: 'script',
      initiator: 'https://example.com', tabId: -1
    })`);
    assert.equal(crossOrigin.matchedRules.length, 0, 'expected zero matched rules from unrelated initiator https://example.com');
  });

  await t.test('U.GG stops Ad-Shield and Freestar inline recovery without breaking SSR/app scripts, blocks rotating recovery hosts, and hides ad slots', async () => {
    const protectedState = await uggFixture(browser, 'u.gg', true);
    assert.deepEqual(protectedState, {
      adShieldRan: false,
      freestarAdbRan: false,
      ssrStateOk: true,
      ordinaryBtoa: 'dWdn',
      ordinaryDiv: 'DIV',
      adRailHidden: true,
      houseAdHidden: true,
      stickyHidden: true,
      oopHidden: true,
      primisHidden: true,
      tierListHidden: false
    }, 'u.gg');

    const controlState = await uggFixture(browser, 'u.gg.example', false);
    assert.equal(controlState.adShieldRan, true, 'u.gg.example adShieldRan');
    assert.equal(controlState.freestarAdbRan, true, 'u.gg.example freestarAdbRan');
    assert.equal(controlState.ssrStateOk, true, 'u.gg.example ssrStateOk');
    assert.equal(controlState.tierListHidden, false, 'u.gg.example tierListHidden');

    for (const [url, type] of [
      ['https://4.stg.coal.bestborder.biz/session/1lg/62m/q97/u.gg/ijk/test', 'script'],
      ['https://html-load.cc/zvkt2/test.js', 'script'],
      ['https://lamp.quietmaple.info/test.js', 'script'],
      ['https://chap.quietmaple.mobi/test.js', 'script'],
      ['https://king.modesthill.info/test.js', 'script'],
      ['https://config.site-config.com/u-gg.json', 'xmlhttprequest'],
      ['https://config.frfigures.com/u-gg.json', 'xmlhttprequest'],
      ['https://site-config.com/v2/abr', 'xmlhttprequest']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://u.gg', tabId: -1
      })`);
      assert.ok(outcome.matchedRules.length > 0, `expected block rule match for ${url} from https://u.gg`);
    }

    for (const [url, type] of [
      ['https://static-bigbrain.u.gg/lol/static/js/main.219e6c9e3547f4909752.js', 'script'],
      ['https://stats2.u.gg/lol/1.5/champion_ranking/world/16_24/ranked_solo_5x5/emerald_plus/1.5.0.json', 'xmlhttprequest'],
      ['https://u.gg/api', 'xmlhttprequest'],
      ['https://auth.u.gg/api', 'xmlhttprequest'],
      ['https://wp-prod.bigbrain.gg/graphql', 'xmlhttprequest']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://u.gg', tabId: -1
      })`);
      assert.equal(outcome.matchedRules.length, 0, `expected zero matched rules for ${url} from https://u.gg`);
    }

    const crossOrigin = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
      url: 'https://4.stg.coal.bestborder.biz/session/test.js', type: 'script',
      initiator: 'https://example.com', tabId: -1
    })`);
    assert.equal(crossOrigin.matchedRules.length, 0, 'expected zero matched rules from unrelated initiator https://example.com');
  });

  await t.test('PC Gamer neutralizes Ad-Shield Tag 1/Tag 2, disables Bordeaux, hides ad slots, and preserves article content without MAIN bridge', async () => {
    const cdp = browser.cdp;
    const page = await createPage(cdp, 'about:blank');
    const html = `<!doctype html><html><head>
      <script>
        window.__pcgTag1Onload = false;
        window.__pcgTag1Onerror = false;
        window.__pcgTag2Ran = false;
        window.__pcgAppReady = false;
      </script>
      <script async id="DUrYulQrRTJOTA" data-sdk="l/1.2.22" data-cfasync="false" nowprocket="" src="https://html-load.com/themeBundle/3vkz-J.js" onload="window.__pcgTag1Onload = true;" onerror="window.__pcgTag1Onerror = true;"></script>
      <script data-cfasync="false" nowprocket="">((e,t,r)=>{var a=(y,n)=>y;(async()=>{n=r.k[a(r.r)],new(0,r.k[a(t.b)])(r.t,n(a(t.R)));window.__pcgTag2Ran = true;})(),window.__pcgTag2Ran = true;})({},{b:'b',R:'R'},{k:window,r:'r',t:'t'});</script>
      <script>
        window.__pcgAppReady = true;
      </script>
    </head><body>
      <div id="bordeaux-slot" class="bordeaux-slot">Ad</div>
      <div id="sponsored-post" class="sponsored-post">Sponsored</div>
      <div id="ad-unit-1">Ad 1</div>
      <article id="pcg-article">PC Gamer News Article</article>
      <script>
        window.__pcgReadState = () => {
          const isHidden = (el) => !el || getComputedStyle(el).display === 'none' || getComputedStyle(el).visibility === 'hidden';
          return {
            tag1Onload: window.__pcgTag1Onload === true,
            tag1Onerror: window.__pcgTag1Onerror === true,
            tag2Ran: window.__pcgTag2Ran === true,
            disableBordeaux: window.disableBordeaux === true,
            hasBridge: Object.hasOwn(window, '__CHROMA_INTERNAL__'),
            appReady: window.__pcgAppReady === true,
            bordeauxHidden: isHidden(document.getElementById('bordeaux-slot')),
            sponsoredHidden: isHidden(document.getElementById('sponsored-post')),
            adUnit1Hidden: isHidden(document.getElementById('ad-unit-1')),
            articleHidden: isHidden(document.getElementById('pcg-article'))
          };
        };
      </script>
    </body></html>`;
    const removeListener = cdp.on('Fetch.requestPaused', event => {
      cdp.send('Fetch.fulfillRequest', {
        requestId: event.requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'content-type', value: 'text/html' }],
        body: Buffer.from(html).toString('base64')
      }, page.sessionId).catch(() => {});
    }, page.sessionId);
    try {
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
      await cdp.send('Page.navigate', { url: 'https://www.pcgamer.com/chroma-pcgamer-fixture' }, page.sessionId);
      await waitFor(() => evaluate(cdp, page.sessionId, 'typeof window.__pcgReadState === "function" && window.__pcgAppReady === true'), 'pcgamer fixture ready');
      await waitFor(() => evaluate(cdp, page.sessionId, '(() => { const s = window.__pcgReadState(); return s.bordeauxHidden && s.sponsoredHidden && s.adUnit1Hidden; })()'), 'pcgamer ad slots hidden');
      await new Promise(resolve => setTimeout(resolve, 250));
      const state = await evaluate(cdp, page.sessionId, 'window.__pcgReadState()');
      assert.deepEqual(state, {
        tag1Onload: false,
        tag1Onerror: false,
        tag2Ran: false,
        disableBordeaux: true,
        hasBridge: false,
        appReady: true,
        bordeauxHidden: true,
        sponsoredHidden: true,
        adUnit1Hidden: true,
        articleHidden: false
      }, 'pcgamer fixture state');
    } finally {
      removeListener();
      await closeTarget(cdp, page.targetId);
    }

    for (const [url, type] of [
      ['https://bordeaux.futurecdn.net/bordeaux.js', 'script'],
      ['https://champagne.futurecdn.net/champagne.js', 'script'],
      ['https://d3ltremmfnj4zh.cloudfront.net/api.js', 'script'],
      ['https://html-load.com/themeBundle/3vkz-J.js', 'script'],
      ['https://content-loader.com/preloadChunks/P_jjhwb.js', 'script'],
      ['https://error-report.com/report', 'xmlhttprequest']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://www.pcgamer.com', tabId: -1
      })`);
      assert.ok(outcome.matchedRules.length > 0, `expected block rule match for ${url} from https://www.pcgamer.com`);
    }

    for (const [url, type] of [
      ['https://cdn.mos.cms.futurecdn.net/example.jpg', 'image'],
      ['https://vanilla.futurecdn.net/pcgamer/main.js', 'script']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://www.pcgamer.com', tabId: -1
      })`);
      assert.equal(outcome.matchedRules.length, 0, `expected zero matched rules for ${url} from https://www.pcgamer.com`);
    }
  });

  await t.test('Fandom clears Ad-Shield v3 proxy bootstrapper, strips Tag 2 handlers, blocks Odyssey/Morpheus/recovery, and hides ad wrappers', async () => {
    const cdp = browser.cdp;
    const runFandomFixture = async (hostname, expectProtected) => {
      const page = await createPage(cdp, 'about:blank');
      const html = `<!doctype html><html><head>
        <script data-cfasync="false" nowprocket>
          (() => {
            var i = { HTMLIFrameElement_contentWindow: () => null };
            var E = "html-load.com";
            var m = "https://report.error-report.com/modal?domain=" + E;
            if (window.adshield && !window.adshield.isAdBlockerDetected) return m;
            window.__fandomAdShieldRan = Boolean(i && m);
          })();
        </script>
        <script id="fandom-tag2" data-sdk="wp-ls/di-v3-hb3b-1798552936260" data-cfasync="false" nowprocket onload="window.__fandomTag2HandlerRan = true" onerror="window.__fandomTag2HandlerRan = true"></script>
        <script>
          window.RLCONF = { wgPageName: 'House_of_the_Dragon', wgTitle: 'House of the Dragon' };
          window.__fandomWikiReady = true;
        </script>
      </head><body>
        <div id="top-lb-wrap" class="top_leaderboard-odyssey-wrapper">Top Leaderboard</div>
        <div id="ad-wrap" class="fandom-ad-wrapper">Ad Wrapper</div>
        <div id="rail-boxad-wrapper">Rail Boxad</div>
        <fandom-ad id="top_leaderboard"></fandom-ad>
        <fandom-video-ad id="incontent_player"></fandom-video-ad>
        <div id="mw-content-text">House of the Dragon wiki article content</div>
        <script>
          window.__fandomReadState = () => {
            const isHidden = (el) => !el || getComputedStyle(el).display === 'none' || getComputedStyle(el).visibility === 'hidden';
            const tag2 = document.getElementById('fandom-tag2');
            return {
              adShieldRan: window.__fandomAdShieldRan === true,
              tag2HasOnload: Boolean(tag2 && tag2.hasAttribute('onload')),
              tag2HasOnerror: Boolean(tag2 && tag2.hasAttribute('onerror')),
              wikiReady: window.__fandomWikiReady === true,
              topLbHidden: isHidden(document.getElementById('top-lb-wrap')),
              adWrapHidden: isHidden(document.getElementById('ad-wrap')),
              railBoxHidden: isHidden(document.getElementById('rail-boxad-wrapper')),
              fandomAdHidden: isHidden(document.getElementById('top_leaderboard')),
              fandomVideoAdHidden: isHidden(document.getElementById('incontent_player')),
              contentHidden: isHidden(document.getElementById('mw-content-text'))
            };
          };
        </script>
      </body></html>`;
      const removeListener = cdp.on('Fetch.requestPaused', event => {
        cdp.send('Fetch.fulfillRequest', {
          requestId: event.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'content-type', value: 'text/html' }],
          body: Buffer.from(html).toString('base64')
        }, page.sessionId).catch(() => {});
      }, page.sessionId);
      try {
        await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
        await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-fandom-fixture` }, page.sessionId);
        await waitFor(() => evaluate(cdp, page.sessionId, 'typeof window.__fandomReadState === "function" && window.__fandomWikiReady === true'), 'fandom fixture ready');
        if (expectProtected) {
          await waitFor(() => evaluate(cdp, page.sessionId, '(() => { const s = window.__fandomReadState(); return s.topLbHidden && s.adWrapHidden && s.railBoxHidden && s.fandomAdHidden && s.fandomVideoAdHidden && !s.tag2HasOnload && !s.tag2HasOnerror; })()'), 'fandom slots hidden and tag2 stripped');
        } else {
          await new Promise(resolve => setTimeout(resolve, 150));
        }
        return await evaluate(cdp, page.sessionId, 'window.__fandomReadState()');
      } finally {
        removeListener();
        await closeTarget(cdp, page.targetId);
      }
    };

    const protectedState = await runFandomFixture('gameofthrones.fandom.com', true);
    assert.deepEqual(protectedState, {
      adShieldRan: false,
      tag2HasOnload: false,
      tag2HasOnerror: false,
      wikiReady: true,
      topLbHidden: true,
      adWrapHidden: true,
      railBoxHidden: true,
      fandomAdHidden: true,
      fandomVideoAdHidden: true,
      contentHidden: false
    }, 'gameofthrones.fandom.com');

    const controlState = await runFandomFixture('gameofthrones.fandom.com.example', false);
    assert.equal(controlState.adShieldRan, true, 'fandom control adShieldRan');
    assert.equal(controlState.wikiReady, true, 'fandom control wikiReady');
    assert.equal(controlState.contentHidden, false, 'fandom control contentHidden');

    for (const [url, type] of [
      ['https://taro.usefullilac.com/lh59r/Wle5dh/btoh8/9b-X77T-bd0c4bbc.js', 'script'],
      ['https://0.stg.taro.usefullilac.com/blog/jer/ubj/gameofthrones.fandom.com/cfk/test', 'xmlhttprequest'],
      ['https://html-load.com/lh59r/test.js', 'script'],
      ['https://fb.content-loader.com/lh59r/test.js', 'script'],
      ['https://script.wikia.nocookie.net/fandom-ae-assets/odyssey/ad-engine/production/main.js', 'script'],
      ['https://static.wikia.nocookie.net/fandom-ae-assets/odyssey/host/production/main.js', 'script'],
      ['https://script.wikia.nocookie.net/fandom-ae-assets/intentiq/6.258/IIQUniversalID.js', 'script'],
      ['https://script.wikia.nocookie.net/fandom-ae-assets/morpheus/video-engine/prod/morpheus-video-engine.js', 'script'],
      ['https://ats-wrapper.privacymanager.io/ats-modules/test/ats.js', 'script'],
      ['https://cdn.hadronid.net/hadron.js', 'script'],
      ['https://static.anonm.io/light/check3pc.html', 'sub_frame'],
      ['https://sli.fandom.com/baker?dtstmp=1', 'image'],
      ['https://cds.connatix.com/p/plugins/connatix.omsdk.session.client.js', 'script']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://gameofthrones.fandom.com', tabId: -1
      })`);
      assert.ok(outcome.matchedRules.length > 0, `expected block rule match for ${url} from https://gameofthrones.fandom.com`);
    }

    for (const [url, type] of [
      ['https://static.wikia.nocookie.net/fandom-ae-assets/fonts/rubik/v23_new/font.woff2', 'font'],
      ['https://static.wikia.nocookie.net/silversurfer/prod/latest/sdk.js', 'script'],
      ['https://scriptlr.wikia.nocookie.net/utility-framework/fandentity-game-of-thrones/2.5.11/main.js', 'script'],
      ['https://gameofthrones.fandom.com/wikia.php?controller=DiscussionThread&method=getFeaturedOrPopularThreads', 'xmlhttprequest'],
      ['https://services.fandom.com/icbm/api/config?app=fandomdesktop&compact=true', 'xmlhttprequest'],
      ['https://cdn.cookielaw.org/scripttemplates/otSDKStub.js', 'script']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://gameofthrones.fandom.com', tabId: -1
      })`);
      assert.equal(outcome.matchedRules.length, 0, `expected zero matched rules for ${url} from https://gameofthrones.fandom.com`);
    }
  });

  await t.test('GameSpot sets data-ads-disabled="1" on JW blocks so player boots without fandomAds deadlock and blocks Odyssey/IntentIQ/Morpheus', async () => {
    const cdp = browser.cdp;
    const runGameSpotFixture = async (hostname, expectProtected) => {
      const page = await createPage(cdp, 'about:blank');
      const html = `<!doctype html><html><head></head><body>
        <div id="sticky-top" class="fandom-ad-sticky-container">Top Ad</div>
        <div id="ad-wrap" class="fandom-ad-wrapper">Ad Wrap</div>
        <fandom-ad id="top_leaderboard"></fandom-ad>
        <fandom-video-ad id="featured-ad"></fandom-video-ad>
        <div id="jw-embed" class="video-embed-block wp-block-gamespot-blocks-video-embed" data-player-type="jw" data-jw-id="FJmpOepi" data-ads-disabled="0">
          <div class="video-embed-container"></div>
        </div>
        <div id="yt-embed" class="video-embed-block wp-block-gamespot-blocks-video-embed" data-player-type="youtube" data-youtube-id="BwYNNQJO-AE" data-ads-disabled="0"></div>
        <article id="gs-article">GameSpot Video Article</article>
        <script>
          window.__gsJwBootedAdFree = false;
          window.__gsAppReady = false;
          document.addEventListener('DOMContentLoaded', () => {
            const jw = document.getElementById('jw-embed');
            if (jw.getAttribute('data-ads-disabled') === '1') {
              jw.classList.add('player-ready');
              window.__gsJwBootedAdFree = true;
            } else {
              jw.classList.add('player-loading');
              const adEl = document.createElement('fandom-video-ad');
              adEl.id = 'featured';
              jw.appendChild(adEl);
            }
            window.__gsAppReady = true;
          });
          window.__gsReadState = () => {
            const isHidden = (el) => !el || getComputedStyle(el).display === 'none' || getComputedStyle(el).visibility === 'hidden';
            const jw = document.getElementById('jw-embed');
            const yt = document.getElementById('yt-embed');
            return {
              jwAdsDisabled: jw ? jw.getAttribute('data-ads-disabled') : null,
              ytAdsDisabled: yt ? yt.getAttribute('data-ads-disabled') : null,
              jwBootedAdFree: window.__gsJwBootedAdFree === true,
              stickyHidden: isHidden(document.getElementById('sticky-top')),
              adWrapHidden: isHidden(document.getElementById('ad-wrap')),
              fandomAdHidden: isHidden(document.getElementById('top_leaderboard')),
              fandomVideoAdHidden: isHidden(document.getElementById('featured-ad')),
              jwHidden: isHidden(jw),
              articleHidden: isHidden(document.getElementById('gs-article'))
            };
          };
        </script>
      </body></html>`;
      const removeListener = cdp.on('Fetch.requestPaused', event => {
        cdp.send('Fetch.fulfillRequest', {
          requestId: event.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'content-type', value: 'text/html' }],
          body: Buffer.from(html).toString('base64')
        }, page.sessionId).catch(() => {});
      }, page.sessionId);
      try {
        await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
        await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-gamespot-fixture` }, page.sessionId);
        await waitFor(() => evaluate(cdp, page.sessionId, 'typeof window.__gsReadState === "function" && window.__gsAppReady === true'), 'gamespot fixture ready');
        if (expectProtected) {
          await waitFor(() => evaluate(cdp, page.sessionId, '(() => { const s = window.__gsReadState(); return s.stickyHidden && s.adWrapHidden && s.fandomAdHidden && s.fandomVideoAdHidden && s.jwAdsDisabled === "1"; })()'), 'gamespot wrappers hidden and jw ad-free');
        } else {
          await new Promise(resolve => setTimeout(resolve, 150));
        }
        return await evaluate(cdp, page.sessionId, 'window.__gsReadState()');
      } finally {
        removeListener();
        await closeTarget(cdp, page.targetId);
      }
    };

    const protectedState = await runGameSpotFixture('www.gamespot.com', true);
    assert.deepEqual(protectedState, {
      jwAdsDisabled: '1',
      ytAdsDisabled: '0',
      jwBootedAdFree: true,
      stickyHidden: true,
      adWrapHidden: true,
      fandomAdHidden: true,
      fandomVideoAdHidden: true,
      jwHidden: false,
      articleHidden: false
    }, 'www.gamespot.com');

    const controlState = await runGameSpotFixture('www.gamespot.com.example', false);
    assert.equal(controlState.jwAdsDisabled, '0', 'gamespot control jwAdsDisabled');
    assert.equal(controlState.jwBootedAdFree, false, 'gamespot control jwBootedAdFree');
    assert.equal(controlState.articleHidden, false, 'gamespot control articleHidden');

    for (const [url, type] of [
      ['https://script.wikia.nocookie.net/fandom-ae-assets/odyssey/prebid/production/main.js', 'script'],
      ['https://script.wikia.nocookie.net/fandom-ae-assets/odyssey/ad-engine/production/main.js', 'script'],
      ['https://script.wikia.nocookie.net/fandom-ae-assets/intentiq/6.258/IIQUniversalID.js', 'script'],
      ['https://script.wikia.nocookie.net/fandom-ae-assets/morpheus/video-engine/prod/morpheus-video-engine.js', 'script']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://www.gamespot.com', tabId: -1
      })`);
      assert.ok(outcome.matchedRules.length > 0, `expected block rule match for ${url} from https://www.gamespot.com`);
    }

    for (const [url, type] of [
      ['https://cdn.jwplayer.com/v2/sites/Dpojs0uI/placements/CiKkjJ76/embed.js', 'script'],
      ['https://ssl.p.jwpcdn.com/player/v/8.51.22/jwplayer.core.controls.js', 'script'],
      ['https://videos-cloudfront-usp.jwpsrv.com/test/manifest.ism/manifest.m3u8', 'xmlhttprequest'],
      ['https://cdn.jwplayer.com/v2/sites/Dpojs0uI/media/FJmpOepi/playback.json?page_domain=www.gamespot.com', 'xmlhttprequest'],
      ['https://www.youtube.com/embed/BwYNNQJO-AE?feature=oembed', 'sub_frame'],
      ['https://cdn.cookielaw.org/scripttemplates/otSDKStub.js', 'script']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://www.gamespot.com', tabId: -1
      })`);
      assert.equal(outcome.matchedRules.length, 0, `expected zero matched rules for ${url} from https://www.gamespot.com`);
    }
  });

  await t.test('Recipe blogs neutralize Raptive/Ad-Shield loaders, preserve body.adthrive-* and recipe cards, and hide ad slots without MAIN bridge', async () => {
    const cdp = browser.cdp;
    const runRecipeFixture = async (hostname, extraHtml) => {
      const page = await createPage(cdp, 'about:blank');
      const html = `<!doctype html><html><head>
        <style id="site-theme">.keep { color: green; }</style>
        <script>
          window.__raptiveDetectRan = false;
          window.__raptiveLightRan = false;
        </script>
        <script data-no-optimize="1" data-cfasync="false" id="adblock-detection-6e0e645">
          (function(){ var h = 'ads.rapt-c-1.net'; window.__raptiveDetectRan = true; })();
        </script>
        <script data-no-optimize="1" data-cfasync="false" data-abr-mode="light" id="rtv-6f0a">
          function addLightScripts(){ var s = document.createElement('script'); s.src = 'https://html-load.com/bundle.js'; }
          window.__raptiveLightRan = true;
        </script>
      </head><body class="single adthrive-device-desktop adthrive-cat-desserts">
        ${extraHtml}
        <script>
          window.__recipeReadState = () => {
            const styleEl = document.getElementById('site-theme');
            if (styleEl) styleEl.remove();
            const isHidden = (el) => !el || getComputedStyle(el).display === 'none' || getComputedStyle(el).visibility === 'hidden';
            return {
              hasCookieFalse: document.cookie.includes('__adblocker=false'),
              raptiveDetectRan: window.__raptiveDetectRan === true,
              raptiveLightRan: window.__raptiveLightRan === true,
              styleSurvived: !!document.getElementById('site-theme'),
              bodyVisible: !isHidden(document.body),
              hasBridge: Object.hasOwn(window, '__CHROMA_INTERNAL__'),
              recipeCardVisible: !isHidden(document.getElementById('recipe-card')),
              adHiddenCount: Array.from(document.querySelectorAll('[data-expect-hidden="1"]')).filter(isHidden).length,
              adTotalCount: document.querySelectorAll('[data-expect-hidden="1"]').length
            };
          };
        </script>
      </body></html>`;
      const removeListener = cdp.on('Fetch.requestPaused', event => {
        cdp.send('Fetch.fulfillRequest', {
          requestId: event.requestId,
          responseCode: 200,
          responseHeaders: [{ name: 'content-type', value: 'text/html' }],
          body: Buffer.from(html).toString('base64')
        }, page.sessionId).catch(() => {});
      }, page.sessionId);
      try {
        await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*', resourceType: 'Document' }] }, page.sessionId);
        await cdp.send('Page.navigate', { url: `https://${hostname}/chroma-recipe-fixture` }, page.sessionId);
        await waitFor(() => evaluate(cdp, page.sessionId, 'typeof window.__recipeReadState === "function"'), `${hostname} fixture ready`);
        try {
          await waitFor(() => evaluate(cdp, page.sessionId, '(() => { const s = window.__recipeReadState(); return s.adHiddenCount === s.adTotalCount; })()'), `${hostname} ad slots hidden`);
        } catch (err) {
          const diag = await evaluate(cdp, page.sessionId, `({
            state: window.__recipeReadState(),
            items: Array.from(document.querySelectorAll('[data-expect-hidden="1"]')).map(el => ({
              cls: el.className, id: el.id, display: getComputedStyle(el).display, visibility: getComputedStyle(el).visibility
            })),
            sheets: document.adoptedStyleSheets.length
          })`).catch(e => ({ error: String(e) }));
          throw new Error(`${err.message} :: ${JSON.stringify(diag)}`);
        }
        return await evaluate(cdp, page.sessionId, 'window.__recipeReadState()');
      } finally {
        removeListener();
        await closeTarget(cdp, page.targetId);
      }
    };

    for (const [host, markup] of [
      ['bellyfull.net', `
        <div class="adthrive-ad" data-expect-hidden="1">ad</div>
        <div id="AdThrive_Content_1_desktop" data-expect-hidden="1">ad</div>
        <div class="grow-iframe-container" data-expect-hidden="1">grow</div>
        <div id="recipe-card" class="wprm-recipe-container">Recipe Card</div>
      `],
      ['sallysbakingaddiction.com', `
        <div class="adthrive-ad" data-expect-hidden="1">ad</div>
        <div id="AdThrive_Content_1_desktop" data-expect-hidden="1">ad</div>
        <div id="recipe-card" class="tasty-recipes">Recipe Card</div>
      `],
      ['www.allrecipes.com', `
        <div class="mntl-sc-block-adslot" data-expect-hidden="1">ad</div>
        <div class="mm-ads-gpt-adunit" data-expect-hidden="1">ad</div>
        <div class="infinite-ad-unit-container" data-expect-hidden="1">ad</div>
        <div id="recipe-card" class="recipe-card">Recipe Card</div>
      `],
      ['www.foodnetwork.com', `
        <div class="ad-slot" data-expect-hidden="1">ad</div>
        <div data-module="video-rail" data-expect-hidden="1">rail</div>
        <div id="recipe-card" class="recipe-card">Recipe Card</div>
      `]
    ]) {
      const state = await runRecipeFixture(host, markup);
      assert.deepEqual(state, {
        hasCookieFalse: true,
        raptiveDetectRan: false,
        raptiveLightRan: false,
        styleSurvived: true,
        bodyVisible: true,
        hasBridge: false,
        recipeCardVisible: true,
        adHiddenCount: state.adTotalCount,
        adTotalCount: state.adTotalCount
      }, host);
    }

    for (const [url, type] of [
      ['https://ads.rapt-c-1.net/abd/abd.js', 'xmlhttprequest'],
      ['https://pbs-raptive-us.ay.delivery/setuid', 'image'],
      ['https://bd.raptivecdn.com/cf/bd.json', 'xmlhttprequest'],
      ['https://ads.adthrive.com/sites/test/ads.min.js', 'script'],
      ['https://faves.grow.me/initializeApp.js', 'script']
    ]) {
      const outcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://bellyfull.net', tabId: -1
      })`);
      assert.ok(outcome.matchedRules.length > 0, `expected block rule match for ${url} from https://bellyfull.net`);
    }

    // Dynamic Ad-Shield v1.2.26 injection regression test captured on www.allrecipes.com
    // Serve the injector from an external same-origin script URL (matching eNqNV...min.js)
    // so inline acs does not short-circuit the test before dynamic appendChild runs.
    const arPage = await createPage(cdp, 'about:blank');
    const arInjectorUrl = 'https://www.allrecipes.com/static/5.226.0/cache/chroma-adshield-injector.min.js';
    const arInjectorJs = `(function() {
      const e = document.createElement('script');
      e.setAttribute('async', '');
      e.setAttribute('id', 'UzYogMHsGmuXaQ');
      e.setAttribute('data-sdk', 'l/1.2.26');
      e.setAttribute('data-cfasync', 'false');
      e.setAttribute('nowprocket', '');
      e.setAttribute('src', 'https://html-load.com/_default-app.bundle/1lq_uiX.js');
      e.setAttribute('onload', 'window.__arTag1Onload = true;');
      e.setAttribute('onerror', 'window.__arTag1Onerror = true;');
      document.head.appendChild(e);

      const t = document.createElement('script');
      t.setAttribute('data-cfasync', 'false');
      t.setAttribute('nowprocket', '');
      t.textContent = "((e,h)=>{var a=(y)=>y;(async()=>{n=h.X[a(e.P)],new(0,h.X[a(e.z)])(e.h,n);window.__arTag2Ran = true;})(),window.__arTag2Ran = true;})({P:'P',z:'z',h:'h'},{X:window});";
      document.head.appendChild(t);

      const ok = document.createElement('script');
      ok.textContent = 'window.__arOrdinaryDynamicRan = true;';
      document.head.appendChild(ok);

      window.__arDone = true;
    })();`;
    const arHtml = `<!doctype html><html><head>
      <script>
        window.__arTag1Onload = false;
        window.__arTag1Onerror = false;
        window.__arTag2Ran = false;
        window.__arOrdinaryDynamicRan = false;
        window.__arDone = false;
      </script>
      <script src="${arInjectorUrl}"></script>
    </head><body><main>Recipe</main></body></html>`;
    const removeArListener = cdp.on('Fetch.requestPaused', event => {
      const isInjector = event.request.url === arInjectorUrl;
      cdp.send('Fetch.fulfillRequest', {
        requestId: event.requestId,
        responseCode: 200,
        responseHeaders: [{ name: 'content-type', value: isInjector ? 'application/javascript' : 'text/html' }],
        body: Buffer.from(isInjector ? arInjectorJs : arHtml).toString('base64')
      }, arPage.sessionId).catch(() => {});
    }, arPage.sessionId);
    try {
      await cdp.send('Fetch.enable', { patterns: [
        { urlPattern: 'https://www.allrecipes.com/chroma-adshield-dynamic-fixture', resourceType: 'Document' },
        { urlPattern: arInjectorUrl, resourceType: 'Script' }
      ] }, arPage.sessionId);
      await cdp.send('Page.navigate', { url: 'https://www.allrecipes.com/chroma-adshield-dynamic-fixture' }, arPage.sessionId);
      await waitFor(() => evaluate(cdp, arPage.sessionId, 'window.__arDone === true'), 'allrecipes dynamic fixture ready');
      await new Promise(resolve => setTimeout(resolve, 250));
      const arState = await evaluate(cdp, arPage.sessionId, `({
        tag1Onload: window.__arTag1Onload === true,
        tag1Onerror: window.__arTag1Onerror === true,
        tag2Ran: window.__arTag2Ran === true,
        ordinaryDynamicRan: window.__arOrdinaryDynamicRan === true
      })`);
      assert.deepEqual(arState, {
        tag1Onload: false,
        tag1Onerror: false,
        tag2Ran: false,
        ordinaryDynamicRan: true
      }, 'allrecipes dynamic Ad-Shield neutralization');
    } finally {
      removeArListener();
      await closeTarget(cdp, arPage.targetId);
    }

    for (const [url, type] of [
      ['https://df0wuqg8e68zm.cloudfront.net/bundle.js', 'script'],
      ['https://6.stg.safe.excitedcanoe.com/session/test', 'script']
    ]) {
      const arOutcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://www.allrecipes.com', tabId: -1
      })`);
      assert.ok(arOutcome.matchedRules.length > 0, `expected block rule match for ${url} from https://www.allrecipes.com`);

      const otherOutcome = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: ${JSON.stringify(type)},
        initiator: 'https://example.com', tabId: -1
      })`);
      assert.equal(otherOutcome.matchedRules.length, 0, `expected zero matched rules for ${url} from https://example.com`);
    }
  });

  await t.test('streaming loaders stop while player buttons and native stream links work', async () => {
    for (const host of ['www.nflbite.is', 'links.nflbite.st', 'links.nflbite.run', 'live5.totalsportek.vg',
      'totalsportekl.is', 'live4.totalsportek.today', 'live.totalsportek.gives',
      'crackstreams.mx', 'crackstreams.courses', 'emb.apl601.online', 'methstreams.gs', 'streameast.fi',
      'fsportshdz.xyz', 'taifood-blog.asia', 'trendy48.online']) {
      const result = await streamingFixture(browser, host);
      for (const state of [result.top, result.frame]) {
        assert.deepEqual(state, { parserAd: false, redirectLoader: false, dynamicAd: false,
          delayedAd: false, adClicks: 0, played: 1, opens: (host.includes('totalsportek') || host.includes('nflbite')) ? 0 : 1,
          watch: true, ready: true }, host);
      }
    }
    const control = await streamingFixture(browser, 'nflbite.is.example');
    assert.equal(control.top.parserAd, true);
    assert.equal(control.top.redirectLoader, true);
    assert.equal(control.top.dynamicAd, true);
    assert.equal(control.top.delayedAd, true);
    assert.equal(control.top.adClicks, 1);
  });

  await t.test('streamed inline scripts stay blocked across separate network chunks', async () => {
    const http = require('node:http');
    const server = http.createServer(async (_req, response) => {
      response.writeHead(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-store' });
      // Separate writes reproduce the live loader's initially empty script,
      // text-node insertion, characterData updates, and remaining payload.
      for (const chunk of ['<!doctype html><html><head><script>',
        '/* adserver', 'Domain */', 'window.__streamedAdRan = true;', '</script></head><body>',
        '<script>window.__streamedReady = true;</script></body></html>']) {
        response.write(chunk);
        await new Promise(resolve => setTimeout(resolve, 60));
      }
      response.end();
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = `http://127.0.0.1:${server.address().port}/`;
    const id = 'e2e_streamed_inline_script';
    try {
      for (const enabled of [false, true]) {
        if (enabled) {
          const source = (await scripts()).find(script => script.matches.some(pattern => pattern.includes('nflbite.run')) &&
            script.js.some(js => js.code?.includes('function removeNodeText')));
          assert.ok(source, 'use the production bundled remover');
          await evaluate(browser.cdp, browser.workerSession, `chrome.userScripts.register([${JSON.stringify({
            ...source, id, matches: ['http://127.0.0.1/*']
          })}])`);
        }
        const page = await createPage(browser.cdp, url);
        try {
          await waitFor(() => evaluate(browser.cdp, page.sessionId, 'window.__streamedReady'), 'chunked response parsed');
          assert.equal(await evaluate(browser.cdp, page.sessionId, '!!window.__streamedAdRan'), !enabled);
        } finally { await closeTarget(browser.cdp, page.targetId); }
      }
    } finally {
      await evaluate(browser.cdp, browser.workerSession, `chrome.userScripts.unregister({ ids: ['${id}'] })`);
      await new Promise(resolve => server.close(resolve));
    }
  });

  await t.test('captured external ad and detection scripts are blocked without blocking the player CDN', async () => {
    const requests = [
      ['https://fsportshdz.xyz/tgeFF869ex.js', 'https://fsportshdz.xyz'],
      ['https://trendy48.online/adcash-auto.js', 'https://trendy48.online'],
      ['https://crack-streams.st/ER2V869ex.js', 'https://crack-streams.st'],
      ['https://footy4u.st/V8695ex.js', 'https://footy4u.st'],
      ['https://hitcast.st/WEDasd869ex.js', 'https://hitcast.st'],
      ['https://embedcenter.st/lib.js', 'https://embedcenter.st'],
      ['https://forprivateuse.sbs/text.js', 'https://forprivateuse.sbs'],
      ['https://ehgembxe.cfd/disable-devtool.js', 'https://ehgembxe.cfd'],
      ['https://ehgembxe.cfd/plum.js', 'https://ehgembxe.cfd'],
      ['https://s10.histats.com/js15_as.js', 'https://maindesign.pw'],
      ['https://cdn.jsdelivr.net/gh/vli-platform/adb-analytics@29f6e17/v1.0.min.js', 'https://hitcast.st'],
      ['https://musikazblai.org/22/996927b366b66157a89e1a943b00f855', 'https://hitcast.st']
    ];
    for (const [url, initiator] of requests) {
      const result = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: 'script',
        initiator: ${JSON.stringify(initiator)}, tabId: -1
      })`);
      assert.ok(result.matchedRules.length > 0, url);
    }
    for (const [url, initiator] of [
      ['https://cdn.jsdelivr.net/npm/@clappr/player@0.14.5/dist/clappr.min.js', 'https://streame.center'],
      ['https://cdn.jsdelivr.net/npm/@clappr/level-selector@1.1.0/dist/level-selector.min.js', 'https://streame.center'],
      ['https://footy4u.st/player.js', 'https://footy4u.st'],
      ['https://cdn.jsdelivr.net/gh/vli-platform/adb-analytics@29f6e17/v1.0.min.js', 'https://example.com']
    ]) {
      const result = await evaluate(browser.cdp, browser.workerSession, `chrome.declarativeNetRequest.testMatchOutcome({
        url: ${JSON.stringify(url)}, type: 'script', initiator: ${JSON.stringify(initiator)}, tabId: -1
      })`);
      assert.equal(result.matchedRules.length, 0, `outside the scoped block: ${url} from ${initiator}`);
    }
  });

  await t.test('player fallback bootstraps stop across subdomains and fake ads hide without hiding provider links', async () => {
    for (const host of ['streame.center', 'streame.center.example', 'clearstreamdv.com',
      'a.clearstreamdv.com', 'm.clearstreamdv.com', 'z.clearstreamdv.com', 'clearstreamdv.com.example',
      'embed.sportspatrika.com', 'embedcenter.st', 'lineagest.click']) {
      const page = await fixture(browser, host);
      try {
        assert.equal(await evaluate(browser.cdp, page.sessionId, '!!window.__popunderBootstrap'), host.endsWith('.example'), host);
        assert.equal(await evaluate(browser.cdp, page.sessionId, 'window.__ordinaryScriptRan'), true);
      } finally { await page.close(); }
    }
    for (const host of ['totalsportekl.is', 's3.vertex.st']) {
      const page = await fixture(browser, host);
      try {
        const openState = await evaluate(browser.cdp, page.sessionId, `(() => {
          const frame = document.createElement('iframe');
          document.body.appendChild(frame);
          const topRes = window.open('about:blank', '_blank', 'width=800,height=600');
          const childRes = frame.contentWindow.open('about:blank', 'pop', 'width=800,height=600');
          return { topClosed: !!topRes?.closed, childClosed: !!childRes?.closed };
        })()`);
        assert.deepEqual(openState, { topClosed: true, childClosed: true }, host);
      } finally { await page.close(); }
    }
    for (const host of ['crack-streams.st', 'footy4u.st']) {
      const page = await fixture(browser, host);
      try {
        await waitFor(() => evaluate(browser.cdp, page.sessionId,
          `getComputedStyle(document.getElementById('fake-play')).display === 'none'`), 'fake stream button hidden');
        assert.notEqual(await evaluate(browser.cdp, page.sessionId,
          `getComputedStyle(document.getElementById('stream-provider')).display`), 'none');
      } finally { await page.close(); }
    }
  });

  await t.test('frame whitelist excludes the player without disabling its parent', async () => {
    await evaluate(browser.cdp, browser.workerSession, `chrome.storage.local.set({ whitelist: ['geo.dailymotion.com'] })`);
    await waitFor(async () => {
      const registered = await scripts();
      return registered.length > 0 && registered.every(script => script.excludeMatches?.includes('*://geo.dailymotion.com/*'));
    }, 'frame whitelist registration');
    const page = await fixture(browser, 'www.dailymotion.com', true);
    try {
      assert.deepEqual(await evaluate(browser.cdp, page.sessionId, '({ top: __state.canary, frame: __child.canary })'),
        { top: true, frame: false });
    } finally { await page.close(); }
  });

  await t.test('master off leaves new documents and frames unmodified', async () => {
    const result = await sendRuntimeMessage(browser.cdp, popup.sessionId, { type: 'CONFIG_SET', config: { enabled: false } });
    assert.equal(result.ok, true);
    await waitFor(async () => (await scripts()).length === 0, 'master off unregisters scriptlets');
    const streaming = await streamingFixture(browser, 'live5.totalsportek.vg');
    assert.equal(streaming.top.parserAd, true);
    assert.equal(streaming.top.dynamicAd, true);
    assert.equal(streaming.top.opens, 1);
    const page = await fixture(browser, 'www.dailymotion.com', true);
    try {
      assert.deepEqual(await evaluate(browser.cdp, page.sessionId, '({ top: __state.canary, frame: __child.canary })'),
        { top: false, frame: false });
    } finally { await page.close(); }
  });
});
