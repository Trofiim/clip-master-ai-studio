import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const maxDuration = 20;

// Temporary, fixed-ID diagnostic: tests what Vercel's own egress can see.
// It does not download media, store cookies, or expose request headers.
const VIDEO_ID = '_HhssqkqVNU';
const youtubeFormatCache = new Map<string, { format: any; expiresAt: number }>();

export async function GET(request: Request) {
  const started = Date.now();
  const results: any[] = [];
  const clients = [
    { name: 'IOS', header: '5', version: '21.09.3', ua: 'com.google.ios.youtube/21.09.3 (iPhone16,2; U; CPU iOS 18_0 like Mac OS X)', client: { clientName: 'IOS', clientVersion: '21.09.3', deviceMake: 'Apple', deviceModel: 'iPhone16,2', hl: 'ru', gl: 'NL' } },
    { name: 'ANDROID', header: '3', version: '21.09.3', ua: 'com.google.android.youtube/21.09.3 (Linux; U; Android 15; en_US)', client: { clientName: 'ANDROID', clientVersion: '21.09.3', androidSdkVersion: 35, osName: 'Android', osVersion: '15', hl: 'ru', gl: 'NL' } },
    { name: 'WEB', header: '1', version: '2.20260306.01.00', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36', client: { clientName: 'WEB', clientVersion: '2.20260306.01.00', hl: 'ru', gl: 'NL' } },
    { name: 'WEB_EMBEDDED_PLAYER', header: '56', version: '1.20260306.01.00', ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36', client: { clientName: 'WEB_EMBEDDED_PLAYER', clientVersion: '1.20260306.01.00', clientScreen: 'EMBED', hl: 'ru', gl: 'NL' } },
    { name: 'ANDROID_VR', header: '28', version: '1.60.19', ua: 'com.google.android.youtube/1.60.19 (Linux; U; Android 12; en_US)', client: { clientName: 'ANDROID_VR', clientVersion: '1.60.19', androidSdkVersion: 32, deviceMake: 'Oculus', deviceModel: 'Quest 3', osName: 'Android', osVersion: '12', hl: 'ru', gl: 'NL' } },
    { name: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER', header: '85', version: '2.0', ua: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 7.0) AppleWebKit/537.36 (KHTML, like Gecko) 85.0.4183.121/7.0 TV Safari/537.36', client: { clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER', clientVersion: '2.0', clientScreen: 'EMBED', hl: 'ru', gl: 'NL' } },
  ];

  const relayKind = new URL(request.url).searchParams.get('kind');
  if (relayKind) {
    const secret = process.env.RENDER_WORKER_SECRET || '';
    if (!secret || request.headers.get('authorization') !== `Bearer ${secret}`) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const videoId = new URL(request.url).searchParams.get('videoId') || VIDEO_ID;
    const range = request.headers.get('range') || '';
    const match = range.match(/^bytes=(\d+)-(\d+)$/);
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId) || !['video', 'audio'].includes(relayKind) || !match) {
      return NextResponse.json({ error: 'Invalid relay request' }, { status: 400 });
    }
    const start = Number(match[1]);
    const end = Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end - start + 1 > 32 * 1024 * 1024) {
      return NextResponse.json({ error: 'Invalid byte range' }, { status: 416 });
    }
    try {
      const cacheKey = `${videoId}:${relayKind}`;
      let cached = youtubeFormatCache.get(cacheKey);
      if (!cached || cached.expiresAt <= Date.now()) {
        const ios = clients[0];
        const playerResponse = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
          method: 'POST',
          cache: 'no-store',
          signal: AbortSignal.timeout(12000),
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': ios.ua,
            'Origin': 'https://www.youtube.com',
            'Referer': 'https://www.youtube.com/',
            'X-YouTube-Client-Name': ios.header,
            'X-YouTube-Client-Version': ios.version,
          },
          body: JSON.stringify({ videoId, context: { client: ios.client }, contentCheckOk: true, racyCheckOk: true }),
        });
        const player: any = await playerResponse.json().catch(() => ({}));
        if (!playerResponse.ok || player?.playabilityStatus?.status !== 'OK') {
          return NextResponse.json({ error: String(player?.playabilityStatus?.reason || player?.playabilityStatus?.status || `Player HTTP ${playerResponse.status}`).slice(0, 180) }, { status: 502 });
        }
        const formats = player?.streamingData?.adaptiveFormats || [];
        const candidates = formats.filter((format: any) => typeof format.url === 'string' && String(format.mimeType || '').startsWith(relayKind === 'video' ? 'video/mp4' : 'audio/mp4'));
        let format: any = null;
        if (relayKind === 'video') {
          format = candidates.filter((f: any) => String(f.mimeType).includes('avc1') && Number(f.height || 0) <= 1080).sort((a: any, b: any) => Number(b.height || 0) - Number(a.height || 0) || Number(b.bitrate || 0) - Number(a.bitrate || 0))[0];
        } else {
          format = candidates.filter((f: any) => String(f.mimeType).includes('mp4a.40.2')).sort((a: any, b: any) => Number(b.bitrate || 0) - Number(a.bitrate || 0))[0] || candidates[0];
        }
        if (!format?.url) return NextResponse.json({ error: `No supported ${relayKind} MP4 stream` }, { status: 422 });
        cached = { format, expiresAt: Date.now() + 120000 };
        youtubeFormatCache.set(cacheKey, cached);
      }
      const format = cached.format;

      const media = await fetch(format.url, { headers: { Range: range }, cache: 'no-store', signal: AbortSignal.timeout(45000) });
      if (media.status !== 206 || !media.body) {
        await media.body?.cancel();
        return NextResponse.json({ error: `YouTube media range failed: HTTP ${media.status}` }, { status: 502 });
      }
      const headers = new Headers();
      for (const name of ['content-range', 'content-length', 'content-type', 'accept-ranges']) {
        const value = media.headers.get(name);
        if (value) headers.set(name, value);
      }
      headers.set('Cache-Control', 'no-store');
      headers.set('X-ClipMaster-Format', String(format.itag || 'unknown'));
      return new Response(media.body, { status: 206, headers });
    } catch (error: any) {
      return NextResponse.json({ error: String(error?.message || error).slice(0, 240) }, { status: 502 });
    }
  }

  for (const c of clients) {
    try {
      const response = await fetch('https://www.youtube.com/youtubei/v1/player?prettyPrint=false', {
        method: 'POST',
        cache: 'no-store',
        signal: AbortSignal.timeout(9000),
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': c.ua,
          'Origin': 'https://www.youtube.com',
          'Referer': 'https://www.youtube.com/',
          'X-YouTube-Client-Name': c.header,
          'X-YouTube-Client-Version': c.version,
        },
        body: JSON.stringify({ videoId: VIDEO_ID, context: { client: c.client }, contentCheckOk: true, racyCheckOk: true }),
      });
      const p: any = await response.json().catch(() => ({}));
      results.push({
        client: c.name,
        http: response.status,
        playability: p?.playabilityStatus?.status || null,
        reason: String(p?.playabilityStatus?.reason || '').slice(0, 180) || null,
        title: p?.videoDetails?.title || null,
        duration: p?.videoDetails?.lengthSeconds || null,
        captionTracks: (p?.captions?.playerCaptionsTracklistRenderer?.captionTracks || []).map((t: any) => ({ language: t.languageCode || null, kind: t.kind || 'manual', hasBaseUrl: Boolean(t.baseUrl) })),
        formats: (p?.streamingData?.formats || []).map((f: any) => ({ itag: f.itag, mimeType: f.mimeType, contentLength: f.contentLength || null, hasUrl: Boolean(f.url), hasCipher: Boolean(f.signatureCipher || f.cipher) })),
        adaptiveFormats: (p?.streamingData?.adaptiveFormats || []).filter((f: any) => String(f.mimeType || '').startsWith('video/mp4') || String(f.mimeType || '').startsWith('audio/mp4')).slice(0, 20).map((f: any) => ({ itag: f.itag, mimeType: f.mimeType, bitrate: f.bitrate, width: f.width || null, height: f.height || null, fps: f.fps || null, contentLength: f.contentLength || null, hasUrl: Boolean(f.url), hasCipher: Boolean(f.signatureCipher || f.cipher) })),
        mediaRangeTests: await Promise.all([
          { label: 'video1080p', format: (p?.streamingData?.adaptiveFormats || []).find((f: any) => String(f.mimeType || '').startsWith('video/mp4') && String(f.mimeType || '').includes('avc1') && Number(f.height || 0) === 1080), range: 'bytes=0-8388607' },
          { label: 'audio140', format: (p?.streamingData?.adaptiveFormats || []).find((f: any) => f.itag === 140 && f.url), range: 'bytes=0-1048575' },
          { label: 'audio139', format: (p?.streamingData?.adaptiveFormats || []).find((f: any) => f.itag === 139 && f.url), range: 'bytes=0-1048575' },
        ].map(async (test: any) => {
          if (!test.format?.url) return { kind: test.label, available: false };
          try {
            const media = await fetch(test.format.url, { headers: { Range: test.range }, cache: 'no-store', signal: AbortSignal.timeout(10000) });
            await media.body?.cancel();
            return { kind: test.label, available: true, itag: test.format.itag, status: media.status, contentRange: media.headers.get('content-range'), contentLength: media.headers.get('content-length'), contentType: media.headers.get('content-type') };
          } catch (e: any) { return { kind: test.label, available: true, itag: test.format.itag, error: String(e?.message || e).slice(0, 160) }; }
        })),
        hasHls: Boolean(p?.streamingData?.hlsManifestUrl),
        hasDash: Boolean(p?.streamingData?.dashManifestUrl),
      });
    } catch (e: any) {
      results.push({ client: c.name, error: String(e?.message || e).slice(0, 180) });
    }
  }

  const relayTests = await Promise.all(['video', 'audio'].map(async (kind: string) => {
    try {
      const relayUrl = new URL('/api/youtube-relay', 'https://' + (process.env.VERCEL_URL || 'clip-master-ai-studio.vercel.app'));
      relayUrl.searchParams.set('videoId', VIDEO_ID);
      relayUrl.searchParams.set('kind', kind);
      const shareToken = new URL(request.url).searchParams.get('_vercel_share');
      if (shareToken) relayUrl.searchParams.set('_vercel_share', shareToken);
      const response = await fetch(relayUrl.toString(), {
        headers: {
          'Authorization': 'Bearer ' + (process.env.RENDER_WORKER_SECRET || ''),
          'Range': 'bytes=0-33554431',
        },
        cache: 'no-store',
        signal: AbortSignal.timeout(55000),
      });
      const expected = Number(response.headers.get('content-length') || 0);
      let received = 0;
      if (response.body) {
        const reader = response.body.getReader();
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          received += part.value.byteLength;
        }
      }
      return { kind, status: response.status, contentRange: response.headers.get('content-range'), expectedBytes: expected, receivedBytes: received };
    } catch (error: any) {
      return { kind, error: String(error?.message || error).slice(0, 180) };
    }
  }));

  return NextResponse.json({ videoId: VIDEO_ID, elapsedMs: Date.now() - started, results, relayTests }, {
    headers: { 'Cache-Control': 'no-store' },
  });
}
