import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const maxDuration = 30;

// Temporary, single-use trigger for the already-authorized ClipMaster source.
// It is protected by a branch-scoped Vercel secret and hard-limited to one job
// and one trusted Creative Claw CDN source URL.
export async function GET(req: Request) {
  const expected = process.env.CLIPMASTER_ONEOFF_TOKEN || '';
  const token = new URL(req.url).searchParams.get('token') || '';
  if (!expected || token !== expected) {
    return NextResponse.json({ message: 'Not found' }, { status: 404 });
  }

  const worker = process.env.RENDER_WORKER_URL;
  const secret = process.env.RENDER_WORKER_SECRET;
  if (!worker || !secret) {
    return NextResponse.json({ message: 'Cloud worker is not configured.' }, { status: 503 });
  }

  const jobId = 'd648e097-ce0d-4abb-9094-304784d2d785';
  const sourceUrl = 'https://cdn.creativeclaw.co/u/f21273d5/videos/3875ce30-03df-411e-b9ac-945efae11340.mp4';

  try {
    const response = await fetch(worker.replace(/\\/+$/, '') + '/import', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Worker-Secret': secret,
      },
      body: JSON.stringify({ job_id: jobId, source_url: sourceUrl }),
      signal: AbortSignal.timeout(20000),
      cache: 'no-store',
    });
    const result = await response.json().catch(() => ({}));
    return NextResponse.json({
      accepted: response.ok,
      workerStatus: response.status,
      result,
    }, { status: response.ok ? 202 : response.status });
  } catch (error) {
    console.error('ClipMaster one-off import trigger failed:', error);
    return NextResponse.json({ message: 'Could not reach the cloud worker.' }, { status: 503 });
  }
}
