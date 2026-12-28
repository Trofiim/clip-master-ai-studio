# ClipMaster AI — autonomous cloud service

## Product contract

ClipMaster AI is intended to be a free, autonomous, cloud-hosted application. The user submits one or more ordinary YouTube URLs; after submission, the cloud service must continue without the browser or the user's computer staying open.

There is no fixed daily link limit in the product design. Jobs enter a durable queue and are processed as capacity becomes available. The acceptance criterion is that every accepted job reaches a verified result or a clearly explained terminal state; a job must never silently disappear.

The intended end-to-end flow is:
1. Accept a batch of YouTube URLs and create one durable job per valid URL.
2. Retrieve an authorized transcript/caption track and source-media input.
3. Select semantically complete moments with a strong opening, sufficient context, a complete point/story, and a natural ending.
4. Split stories longer than three minutes at meaningful boundaries into numbered parts. Add “Продолжение в следующей части” to non-final parts.
5. Render vertical 9:16 H.264/AAC MP4 clips with compact, bold, modern captions in the lower third, 1–2 lines, white text and a restrained keyword accent.
6. Validate every MP4 with ffprobe and a full decode; upload it to private cloud storage before marking it ready.
7. Automatically publish ready clips to the user's connected YouTube Shorts and TikTok accounts through official platform APIs, subject to valid OAuth authorization, platform eligibility, and user-enabled auto-publishing. Instagram is not in scope.
8. Persist publication IDs/URLs and report every success or failure. Retry transient errors safely without duplicate uploads.

No manual MP4 download/upload, local installation, terminal, Colab, or browser-open polling is part of the target workflow.

## Clip selection and output rules

- Content-led selection; no forced fixed clip count or fixed duration.
- Prefer complete thoughts, stories and arguments over abrupt cuts.
- A long story may be split into sequential parts with meaningful boundaries.
- Captions: compact, bold, modern, lower third, 1–2 lines; no oversized panel or full-screen captions.
- Output baseline: 720x1280, 9:16, MP4, H.264 video, AAC audio.
- Never mark a clip ready before media validation and cloud upload both succeed.
- Keep source and output media private and scoped to the authenticated user.

## Autonomous architecture

- Next.js/Vercel: authenticated submission, dashboard, OAuth callbacks, API orchestration.
- Supabase Postgres: durable job queue, per-stage states, attempt counts, leases, idempotency keys, connected-account metadata, publication queue.
- Supabase Storage: private source/output media.
- Render worker or another genuinely free cloud worker: continuous background processing, FFmpeg rendering, validation, recovery after restart.
- Open-source transcript/selection/rendering components wherever practical; no paid per-video credits or paid AI API by default.
- Official YouTube and TikTok OAuth/upload APIs for publication. Store refresh tokens only in server-side secret storage; never expose them to the browser.

A background worker must own progress. The browser only submits work and displays persisted status; it must not be required to keep jobs moving.

## Non-negotiable source-media boundary

A YouTube URL is not itself a direct media-file URL. YouTube Data API does not provide a general video-download endpoint. The project has observed cloud-IP 403 / LOGIN_REQUIRED responses. Do not bypass YouTube access controls or use cookies, proxies, PO tokens, alternate clients, screen recording, mirror sites, or private endpoints.

The source stage can proceed only through a documented, permissioned source provider or an authorized source-media URL controlled by the rights holder. Any integration must explicitly permit server-side media processing. If no such provider is available, the job must report awaiting_authorized_source; do not pretend that the MP4 was created.

## Free-tier reality

The application must be designed to avoid paid AI credits and paid per-video services. However, free cloud plans have CPU, memory, uptime, queue, bandwidth, and storage quotas. They cannot guarantee unlimited throughput or permanent storage. The queue may grow and drain as resources become available; the service must expose resource/provider limits instead of silently dropping jobs.

Current infrastructure:
- Vercel: existing Next.js app and preview deployment.
- Supabase: existing Auth, Postgres and private clipmaster-media bucket (50 MB per object; source chunking exists in worker code).
- Render: existing free FFmpeg web service, 512 MB RAM class, ephemeral local disk and sleep/cold-start behavior.
- AI selection: current analysis route uses caption retrieval and a built-in deterministic segment-selection routine; the old cloud-status response incorrectly described AI Horde as the active provider.
- YouTube media import: not verified as working; cloud requests have been blocked. The worker must fail closed rather than use access-control workarounds.
- Publishing: database tables exist, but no active connected accounts or verified end-to-end publishing integration have been established.

## Current implementation status

- [x] Inventory current Vercel, Supabase and Render services.
- [x] Supabase tables for video jobs, clips, connected accounts and publication jobs exist with RLS.
- [x] Authenticated job submission and transcript/clip planning exist.
- [x] FFmpeg worker can render from an authorized source already in private storage or an authorized direct media URL.
- [x] Private output storage and MP4 validation exist in the worker.
- [ ] Batch URL submission with no artificial count limit.
- [ ] Fully independent durable job dispatch/recovery for every pipeline stage.
- [ ] Documented, permissioned YouTube source-media provider.
- [ ] Remove/disable every YouTube mirror/alternate-client/download workaround and keep /youtube fail-closed.
- [ ] Automatic end-to-end rendering from a submitted YouTube URL.
- [ ] Official YouTube OAuth + Shorts publishing and idempotent upload queue.
- [ ] Official TikTok OAuth + publishing and idempotent upload queue.
- [ ] End-to-end test from URL submission through MP4 validation, storage and platform publication.
- [ ] Production release only after end-to-end verification.

## Active development branch

feat/zero-cost-cloud-pipeline

Production must not be changed until the full workflow is tested. No paid credits, paid services, or public posts may be initiated during development without explicit approval.