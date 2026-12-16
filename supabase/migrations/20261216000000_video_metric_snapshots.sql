create table if not exists public.video_metric_snapshots (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  video_id text not null,
  video_url text not null,
  title text not null,
  channel text,
  niche text,
  region text,
  views bigint not null default 0 check (views >= 0),
  likes bigint not null default 0 check (likes >= 0),
  comments bigint not null default 0 check (comments >= 0),
  captured_at timestamptz not null default now()
);

create index if not exists video_metric_snapshots_user_video_time_idx
  on public.video_metric_snapshots(user_id, video_id, captured_at desc);

create index if not exists video_metric_snapshots_user_time_idx
  on public.video_metric_snapshots(user_id, captured_at desc);

alter table public.video_metric_snapshots enable row level security;

drop policy if exists "Users read their own video metric snapshots" on public.video_metric_snapshots;
create policy "Users read their own video metric snapshots"
  on public.video_metric_snapshots for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Users insert their own video metric snapshots" on public.video_metric_snapshots;
create policy "Users insert their own video metric snapshots"
  on public.video_metric_snapshots for insert to authenticated
  with check ((select auth.uid()) = user_id);

grant select, insert on public.video_metric_snapshots to authenticated;
revoke all on public.video_metric_snapshots from anon;
