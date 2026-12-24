import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';
export const maxDuration = 60;

function getUserSupabaseClient(req: Request) {
  const authorization = req.headers.get('authorization') || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (!token) throw new Error('Войдите в аккаунт ClipMaster перед запуском анализа.');
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) throw new Error('Supabase не настроен в переменных окружения Vercel.');
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: 'Bearer ' + token } },
  });
}

type CaptionTrack = {
  baseUrl?: string;
  languageCode?: string;
  kind?: string;
  name?: { simpleText?: string; runs?: Array<{ text?: string }> };
  isDefault?: boolean;
};

type TranscriptSegment = {
  text: string;
  start_seconds: number;
  duration_seconds: number;
};

type TranscriptResult = {
  text: string;
  segments: TranscriptSegment[];
  language: string;
  kind: 'manual' | 'asr';
  source: string;
};

const ANDROID_VERSION = process.env.YT_ANDROID_CLIENT_VERSION || '21.09.3';
const IOS_VERSION = process.env.YT_IOS_CLIENT_VERSION || '21.09.3';
const WEB_VERSION = process.env.YT_WEB_CLIENT_VERSION || '2.20260306.01.00';
const PLAYER_ENDPOINT = 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false';

function extractVideoId(input: string): string {
  try {
    const u = new URL(input);
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    let id = '';
    if (host === 'youtu.be') id = u.pathname.split('/').filter(Boolean)[0] || '';
    else if (['youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com'].includes(host)) {
      id = u.searchParams.get('v') || '';
      if (!id) {
        const parts = u.pathname.split('/').filter(Boolean);
        const marker = parts.findIndex((p) => ['shorts', 'embed', 'live', 'v'].includes(p));
        if (marker >= 0) id = parts[marker + 1] || '';
      }
    }
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : '';
  } catch {
    return '';
  }
}

async function fetchWithTimeout(url: string, init: RequestInit = {}, timeoutMs = 12000): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal, cache: 'no-store' });
  } finally {
    clearTimeout(timer);
  }
}

function getCaptionTracks(player: any): CaptionTrack[] {
  const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
  return Array.isArray(tracks) ? tracks.filter((t: CaptionTrack) => typeof t?.baseUrl === 'string') : [];
}

function readJsonObjectAt(source: string, start: number): any | null {
  const jsonStart = source.indexOf('{', start);
  if (jsonStart < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = jsonStart; i < source.length; i++) {
    const c = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(source.slice(jsonStart, i + 1)); } catch { return null; }
      }
    }
  }
  return null;
}

function parsePlayerResponseFromHtml(html: string): any | null {
  const markers = ['ytInitialPlayerResponse =', 'ytInitialPlayerResponse:', 'ytInitialPlayerResponse'];
  for (const marker of markers) {
    const at = html.indexOf(marker);
    if (at >= 0) {
      const parsed = readJsonObjectAt(html, at + marker.length);
      if (parsed) return parsed;
    }
  }
  return null;
}

function cleanCaptionText(value: string): string {
  return value
    .replace(/<br\s*\/?\s*>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#x([0-9a-f]{1,6});/gi, (_m, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseJson3(payload: any): TranscriptSegment[] {
  const events = Array.isArray(payload?.events) ? payload.events : [];
  const result: TranscriptSegment[] = [];
  for (const event of events) {
    if (!Array.isArray(event?.segs)) continue;
    const text = event.segs.map((s: any) => String(s?.utf8 || '')).join('');
    const cleaned = cleanCaptionText(text);
    if (!cleaned) continue;
    const start = Number(event.tStartMs || 0) / 1000;
    const duration = Number(event.dDurationMs || 0) / 1000;
    result.push({ text: cleaned, start_seconds: Math.max(0, start), duration_seconds: Math.max(0, duration) });
  }
  return result;
}

function parseCaptionXml(xml: string): TranscriptSegment[] {
  const result: TranscriptSegment[] = [];
  const srv3 = /<p\b([^>]*)>([\s\S]*?)<\/p>/g;
  let match: RegExpExecArray | null;
  while ((match = srv3.exec(xml)) !== null) {
    const t = match[1].match(/\bt="(\d+)"/);
    if (!t) continue;
    const d = match[1].match(/\bd="(\d+)"/);
    const inner = match[2];
    const pieces = [...inner.matchAll(/<s\b[^>]*>([\s\S]*?)<\/s>/g)].map((m) => m[1]);
    const raw = pieces.length ? pieces.join('') : inner;
    const text = cleanCaptionText(raw);
    if (text) result.push({ text, start_seconds: Number(t[1]) / 1000, duration_seconds: d ? Number(d[1]) / 1000 : 0 });
  }
  if (result.length) return result;

  const classic = /<text\b([^>]*)>([\s\S]*?)<\/text>/g;
  while ((match = classic.exec(xml)) !== null) {
    const start = match[1].match(/\bstart="([\d.]+)"/);
    const duration = match[1].match(/\bdur="([\d.]+)"/);
    const text = cleanCaptionText(match[2]);
    if (start && text) result.push({ text, start_seconds: Number(start[1]), duration_seconds: duration ? Number(duration[1]) : 0 });
  }
  return result;
}

function parseVtt(vtt: string): TranscriptSegment[] {
  const result: TranscriptSegment[] = [];
  const blocks = vtt.replace(/\r/g, '').split(/\n\s*\n/);
  const toSeconds = (value: string) => {
    const parts = value.trim().replace(',', '.').split(':').map(Number);
    return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
  };
  for (const block of blocks) {
    const lines = block.split('\n');
    const timeLine = lines.find((line) => line.includes('-->'));
    if (!timeLine) continue;
    const times = timeLine.split('-->').map((x) => x.trim().split(/\s+/)[0]);
    if (!times[0] || !times[1]) continue;
    const text = cleanCaptionText(lines.slice(lines.indexOf(timeLine) + 1).join(' '));
    if (text) {
      const start = toSeconds(times[0]);
      result.push({ text, start_seconds: start, duration_seconds: Math.max(0, toSeconds(times[1]) - start) });
    }
  }
  return result;
}

function parseCaptionBody(body: string, contentType: string): TranscriptSegment[] {
  const trimmed = body.trim();
  if (!trimmed) return [];
  if (contentType.includes('json') || trimmed.startsWith('{')) {
    try {
      const parsed = parseJson3(JSON.parse(trimmed));
      if (parsed.length) return parsed;
    } catch { /* try XML/VTT below */ }
  }
  if (trimmed.startsWith('WEBVTT')) return parseVtt(trimmed);
  if (trimmed.startsWith('<')) return parseCaptionXml(trimmed);
  return [];
}

function chooseTrack(tracks: CaptionTrack[], player: any): CaptionTrack {
  const renderer = player?.captions?.playerCaptionsTracklistRenderer;
  const defaultIndex = Number(renderer?.defaultCaptionsTrackIndex);
  const ru = tracks.filter((t) => (t.languageCode || '').toLowerCase().startsWith('ru'));
  const en = tracks.filter((t) => (t.languageCode || '').toLowerCase().startsWith('en'));
  const manual = (list: CaptionTrack[]) => list.find((t) => t.kind !== 'asr');
  const automatic = (list: CaptionTrack[]) => list.find((t) => t.kind === 'asr');
  return manual(ru) || automatic(ru) || manual(en) || automatic(en) || tracks[defaultIndex] || tracks.find((t) => t.isDefault) || tracks[0];
}

async function downloadTranscript(track: CaptionTrack): Promise<TranscriptSegment[]> {
  if (!track.baseUrl) return [];
  let base: URL;
  try { base = new URL(track.baseUrl); } catch { return []; }
  const host = base.hostname.toLowerCase();
  if (!(host === 'youtube.com' || host.endsWith('.youtube.com') || host === 'youtube-nocookie.com' || host.endsWith('.youtube-nocookie.com'))) return [];

  const formats = ['json3', 'srv3', ''];
  for (const format of formats) {
    const target = new URL(base.toString());
    if (format) target.searchParams.set('fmt', format);
    try {
      const response = await fetchWithTimeout(target.toString(), {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
          'Accept-Language': 'ru,en;q=0.8',
          'Referer': 'https://www.youtube.com/',
        },
      }, 10000);
      if (!response.ok) continue;
      const body = await response.text();
      const segments = parseCaptionBody(body, response.headers.get('content-type') || '');
      if (segments.length) return segments;
    } catch { /* try next format */ }
  }
  return [];
}

async function fetchViaInnerTube(videoId: string): Promise<{ player: any; source: string } | null> {
  const clients = [
    {
      name: 'IOS', headerName: '5', version: IOS_VERSION,
      userAgent: `com.google.ios.youtube/${IOS_VERSION} (iPhone16,2; U; CPU iOS 18_0 like Mac OS X)`,
      client: { clientName: 'IOS', clientVersion: IOS_VERSION, deviceMake: 'Apple', deviceModel: 'iPhone16,2', hl: 'ru', gl: 'SE' },
    },
    {
      name: 'ANDROID', headerName: '3', version: ANDROID_VERSION,
      userAgent: `com.google.android.youtube/${ANDROID_VERSION} (Linux; U; Android 15; en_US)`,
      client: { clientName: 'ANDROID', clientVersion: ANDROID_VERSION, androidSdkVersion: 35, osName: 'Android', osVersion: '15', hl: 'ru', gl: 'SE' },
    },
    {
      name: 'WEB', headerName: '1', version: WEB_VERSION,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
      client: { clientName: 'WEB', clientVersion: WEB_VERSION, hl: 'ru', gl: 'SE' },
    },
  ];

  for (const config of clients) {
    try {
      const response = await fetchWithTimeout(PLAYER_ENDPOINT, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': config.userAgent,
          'Origin': 'https://www.youtube.com',
          'Referer': 'https://www.youtube.com/',
          'X-YouTube-Client-Name': config.headerName,
          'X-YouTube-Client-Version': config.version,
        },
        body: JSON.stringify({
          videoId,
          context: { client: config.client },
          contentCheckOk: true,
          racyCheckOk: true,
        }),
      }, 10000);
      if (!response.ok) continue;
      const player = await response.json();
      if (getCaptionTracks(player).length) return { player, source: `InnerTube ${config.name}` };
    } catch { /* try next YouTube client */ }
  }
  return null;
}

async function fetchViaWatchPage(videoId: string): Promise<{ player: any; source: string } | null> {
  const urls = [
    `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}&hl=ru`,
    `https://www.youtube.com/embed/${encodeURIComponent(videoId)}`,
  ];
  for (const url of urls) {
    try {
      const response = await fetchWithTimeout(url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
          'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.8',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      }, 12000);
      if (!response.ok) continue;
      const html = await response.text();
      if (/g-recaptcha|unusual traffic|automated queries/i.test(html)) continue;
      const player = parsePlayerResponseFromHtml(html);
      if (getCaptionTracks(player).length) return { player, source: url.includes('/embed/') ? 'YouTube embed' : 'YouTube watch page' };
    } catch { /* try next page form */ }
  }
  return null;
}

async function fetchSupadataTranscript(videoId: string): Promise<TranscriptResult> {
  const apiKey = process.env.SUPADATA_API_KEY;
  if (!apiKey) throw new Error('Не настроен SUPADATA_API_KEY. Добавьте ключ Supadata в Environment Variables того же проекта Vercel, где открыт сайт.');

  const videoUrl = `https://www.youtube.com/watch?v=${encodeURIComponent(videoId)}`;
  const mode = process.env.SUPADATA_MODE === 'auto' ? 'auto' : 'native';
  const endpoint = new URL('https://api.supadata.ai/v1/transcript');
  endpoint.searchParams.set('url', videoUrl);
  endpoint.searchParams.set('mode', mode);
  endpoint.searchParams.set('lang', 'ru');

  let response: Response;
  try {
    response = await fetchWithTimeout(endpoint.toString(), {
      headers: { 'x-api-key': apiKey, 'Accept': 'application/json' },
    }, 18000);
  } catch {
    throw new Error('Сервис получения субтитров Supadata не ответил вовремя. Повторите попытку позже.');
  }

  let payload: any = null;
  try { payload = await response.json(); } catch { /* handled below */ }

  if (response.status === 202 && typeof payload?.jobId === 'string') {
    const jobId = payload.jobId;
    let completed: any = null;
    const pollDeadline = Date.now() + 12000;
    while (Date.now() < pollDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      let jobResponse: Response;
      try {
        jobResponse = await fetchWithTimeout(`https://api.supadata.ai/v1/transcript/${encodeURIComponent(jobId)}`, {
          headers: { 'x-api-key': apiKey, 'Accept': 'application/json' },
        }, 3000);
      } catch {
        continue;
      }
      let job: any = null;
      try { job = await jobResponse.json(); } catch { continue; }
      if (job?.status === 'completed') { completed = job; break; }
      if (job?.status === 'failed') throw new Error(`Supadata не смог получить субтитры: ${String(job.error || 'ошибка обработки').slice(0, 240)}`);
    }
    if (!completed) throw new Error('Supadata начал обработку субтитров, но она заняла больше времени, чем ожидалось. Повторите попытку через минуту.');
    payload = completed?.result ?? completed;
    response = new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }

  if (response.status === 206) {
    throw new Error(mode === 'native'
      ? 'Supadata не нашёл готовую дорожку субтитров для этого видео. Можно включить режим авторасшифровки через SUPADATA_MODE=auto; он расходует дополнительные кредиты.'
      : 'Supadata не смог получить речь из этого видео.');
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) throw new Error('Supadata отклонил API-ключ. Проверьте SUPADATA_API_KEY в Environment Variables Vercel.');
    if (response.status === 429) throw new Error('Исчерпан лимит запросов Supadata или превышена частота запросов. Проверьте баланс и лимиты аккаунта Supadata.');
    throw new Error(`Ошибка Supadata (${response.status}): ${String(payload?.message || payload?.error || 'не удалось получить субтитры').slice(0, 240)}`);
  }

  const raw = Array.isArray(payload?.content) ? payload.content : [];
  const segments: TranscriptSegment[] = raw.map((item: any) => ({
    text: cleanCaptionText(String(item?.text || '')),
    start_seconds: Math.max(0, Number(item?.offset || 0) / 1000),
    duration_seconds: Math.max(0, Number(item?.duration || 0) / 1000),
  })).filter((item: TranscriptSegment) => item.text.length > 0);

  if (!segments.length) {
    const text = typeof payload?.content === 'string' ? cleanCaptionText(payload.content) : '';
    if (!text) throw new Error('Supadata вернул пустую дорожку субтитров.');
    throw new Error('Supadata вернул текст без временных отметок. Для точного выбора фрагментов нужны сегменты с таймкодами.');
  }

  const language = String(payload?.lang || 'unknown');
  return {
    text: segments.map((segment) => segment.text).join(' '),
    segments,
    language,
    kind: 'manual',
    source: 'Supadata',
  };
}

const PIPED_CAPTION_INSTANCES = [
  'https://pipedapi.kavin.rocks',
  'https://pipedapi.leptons.xyz',
  'https://pipedapi.nosebs.ru',
  'https://piped-api.privacy.com.de',
  'https://pipedapi.adminforge.de',
];

function pipedDomainRoot(hostname: string): string {
  for (const prefix of ['pipedapi.', 'piped-api.', 'api.']) {
    if (hostname.startsWith(prefix)) return hostname.slice(prefix.length);
  }
  return hostname;
}

function parseVttTranscript(vtt: string): TranscriptSegment[] {
  const lines = vtt.replace(/\r/g, '').split('\n');
  const timestamp = /^((?:\d{2,}:)?\d{2}:\d{2}[.,]\d{3})\s+-->\s+((?:\d{2,}:)?\d{2}:\d{2}[.,]\d{3})/;
  const toSeconds = (value: string) => value.replace(',', '.').split(':').map(Number)
    .reduce((total, part) => total * 60 + part, 0);
  const segments: TranscriptSegment[] = [];
  let start = -1;
  let end = -1;
  let textLines: string[] = [];
  const flush = () => {
    if (start < 0 || end <= start) return;
    const text = cleanCaptionText(textLines.join(' ').replace(/&nbsp;/gi, ' '));
    if (text) segments.push({ text, start_seconds: start, duration_seconds: end - start });
  };
  for (const line of lines) {
    const match = line.match(timestamp);
    if (match) {
      flush();
      start = toSeconds(match[1]);
      end = toSeconds(match[2]);
      textLines = [];
    } else if (start >= 0 && line.trim() && !/^(WEBVTT|NOTE|STYLE|REGION|Kind:|Language:)/i.test(line.trim())) {
      textLines.push(line.trim());
    } else if (!line.trim() && start >= 0) {
      flush();
      start = -1;
      end = -1;
      textLines = [];
    }
  }
  flush();
  return segments;
}

async function fetchPipedTranscript(videoId: string): Promise<TranscriptResult> {
  const errors: string[] = [];
  for (let offset = 0; offset < PIPED_CAPTION_INSTANCES.length; offset += 3) {
    const batch = PIPED_CAPTION_INSTANCES.slice(offset, offset + 3);
    const results = await Promise.all(batch.map(async (base) => {
      try {
        const response = await fetchWithTimeout(base + '/streams/' + encodeURIComponent(videoId), {
          headers: { 'User-Agent': 'ClipMaster/1.0' },
        }, 7000);
        if (!response.ok) throw new Error('API HTTP ' + response.status);
        const payload: any = await response.json();
        const subtitles = Array.isArray(payload?.subtitles) ? payload.subtitles.filter((item: any) => item?.url && item?.code) : [];
        if (!subtitles.length) throw new Error('нет дорожек субтитров');
        subtitles.sort((a: any, b: any) => {
          const rank = (item: any) => {
            const code = String(item.code || '').toLowerCase();
            return (code.startsWith('ru') ? 0 : code.startsWith('en') ? 1 : 2)
              + (item.autoGenerated ? 0.1 : 0);
          };
          return rank(a) - rank(b);
        });
        const selected = subtitles[0];
        const proxyHost = (() => {
          try { return new URL(payload.proxyUrl || base).hostname; } catch { return new URL(base).hostname; }
        })();
        const apiHost = new URL(base).hostname;
        const root = pipedDomainRoot(apiHost);
        if (!(proxyHost === apiHost || proxyHost.endsWith('.' + root))) {
          throw new Error('Piped вернул неожиданный домен прокси');
        }
        const captionUrl = new URL(selected.url, payload.proxyUrl || base);
        if (captionUrl.protocol !== 'https:' ||
            !(captionUrl.hostname === proxyHost || captionUrl.hostname === apiHost || captionUrl.hostname.endsWith('.' + root))) {
          throw new Error('ссылка субтитров ведёт на неожиданный домен');
        }
        const captionResponse = await fetchWithTimeout(captionUrl.toString(), {
          headers: { 'User-Agent': 'ClipMaster/1.0' },
        }, 9000);
        if (!captionResponse.ok) throw new Error('загрузка VTT HTTP ' + captionResponse.status);
        const segments = parseVttTranscript(await captionResponse.text());
        if (!segments.length) throw new Error('VTT не содержит распознанных реплик');
        return {
          text: segments.map((segment) => segment.text).join(' '),
          segments,
          language: String(selected.code || 'unknown'),
          kind: selected.autoGenerated ? 'asr' as const : 'manual' as const,
          source: 'Piped captions (' + base + ')',
        } satisfies TranscriptResult;
      } catch (error: any) {
        return { error: base + ': ' + (error?.message || 'неизвестная ошибка') };
      }
    }));
    const success = results.find((result): result is TranscriptResult => 'segments' in result);
    if (success) return success;
    for (const result of results) if (result && typeof result.error === 'string') errors.push(result.error);
  }
  throw new Error('Piped не смог получить субтитры: ' + errors.join(' | ').slice(0, 900));
}

const INVIDIOUS_CAPTION_INSTANCES = [
  'https://inv.nadeko.net',
  'https://invidious.nerdvpn.de',
  'https://yt.chocolatemoo53.com',
  'https://invidious.tiekoetter.com',
];

async function fetchInvidiousTranscript(videoId: string): Promise<TranscriptResult> {
  const results = await Promise.all(INVIDIOUS_CAPTION_INSTANCES.map(async (base) => {
    try {
      const apiResponse = await fetchWithTimeout(
        base + '/api/v1/videos/' + encodeURIComponent(videoId) + '?region=AT',
        { headers: { 'User-Agent': 'ClipMaster/1.0' } },
        8000
      );
      if (!apiResponse.ok) throw new Error('API HTTP ' + apiResponse.status);
      const payload: any = await apiResponse.json();
      const captions = Array.isArray(payload?.captions)
        ? payload.captions.filter((item: any) => item?.url && item?.language_code)
        : [];
      if (!captions.length) throw new Error('нет дорожек субтитров');
      captions.sort((a: any, b: any) => {
        const rank = (item: any) => {
          const code = String(item.language_code || '').toLowerCase();
          const label = String(item.label || '').toLowerCase();
          return (code.startsWith('ru') ? 0 : code.startsWith('en') ? 1 : 2)
            + (/auto|автомат/i.test(label) ? 0.1 : 0);
        };
        return rank(a) - rank(b);
      });
      const selected = captions[0];
      const instanceHost = new URL(base).hostname;
      const captionUrl = new URL(selected.url, base);
      if (captionUrl.protocol !== 'https:' ||
          !(captionUrl.hostname === instanceHost || captionUrl.hostname.endsWith('.' + instanceHost))) {
        throw new Error('ссылка субтитров ведёт на неожиданный домен');
      }
      const captionResponse = await fetchWithTimeout(captionUrl.toString(), {
        headers: { 'User-Agent': 'ClipMaster/1.0' },
      }, 9000);
      if (!captionResponse.ok) throw new Error('загрузка VTT HTTP ' + captionResponse.status);
      const segments = parseVttTranscript(await captionResponse.text());
      if (!segments.length) throw new Error('VTT не содержит распознанных реплик');
      const label = String(selected.label || '');
      return {
        text: segments.map((segment) => segment.text).join(' '),
        segments,
        language: String(selected.language_code || 'unknown'),
        kind: /auto|автомат/i.test(label) ? 'asr' as const : 'manual' as const,
        source: 'Invidious captions (' + base + ')',
      } satisfies TranscriptResult;
    } catch (error: any) {
      return { error: base + ': ' + (error?.message || 'неизвестная ошибка') };
    }
  }));
  const success = results.find((result): result is TranscriptResult => 'segments' in result);
  if (success) return success;
  const errors = results
    .filter((result) => typeof result.error === 'string')
    .map((result) => result.error as string);
  throw new Error('Invidious не смог получить субтитры: ' + errors.join(' | ').slice(0, 900));
}

async function getTranscript(videoId: string): Promise<TranscriptResult> {
  // First try YouTube's own public caption tracks. This path does not consume
  // Supadata credits or require a paid API token.
  let youtubeError = '';
  try {
    const playerResult = await fetchViaInnerTube(videoId) || await fetchViaWatchPage(videoId);
    if (playerResult) {
      const tracks = getCaptionTracks(playerResult.player);
      if (tracks.length) {
        const track = chooseTrack(tracks, playerResult.player);
        const segments = await downloadTranscript(track);
        if (segments.length) {
          return {
            text: segments.map((segment) => segment.text).join(' '),
            segments,
            language: track.languageCode || 'unknown',
            kind: track.kind === 'asr' ? 'asr' : 'manual',
            source: playerResult.source,
          };
        }
        youtubeError = 'YouTube нашёл дорожку, но не отдал её текст.';
      } else {
        youtubeError = 'В ответе YouTube нет дорожки субтитров.';
      }
    } else {
      youtubeError = 'YouTube не передал серверу список дорожек субтитров.';
    }
  } catch (error: any) {
    youtubeError = error?.message || 'Не удалось получить субтитры напрямую из YouTube.';
  }

  const [pipedResult, invidiousResult] = await Promise.allSettled([
    fetchPipedTranscript(videoId),
    fetchInvidiousTranscript(videoId),
  ]);
  if (pipedResult.status === 'fulfilled') return pipedResult.value;
  const pipedError = pipedResult.reason?.message || 'Piped недоступен.';
  if (invidiousResult.status === 'fulfilled') return invidiousResult.value;
  const invidiousError = invidiousResult.reason?.message || 'Invidious недоступен.';

  // Supadata is credit-based, so it is used only when explicitly enabled.
  if (process.env.SUPADATA_API_KEY && process.env.ENABLE_SUPADATA_FALLBACK === 'true') {
    try {
      return await fetchSupadataTranscript(videoId);
    } catch (error: any) {
      const detail = error?.message || 'Supadata недоступен.';
      throw new Error('YouTube: ' + youtubeError + '. Piped: ' + pipedError + '. Резервный Supadata также недоступен: ' + detail);
    }
  }

  throw new Error('YouTube: ' + youtubeError + '. Piped: ' + pipedError + '. Invidious: ' + invidiousError + '. Автоматическая расшифровка без доступных дорожек субтитров пока не запущена.');
}

function formatTimestamp(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return hours > 0
    ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
    : `${String(minutes).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

type SelectedClip = {
  start_seconds: number;
  end_seconds: number;
  title: string;
  hook: string;
  reason: string;
  score: number;
};

function scoreCaptionSegment(rawText: string): number {
  const text = rawText.toLowerCase().replace(/ё/g, 'е');
  let score = 0;
  const strongTerms = [
    'почему', 'секрет', 'ошибка', 'проблем', 'опасно', 'важно', 'никогда',
    'всегда', 'неожидан', 'оказалось', 'впервые', 'рекорд', 'побед', 'проигр',
    'травм', 'заработ', 'миллион', 'деньг', 'цена', 'сильнейш', 'лучший',
    'хуже', 'доказ', 'правда', 'реально', 'шок', 'страш', 'невозможно',
    'представьте', 'главное', 'суть', 'вывод', 'результат', 'потому что',
    'в итоге', 'но при этом', 'однако'
  ];
  for (const term of strongTerms) if (text.includes(term)) score += 1.7;
  if (/[!?]/.test(rawText)) score += 0.65;
  if (/\b\d{2,}(?:[.,]\d+)?\s*(%|процент|тысяч|миллион|млн|тыс)?/i.test(rawText)) score += 0.8;
  const words = rawText.match(/[а-яёa-z0-9]{3,}/gi) || [];
  score += Math.min(words.length, 14) * 0.075;
  if (/[.!?…][”"')\]]?$/.test(rawText.trim())) score += 0.35;
  if (/\b(всем привет|добрый день|сегодня мы|подписывайтесь|ставьте лайк|поставьте лайк|реклама|спонсор)\b/i.test(text)) score -= 2.4;
  return score;
}

function selectClipsFromTranscript(
  input: TranscriptSegment[],
  count: number,
  preferredDuration: number
): Omit<SelectedClip, 'score'>[] {
  const segments = input
    .map((segment) => ({
      text: String(segment.text || '').replace(/\s+/g, ' ').trim(),
      start: Math.max(0, Number(segment.start_seconds) || 0),
      duration: Math.max(0.25, Number(segment.duration_seconds) || 0.8),
    }))
    .filter((segment) => segment.text.length > 0)
    .sort((a, b) => a.start - b.start);

  if (segments.length < 5) return [];

  const target = Math.max(20, Math.min(120, preferredDuration));
  const lengths = Array.from(new Set([30, 45, 60, 75, 90, 105, 120, target])).sort((a, b) => a - b);
  const stride = Math.max(1, Math.floor(segments.length / 1800));
  const candidates: SelectedClip[] = [];
  const seen = new Set<string>();

  for (let i = 0; i < segments.length; i += stride) {
    const start = segments[i].start;
    for (const desiredLength of lengths) {
      let j = i;
      while (j < segments.length && segments[j].start < start + desiredLength) j++;
      if (j <= i + 2) continue;
      const last = segments[j - 1];
      const end = last.start + last.duration;
      const actualLength = end - start;
      if (actualLength < 20 || actualLength > 123) continue;

      const key = Math.round(start) + ':' + Math.round(end);
      if (seen.has(key)) continue;
      seen.add(key);

      let totalScore = 0;
      let openingScore = 0;
      let wordCount = 0;
      let strongestText = '';
      let strongestScore = -1;
      for (let k = i; k < j; k++) {
        const segmentScore = scoreCaptionSegment(segments[k].text);
        totalScore += segmentScore;
        if (segments[k].start - start <= 8) openingScore += segmentScore;
        wordCount += (segments[k].text.match(/[а-яёa-z0-9]{2,}/gi) || []).length;
        if (segmentScore > strongestScore) {
          strongestScore = segmentScore;
          strongestText = segments[k].text;
        }
      }

      const density = Math.min(3, (wordCount / Math.max(1, actualLength / 30)) * 0.08);
      const endingBonus = /[.!?…][”"')\]]?$/.test(last.text.trim()) ? 0.7 : 0;
      const durationPenalty = Math.abs(actualLength - target) / 120 * 0.12;
      const score = totalScore / Math.sqrt(Math.max(1, actualLength / 30))
        + openingScore * 0.32 + density + endingBonus - durationPenalty;
      const opening = segments.slice(i, Math.min(j, i + 5)).map((item) => item.text).join(' ').slice(0, 220);
      const titleSource = strongestText || opening;
      const title = titleSource.replace(/[.!?…]+$/g, '').slice(0, 88).trim() || 'Сильный момент';
      const reason = 'Выразительный фрагмент по содержанию, с заметной зацепкой в начале и естественным завершением.';
      candidates.push({
        start_seconds: Number(start.toFixed(2)),
        end_seconds: Number(end.toFixed(2)),
        title,
        hook: opening || title,
        reason,
        score,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const selected: SelectedClip[] = [];
  for (const candidate of candidates) {
    if (selected.length >= count) break;
    const separated = selected.every((item) =>
      candidate.end_seconds + 8 <= item.start_seconds ||
      candidate.start_seconds >= item.end_seconds + 8
    );
    if (separated) selected.push(candidate);
  }
  if (selected.length < count) {
    for (const candidate of candidates) {
      if (selected.length >= count) break;
      if (!selected.some((item) =>
        item.start_seconds === candidate.start_seconds &&
        item.end_seconds === candidate.end_seconds
      )) selected.push(candidate);
    }
  }
  return selected
    .sort((a, b) => a.start_seconds - b.start_seconds)
    .map((clip) => ({
      start_seconds: clip.start_seconds,
      end_seconds: clip.end_seconds,
      title: clip.title,
      hook: clip.hook,
      reason: clip.reason,
    }));
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const url = String(body?.url || '').trim();
    const id = extractVideoId(url);
    if (!id) return NextResponse.json({ message: 'Введите корректную ссылку YouTube.' }, { status: 400 });

    let supabase: ReturnType<typeof getUserSupabaseClient>;
    try {
      supabase = getUserSupabaseClient(req);
    } catch (error: any) {
      return NextResponse.json({ message: error?.message || 'Не удалось проверить вход в аккаунт.' }, { status: 401 });
    }

    const requestAuthorization = req.headers.get('authorization') || '';
    const requestToken = requestAuthorization.toLowerCase().startsWith('bearer ')
      ? requestAuthorization.slice(7).trim()
      : '';
    if (!requestToken) {
      return NextResponse.json({ message: 'Не получен токен входа. Обновите страницу и войдите снова.' }, { status: 401 });
    }
    const { data: authData, error: authError } = await supabase.auth.getUser(requestToken);
    if (authError || !authData.user) {
      return NextResponse.json({ message: 'Сессия истекла. Войдите в ClipMaster снова.' }, { status: 401 });
    }
    const user = authData.user;
    const count = Math.max(1, Math.min(20, Number(body.count) || 5));
    const duration = Math.max(15, Math.min(90, Number(body.duration) || 30));
    const ratio = ['9:16','1:1','16:9'].includes(String(body.ratio)) ? String(body.ratio) : '9:16';
    const style = String(body.style || 'Динамичный').slice(0, 80);

    const { data: job, error: jobError } = await supabase
      .from('video_jobs')
      .insert({
        user_id: user.id,
        source_url: url,
        source_video_id: id,
        source_type: 'youtube',
        status: 'reading_captions',
        requested_clip_count: count,
        target_duration_seconds: duration,
        aspect_ratio: ratio,
        style,
      })
      .select('id')
      .single();

    if (jobError || !job) {
      console.error('ClipMaster job create error:', jobError);
      return NextResponse.json({ message: 'Не удалось сохранить задание в Supabase. Проверьте доступ Data API и RLS.' }, { status: 500 });
    }

    let transcript: TranscriptResult;
    try {
      transcript = await getTranscript(id);
    } catch (error: any) {
      const message = error?.message || 'Не удалось получить субтитры.';
      await supabase.from('video_jobs').update({ status: 'failed', error_message: message }).eq('id', job.id);
      return NextResponse.json({ message, jobId: job.id }, { status: 422 });
    }

    const selectedClips = selectClipsFromTranscript(transcript.segments, count, duration);
    if (!selectedClips.length) {
      const message = 'Не удалось автоматически выделить подходящие фрагменты из субтитров. Попробуйте другое видео.';
      await supabase.from('video_jobs').update({ status: 'failed', error_message: message }).eq('id', job.id);
      return NextResponse.json({ message, jobId: job.id }, { status: 422 });
    }

    const metadata = {
      timecodesFromCaptions: true,
      transcriptSegments: transcript.segments.length,
      transcriptLength: transcript.text.length,
      captionSegments: transcript.segments.slice(0, 5000).map((segment) => ({
        text: String(segment.text || '').slice(0, 500),
        start_seconds: Math.max(0, Number(segment.start_seconds) || 0),
        duration_seconds: Math.max(0, Number(segment.duration_seconds) || 0),
      })),
      sourceStatus: 'queued_for_youtube_import',
      selectionMethod: 'local-editorial-scoring-v1',
      analysisCompletedAt: new Date().toISOString(),
      clipCount: selectedClips.length,
      _worker_youtube_url: url,
      _worker_attempts: 0,
    };

    const { error: clipSaveError } = await supabase.from('clips').insert(
      selectedClips.map((clip, index) => ({
        job_id: job.id,
        user_id: user.id,
        clip_index: index + 1,
        title: clip.title,
        hook: clip.hook,
        reason: clip.reason,
        start_seconds: clip.start_seconds,
        end_seconds: clip.end_seconds,
        aspect_ratio: ratio,
        status: 'planned',
      }))
    );

    if (clipSaveError) {
      console.error('ClipMaster clip save error:', clipSaveError);
      await supabase.from('video_jobs').update({
        status: 'failed',
        error_message: 'Не удалось сохранить выбранные фрагменты в облаке.',
      }).eq('id', job.id);
      return NextResponse.json({ message: 'Не удалось сохранить выбранные фрагменты.', jobId: job.id }, { status: 500 });
    }

    // The database trigger wakes the Render worker. Its durable recovery loop
    // picks up this processing job even if the user closes the browser.
    const { error: updateError } = await supabase.from('video_jobs').update({
      status: 'processing',
      transcript_language: transcript.language,
      transcript_source: transcript.source,
      metadata,
      error_message: null,
    }).eq('id', job.id);

    if (updateError) {
      console.error('ClipMaster job queue update error:', updateError);
      return NextResponse.json({ message: 'Фрагменты сохранены, но не удалось запустить облачный импорт.', jobId: job.id }, { status: 500 });
    }

    return NextResponse.json({
      message: 'Субтитры получены через ' + transcript.source + '. Фрагменты выбраны локальным алгоритмом без AI Horde и отправлены на облачную обработку.',
      jobId: job.id,
      videoId: id,
      status: 'processing',
      analysisPending: false,
      transcriptSegments: transcript.segments.length,
      subtitleLanguage: transcript.language,
      subtitleSource: transcript.source,
      clipCount: selectedClips.length,
      clips: selectedClips,
    }, { status: 202 });
  } catch (error) {
    console.error('ClipMaster analyze error:', error);
    return NextResponse.json({ message: 'Не удалось обработать запрос. Проверьте ссылку и повторите попытку.' }, { status: 400 });
  }
}
