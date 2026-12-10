import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';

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
  const { data: authData, error: authError } = await supabase.auth.getUser();
  if (authError || !authData.user) return NextResponse.json({ message: 'Сессия истекла. Войдите снова.' }, { status: 401 });

  const { data, error } = await supabase
    .from('video_jobs')
    .select('id,source_url,source_video_id,status,requested_clip_count,target_duration_seconds,aspect_ratio,style,transcript_language,transcript_source,error_message,created_at,clips(id,clip_index,title,hook,reason,start_seconds,end_seconds,status)')
    .eq('user_id', authData.user.id)
    .order('created_at', { ascending: false })
    .limit(20);

  if (error) {
    console.error('ClipMaster jobs list error:', error);
    return NextResponse.json({ message: 'Не удалось загрузить историю заданий.' }, { status: 500 });
  }
  return NextResponse.json({ jobs: data || [] });
}
