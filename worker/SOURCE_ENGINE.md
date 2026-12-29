# ClipMaster Source Engine

This permissioned ingestion module is integrated into the existing worker.

Supported input is a direct HTTPS MP4/MOV URL from a rights holder or a
provider whose documented terms explicitly permit server-side downloading and
processing. The provider hostname must be configured in SOURCE_ALLOWED_HOSTS.

A normal YouTube watch/share URL is not a media-file URL. This module does not
use yt-dlp, cookies, proxies, PO tokens, alternate clients, mirrors, scraping,
or private YouTube endpoints. It cannot turn arbitrary YouTube URLs into MP4s.

Pipeline:
1. Validate HTTPS, provider host allowlist, DNS destination, and redirects.
2. Stream to temporary disk, with a 520 MiB maximum.
3. Check MP4 signature, then run ffprobe and a complete FFmpeg decode.
4. Upload 40 MiB parts to the private clipmaster-media bucket.
5. Upload a JSON manifest last.
6. Save the manifest path on the durable video job and let the existing worker
   reconstruct the source and render clips.

Set SOURCE_ALLOWED_HOSTS in Render to a comma-separated list of provider
hostnames after reviewing their documented terms. An empty allowlist blocks
all imports. Supabase service-role credentials remain server-side.

Run unit tests from the worker directory:
    python -m unittest discover -s tests -v

Tests do not verify a live provider, credentials, Render deployment, or YouTube
access.
