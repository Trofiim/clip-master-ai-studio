import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const revalidate = 900;

const FEEDS = [
  { code: 'US', name: 'США' },
  { code: 'GB', name: 'Великобритания' },
  { code: 'DE', name: 'Германия' },
  { code: 'RU', name: 'Россия' },
  { code: 'BY', name: 'Беларусь' },
  { code: 'KZ', name: 'Казахстан' },
];

export async function GET() {
  const feeds = await Promise.all(FEEDS.map(async feed => {
    try {
      const response = await fetch('https://trends.google.com/trending/rss?geo=' + feed.code, {
        headers: {
          'User-Agent': 'Mozilla/5.0 ClipMasterAI/1.0',
          'Accept': 'application/rss+xml, application/xml, text/xml',
        },
        signal: AbortSignal.timeout(8000),
        cache: 'no-store',
      });
      if (!response.ok) {
        return { ...feed, ok: false, status: response.status, items: 0 };
      }
      const xml = await response.text();
      const items = [...xml.matchAll(/<item(?:\\s[^>]*)?>/gi)].length;
      return { ...feed, ok: true, status: response.status, items };
    } catch (error: unknown) {
      return {
        ...feed,
        ok: false,
        status: 0,
        items: 0,
        error: error instanceof Error ? error.message : 'Feed request failed',
      };
    }
  }));

  const available = feeds.filter(feed => feed.ok).length;
  return NextResponse.json({
    ok: available > 0,
    source: 'Google Trends RSS',
    availableFeeds: available,
    totalFeeds: feeds.length,
    checkedAt: new Date().toISOString(),
    feeds,
  }, {
    status: available > 0 ? 200 : 503,
    headers: { 'Cache-Control': 's-maxage=900, stale-while-revalidate=1800' },
  });
}
