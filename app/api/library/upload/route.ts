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
    if (authError || !auth.user) return NextResponse.json({ message: 'Сессия истекла. Войдите снова.' }, { status: 401 });

    const body = await req.json();
    const path = String(body?.path || '');
    const fileName = String(body?.fileName || 'video').slice(0, 180);
    const mimeType = String(body?.mimeType || '').toLowerCase();
    const size = Number(body?.size || 0);
    const allowed = ['video/mp4', 'video/webm', 'video/quicktime'];
    if (!path || path.length > 500 || !path.startsWith(auth.user.id + '/') || path.includes('..')) {
      return NextResponse.json({ message: 'Недопустимый путь файла.' }, { status: 400 });
    }
    if (!allowed.includes(mimeType) || !Number.isFinite(size) || size <= 0 || size > 50 * 1024 * 1024) {
      return NextResponse.json({ message: 'Поддерживаются MP4, MOV и WebM размером до 50 МБ.' }, { status: 400 });
    }

    const { data: file, error: fileError } = await supabase.storage.from('clipmaster-media').download(path);
    if (fileError || !file) return NextResponse.json({ message: 'Файл не найден в вашем приватном облачном хранилище.' }, { status: 404 });
    if (file.size !== size || file.size > 50 * 1024 * 1024) {
      return NextResponse.json({ message: 'Размер загруженного файла не совпадает с заявленным.' }, { status: 400 });
    }

    const count = Math.max(1, Math.min(20, Number(body?.count) || 5));
    const duration = Math.max(15, Math.min(90, Number(body?.duration) || 30));
    const ratio = ['9:16', '1:1', '16:9'].includes(String(body?.ratio)) ? String(body.ratio) : '9:16';
    const style = String(body?.style || 'Динамичный').slice(0, 80);

    const { data: job, error } = await supabase.from('video_jobs').insert({
      user_id: auth.user.id,
      source_url: 'upload://' + path,
      source_type: 'user_upload',
      source_storage_path: path,
      status: 'awaiting_source',
      requested_clip_count: count,
      target_duration_seconds: duration,
      aspect_ratio: ratio,
      style,
      source_title: fileName,
      metadata: { sourceKind: 'device_upload', originalFileName: fileName, mimeType, fileSize: size, analysisStatus: 'transcription_not_connected' },
    }).select('id').single();

    if (error || !job) {
      console.error('ClipMaster library upload record error:', error);
      return NextResponse.json({ message: 'Файл загружен, но запись в библиотеке не сохранилась. Можно повторить создание записи.' }, { status: 500 });
    }
    return NextResponse.json({ message: 'Файл сохранён в приватной облачной библиотеке.', jobId: job.id, status: 'awaiting_source' }, { status: 201 });
  } catch (error) {
    console.error('ClipMaster library upload error:', error);
    return NextResponse.json({ message: 'Не удалось сохранить файл в библиотеке.' }, { status: 500 });
  }
}
