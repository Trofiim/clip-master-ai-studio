import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';

function extractDriveFileId(input: string): string {
  let url: URL;
  try { url = new URL(input); } catch { return ''; }
  const host = url.hostname.toLowerCase();
  if (!['drive.google.com', 'docs.google.com'].includes(host)) return '';
  let id = url.searchParams.get('id') || '';
  if (!id) {
    const match = url.pathname.match(/\/file\/d\/([A-Za-z0-9_-]+)/);
    if (match) id = match[1];
  }
  return /^[A-Za-z0-9_-]{10,128}$/.test(id) ? id : '';
}

export async function POST(req: Request) {
  try {
    const authorization = req.headers.get('authorization') || '';
    const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
    if (!token) return NextResponse.json({ message: 'Войдите в аккаунт.' }, { status: 401 });
    const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
    const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if (!url || !key) return NextResponse.json({ message: 'Supabase не настроен.' }, { status: 503 });
    const sb = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: 'Bearer ' + token } },
    });
    const { data: auth, error: authError } = await sb.auth.getUser(token);
    if (authError || !auth.user) return NextResponse.json({ message: 'Сессия истекла.' }, { status: 401 });
    const body = await req.json();
    const jobId = String(body?.jobId || '');
    const driveFileId = extractDriveFileId(String(body?.driveUrl || '').trim());
    if (!/^[0-9a-f-]{36}$/i.test(jobId)) return NextResponse.json({ message: 'Некорректный ID задания.' }, { status: 400 });
    if (!driveFileId) return NextResponse.json({ message: 'Нужна обычная ссылка Google Drive на файл.' }, { status: 400 });
    const { data: job, error } = await sb.from('video_jobs').select('id,status').eq('id', jobId).eq('user_id', auth.user.id).single();
    if (error || !job) return NextResponse.json({ message: 'Задание не найдено.' }, { status: 404 });
    if (!['awaiting_source', 'failed'].includes(job.status)) return NextResponse.json({ message: 'Источник нельзя изменить в текущем статусе задания.' }, { status: 409 });
    const { error: updateError } = await sb.from('video_jobs').update({
      source_drive_file_id: driveFileId,
      source_storage_path: null,
      status: 'awaiting_source',
      error_message: null
    }).eq('id', jobId).eq('user_id', auth.user.id);
    if (updateError) return NextResponse.json({ message: 'Не удалось сохранить Google Drive.' }, { status: 500 });
    return NextResponse.json({ message: 'Google Drive подключён. Теперь можно запустить облачный монтаж.', driveFileId });
  } catch (error) {
    console.error(error);
    return NextResponse.json({ message: 'Ошибка подключения Google Drive.' }, { status: 500 });
  }
}
