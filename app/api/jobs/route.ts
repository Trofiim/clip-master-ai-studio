import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';
export const maxDuration = 30;

function parseClipResponse(raw: string, count: number) {
  const cleaned = raw.replace(/\x60{3}(?:json)?/gi, '').replace(/\x60{3}/g, '').trim();
  let parsed: any = null;

  // AI Horde workers sometimes add commentary before or after the JSON.
  // Scan balanced objects and accept the first valid object containing clips.
  for (let start = cleaned.indexOf('{'); start >= 0; start = cleaned.indexOf('{', start + 1)) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = start; i < cleaned.length; i++) {
      const ch = cleaned[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') inString = true;
      else if (ch === '{') depth++;
      else if (ch === '}') {
        depth--;
        if (depth === 0) {
          try {
            const candidate = JSON.parse(cleaned.slice(start, i + 1));
            if (Array.isArray(candidate?.clips)) {
              parsed = candidate;
              break;
            }
          } catch { /* continue scanning for the next complete JSON object */ }
          break;
        }
      }
    }
    if (parsed) break;
  }

  if (!parsed) {
    throw new Error('AI Horde не вернул корректный JSON со списком клипов. Ответ сохранён для диагностики.');
  }

  return parsed.clips.slice(0, count).map((clip: any) => ({
    start_seconds: Math.max(0, Number(clip?.start_seconds) || 0),
    end_seconds: Math.max(0, Number(clip?.end_seconds) || 0),
    title: String(clip?.title || 'Интересный момент').slice(0, 140),
    hook: String(clip?.hook || '').slice(0, 500),
    reason: String(clip?.reason || '').slice(0, 700),
  })).filter((clip: any) =>
    Number.isFinite(clip.start_seconds) &&
    Number.isFinite(clip.end_seconds) &&
    clip.end_seconds > clip.start_seconds &&
    clip.end_seconds - clip.start_seconds <= 240
  );
}

async function fetchHordeStatus(requestId: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7000);
  try {
    const response = await fetch('https://aihorde.net/api/v2/generate/text/status/' + encodeURIComponent(requestId), {
      headers: { 'Client-Agent': 'ClipMasterAI:1.0:github.com/Trofiim/clip-master-ai-studio' },
      cache: 'no-store',
      signal: controller.signal,
    });
    if (response.status === 404) return { expired: true };
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function GET(req: Request) {
  const authorization = req.headers.get('authorization') || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (!token) return NextResponse.json({ message: 'Требуется вход в аккаунт.' }, { status: 401 });

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!url || !key) return NextResponse.json({ message: 'Supabase не настроен.' }, { status: 503 });

  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: 'Bearer ' + token } },
  });

  const { data: authData, error: authError } = await supabase.auth.getUser(token);
  if (authError || !authData.user) return NextResponse.json({ message: 'Сессия истекла. Войдите снова.' }, { status: 401 });

  const selectQuery = 'id,user_id,source_url,source_video_id,source_type,status,source_storage_path,source_drive_file_id,requested_clip_count,target_duration_seconds,aspect_ratio,style,transcript_language,transcript_source,error_message,metadata,created_at,clips(id,clip_index,title,hook,reason,start_seconds,end_seconds,status,storage_path)';
  const { data: initialJobs, error: initialError } = await supabase
    .from('video_jobs')
    .select(selectQuery)
    .eq('user_id', authData.user.id)
    .order('created_at', { ascending: false })
    .limit(20);

  if (initialError) {
    console.error('ClipMaster jobs list error:', initialError);
    return NextResponse.json({ message: 'Не удалось загрузить историю заданий.' }, { status: 500 });
  }

  const pending = (initialJobs || []).filter((job: any) =>
    job.status === 'analyzing' &&
    job.metadata?.aiProvider === 'AI Horde' &&
    typeof job.metadata?.aiHordeRequestId === 'string'
  ).slice(0, 4);

  await Promise.all(pending.map(async (job: any) => {
    const result: any = await fetchHordeStatus(job.metadata.aiHordeRequestId);
    if (!result) return;

    if (result.expired || result.faulted) {
      const message = result.expired
        ? 'Задача истекла в бесплатной очереди AI Horde. Запустите анализ ещё раз.'
        : 'AI Horde не смог выполнить анализ. Попробуйте повторить задачу.';
      await supabase.from('video_jobs').update({ status: 'failed', error_message: message }).eq('id', job.id);
      return;
    }

    if (!result.done) return;
    const generation = Array.isArray(result.generations) ? result.generations.find((item: any) => item?.text && item?.state !== 'censored' && item?.state !== 'csam') : null;
    if (!generation?.text) {
      await supabase.from('video_jobs').update({
        status: 'failed',
        error_message: 'AI Horde завершил запрос без пригодного текста. Запустите анализ ещё раз.',
      }).eq('id', job.id);
      return;
    }

    let clips: ReturnType<typeof parseClipResponse>;
    try {
      clips = parseClipResponse(String(generation.text), Number(job.requested_clip_count) || 5);
    } catch (error: any) {
      const rawText = String(generation.text || '');
      const diagnostic = {
        ...(job.metadata || {}),
        aiModel: generation.model || null,
        aiWorker: generation.worker_name || null,
        aiResponseLength: rawText.length,
        // Keep only a short private diagnostic excerpt to identify non-JSON model replies.
        aiResponsePreview: rawText.slice(0, 600),
        aiParseError: String(error?.message || 'Не удалось разобрать результат AI Horde.').slice(0, 240),
        aiParseFailedAt: new Date().toISOString(),
      };
      await supabase.from('video_jobs').update({
        status: 'failed',
        error_message: error?.message || 'Не удалось разобрать результат AI Horde.',
        metadata: diagnostic,
      }).eq('id', job.id);
      return;
    }

    if (!clips.length) {
      await supabase.from('video_jobs').update({
        status: 'failed',
        error_message: 'AI не вернул подходящих фрагментов. Попробуйте другое видео.',
      }).eq('id', job.id);
      return;
    }

    const { error: clipSaveError } = await supabase.from('clips').insert(
      clips.map((clip: { start_seconds: number; end_seconds: number; title: string; hook: string; reason: string }, index: number) => ({
        job_id: job.id,
        user_id: job.user_id,
        clip_index: index + 1,
        title: clip.title,
        hook: clip.hook,
        reason: clip.reason,
        start_seconds: clip.start_seconds,
        end_seconds: clip.end_seconds,
        aspect_ratio: job.aspect_ratio,
        status: 'planned',
      }))
    );

    if (clipSaveError) {
      console.error('ClipMaster clip save error:', clipSaveError);
      await supabase.from('video_jobs').update({
        status: 'failed',
        error_message: 'Не удалось сохранить найденные клипы в облаке.',
      }).eq('id', job.id);
      return;
    }

    await supabase.from('video_jobs').update({
      status: 'awaiting_source',
      metadata: {
        ...(job.metadata || {}),
        aiModel: generation.model || null,
        aiWorker: generation.worker_name || null,
        analysisCompletedAt: new Date().toISOString(),
        clipCount: clips.length,
      },
    }).eq('id', job.id);

    // Start the cloud YouTube import as soon as AI has saved the clip timecodes.
    // If worker configuration/network is unavailable, the existing manual button remains available.
    const workerUrl = process.env.RENDER_WORKER_URL;
    const workerSecret = process.env.RENDER_WORKER_SECRET;
    if (workerUrl && workerSecret) {
      try {
        const importResponse = await fetch(workerUrl.replace(/\/+$/, '') + '/youtube', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Worker-Secret': workerSecret },
          body: JSON.stringify({ job_id: job.id, youtube_url: job.source_url }),
          signal: AbortSignal.timeout(20000),
        });
        if (!importResponse.ok) {
          console.error('ClipMaster automatic YouTube import rejected:', importResponse.status);
        }
      } catch (importError) {
        console.error('ClipMaster automatic YouTube import failed:', importError);
      }
    }
  }));

  // Retry YouTube imports that were left awaiting_source after a cold-start/network timeout.
  // The worker accepts this state and changes it to processing only after it receives the request.
  const waitingForYoutubeImport = (initialJobs || []).filter((job: any) => {
    if (job.status !== 'awaiting_source' || job.source_type !== 'youtube' || job.source_storage_path) return false;
    if (!Array.isArray(job.clips) || job.clips.length === 0) return false;
    const lastAttempt = Date.parse(String(job.metadata?._workerImportLastAttemptAt || ''));
    return !Number.isFinite(lastAttempt) || Date.now() - lastAttempt >= 30000;
  }).slice(0, 4);

  await Promise.all(waitingForYoutubeImport.map(async (job: any) => {
    const workerUrl = process.env.RENDER_WORKER_URL;
    const workerSecret = process.env.RENDER_WORKER_SECRET;
    if (!workerUrl || !workerSecret) return;

    const metadata = { ...(job.metadata || {}), _workerImportLastAttemptAt: new Date().toISOString() };
    const { error: markError } = await supabase.from('video_jobs')
      .update({ metadata })
      .eq('id', job.id)
      .eq('user_id', authData.user.id)
      .eq('status', 'awaiting_source');
    if (markError) {
      console.error('ClipMaster YouTube retry marker failed:', markError);
      return;
    }

    try {
      const response = await fetch(workerUrl.replace(/\\/+$/, '') + '/youtube', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Worker-Secret': workerSecret },
        body: JSON.stringify({ job_id: job.id, youtube_url: job.source_url }),
        signal: AbortSignal.timeout(20000),
      });
      if (!response.ok && response.status !== 409) {
        console.error('ClipMaster YouTube retry rejected:', response.status);
      }
    } catch (error) {
      console.error('ClipMaster YouTube retry failed:', error);
    }
  }));

  const { data, error } = await supabase
    .from('video_jobs')
    .select(selectQuery)
    .eq('user_id', authData.user.id)
    .order('created_at', { ascending: false })
    .limit(20);

  if (error) {
    console.error('ClipMaster jobs refresh error:', error);
    return NextResponse.json({ message: 'Не удалось обновить историю заданий.' }, { status: 500 });
  }

  const enrichedJobs = await Promise.all((data || []).map(async (job: any) => ({
    ...job,
    clips: await Promise.all((job.clips || []).map(async (clip: any) => {
      if (!clip.storage_path || !String(clip.storage_path).startsWith(authData.user.id + '/') || !String(clip.storage_path).toLowerCase().endsWith('.mp4')) return clip;
      try {
        const { data: signed } = await supabase.storage.from('clipmaster-media').createSignedUrl(
          clip.storage_path, 3600,
          { download: clip.title ? clip.title.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80) + '.mp4' : true }
        );
        return { ...clip, download_url: signed?.signedUrl || null };
      } catch {
        return { ...clip, download_url: null };
      }
    })),
  })));
  return NextResponse.json({ jobs: enrichedJobs });
}
