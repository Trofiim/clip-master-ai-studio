import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';
export const maxDuration = 30;

export async function POST(req: Request) {
  try {
    const authorization = req.headers.get('authorization') || '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
    if (!token) return NextResponse.json({ message: 'Войдите в аккаунт.' }, { status: 401 });

    const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
    const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !key) return NextResponse.json({ message: 'Supabase не настроен.' }, { status: 503 });

    const supabase = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: 'Bearer ' + token } },
    });

    const { data: auth, error: authError } = await supabase.auth.getUser(token);
    if (authError || !auth.user) return NextResponse.json({ message: 'Сессия истекла.' }, { status: 401 });

    const body = await req.json();
    const jobId = String(body?.jobId || '');
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) {
      return NextResponse.json({ message: 'Некорректный ID задания.' }, { status: 400 });
    }

    const { data: job, error: jobError } = await supabase
      .from('video_jobs')
      .select('id,user_id,status,source_storage_path,source_drive_file_id')
      .eq('id', jobId)
      .eq('user_id', auth.user.id)
      .single();

    if (jobError || !job) return NextResponse.json({ message: 'Задание не найдено.' }, { status: 404 });

    if (!((job.source_storage_path && job.source_storage_path.startsWith(auth.user.id + '/')) || job.source_drive_file_id)) {
      return NextResponse.json({ message: 'Сначала сохраните исходное видео в облачную библиотеку.' }, { status: 400 });
    }

    if (!['awaiting_source', 'failed'].includes(job.status)) {
      return NextResponse.json({ message: 'Задание уже обрабатывается или завершено.' }, { status: 409 });
    }

    const { data: clips, error: clipsError } = await supabase
      .from('clips')
      .select('id')
      .eq('job_id', jobId)
      .eq('user_id', auth.user.id)
      .limit(20);

    if (clipsError) return NextResponse.json({ message: 'Не удалось проверить список фрагментов.' }, { status: 500 });
    if (!clips || clips.length === 0) {
      return NextResponse.json({ message: 'Сначала добавьте хотя бы один фрагмент и сохраните его таймкоды.' }, { status: 400 });
    }

    const worker = process.env.RENDER_WORKER_URL;
    const secret = process.env.RENDER_WORKER_SECRET;
    if (!worker || !secret) {
      return NextResponse.json({
        message: 'FFmpeg-воркер ещё не развёрнут. Нужен запуск сервиса из папки worker и настройка RENDER_WORKER_URL и RENDER_WORKER_SECRET в Vercel.',
      }, { status: 503 });
    }

    // Claim the job atomically. Two browser requests must not enqueue the same render.
    const { data: claimed, error: claimError } = await supabase
      .from('video_jobs')
      .update({ status: 'processing', error_message: null })
      .eq('id', jobId)
      .eq('user_id', auth.user.id)
      .eq('status', job.status)
      .select('id')
      .maybeSingle();

    if (claimError) {
      return NextResponse.json({ message: 'Не удалось поставить задание в очередь.' }, { status: 500 });
    }
    if (!claimed) {
      return NextResponse.json({ message: 'Монтаж уже был запущен в другом запросе. Обновите историю заданий.' }, { status: 409 });
    }

    try {
      const response = await fetch(worker.replace(/\/$/, '') + '/render', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Worker-Secret': secret },
        body: JSON.stringify({ job_id: jobId }),
        signal: AbortSignal.timeout(20000),
      });

      if (!response.ok) {
        // Keep processing state: the worker recovery loop can safely retry it.
        return NextResponse.json({
          message: 'Задание сохранено в очереди. Облачный обработчик пока не подтвердил запуск; он попробует восстановить задачу автоматически.',
          jobId,
          status: 'processing',
        }, { status: 202 });
      }

      return NextResponse.json({
        message: 'Задание принято облачным FFmpeg. Статус обновится в истории.',
        jobId,
        status: 'processing',
      }, { status: 202 });
    } catch {
      // Do not roll back: the worker may have accepted the request before the connection timed out.
      // Its recovery loop uses the durable processing state to resume the job.
      return NextResponse.json({
        message: 'Задание сохранено в очереди. Связь с обработчиком прервалась, он попробует восстановить задачу автоматически.',
        jobId,
        status: 'processing',
      }, { status: 202 });
    }
  } catch (error) {
    console.error('ClipMaster render request error:', error);
    return NextResponse.json({ message: 'Ошибка запуска облачного монтажа.' }, { status: 500 });
  }
}
