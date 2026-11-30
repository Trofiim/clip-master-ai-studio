# ClipMaster AI Studio — first AI analysis stage

This version adds a server-side YouTube captions attempt and OpenAI transcript analysis. It is not a video downloader/editor and its proposed timestamps are approximate (estimated from transcript length, not synchronized to the video).

## Required Vercel environment variable
- `OPENAI_API_KEY` — add in Vercel Project Settings → Environment Variables, for Production and Preview.
- Optional `OPENAI_MODEL` (defaults to `gpt-4o-mini`).

After adding variables, redeploy. The API key must never be placed in frontend code or committed to GitHub.

This route only analyzes transcript text from videos whose caption tracks can be accessed. YouTube may block requests or captions may be unavailable; this is handled as an error. Follow YouTube terms and use content you are authorized to process.
