import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';
export const maxDuration = 30;

export async function POST(req: Request) {
  try {
    const authz = req.headers.get('authorization') || '';
    const token = authz.startsWith('Bearer ') ? authz.slice(7).trim() : '';
    if (!token) return NextResponse.json({ message: 'Войдите в аккаунт.' }, { status: 401 });

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
    const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!supabaseUrl || !supabaseKey) return NextResponse.json({ message: 'Supabase не настроен.' }, { status: 503 });

    const sb = createClient(supabaseUrl, supabaseKey, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: 'Bearer ' + token } }
    });
    const { data: auth, error: authError } = await sb.auth.getUser(token);
    if (authError || !auth.user) return NextResponse.json({ message: 'Сессия истекла.' }, { status: 401 });

    const body = await req.json();
    const jobId = String(body?.jobId || '');
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) return NextResponse.json({ message: 'Некорректный ID задания.' }, { status: 400 });

    const { data: job, error } = await sb.from('video_jobs')
      .select('id,status,source_url,source_storage_path')
      .eq('id', jobId)
      .eq('user_id', auth.user.id)
      .single();
    if (error || !job) return NextResponse.json({ message: 'Задание не найдено.' }, { status: 404 });
    if (!['awaiting_source', 'failed'].includes(job.status)) {
      return NextResponse.json({ message: 'Задание уже обрабатывается или завершено.' }, { status: 409 });
    }

    if (job.source_storage_path && job.source_storage_path.startsWith(auth.user.id + '/')) {
      if (job.status === 'failed') {
        const { error: restoreError } = await sb.from('video_jobs')
          .update({ status: 'awaiting_source', error_message: null })
          .eq('id', jobId)
          .eq('user_id', auth.user.id)
          .eq('status', 'failed');
        if (restoreError) {
          return NextResponse.json({ message: 'Исходник уже сохранён, но не удалось восстановить состояние задания.' }, { status: 500 });
        }
      }
      return NextResponse.json({
        message: 'Исходное видео уже сохранено в облаке. Добавьте или проверьте фрагменты в редакторе и нажмите «Запустить монтаж».',
        jobId,
        status: 'awaiting_source'
      }, { status: 200 });
    }

    let source: URL;
    try { source = new URL(job.source_url); } catch {
      return NextResponse.json({ message: 'В задании не найдена ссылка YouTube.' }, { status: 400 });
    }
    const host = (source.hostname || '').toLowerCase();
    if (!['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtube-nocookie.com', 'www.youtube-nocookie.com', 'youtu.be', 'www.youtu.be'].includes(host)) {
      return NextResponse.json({ message: 'В задании должна быть обычная ссылка YouTube.' }, { status: 400 });
    }

    const worker = process.env.RENDER_WORKER_URL;
    const secret = process.env.RENDER_WORKER_SECRET;
    if (!worker || !secret) return NextResponse.json({ message: 'Облачный обработчик ещё не настроен.' }, { status: 503 });

    try {
      const response = await fetch(worker.replace(/\/$/, '') + '/youtube', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Worker-Secret': secret },
        body: JSON.stringify({ job_id: jobId, youtube_url: job.source_url }),
        signal: AbortSignal.timeout(20000)
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) {
        const message = typeof result?.detail === 'string' ? result.detail : 'Облачный обработчик отклонил запрос.';
        return NextResponse.json({ message }, { status: response.status });
      }
      return NextResponse.json({
        message: 'Запрос принят. Видео будет сохранено в облачную библиотеку. После загрузки проверьте фрагменты и отдельно запустите монтаж.',
        jobId,
        status: 'processing'
      }, { status: 202 });
    } catch {
      return NextResponse.json({ message: 'Не удалось связаться с облачным обработчиком. Попробуйте позже.' }, { status: 503 });
    }
  } catch (error) {
    console.error('ClipMaster YouTube import error:', error);
    return NextResponse.json({ message: 'Ошибка запуска импорта YouTube.' }, { status: 500 });
  }
}
