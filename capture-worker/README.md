# ClipMaster Chromium capture prototype

This is an isolated proof of concept. It does not modify or replace the production FFmpeg worker.

## Runtime
- Playwright 1.66.0 with the matching Chromium build.
- Chromium DevTools Protocol: Page.startScreenRecording / Page.stopScreenRecording.
- Captures the visible player surface and optional tab audio into MP4.
- No extraction of media URLs or direct media-stream downloads.

## Environment
- PORT (Render supplies this automatically)
- CAPTURE_TEST_KEY (required for POST endpoints)

## Endpoints
- GET /health
- POST /probe — records a short blank test page and validates the MP4 stream.
- POST /capture — records 3–30 seconds from a YouTube embedded player.

POST /probe header:
  x-capture-test-key: <CAPTURE_TEST_KEY>

POST /capture JSON:
  {
    "videoUrl": "https://www.youtube.com/watch?v=VIDEO_ID",
    "startSeconds": 10,
    "durationSeconds": 15
  }

The prototype is intentionally limited to one concurrent capture and a 30-second clip.
It uses the normal embedded player and does not attempt to bypass access controls.
