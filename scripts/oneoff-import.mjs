const worker = process.env.RENDER_WORKER_URL;
const secret = process.env.RENDER_WORKER_SECRET;

if (!worker || !secret) {
  console.error('ClipMaster one-off import skipped: worker credentials are not available in this build environment.');
  process.exit(1);
}

const response = await fetch(worker.replace(/\/+$/, '') + '/import', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'X-Worker-Secret': secret,
  },
  body: JSON.stringify({
    job_id: 'd648e097-ce0d-4abb-9094-304784d2d785',
    source_url: 'https://cdn.creativeclaw.co/u/f21273d5/videos/3875ce30-03df-411e-b9ac-945efae11340.mp4',
  }),
  signal: AbortSignal.timeout(20000),
});

const payload = await response.json().catch(() => ({}));
if (response.status === 409) {
  console.log('ClipMaster one-off import was already queued.');
} else if (!response.ok) {
  console.error('ClipMaster one-off import rejected:', response.status, payload);
  process.exit(1);
} else {
  console.log('ClipMaster resume remaining clips accepted:', payload);
}
