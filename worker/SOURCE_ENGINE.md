# ClipMaster Source Engine

This worker accepts only direct HTTPS MP4 files from domains explicitly listed
in the Render environment variable `SOURCE_ALLOWED_HOSTS`.

A YouTube watch/share URL is not a direct media URL. The worker's `/youtube`
endpoint remains disabled. No yt-dlp, cookies, proxies, PO tokens, alternate
clients, mirror sites, scraping, or private YouTube endpoints are used.

## Setup

1. Set `SOURCE_ALLOWED_HOSTS` to a comma-separated list of provider hostnames
   whose terms permit server-side media retrieval and processing.
2. Keep `SUPABASE_SERVICE_ROLE_KEY` and `RENDER_WORKER_SECRET` private.
3. Call the authenticated `POST /import` endpoint with `job_id` and
   `source_url`. The URL must point directly to an MP4 on an allowlisted host.
4. The worker downloads with a 520 MiB cap, validates the MP4 using ffprobe
   and a full FFmpeg decode, then uploads 40 MiB parts and a manifest to the
   private `clipmaster-media` bucket.
5. The existing renderer reconstructs the source from the manifest and creates
   the clips. The manifest is written last, so incomplete uploads are not
   treated as a ready source.

## YouTube links

Arbitrary YouTube links are not downloaded. Google's Data Portability API can
export video media uploaded by the authoring account, but it is a separate
Google OAuth/verification integration and does not provide media for arbitrary
third-party videos. It is not enabled in this deployment.

## Tests

Run from `worker/`:

    python -m unittest discover -s tests -v
