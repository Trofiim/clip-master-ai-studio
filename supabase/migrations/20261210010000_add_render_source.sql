alter table public.video_jobs
  add column if not exists source_storage_path text;

comment on column public.video_jobs.source_storage_path is
  'Private Storage path for a user-provided or otherwise authorized source video used by the renderer';
