import http from 'node:http';
import { chromium } from 'playwright';

const PORT = Number(process.env.PORT || 10000);
const API_KEY = process.env.CAPTURE_TEST_KEY || '';
const MAX_CLIP_SECONDS = 30;
const MAX_OUTPUT_BYTES = 90 * 1024 * 1024;
let busy = false;

function json(res, status, payload) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store'
  });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', chunk => {
      raw += chunk.toString('utf8');
      if (raw.length > 32 * 1024) {
        reject(new Error('Request body is too large.'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(raw || '{}')); }
      catch { reject(new Error('Request body must be valid JSON.')); }
    });
    req.on('error', reject);
  });
}

function extractYoutubeId(raw) {
  let parsed;
  try { parsed = new URL(raw); } catch { return ''; }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
  let id = '';
  if (host === 'youtu.be') {
    id = parsed.pathname.split('/').filter(Boolean)[0] || '';
  } else if (host === 'youtube.com' || host.endsWith('.youtube.com')) {
    if (parsed.pathname === '/watch') id = parsed.searchParams.get('v') || '';
    else {
      const parts = parsed.pathname.split('/').filter(Boolean);
      const marker = parts.findIndex(part => ['embed', 'shorts', 'live'].includes(part));
      if (marker >= 0) id = parts[marker + 1] || '';
    }
  }
  return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : '';
}

function decodeXml(value) {
  return String(value || '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)));
}

function xmlTag(block, tag) {
  const match = block.match(new RegExp('<' + tag + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + tag + '>'));
  return match ? decodeXml(match[1].trim()) : '';
}

async function discoverChannelVideos(channelId, maxResults = 10) {
  if (!/^UC[A-Za-z0-9_-]{22}$/.test(channelId)) {
    throw new Error('channelId must be a valid YouTube channel ID (UC + 22 characters).');
  }
  const feedUrl = 'https://www.youtube.com/feeds/videos.xml?channel_id=' + encodeURIComponent(channelId);
  const response = await fetch(feedUrl, {
    headers: { 'user-agent': 'ClipMasterAI/1.0 (+public channel feed reader)', 'accept': 'application/atom+xml, application/xml, text/xml' },
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error('YouTube public channel feed returned HTTP ' + response.status + '.');
  const xml = await response.text();
  if (!xml.includes('<feed')) throw new Error('YouTube returned an unexpected channel feed response.');
  const entries = [...xml.matchAll(/<entry>([\s\S]*?)<\/entry>/g)].slice(0, Math.max(1, Math.min(20, maxResults)));
  return entries.map(([_, entry]) => {
    const videoId = xmlTag(entry, 'yt:videoId');
    return {
      videoId,
      title: xmlTag(entry, 'title'),
      channelId: xmlTag(entry, 'yt:channelId') || channelId,
      author: xmlTag(entry, 'name'),
      publishedAt: xmlTag(entry, 'published'),
      updatedAt: xmlTag(entry, 'updated'),
      url: videoId ? 'https://www.youtube.com/watch?v=' + videoId : ''
    };
  }).filter(item => /^[A-Za-z0-9_-]{11}$/.test(item.videoId));
}

async function readRecording(cdp, handle) {
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const part = await cdp.send('IO.read', { handle, size: 1024 * 1024 });
      const bytes = Buffer.from(part.data || '', part.base64Encoded ? 'base64' : 'utf8');
      total += bytes.length;
      if (total > MAX_OUTPUT_BYTES) throw new Error('Recording exceeded the 90 MB test limit.');
      if (bytes.length) chunks.push(bytes);
      if (part.eof) break;
    }
  } finally {
    try { await cdp.send('IO.close', { handle }); } catch {}
  }
  return Buffer.concat(chunks);
}

async function recordYoutubeClip(videoId, startSeconds, durationSeconds) {
  const browser = await chromium.launch({
    headless: true,
    args: [
      '--no-sandbox',
      '--disable-dev-shm-usage',
      '--autoplay-policy=no-user-gesture-required'
    ]
  });

  let context;
  let cdp;
  let streamHandle;
  let recordingStarted = false;

  try {
    context = await browser.newContext({
      viewport: { width: 1280, height: 720 },
      deviceScaleFactor: 1,
      reducedMotion: 'reduce'
    });
    const page = await context.newPage();
    page.setDefaultTimeout(25000);
    page.setDefaultNavigationTimeout(45000);

    const playerDiagnostics = { failedRequests: [], badResponses: [], consoleErrors: [], pageErrors: [] };
    page.on('requestfailed', request => {
      if (/youtube|googlevideo|ytimg/i.test(request.url()) && playerDiagnostics.failedRequests.length < 20) {
        playerDiagnostics.failedRequests.push({
          url: request.url().slice(0, 300),
          error: request.failure()?.errorText || 'request failed'
        });
      }
    });
    page.on('response', response => {
      if (response.status() >= 400 && /youtube|googlevideo|ytimg/i.test(response.url()) && playerDiagnostics.badResponses.length < 20) {
        playerDiagnostics.badResponses.push({ status: response.status(), url: response.url().slice(0, 300) });
      }
    });
    page.on('console', message => {
      if (message.type() === 'error' && playerDiagnostics.consoleErrors.length < 15) {
        playerDiagnostics.consoleErrors.push(message.text().slice(0, 300));
      }
    });
    page.on('pageerror', error => {
      if (playerDiagnostics.pageErrors.length < 10) playerDiagnostics.pageErrors.push(error.message.slice(0, 300));
    });

    const playerUrl = 'https://www.youtube.com/embed/' +
      encodeURIComponent(videoId) +
      '?autoplay=0&controls=1&playsinline=1&rel=0&start=' +
      String(Math.floor(startSeconds));

    await page.goto(playerUrl, { waitUntil: 'domcontentloaded' });

    try {
      await page.waitForFunction(() => {
        const video = document.querySelector('video');
        return Boolean(video && video.readyState >= 2 && Number.isFinite(video.duration));
      }, null, { timeout: 35000 });
    } catch (waitError) {
      const pageState = await page.evaluate(() => {
        const video = document.querySelector('video');
        return {
          title: document.title,
          bodyText: (document.body?.innerText || '').slice(0, 1800),
          video: video ? {
            readyState: video.readyState,
            networkState: video.networkState,
            duration: Number.isFinite(video.duration) ? video.duration : null,
            errorCode: video.error?.code || null,
            errorMessage: video.error?.message || null,
            currentSrc: video.currentSrc || '',
            paused: video.paused
          } : null,
          iframeCount: document.querySelectorAll('iframe').length
        };
      }).catch(error => ({ evaluationError: error.message }));
      throw new Error('YouTube player readiness timeout. Diagnostics: ' + JSON.stringify({
        pageState,
        playerDiagnostics
      }).slice(0, 7000));
    }

    const initial = await page.evaluate(() => {
      const video = document.querySelector('video');
      return {
        duration: video ? video.duration : 0,
        currentTime: video ? video.currentTime : 0,
        readyState: video ? video.readyState : 0
      };
    });

    if (initial.duration && startSeconds >= initial.duration) {
      throw new Error('The requested start time is beyond the video duration.');
    }

    cdp = await context.newCDPSession(page);
    const started = await cdp.send('Page.startScreenRecording', {
      audio: true,
      maxWidth: 1280,
      maxHeight: 720,
      frameRate: 30
    });
    streamHandle = started.stream;
    if (!streamHandle) throw new Error('Chromium did not return a recording stream.');
    recordingStarted = true;

    await page.evaluate((start) => {
      const video = document.querySelector('video');
      if (!video) throw new Error('YouTube player video element is unavailable.');
      video.currentTime = start;
      return video.play();
    }, startSeconds);

    await page.waitForFunction((end) => {
      const video = document.querySelector('video');
      return Boolean(video && (video.currentTime >= end || video.ended || video.error));
    }, startSeconds + durationSeconds, {
      timeout: durationSeconds * 1000 + 30000,
      polling: 250
    });

    const state = await page.evaluate(() => {
      const video = document.querySelector('video');
      return {
        currentTime: video ? video.currentTime : 0,
        paused: video ? video.paused : true,
        ended: video ? video.ended : false,
        error: video && video.error ? video.error.code : null,
        width: video ? video.videoWidth : 0,
        height: video ? video.videoHeight : 0
      };
    });

    if (state.error || state.width === 0 || state.height === 0) {
      throw new Error('The player did not provide a decoded video frame. Player state: ' + JSON.stringify(state));
    }

    const stopped = await cdp.send('Page.stopScreenRecording');
    recordingStarted = false;
    if (stopped && stopped.stream) streamHandle = stopped.stream;

    const mp4 = await readRecording(cdp, streamHandle);
    if (mp4.length < 1024 || mp4.subarray(4, 8).toString('ascii') !== 'ftyp') {
      throw new Error('Chromium returned an empty or invalid MP4 recording.');
    }

    return {
      mp4,
      playerState: state,
      initialState: initial,
      chromiumVersion: browser.version()
    };
  } finally {
    if (recordingStarted && cdp) {
      try { await cdp.send('Page.stopScreenRecording'); } catch {}
      if (streamHandle) {
        try { await cdp.send('IO.close', { handle: streamHandle }); } catch {}
      }
    }
    if (context) await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

async function probeRecording() {
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage']
  });
  let context;
  let cdp;
  let handle;
  let recordingStarted = false;
  try {
    context = await browser.newContext({ viewport: { width: 640, height: 360 } });
    const page = await context.newPage();
    await page.setContent('<html><body style="margin:0;background:#111;color:white;font:24px sans-serif">ClipMaster capture capability test</body></html>');
    cdp = await context.newCDPSession(page);
    const started = await cdp.send('Page.startScreenRecording', {
      audio: true,
      maxWidth: 640,
      maxHeight: 360,
      frameRate: 15
    });
    handle = started.stream;
    recordingStarted = true;
    await page.waitForTimeout(1000);
    const stopped = await cdp.send('Page.stopScreenRecording');
    recordingStarted = false;
    if (stopped && stopped.stream) handle = stopped.stream;
    const mp4 = await readRecording(cdp, handle);
    return {
      ok: mp4.length > 1024 && mp4.subarray(4, 8).toString('ascii') === 'ftyp',
      bytes: mp4.length,
      signature: mp4.subarray(4, 8).toString('ascii'),
      chromiumVersion: browser.version()
    };
  } finally {
    if (recordingStarted && cdp) {
      try { await cdp.send('Page.stopScreenRecording'); } catch {}
      if (handle) {
        try { await cdp.send('IO.close', { handle }); } catch {}
      }
    }
    if (context) await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

const server = http.createServer(async (req, res) => {
  const path = new URL(req.url || '/', 'http://localhost').pathname;

  if (req.method === 'GET' && path === '/health') {
    return json(res, 200, {
      ok: true,
      service: 'clipmaster-chromium-capture-test',
      engine: 'Playwright + Chromium',
      recordingApi: 'Page.startScreenRecording',
      protectedProductionWorkerTouched: false
    });
  }

  if (req.method === 'GET' && path === '/discover') {
    if (!API_KEY || req.headers['x-capture-test-key'] !== API_KEY) {
      return json(res, 401, { error: 'Unauthorized.' });
    }
    try {
      const requestUrl = new URL(req.url || '/', 'http://localhost');
      const channelId = requestUrl.searchParams.get('channelId') || '';
      const requestedLimit = Number(requestUrl.searchParams.get('limit') || 10);
      if (!Number.isInteger(requestedLimit) || requestedLimit < 1 || requestedLimit > 20) {
        return json(res, 400, { error: 'limit must be an integer between 1 and 20.' });
      }
      const videos = await discoverChannelVideos(channelId, requestedLimit);
      return json(res, 200, { ok: true, count: videos.length, videos });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'YouTube discovery failed.';
      return json(res, 502, { ok: false, error: message.slice(0, 1000) });
    }
  }

  if (req.method !== 'POST' || !['/probe', '/capture'].includes(path)) {
    return json(res, 404, { error: 'Not found.' });
  }

  if (!API_KEY || req.headers['x-capture-test-key'] !== API_KEY) {
    return json(res, 401, { error: 'Unauthorized.' });
  }

  if (busy) return json(res, 429, { error: 'A capture test is already running.' });
  busy = true;

  try {
    if (path === '/probe') {
      const result = await probeRecording();
      return json(res, result.ok ? 200 : 500, result);
    }

    const body = await readBody(req);
    const videoId = extractYoutubeId(String(body.videoUrl || ''));
    const startSeconds = Number(body.startSeconds ?? 0);
    const durationSeconds = Number(body.durationSeconds ?? 15);

    if (!videoId) return json(res, 400, { error: 'Use a normal YouTube watch, shorts, embed, or youtu.be URL.' });
    if (!Number.isFinite(startSeconds) || startSeconds < 0 || startSeconds > 7200) {
      return json(res, 400, { error: 'startSeconds must be between 0 and 7200.' });
    }
    if (!Number.isFinite(durationSeconds) || durationSeconds < 3 || durationSeconds > MAX_CLIP_SECONDS) {
      return json(res, 400, { error: 'durationSeconds must be between 3 and 30 for this prototype.' });
    }

    const result = await recordYoutubeClip(videoId, startSeconds, durationSeconds);
    res.writeHead(200, {
      'content-type': 'video/mp4',
      'content-length': String(result.mp4.length),
      'content-disposition': 'attachment; filename="clipmaster-capture-test.mp4"',
      'x-capture-chromium-version': result.chromiumVersion,
      'x-capture-video-width': String(result.playerState.width),
      'x-capture-video-height': String(result.playerState.height),
      'cache-control': 'no-store'
    });
    return res.end(result.mp4);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unknown capture error.';
    return json(res, 500, { error: message.slice(0, 1000) });
  } finally {
    busy = false;
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('ClipMaster Chromium capture test listening on port ' + PORT);
});
