# ClipMaster Cloud Service — implementation plan

## Product contract

- One user input: a normal YouTube URL.
- User works from a browser/phone; no local computer, terminal, Colab, manual MP4 upload, or separate cloud-drive step.
- All analysis, queueing, rendering, and storage happen server-side.
- No automatic publishing. The user reviews clips and explicitly chooses what to publish.
- No paid credits or paid API usage by default. Prefer open-source software and free/shared services; disclose any quota, sleep, queue, storage, or retention limits.
- Do not spend Creative Claw, Reap, vidIQ, or other paid credits without explicit approval.

## Clip selection rules

- Select moments by semantic completeness, not a fixed count or fixed duration.
- Each clip needs context, a strong opening, one complete point/story, and a natural ending. Never cut a sentence or thought in half.
- Duration is content-driven. A longer story may be split into numbered parts at natural boundaries; add “Продолжение в следующей части” to every non-final part and a clear ending to the final part.
- Exclude Shorts/short source videos from niche discovery when the user asks for long-form source material.
- Captions: compact, bold, modern, lower third, 1–2 lines; white text with restrained accent on key words; no oversized background panel or full-screen captions.
- Output: vertical 9:16 MP4, H.264/AAC, 720x1280 baseline, validated with ffprobe and a full decode before marking ready.
- Store outputs privately in Supabase Storage under the authenticated user's prefix. A clip is ready only after upload and validation succeed.

## Cloud architecture

1. Next.js/Vercel receives the YouTube URL and authenticates the user.
2. Supabase stores the job, transcript segments, proposed clips, and status with user-scoped RLS.
3. Transcript retrieval uses accessible captions first. A no-key/shared free provider may be used only within its actual terms and quotas. No hidden paid fallback.
4. Clip selection uses the public AI Horde text queue by default; queue admission and latency are best-effort, not guaranteed.
5. The Render FFmpeg worker processes queued jobs asynchronously and writes verified MP4s to the existing private clipmaster-media bucket.
6. The app displays job status and previews. Publishing remains a separate explicit action through the existing publishing integration.

## Source-media boundary — hard blocker

A YouTube URL is not itself a permitted direct media-file URL. YouTube Data API does not provide a general video-download endpoint, and the project has already observed cloud-IP 403 / LOGIN_REQUIRED responses. Do not retry with mirrors, alternate clients, cookies, proxies, PO-token workarounds, screen recording, or private endpoints. Do not scrape another service's private API or bypass bot challenges.

Media rendering can start only when one of these authorized inputs exists:
- a direct HTTPS video-file URL controlled by the rights holder;
- an official provider API whose terms expressly allow server-side media processing;
- another documented, permissioned source connector.

The current worker's authenticated /import endpoint already accepts a direct HTTPS media-file URL, validates public routing and media type, and can render selected segments. It is not a YouTube downloader. The /youtube path must remain fail-closed when YouTube blocks cloud access.

## Free-tier reality

- Existing Vercel project: orchestration/API, subject to function limits.
- Existing Supabase project: Auth, Postgres, private Storage; existing bucket upload limit is 50 MB per object, so the worker uses chunked source storage where applicable.
- Existing Render worker: free web-service instance, 512 MB RAM class and ephemeral local disk; it can sleep and has limited CPU/RAM. Local files are temporary only.
- AI Horde: shared public text-generation queue, no API key required, variable admission/latency and no SLA.
- Supadata: optional, not default; published free quota has been 100 requests/month and must be rechecked before enabling.
- No free provider currently verified for unlimited, reliable, cloud-side YouTube video downloading. Therefore a fully automatic YouTube-link-to-MP4 service is not yet achievable under all current constraints without a permissioned source provider.

## Delivery milestones

- [x] Inventory current Vercel, Supabase, and Render services.
- [x] Confirm existing AI Horde free analysis and FFmpeg worker foundation.
- [x] Add an authenticated cloud-service health/status endpoint.
- [ ] Connect status endpoint to the Studio UI.
- [ ] Add a provider adapter contract for documented, permissioned source APIs.
- [ ] Add durable job claiming/leases and idempotent retry rules for worker restarts.
- [ ] Add caption/transcript provider quota visibility and graceful no-transcript state.
- [ ] Run an end-to-end render test using a permitted direct media URL.
- [ ] Only after all checks, expose the flow in production.

## Current branch

Implementation branch: feat/zero-cost-cloud-pipeline.

No production deployment or public publishing is triggered by this branch.
