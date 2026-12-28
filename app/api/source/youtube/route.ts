import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';
export const maxDuration = 10;

export async function POST(req: Request) {
  const authorization = req.headers.get('authorization') || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (!token) return NextResponse.json({ message: 'Войдите в аккаунт.' }, { status: 401 });

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseKey) return NextResponse.json({ message: 'Supabase не настроен.' }, { status: 503 });

  const supabase = createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: 'Bearer ' + token } },
  });
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) return NextResponse.json({ message: 'Сессия истекла.' }, { status: 401 });

  return NextResponse.json({
    message: 'Автоматический импорт видеопотока YouTube отключён: обычная ссылка не является MP4-файлом. Для монтажа требуется разрешённый исходный видеофайл или прямой HTTPS URL, контролируемый правообладателем. Обход ограничений YouTube не используется.',
    status: 'awaiting_authorized_source',
  }, { status: 410 });
}
