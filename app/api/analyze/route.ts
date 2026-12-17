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

  // Paid/credit-based provider is only a fallback, never a hard dependency.
  if (process.env.SUPADATA_API_KEY) {
    try {
      return await fetchSupadataTranscript(videoId);
    } catch (error: any) {
      const detail = error?.message || 'Supadata недоступен.';
      throw new Error('Бесплатное получение субтитров напрямую из YouTube не сработало (' + youtubeError + '). Резервный Supadata также недоступен: ' + detail);
    }
  }

  throw new Error(youtubeError + ' Для этого ролика YouTube не предоставил публичную дорожку субтитров. Платный токен не требуется, но без доступной дорожки автоматическая расшифровка невозможна.');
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

    const timestampedTranscript = transcript.segments
      .map((segment) => '[' + formatTimestamp(segment.start_seconds) + '] ' + segment.text)
      .join('\n')
      .slice(0, 12000);

    const prompt = [
      'Ты редактор коротких видео. Проанализируй транскрипт с реальными временными отметками YouTube и выбери ' + count + ' наиболее сильных фрагментов для клипов целевой длительностью около ' + duration + ' секунд. Стиль: ' + style + '. Формат: ' + ratio + '.',
      'Правила: используй временные отметки в квадратных скобках как основу таймкодов; не выдумывай начало позже или раньше исходного видео; выбирай непрерывные интервалы с завершённой мыслью, сильным началом и концом; избегай обрыва фразы; не дублируй одни и те же моменты. Если точная длительность невозможна без обрыва мысли, выбери ближайший естественный интервал.',
      'Верни РОВНО один JSON-объект без Markdown, вступления, комментариев и текста до или после него. Формат строго такой: {"clips":[{"start_seconds":120,"end_seconds":150,"title":"Короткий заголовок","hook":"Зацепка","reason":"Почему момент интересен"}]}. Все значения start_seconds и end_seconds — числа, не строки. Нужно ровно ' + count + ' объектов, если в транскрипте хватает подходящих моментов. Не пиши рассуждения. Таймкоды — секунды от начала видео; каждый интервал должен подтверждаться фразами транскрипта.',
      'Транскрипт:',
      timestampedTranscript
    ].join('\n');

    const hordeKey = process.env.AI_HORDE_API_KEY || '0000000000';
    let hordeResponse: Response;
    try {
      hordeResponse = await fetchWithTimeout('https://aihorde.net/api/v2/generate/text/async', {
        method: 'POST',
        headers: {
          'apikey': hordeKey,
          'Client-Agent': 'ClipMasterAI:1.0:github.com/Trofiim/clip-master-ai-studio',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          prompt,
          params: {
            max_length: 2400,
            max_context_length: 8192,
            temperature: 0.1,
            rep_pen: 1.05,
          },
          context_fit: 'ignore',
          allow_downgrade: true,
        }),
      }, 15000);
    } catch {
      const message = 'Бесплатная очередь AI Horde сейчас не ответила. Повторите попытку немного позже.';
      await supabase.from('video_jobs').update({ status: 'failed', error_message: message }).eq('id', job.id);
      return NextResponse.json({ message, jobId: job.id }, { status: 503 });
    }

    let hordePayload: any = null;
    try { hordePayload = await hordeResponse.json(); } catch { /* handled below */ }
    if (!hordeResponse.ok || typeof hordePayload?.id !== 'string') {
      const detail = String(hordePayload?.message || hordePayload?.error || '').slice(0, 220);
      const message = hordeResponse.status === 429
        ? 'Бесплатная очередь AI Horde перегружена. Подождите и повторите попытку.'
        : hordeResponse.status === 403
          ? 'AI Horde не принял запрос в бесплатный лимит. Уменьшите число клипов или попробуйте позже.'
          : 'AI Horde не принял задачу.' + (detail ? ' ' + detail : '');
      await supabase.from('video_jobs').update({ status: 'failed', error_message: message }).eq('id', job.id);
      return NextResponse.json({ message, jobId: job.id }, { status: 503 });
    }

    const metadata = {
      timecodesFromCaptions: true,
      transcriptSegments: transcript.segments.length,
      transcriptLength: transcript.text.length,
      // Keep timestamped caption segments in job metadata so the cloud renderer
      // can burn subtitles into each selected clip without a second transcript API.
      captionSegments: transcript.segments.slice(0, 5000).map((segment) => ({
        text: String(segment.text || '').slice(0, 500),
        start_seconds: Math.max(0, Number(segment.start_seconds) || 0),
        duration_seconds: Math.max(0, Number(segment.duration_seconds) || 0),
      })),
      sourceStatus: 'awaiting_authorized_media',
      aiProvider: 'AI Horde',
      aiHordeRequestId: hordePayload.id,
      aiQueueMessage: String(hordePayload.message || ''),
    };

    const { error: updateError } = await supabase.from('video_jobs').update({
      status: 'analyzing',
      transcript_language: transcript.language,
      transcript_source: transcript.source,
      metadata,
    }).eq('id', job.id);

    if (updateError) {
      console.error('ClipMaster job queue update error:', updateError);
      return NextResponse.json({ message: 'AI принял задачу, но не удалось сохранить её состояние в облаке.', jobId: job.id }, { status: 500 });
    }

    return NextResponse.json({
      message: 'Субтитры получены через ' + transcript.source + '. Задание отправлено в бесплатную очередь AI Horde; результат появится в разделе «Мои задания».',
      jobId: job.id,
      videoId: id,
      status: 'analyzing',
      analysisPending: true,
      transcriptSegments: transcript.segments.length,
      subtitleLanguage: transcript.language,
      subtitleSource: transcript.source,
    }, { status: 202 });
  } catch (error) {
    console.error('ClipMaster analyze error:', error);
    return NextResponse.json({ message: 'Не удалось обработать запрос. Проверьте ссылку и повторите попытку.' }, { status: 400 });
  }
}
