import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type TrendInput = { title?: string; niche?: string; region?: string; published?: string };
type NicheInput = { name?: string; freshness?: string; language?: string; region?: string };

const LANGUAGE_CODES: Record<string,string> = {
  'Русский':'ru', 'Английский':'en', 'Немецкий':'de', 'Испанский':'es',
};

function isoDurationSeconds(value:string) {
  const match=value.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/);
  return match ? Number(match[1]||0)*3600+Number(match[2]||0)*60+Number(match[3]||0) : 0;
}

function titleTokens(value:string) {
  return new Set(value.toLocaleLowerCase().normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu,' ').trim().split(/\s+/)
    .filter(token=>token.length>2));
}

function titleSimilarity(a:string,b:string) {
  const left=titleTokens(a), right=titleTokens(b);
  if (!left.size || !right.size) return 0;
  let common=0;
  for (const token of left) if (right.has(token)) common++;
  return common/(left.size+right.size-common);
}

function removeNearDuplicates<T extends {title:string;score:number}>(items:T[]) {
  const kept:T[]=[];
  for (const item of items) {
    if (kept.some(existing=>titleSimilarity(existing.title,item.title)>=0.72)) continue;
    kept.push(item);
  }
  return kept;
}

export async function POST(request:Request) {
  const key=process.env.YOUTUBE_API_KEY;
  if (!key) return NextResponse.json({
    code:'YOUTUBE_API_KEY_MISSING',
    message:'Поиск трендов работает, но для получения статистики роликов нужен YouTube Data API key. Добавь YOUTUBE_API_KEY в Environment Variables проекта Vercel (Preview).',
  },{status:503});

  try {
    const body=await request.json();
    const trends=(Array.isArray(body?.trends)?body.trends:[]).slice(0,6) as TrendInput[];
    const niches=(Array.isArray(body?.niches)?body.niches:[]) as NicheInput[];
    if (!trends.length) return NextResponse.json({message:'Сначала найди трендовые темы.'},{status:400});

    const queries=trends.filter(t=>t.title).slice(0,6);
    const searches=await Promise.all(queries.map(async trend=>{
      const niche=niches.find(n=>n.name===trend.niche);
      const fallbackDays=Math.max(1,...niches.map(n=>Number(n.freshness)||7));
      const selectedDays=Math.max(1,Math.min(30,Number(niche?.freshness)||fallbackDays));
      // Broaden discovery to the full 30-day window so long-form candidates are not missed.
      const days=Math.max(selectedDays,30);
      const publishedAfter=new Date(Date.now()-days*86400000).toISOString();
      const params=new URLSearchParams({
        part:'snippet', type:'video', videoDuration:'any', q:String(trend.title), maxResults:'50',
        order:'date', publishedAfter, key,
      });
      const region=String(trend.region||'');
      if(region) params.set('regionCode',region);
      const lang=LANGUAGE_CODES[String(niche?.language||'')];
      if(lang) params.set('relevanceLanguage',lang);
      const response=await fetch('https://www.googleapis.com/youtube/v3/search?'+params.toString(),{signal:AbortSignal.timeout(12000),cache:'no-store'});
      const data=await response.json();
      if(!response.ok) throw new Error(data?.error?.message||'YouTube Search API error '+response.status);
      return {trend,items:Array.isArray(data.items)?data.items:[]};
    }));

    const searchCandidates=searches.reduce((sum,s)=>sum+s.items.length,0);
    const ids=[...new Set(searches.flatMap(s=>s.items.map((item:any)=>item?.id?.videoId).filter(Boolean)))].slice(0,50);
    const searchWindowDays=30;
    let diagnostics={trendsQueried:searches.length,searchCandidates,uniqueCandidates:ids.length,detailsFetched:0,longVideos:0,shortsFilteredOut:0,weakFilteredOut:0,duplicatesRemoved:0,searchWindowDays,minDurationSeconds:181};
    if(!ids.length) return NextResponse.json({videos:[],source:'YouTube Data API',checkedAt:new Date().toISOString(),message:'YouTube не вернул кандидатов за выбранный период. Попробуй увеличить свежесть до 14 или 30 дней либо изменить тему.',diagnostics});

    const detailsParams=new URLSearchParams({part:'snippet,statistics,contentDetails',id:ids.join(','),key});
    const detailsResponse=await fetch('https://www.googleapis.com/youtube/v3/videos?'+detailsParams.toString(),{signal:AbortSignal.timeout(12000),cache:'no-store'});
    const details=await detailsResponse.json();
    if(!detailsResponse.ok) throw new Error(details?.error?.message||'YouTube Videos API error '+detailsResponse.status);

    const trendByVideo=new Map<string,TrendInput>();
    for(const search of searches) for(const item of search.items) {
      const id=item?.id?.videoId;
      if(id&&!trendByVideo.has(id)) trendByVideo.set(id,search.trend);
    }

    const now=Date.now();
    const ranked=(Array.isArray(details.items)?details.items:[]).map((item:any)=>{
      const snippet=item.snippet||{}, stats=item.statistics||{};
      const published=Date.parse(snippet.publishedAt||'');
      const ageHours=Math.max(1,(now-(Number.isFinite(published)?published:now))/3600000);
      const views=Number(stats.viewCount||0), likes=Number(stats.likeCount||0), comments=Number(stats.commentCount||0);
      const viewsPerHour=views/ageHours;
      const engagement=views>0?(likes+comments)/views:0;
      const velocityScore=Math.min(60,Math.round(Math.log10(viewsPerHour+1)*12));
      const engagementScore=Math.min(25,Math.round(engagement*1000));
      const freshnessScore=Math.max(0,15-Math.round(ageHours/24));
      const trend=trendByVideo.get(item.id)||{};
      return {
        id:item.id,title:snippet.title||'Без названия',channel:snippet.channelTitle||'',
        publishedAt:snippet.publishedAt||'',
        thumbnail:snippet.thumbnails?.medium?.url||snippet.thumbnails?.default?.url||'',
        views,likes,comments,viewsPerHour:Math.round(viewsPerHour),
        engagementRate:Number((engagement*100).toFixed(2)),
        durationSeconds:isoDurationSeconds(item.contentDetails?.duration||''),
        score:Math.min(100,velocityScore+engagementScore+freshnessScore),
        trend:trend.title||'',niche:trend.niche||'',region:trend.region||'',
        url:'https://www.youtube.com/watch?v='+encodeURIComponent(item.id),
      };
    }).sort((a:any,b:any)=>b.score-a.score);

    // YouTube Shorts can be up to 3 minutes. Keep only long-form videos
    // (at least 3:01) so the niche discovery feed is not filled with Shorts.
    const longForm=ranked.filter((video:any)=>video.durationSeconds>180);

    // Remove extremely weak signals, but keep smaller channels when their early
    // average view velocity or engagement is already promising.
    const qualified=longForm.filter((video:any)=>
      video.views>=100 ||
      (video.views>=50 && video.viewsPerHour>=10) ||
      (video.views>=30 && video.viewsPerHour>=5 && video.engagementRate>=2)
    );
    const videos=removeNearDuplicates(qualified).slice(0,15);
    diagnostics={trendsQueried:searches.length,searchCandidates,uniqueCandidates:ids.length,detailsFetched:ranked.length,longVideos:longForm.length,shortsFilteredOut:ranked.length-longForm.length,weakFilteredOut:longForm.length-qualified.length,duplicatesRemoved:qualified.length-videos.length,searchWindowDays,minDurationSeconds:181};

    return NextResponse.json({
      videos,diagnostics,source:'YouTube Data API',checkedAt:new Date().toISOString(),
      note:'Рейтинг учитывает средний темп просмотров, вовлечённость и свежесть. Поиск запрашивает до 50 результатов на тему за расширенное окно до 30 дней без предварительного ограничения длительности; затем ролики короче 3:01 отсекаются, слабые сигналы фильтруются. Скорость — среднее с момента публикации, а не измеренный рост: для динамики нужны повторные снимки статистики.',
    },{headers:{'Cache-Control':'no-store'}});
  } catch(error:any) {
    console.error('ClipMaster YouTube discovery error:',error);
    return NextResponse.json({message:error?.message||'Не удалось найти видео через YouTube API.'},{status:502});
  }
}
