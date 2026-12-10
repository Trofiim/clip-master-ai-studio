# ClipMaster AI — cloud pipeline status

## Implemented foundation
- Supabase Auth email/password sign-up and sign-in in the web client.
- Authenticated API requests verify the current user with Supabase Auth.
- Video analysis jobs and selected clip time ranges are saved to Supabase.
- Row Level Security restricts every job, clip, connected-account and publication-job record to its owner.
- Private Storage bucket `clipmaster-media` stores media under a user-id prefix. Current bucket file limit: 50 MB.
- A jobs endpoint and UI history list show each user's saved analysis jobs.

## Current behavior and honest boundary
The current YouTube workflow reads available caption tracks (via Supadata if configured, otherwise the built-in public-caption fallback) and sends the timestamped transcript to the free public AI Horde queue. It does **not** yet render MP4 files. The saved job is marked `awaiting_source` until an authorized source file/stream is available for processing.

Do not add a YouTube media downloader or bypass YouTube access controls. YouTube's Terms of Service restrict downloading, copying, modifying and automated access except where expressly authorized or permitted by prior written permission. The YouTube API Services Developer Policies also prohibit downloading, importing, backing up, caching or storing YouTube audiovisual content without prior written approval.

The next media-processing integration must accept one of:
1. A source file uploaded by the rights holder to ClipMaster.
2. A supported storage/file URL the user controls and is authorized to process.
3. Another provider integration whose terms explicitly permit server-side processing.

The renderer should be a separate asynchronous worker (FFmpeg-based) rather than a long synchronous Next.js request. It should produce MP4 + thumbnail, upload them to the private bucket under `<user_id>/<job_id>/<clip_id>.mp4`, then update the clip/job statuses. Do not mark a clip ready before upload verification.

AI Horde uses its shared anonymous public key by default. Queue times and admission are not guaranteed; a user-supplied AI Horde key can be configured as the server-only variable `AI_HORDE_API_KEY`.

## Publishing
The database contains metadata/queue tables only. No platform credentials or refresh tokens are stored in the public schema. Implement OAuth using each platform's official API, store refresh tokens in server-only encrypted storage, and validate permissions before queuing uploads. Direct publishing remains subject to each platform's API access, scopes, account eligibility and app review.

## Required Vercel environment variables
- `NEXT_PUBLIC_SUPABASE_URL`
- `NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY` (legacy anon key is accepted as fallback)
- `SUPADATA_API_KEY` (server only, optional; when absent the application tries its built-in public-caption fallback, which YouTube may restrict)
- `AI_HORDE_API_KEY` (server only, optional; default anonymous public key is used when absent)
- `SUPADATA_MODE=native`
- `OPENAI_MODEL=gpt-4o-mini`

Never expose a service-role or secret Supabase key in browser code.

## Deployment checklist
After connecting the Git repository to the existing Vercel project:
1. Add environment variables above to Production and Preview.
2. Redeploy.
3. Confirm Supabase Auth email confirmation settings match the desired sign-up flow.
4. Sign up and sign in from the deployed site.
5. Run one public video with available captions and verify rows appear in `video_jobs` and `clips`.
6. Confirm a second user cannot read the first user's records.


### Caption provider fallback

Supadata is optional. When `SUPADATA_API_KEY` is absent, the API tries the existing YouTube caption-track fallback. YouTube may block requests from hosting-provider IP addresses; if that happens, a caption provider key is needed. This change does not download the video stream.
