import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';
export const maxDuration = 15;

export async function GET(
  req: Request,
  context: { params: Promise<{ clipId: string }> }
) {
  try {
    const authorization = req.headers.get('authorization') || '';
    const token = authorization.startsWith('Bearer ')
      ? authorization.slice(7).trim()
      : '';

    if (!token) {
      return NextResponse.json({ message: 'Требуется вход в аккаунт.' }, { status: 401 });
    }

    const url = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
    const key = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

    if (!url || !key) {
      return NextResponse.json({ message: 'Supabase не настроен.' }, { status: 503 });
    }

    const supabase = createClient(url, key, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: 'Bearer ' + token } },
    });

    const { data: auth, error: authError } = await supabase.auth.getUser(token);
    if (authError || !auth.user) {
      return NextResponse.json({ message: 'Сессия истекла. Войдите снова.' }, { status: 401 });
    }

    const { clipId } = await context.params;
    if (!/^[0-9a-f-]{36}$/i.test(clipId)) {
      return NextResponse.json({ message: 'Некорректный ID клипа.' }, { status: 400 });
    }

    const { data: clip, error: clipError } = await supabase
      .from('clips')
      .select('id,user_id,status,title,storage_path')
      .eq('id', clipId)
      .eq('user_id', auth.user.id)
      .single();

    if (clipError || !clip) {
      return NextResponse.json({ message: 'Клип не найден или нет доступа.' }, { status: 404 });
    }

    const path = String(clip.storage_path || '');
    if (
      clip.status !== 'ready' ||
      !path.startsWith(auth.user.id + '/') ||
      path.includes('..') ||
      !path.toLowerCase().endsWith('.mp4')
    ) {
      return NextResponse.json({ message: 'Готовый MP4 для этого клипа недоступен.' }, { status: 409 });
    }

    const safeTitle = String(clip.title || 'clip')
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .slice(0, 80) || 'clip';

    const { data: signed, error: signedError } = await supabase.storage
      .from('clipmaster-media')
      .createSignedUrl(path, 3600, { download: safeTitle + '.mp4' });

    if (signedError || !signed?.signedUrl) {
      console.error('ClipMaster signed URL error:', signedError);
      return NextResponse.json({ message: 'Не удалось создать временную ссылку на MP4.' }, { status: 502 });
    }

    return NextResponse.json({
      clipId: clip.id,
      title: clip.title,
      url: signed.signedUrl,
      expiresIn: 3600,
    }, {
      headers: { 'Cache-Control': 'no-store, private' },
    });
  } catch (error) {
    console.error('ClipMaster clip signed URL error:', error);
    return NextResponse.json({ message: 'Не удалось подготовить ссылку на клип.' }, { status: 500 });
  }
}
