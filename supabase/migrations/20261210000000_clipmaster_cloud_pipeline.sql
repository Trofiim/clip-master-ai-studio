-- ClipMaster AI cloud workflow foundation
create extension if not exists pgcrypto;
create table if not exists public.video_jobs (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
 source_url text not null, source_video_id text, source_type text not null default 'youtube' check(source_type in ('youtube','user_upload','authorized_url')),
 status text not null default 'queued' check(status in ('queued','reading_captions','analyzing','awaiting_source','processing','ready','failed','cancelled')),
 requested_clip_count integer not null default 5 check(requested_clip_count between 1 and 20),
 target_duration_seconds integer not null default 30 check(target_duration_seconds between 10 and 180),
 aspect_ratio text not null default '9:16' check(aspect_ratio in ('9:16','1:1','16:9')),
 style text not null default 'Динамичный', source_title text, source_duration_seconds numeric(12,3),
 transcript_language text, transcript_source text, error_message text, metadata jsonb not null default '{}'::jsonb,
 created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create table if not exists public.clips (
 id uuid primary key default gen_random_uuid(), job_id uuid not null references public.video_jobs(id) on delete cascade,
 user_id uuid not null references auth.users(id) on delete cascade, clip_index integer not null check(clip_index between 1 and 20),
 title text not null default 'Новый клип', hook text, reason text,
 start_seconds numeric(12,3) not null check(start_seconds >= 0), end_seconds numeric(12,3) not null check(end_seconds > start_seconds),
 aspect_ratio text not null default '9:16' check(aspect_ratio in ('9:16','1:1','16:9')),
 status text not null default 'planned' check(status in ('planned','rendering','ready','failed','published')),
 storage_path text, thumbnail_path text, duration_seconds numeric(12,3) generated always as(end_seconds-start_seconds) stored,
 created_at timestamptz not null default now(), updated_at timestamptz not null default now(), unique(job_id,clip_index)
);
create table if not exists public.connected_accounts (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
 platform text not null check(platform in ('youtube','tiktok','instagram')), provider_account_id text, account_label text,
 scopes text[] not null default '{}', connection_status text not null default 'pending' check(connection_status in ('pending','connected','expired','revoked','error')),
 connected_at timestamptz, last_error text, created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
 unique(user_id,platform,provider_account_id)
);
create table if not exists public.publication_jobs (
 id uuid primary key default gen_random_uuid(), user_id uuid not null references auth.users(id) on delete cascade,
 clip_id uuid not null references public.clips(id) on delete cascade, connected_account_id uuid references public.connected_accounts(id) on delete set null,
 platform text not null check(platform in ('youtube','tiktok','instagram')),
 status text not null default 'queued' check(status in ('queued','uploading','published','failed','cancelled')),
 caption text, platform_post_id text, published_url text, error_message text, scheduled_at timestamptz, published_at timestamptz,
 created_at timestamptz not null default now(), updated_at timestamptz not null default now()
);
create index if not exists video_jobs_user_created_idx on public.video_jobs(user_id,created_at desc);
create index if not exists video_jobs_status_created_idx on public.video_jobs(status,created_at);
create index if not exists clips_user_created_idx on public.clips(user_id,created_at desc);
create index if not exists clips_job_idx on public.clips(job_id);
create index if not exists publication_jobs_user_created_idx on public.publication_jobs(user_id,created_at desc);
create index if not exists publication_jobs_status_idx on public.publication_jobs(status,created_at);
create or replace function public.clipmaster_set_updated_at() returns trigger language plpgsql set search_path='' as $$
begin new.updated_at=now(); return new; end;
$$;
revoke all on function public.clipmaster_set_updated_at() from public,anon,authenticated;
drop trigger if exists video_jobs_updated_at on public.video_jobs;
create trigger video_jobs_updated_at before update on public.video_jobs for each row execute function public.clipmaster_set_updated_at();
drop trigger if exists clips_updated_at on public.clips;
create trigger clips_updated_at before update on public.clips for each row execute function public.clipmaster_set_updated_at();
drop trigger if exists connected_accounts_updated_at on public.connected_accounts;
create trigger connected_accounts_updated_at before update on public.connected_accounts for each row execute function public.clipmaster_set_updated_at();
drop trigger if exists publication_jobs_updated_at on public.publication_jobs;
create trigger publication_jobs_updated_at before update on public.publication_jobs for each row execute function public.clipmaster_set_updated_at();
alter table public.video_jobs enable row level security;
alter table public.clips enable row level security;
alter table public.connected_accounts enable row level security;
alter table public.publication_jobs enable row level security;
drop policy if exists "Users manage their own video jobs" on public.video_jobs;
create policy "Users manage their own video jobs" on public.video_jobs for all to authenticated using((select auth.uid())=user_id) with check((select auth.uid())=user_id);
drop policy if exists "Users manage their own clips" on public.clips;
create policy "Users manage their own clips" on public.clips for all to authenticated using((select auth.uid())=user_id) with check((select auth.uid())=user_id);
drop policy if exists "Users manage their own connected accounts" on public.connected_accounts;
create policy "Users manage their own connected accounts" on public.connected_accounts for all to authenticated using((select auth.uid())=user_id) with check((select auth.uid())=user_id);
drop policy if exists "Users manage their own publication jobs" on public.publication_jobs;
create policy "Users manage their own publication jobs" on public.publication_jobs for all to authenticated using((select auth.uid())=user_id) with check((select auth.uid())=user_id);
grant usage on schema public to authenticated;
revoke all on table public.video_jobs,public.clips,public.connected_accounts,public.publication_jobs from anon;
grant select,insert,update,delete on public.video_jobs,public.clips,public.connected_accounts,public.publication_jobs to authenticated;
insert into storage.buckets(id,name,public,file_size_limit,allowed_mime_types)
values('clipmaster-media','clipmaster-media',false,52428800,array['video/mp4','video/webm','image/jpeg','image/png'])
on conflict(id) do update set public=false,file_size_limit=52428800,allowed_mime_types=excluded.allowed_mime_types;
drop policy if exists "Users read their own ClipMaster media" on storage.objects;
create policy "Users read their own ClipMaster media" on storage.objects for select to authenticated using(bucket_id='clipmaster-media' and (storage.foldername(name))[1]=(select auth.uid())::text);
drop policy if exists "Users upload their own ClipMaster media" on storage.objects;
create policy "Users upload their own ClipMaster media" on storage.objects for insert to authenticated with check(bucket_id='clipmaster-media' and (storage.foldername(name))[1]=(select auth.uid())::text);
drop policy if exists "Users update their own ClipMaster media" on storage.objects;
create policy "Users update their own ClipMaster media" on storage.objects for update to authenticated using(bucket_id='clipmaster-media' and (storage.foldername(name))[1]=(select auth.uid())::text) with check(bucket_id='clipmaster-media' and (storage.foldername(name))[1]=(select auth.uid())::text);
drop policy if exists "Users delete their own ClipMaster media" on storage.objects;
create policy "Users delete their own ClipMaster media" on storage.objects for delete to authenticated using(bucket_id='clipmaster-media' and (storage.foldername(name))[1]=(select auth.uid())::text);
do $
begin
  if to_regprocedure('public.rls_auto_enable()') is not null then
    execute 'revoke all on function public.rls_auto_enable() from public, anon, authenticated';
  end if;
end;
$;
