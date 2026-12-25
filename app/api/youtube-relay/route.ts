import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const maxDuration = 60;

const PLAYER_URL = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';
const IOS_VERSION = process.env.YT_IOS_CLIENT_VERSION || '21.09.3';
const streamCache = new Map<string, { format: any; expiresAt: number }>();

async function getPlayer(videoId: string) {
  const response = await fetch(PLAYER_URL, {
    method: 'POST',
    cache: 'no-store',
    signal: AbortSignal.timeout(12000),
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': `com.google.ios.youtube/${IOS_VERSION} (iPhone16,2; U; CPU iOS 18_0 like Mac OS X)`,
      'Origin': 'https://www.youtube.com',
      'Referer': 'https://www.youtube.com/',
      'X-YouTube-Client-Name': '5',
      'X-YouTube-Client-Version': IOS_VERSION,
    },
    body: JSON.stringify({
      videoId,
      context: { client: { clientName: 'IOS', clientVersion: IOS_VERSION, deviceMake: 'Apple', deviceModel: 'iPhone16,2', hl: 'ru', gl: 'NL' } },
      contentCheckOk: true,
      racyCheckOk: true,
    }),
  });
  if (!response.ok) throw new Error(`YouTube player HTTP ${response.status}`);
  const player: any = await response.json();
  if (player?.playabilityStatus?.status !== 'OK') {
    throw new Error(String(player?.playabilityStatus?.reason || player?.playabilityStatus?.status || 'YouTube не разрешил воспроизведение').slice(0, 180));
  }
  return player;
}

function selectFormat(player: any, kind: string) {
  const formats = Array.isArray(player?.streamingData?.adaptiveFormats) ? player.streamingData.adaptiveFormats : [];
  const candidates = formats.filter((format: any) => {
    const mime = String(format?.mimeType || '');
    return typeof format?.url === 'string' && mime.startsWith(kind === 'video' ? 'video/mp4' : 'audio/mp4');
  });
  if (kind === 'video') {
    const avc = candidates.filter((format: any) => String(format.mimeType).includes('avc1') && Number(format.height || 0) <= 1080);
    avc.sort((a: any, b: any) => Number(b.height || 0) - Number(a.height || 0) || Number(b.bitrate || 0) - Number(a.bitrate || 0));
    return avc[0] || null;
  }
  const aac = candidates.filter((format: any) => String(format.mimeType).includes('mp4a.40.2'));
  aac.sort((a: any, b: any) => Number(b.bitrate || 0) - Number(a.bitrate || 0));
  return aac[0] || candidates.sort((a: any, b: any) => Number(b.bitrate || 0) - Number(a.bitrate || 0))[0] || null;
}

export async function GET(request: Request) {
  const secret = process.env.RENDER_WORKER_SECRET || '';
  const authorization = request.headers.get('authorization') || '';
  if (!secret || authorization !== `Bearer ${secret}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const url = new URL(request.url);
  const videoId = url.searchParams.get('videoId') || '';
  const kind = url.searchParams.get('kind') || '';
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId) || !['video', 'audio'].includes(kind)) {
    return NextResponse.json({ error: 'Invalid videoId or kind' }, { status: 400 });
  }

  const range = request.headers.get('range') || '';
  const match = range.match(/^bytes=(\d+)-(\d+)$/);
  if (!match) return NextResponse.json({ error: 'A single byte range is required' }, { status: 416 });
  const start = Number(match[1]);
  const end = Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end - start + 1 > 32 * 1024 * 1024) {
    return NextResponse.json({ error: 'Invalid or oversized byte range' }, { status: 416 });
  }

  try {
    const cacheKey = `${videoId}:${kind}`;
    let cached = streamCache.get(cacheKey);
    if (!cached || cached.expiresAt <= Date.now()) {
      const player = await getPlayer(videoId);
      const format = selectFormat(player, kind);
      if (!format?.url) return NextResponse.json({ error: `No supported ${kind} MP4 stream` }, { status: 422 });
      cached = { format, expiresAt: Date.now() + 120000 };
      streamCache.set(cacheKey, cached);
    }
    const format = cached.format;
    let upstream = await fetch(format.url, {
      headers: { Range: range },
      cache: 'no-store',
      signal: AbortSignal.timeout(45000),
    });
    if ((upstream.status === 403 || upstream.status === 410) && cached) {
      await upstream.body?.cancel();
      streamCache.delete(cacheKey);
      const player = await getPlayer(videoId);
      const refreshed = selectFormat(player, kind);
      if (!refreshed?.url) return NextResponse.json({ error: `No refreshed ${kind} MP4 stream` }, { status: 422 });
      streamCache.set(cacheKey, { format: refreshed, expiresAt: Date.now() + 120000 });
      upstream = await fetch(refreshed.url, {
        headers: { Range: range },
        cache: 'no-store',
        signal: AbortSignal.timeout(45000),
      });
    }
    if (upstream.status !== 206 || !upstream.body) {
      await upstream.body?.cancel();
      return NextResponse.json({ error: `YouTube media range failed: HTTP ${upstream.status}` }, { status: 502 });
    }

    const headers = new Headers();
    for (const name of ['content-range', 'content-length', 'content-type', 'accept-ranges']) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    headers.set('Cache-Control', 'no-store');
    headers.set('X-ClipMaster-Format', String(format.itag || 'unknown'));
    return new Response(upstream.body, { status: 206, headers });
  } catch (error: any) {
    return NextResponse.json({ error: String(error?.message || error).slice(0, 240) }, { status: 502 });
  }
}
