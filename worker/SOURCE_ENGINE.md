# ClipMaster Source Engine

The Source Engine is a permissioned media-ingestion module for the ClipMaster
worker. It is intentionally separate from YouTube page extraction.

## Supported input

- Direct HTTPS URL to an MP4/MOV media object.
- The host must be explicitly configured in the provider allowlist.
- The source must be supplied by the rights holder or a provider whose terms
  explicitly permit server-side downloading and processing.
- The caller must independently verify that it has the necessary rights.

A normal YouTube watch/share URL is not a media-file URL. This module does not
use yt-dlp, cookies, proxies, PO tokens, alternate clients, mirrors, scraping,
or private YouTube endpoints. It cannot turn arbitrary YouTube URLs into MP4s.

## Pipeline

1. Validate HTTPS, provider host allowlist, DNS destination, and redirects.
2. Stream the file to temporary disk with a 520 MiB maximum.
3. Check MP4 container signature.
4. Run ffprobe and a complete FFmpeg decode.
5. Upload 40 MiB parts to the private clipmaster-media bucket.
6. Upload the JSON manifest last; only then return source_ready.

The existing worker can reconstruct a source from source.manifest.json.
Do not mark a job ready before all uploads and media validation succeed.

## Configuration

The host allowlist must be supplied by deployment configuration after
reviewing the provider's documented terms. Never allow arbitrary user-provided
hosts. Supabase service-role credentials must remain server-side.

## Local tests

From the worker directory:

    python -m unittest discover -s tests -v

These tests cover URL allowlisting and rejection of private-network DNS
destinations. A successful test run does not verify a live provider, Supabase
credentials, Render deployment, or YouTube access.
