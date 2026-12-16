import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

function getClient(token:string) {
  const url=process.env.NEXT_PUBLIC_SUPABASE_URL||process.env.SUPABASE_URL;
  const key=process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY||process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if(!url||!key) throw new Error('Supabase не настроен.');
  return createClient(url,key,{
    auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},
    global:{headers:{Authorization:'Bearer '+token}},
  });
}

async function authenticate(request:Request) {
  const header=request.headers.get('authorization')||'';
  const token=header.startsWith('Bearer ')?header.slice(7).trim():'';
  if(!token) throw new Error('Требуется вход в аккаунт.');
  const supabase=getClient(token);
  const {data,error}=await supabase.auth.getUser(token);
  if(error||!data.user) throw new Error('Сессия истекла. Войдите снова.');
  return {supabase,user:data.user};
}

export async function GET(request:Request) {
  try {
    const {supabase,user}=await authenticate(request);
    const {data,error}=await supabase.from('video_metric_snapshots')
      .select('video_id,title,channel,niche,region,views,likes,comments,captured_at')
      .eq('user_id',user.id).order('captured_at',{ascending:false}).limit(1000);
    if(error) throw error;
    const groups=new Map<string,any[]>();
    for(const row of data||[]) {
      const list=groups.get(row.video_id)||[];
      if(list.length<2) list.push(row);
      groups.set(row.video_id,list);
    }
    const videos=[...groups.entries()].map(([videoId,rows])=>{
      const latest=rows[0],previous=rows[1]||null;
      const elapsed=previous?Math.max(1,(Date.parse(latest.captured_at)-Date.parse(previous.captured_at))/3600000):0;
      const delta=previous?Number(latest.views)-Number(previous.views):null;
      return {
        videoId,title:latest.title,channel:latest.channel,niche:latest.niche,region:latest.region,
        views:Number(latest.views),previousViews:previous?Number(previous.views):null,
        viewsDelta:delta,viewsPerHourSinceLast:previous?Math.round((delta||0)/elapsed):null,
        likes:Number(latest.likes),comments:Number(latest.comments),capturedAt:latest.captured_at,
        samples:rows.length,
      };
    });
    return NextResponse.json({videos},{headers:{'Cache-Control':'no-store'}});
  } catch(error:any) {
    const message=error?.message||'Не удалось загрузить историю статистики.';
    return NextResponse.json({message},{status:message.includes('вход')||message.includes('Сессия')?401:500});
  }
}

export async function POST(request:Request) {
  try {
    const {supabase,user}=await authenticate(request);
    const key=process.env.YOUTUBE_API_KEY;
    if(!key) return NextResponse.json({message:'Не задан YOUTUBE_API_KEY в Preview Vercel.'},{status:503});
    const body=await request.json();
    const videos=Array.isArray(body?.videos)?body.videos.slice(0,30):[];
    const ids=[...new Set(videos.map((v:any)=>String(v?.id||'').trim()).filter((id:string)=>/^[a-zA-Z0-9_-]{11}$/.test(id)))];
    if(!ids.length) return NextResponse.json({message:'Нет корректных видео для отслеживания.'},{status:400});

    const params=new URLSearchParams({part:'snippet,statistics',id:ids.join(','),key});
    const response=await fetch('https://www.googleapis.com/youtube/v3/videos?'+params.toString(),{
      cache:'no-store',signal:AbortSignal.timeout(15000),
    });
    const data=await response.json();
    if(!response.ok) throw new Error(data?.error?.message||'YouTube Data API error '+response.status);

    const metadata=new Map(videos.map((v:any)=>[String(v.id),v]));
    const rows=(Array.isArray(data.items)?data.items:[]).map((item:any)=>{
      const snippet=item.snippet||{},stats=item.statistics||{},source:any=metadata.get(item.id)||{};
      return {
        user_id:user.id,video_id:item.id,
        video_url:'https://www.youtube.com/watch?v='+encodeURIComponent(item.id),
        title:String(snippet.title||source.title||'Без названия').slice(0,500),
        channel:String(snippet.channelTitle||source.channel||'').slice(0,300),
        niche:String(source.niche||'').slice(0,120),region:String(source.region||'').slice(0,80),
        views:Math.max(0,Number(stats.viewCount)||0),
        likes:Math.max(0,Number(stats.likeCount)||0),
        comments:Math.max(0,Number(stats.commentCount)||0),
      };
    });
    if(!rows.length) return NextResponse.json({saved:0,message:'YouTube не вернул статистику выбранных видео.'});
    const {error}=await supabase.from('video_metric_snapshots').insert(rows);
    if(error) throw error;
    return NextResponse.json({saved:rows.length,capturedAt:new Date().toISOString(),message:'Снимок статистики сохранён.'});
  } catch(error:any) {
    console.error('ClipMaster snapshot error:',error);
    const message=error?.message||'Не удалось сохранить снимок статистики.';
    return NextResponse.json({message},{status:message.includes('вход')||message.includes('Сессия')?401:500});
  }
}
