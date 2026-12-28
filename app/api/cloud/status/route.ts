import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';
export const maxDuration = 10;

export async function GET(req: Request) {
  const authorization = req.headers.get('authorization') || '';
  const token = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  if (!token) return NextResponse.json({ message: 'Требуется вход в ClipMaster.' }, { status: 401 });

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL;
  const supabaseKey = process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseKey) {
    return NextResponse.json({ message: 'Supabase не настроен.', service: 'clipmaster-cloud' }, { status: 503 });
  }

  const supabase = createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { headers: { Authorization: 'Bearer ' + token } },
  });
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user) return NextResponse.json({ message: 'Сессия истекла. Войдите снова.' }, { status: 401 });

  const workerUrl = (process.env.RENDER_WORKER_URL || '').replace(/\/+$/, '');
  let worker: 'online' | 'offline' | 'not_configured' = 'not_configured';
  if (workerUrl) {
    try {
      const response = await fetch(workerUrl + '/health', {
        cache: 'no-store',
        signal: AbortSignal.timeout(3500),
      });
      if (response.ok) {
        const payload = await response.json().catch(() => ({}));
        worker = payload?.ok === true ? 'online' : 'offline';
      } else {
        worker = 'offline';
      }
    } catch {
      worker = 'offline';
    }
  }

  const { data: accounts, error: accountError } = await supabase
    .from('connected_accounts')
    .select('platform,connection_status')
    .eq('user_id', data.user.id);

  const connectedAccounts = accountError ? [] : (accounts || [])
    .filter((account: any) => account.connection_status === 'connected')
    .map((account: any) => account.platform);

  return NextResponse.json({
    service: 'clipmaster-cloud',
    mode: 'autonomous-cloud-target',
    user: 'authenticated',
    analysis: {
      provider: 'ClipMaster built-in transcript segment selector',
      mode: 'no-paid-ai-api',
      apiKeyRequired: false,
      availability: 'depends_on_accessible_caption_tracks',
    },
    queue: {
      provider: 'Supabase Postgres',
      durableJobRecords: true,
      browserMustStayOpen: false,
      arbitraryBatchSize: 'queued_as_capacity_allows',
    },
    storage: {
      provider: 'Supabase Storage',
      configured: true,
      bucket: 'clipmaster-media',
    },
    renderer: {
      provider: 'ClipMaster FFmpeg Worker',
      status: worker,
      mode: 'background_worker',
      freeTierCapacity: 'limited_and_not_guaranteed',
    },
    source: {
      youtubeLinkAnalysis: 'supported_when_transcript_is_accessible',
      mediaImport: 'authorized_direct_video_url_only',
      youtubeMediaDownload: 'disabled_until_permissioned_provider_exists',
    },
    publishing: {
      automaticPublishingImplemented: false,
      supportedTargets: ['youtube_shorts', 'tiktok'],
      connectedAccounts,
      connectionLookupAvailable: !accountError,
    },
    billing: {
      requiredPaidApiKeys: false,
      caveat: 'Free cloud plans have compute, uptime, bandwidth and storage quotas; unlimited throughput is not guaranteed.',
    },
  });
}
