import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';

export async function PATCH(req: Request) {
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
    const clipId = String(body?.clipId || '');
    const title = String(body?.title || '').trim().slice(0, 140);
    const start = Number(body?.startSeconds);
    const end = Number(body?.endSeconds);
    if (!/^[0-9a-f-]{36}$/i.test(jobId) || !/^[0-9a-f-]{36}$/i.test(clipId)) {
      return NextResponse.json({ message: 'Некорректный ID клипа или задания.' }, { status: 400 });
    }
    if (!title || !Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start || end - start > 240) {
      return NextResponse.json({ message: 'Проверьте название и таймкоды: длительность должна быть от 0 до 240 секунд.' }, { status: 400 });
    }

    const { data: job, error: jobError } = await supabase.from('video_jobs')
      .select('id,status').eq('id', jobId).eq('user_id', auth.user.id).single();
    if (jobError || !job) return NextResponse.json({ message: 'Задание не найдено.' }, { status: 404 });
    if (!['awaiting_source', 'failed'].includes(job.status)) {
      return NextResponse.json({ message: 'Редактировать клипы можно до начала рендеринга.' }, { status: 409 });
    }

    const { data: clip, error: clipError } = await supabase.from('clips')
      .update({ title, start_seconds: start, end_seconds: end })
      .eq('id', clipId).eq('job_id', jobId).eq('user_id', auth.user.id)
      .select('id,title,start_seconds,end_seconds').single();
    if (clipError || !clip) return NextResponse.json({ message: 'Не удалось сохранить клип. Проверьте, что он принадлежит этому заданию.' }, { status: 500 });

    return NextResponse.json({ message: 'Изменения клипа сохранены.', clip });
  } catch (error) {
    console.error('ClipMaster clip update error:', error);
    return NextResponse.json({ message: 'Ошибка сохранения клипа.' }, { status: 500 });
  }
}
