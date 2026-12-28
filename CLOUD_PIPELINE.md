# ClipMaster AI — cloud pipeline status

## Product target

ClipMaster is a free autonomous cloud application. The user submits one or more YouTube links; background processing continues even after the browser is closed. There is no fixed daily link limit: durable jobs are queued and processed as cloud capacity allows.

Target flow: URL batch → transcript/source validation → semantic clip selection → 9:16 MP4 rendering → media validation → private cloud storage → automatic publication to connected YouTube Shorts and TikTok accounts through official APIs → persisted publication report. Instagram is not in scope.

Every accepted job must end as ready/published or show a concrete terminal blocker. No accepted job should silently disappear. The browser is for submission and status display only, not for keeping jobs alive.

## Implemented foundation
- Supabase Auth email/password sign-up and sign-in in the web client.
- Authenticated API requests verify the current user with Supabase Auth.
- Video analysis jobs and selected clip time ranges are saved to Supabase.
- Row Level Security restricts jobs, clips, connected-account and publication-job records to their owner.
- Private Storage bucket clipmaster-media stores media under a user-id prefix. Current bucket file limit: 50 MB per object.
- A jobs endpoint and UI history list show each user's saved analysis jobs.
- The Render FFmpeg worker can render from an authorized source file already in private storage or an authorized direct HTTPS media URL.
- The worker validates MP4 codec, dimensions, duration and full decode before uploading the result.

## Current behavior and honest boundary

The current analysis route retrieves accessible caption tracks and uses a built-in deterministic segment-selection routine. It stores clip timecodes in Supabase. It does not yet produce MP4 from an ordinary YouTube URL.

A YouTube URL is not a direct media-file URL. YouTube Data API does not provide a general video-download endpoint. Cloud requests have returned 403 / LOGIN_REQUIRED. Do not bypass YouTube access controls with cookies, proxies, PO tokens, alternate clients, screen recording, mirror sites or private endpoints.

Media rendering can start only with a documented, permissioned source provider or an authorized direct source-media URL controlled by the rights holder. The worker's YouTube import path is being made fail-closed. Until a permissioned source provider exists, YouTube-only jobs must remain awaiting_source with an explicit explanation; they must not be reported as completed.

## Autonomous processing requirements
- Add batch URL submission without an artificial daily cap.
- Move every pipeline stage to a durable background queue with leases, attempts and idempotency keys.
- Ensure worker restart/cold start does not lose accepted work.
- Add provider and free-tier capacity monitoring.
- Automatically queue rendering after source and clip plan are available.
- Queue publishing after every clip passes validation and storage upload.
- Retry transient failures without duplicate rendering or duplicate platform posts.

## Publishing target

Automatic publication is required for YouTube Shorts and TikTok after the user connects the accounts and enables auto-publishing. Use official OAuth and platform APIs only. Store refresh tokens in server-side secret storage, never in browser code or public tables. The current database contains connected_accounts and publication_jobs tables, but no active connected accounts or verified end-to-end publishing integration have been established.

## Free-tier constraints

No paid per-video credits or paid AI API by default. Use open-source components where possible. Free Vercel, Supabase and Render plans have CPU, memory, uptime, queue, bandwidth and storage limits; they cannot guarantee unlimited throughput or permanent storage. The queue may grow and drain as resources become available. Do not claim unlimited processing or 10/20 videos per day until measured end-to-end.

## Deployment safety
- Keep changes on feature branches until tests pass.
- Do not deploy worker changes to the live Render service until syntax checks and authorized-source render tests pass.
- Do not publish public posts during tests.
- Do not spend paid credits or enable paid fallback providers without explicit approval.

## Current blockers
1. No verified permissioned provider currently converts a YouTube URL into a server-side media file.
2. Free Render worker has limited RAM/CPU and may sleep; sustained processing capacity is not guaranteed.
3. Official YouTube and TikTok OAuth/upload flows are not implemented and connected accounts table is currently empty.
4. End-to-end test from YouTube URL to published clip has not passed.

## Next milestones
1. Finish fail-closed source-media worker and validate its syntax.
2. Select a documented, permissioned source connector or establish another compliant way for rights holders to provide source media without manual file handling.
3. Implement durable batch queue and background processing.
4. Implement official YouTube Shorts and TikTok OAuth + publishing with idempotent jobs.
5. Test full workflow with a source that is authorized for server-side processing.
6. Release to production only after successful end-to-end verification.