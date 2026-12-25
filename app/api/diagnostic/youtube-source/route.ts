import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const maxDuration = 20;

// Temporary, fixed-ID diagnostic: tests what Vercel's own egress can see.
// It does not download media, store cookies, or expose request headers.
const VIDEO_ID = '_HhssqkqVNU';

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
        mediaRangeTests: await Promise.all(['video/mp4', 'audio/mp4'].map(async (kind: string) => {
          const format = (p?.streamingData?.adaptiveFormats || []).find((f: any) => String(f.mimeType || '').startsWith(kind) && f.url && (kind !== 'video/mp4' || Number(f.height || 0) >= 720));
          if (!format?.url) return { kind, available: false };
          try {
            const media = await fetch(format.url, { headers: { Range: 'bytes=0-1023' }, cache: 'no-store', signal: AbortSignal.timeout(10000) });
            await media.body?.cancel();
            return { kind, available: true, itag: format.itag, status: media.status, contentRange: media.headers.get('content-range'), contentLength: media.headers.get('content-length'), contentType: media.headers.get('content-type') };
          } catch (e: any) { return { kind, available: true, itag: format.itag, error: String(e?.message || e).slice(0, 160) }; }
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
