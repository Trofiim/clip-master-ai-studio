import { NextResponse } from 'next/server';

export const runtime = 'nodejs';
export const revalidate = 900;

type NicheInput = {
  id?: string;
  name?: string;
  enabled?: boolean;
  language?: string;
  region?: string;
  minViews?: string;
  freshness?: string;
  priority?: string;
};

const REGION_CODES: Record<string,string> = {
  'США':'US',
  'Великобритания':'GB',
  'Европа':'DE',
  'Россия':'RU',
  'Беларусь':'BY',
  'Казахстан':'KZ',
};

function decodeXml(value:string) {
  return value.replace(/&amp;/g,'&').replace(/&lt;/g,'<').replace(/&gt;/g,'>').replace(/&quot;/g,'"').replace(/&#39;|&apos;/g,"'");
}

function tag(xml:string,name:string) {
  const match=xml.match(new RegExp('<'+name+'(?:\\s[^>]*)?>([\\s\\S]*?)<\\/'+name+'>','i'));
  return match ? decodeXml(match[1].replace(/<!\[CDATA\[|\]\]>/g,'').trim()) : '';
}

function tokens(value:string) {
  return value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu,' ').split(/\s+/).filter(x=>x.length>2 || x==='ai' || x==='ии');
}

function nicheMatch(title:string,niche:NicheInput) {
  const normalized=String(title||'').toLocaleLowerCase();
  const hay=tokens(normalized);
  const words=tokens(String(niche.name||''));
  const aliases:Record<string,string[]> = {
    podcasts:['podcast','podcasts','interview','interviews','conversation','talk','show','host','guest','подкаст','подкасты','интервью','разговор','беседа','ведущий','гость','шоу'],
    humor:['comedy','comedian','funny','joke','jokes','prank','standup','entertainment','мем','мемы','юмор','смешное','прикол','приколы','комедия','комик','стендап','развлечения'],
    technology:['technology','technologies','tech','artificial','intelligence','openai','chatgpt','robot','robotics','software',' гаджет','ai','искусственный','интеллект','технологии','технология','нейросеть','нейросети','ии','робот','гаджет'],
    business:['business','finance','financial','money','market','markets','startup','investing','экономика','бизнес','финансы','деньги','рынок','инвестиции','стартап'],
    gaming:['gaming','gamer','game','games','esports','twitch','игра','игры','гейминг','киберспорт','стример'],
    sport:['sports','football','soccer','basketball','tennis','ufc','nba','спорт','футбол','баскетбол','теннис','бокс','мма'],
    psychology:['psychology','mental','mindset','motivation','habits','психология','психолог','саморазвитие','мотивация','привычки','отношения'],
    news:['news','breaking','election','politics','новости','события','выборы','политика'],
    cinema:['movie','movies','film','films','series','trailer','actor','actress','кино','фильм','сериал','трейлер','актёр','актер','актриса'],
    fitness:['fitness','workout','workouts','health','gym','training','фитнес','тренировка','тренировки','здоровье','спортзал','питание'],
  };
  const candidates=[...(aliases[String(niche.id||'')]||[]),...words];
  if (!candidates.length) return 0;
  const exact=candidates.filter(word=>hay.includes(word.toLocaleLowerCase())).length;
  const partial=candidates.some(word=>word.length>=5 && normalized.includes(word.toLocaleLowerCase()));
  if (exact>=2) return 1;
  if (exact===1) return 0.82;
  if (partial) return 0.68;
  // Custom niches can match a multi-word title when at least one meaningful niche word appears.
  const customHits=words.filter(word=>word.length>=4 && hay.some(token=>token.includes(word)||word.includes(token))).length;
  return customHits ? Math.min(0.65,0.35+customHits*0.12) : 0;
}

function languageMatches(title:string, language:string) {
  if (!language || language==='Любой') return true;
  const cyrillic=/[а-яё]/i.test(title);
  if (language==='Русский') return cyrillic;
  if (language==='Английский') return !cyrillic && /[a-z]/i.test(title);
  if (language==='Немецкий') return /[äöüß]/i.test(title) || (!cyrillic && /\b(der|die|das|und|mit|für)\b/i.test(title));
  if (language==='Испанский') return /[áéíóúñ¿¡]/i.test(title) || /\b(el|la|los|las|con|para|que)\b/i.test(title);
  return true;
}

function trafficValue(raw:string) {
  const n=Number(raw.replace(/[^0-9.]/g,''));
  if (!Number.isFinite(n)) return 0;
  if (/млн|million/i.test(raw)) return n*1_000_000;
  if (/тыс|тысяч|k\+?/i.test(raw)) return n*1_000;
  return n;
}

export async function POST(request:Request) {
  try {
    const body=await request.json();
    const niches=(Array.isArray(body?.niches)?body.niches:[]).filter((n:NicheInput)=>n && n.enabled!==false).slice(0,20) as NicheInput[];
    if (!niches.length) return NextResponse.json({message:'Включи хотя бы одну нишу.'},{status:400});

    const region=String(body?.region||'Весь мир');
    const WORLD_CODES=['US','GB','DE','RU','BY','KZ'];
    const regionCodes=[...new Set(niches.flatMap(n=>{
      const selected=String(n.region||'Весь мир');
      return selected==='Весь мир' ? (region==='Весь мир'?WORLD_CODES:[REGION_CODES[region]||'US']) : [REGION_CODES[selected]||'US'];
    }))];
    const feedResponses=await Promise.all(regionCodes.map(async code=>{
      const response=await fetch('https://trends.google.com/trending/rss?geo='+encodeURIComponent(code),{headers:{'User-Agent':'Mozilla/5.0 ClipMasterAI/1.0','Accept':'application/rss+xml, application/xml, text/xml'},next:{revalidate:900}});
      if(!response.ok) throw new Error('Google Trends временно не отвечает ('+response.status+').');
      return {code,xml:await response.text()};
    }));
    const parsedFeeds=new Map<string,Array<{title:string;url:string;published:string;traffic:string}>>();
    for(const feed of feedResponses){
      const parsed=[...feed.xml.matchAll(/<item(?:\s[^>]*)?>([\s\S]*?)<\/item>/gi)].map(match=>{
        const item=match[1];
        return {title:tag(item,'title'),url:tag(item,'link'),published:tag(item,'pubDate'),traffic:tag(item,'ht:approx_traffic')||tag(item,'approx_traffic')};
      }).filter(item=>item.title);
      parsedFeeds.set(feed.code,parsed);
    }

    const now=Date.now();
    const trends:Array<{title:string;traffic:string;published:string;url:string;niche:string;score:number;videoUrl:string;region:string}>=[];
    for (const niche of niches) {
      const maxAge=Math.max(1,Math.min(30,Number(niche.freshness)||7));
      const minTraffic=Math.max(0,Number(niche.minViews)||0);
      const nicheRegion=String(niche.region||'Весь мир');
      const selectedRegion=nicheRegion==='Весь мир'?region:nicheRegion;
      const nicheCodes=selectedRegion==='Весь мир'?WORLD_CODES:[REGION_CODES[selectedRegion]||'US'];
      const items=nicheCodes.flatMap(code=>(parsedFeeds.get(code)||[]).map(item=>({...item,feedRegion:code})));
      const language=niche.language&&niche.language!=='Любой'?String(niche.language):String(body?.language||'Любой');
      for (const item of items) {
        if(!languageMatches(item.title,language)) continue;
        const match=nicheMatch(item.title,niche);
        if (match<=0) continue;
        const publishedAt=Date.parse(item.published);
        const ageHours=Number.isFinite(publishedAt)?Math.max(0,(now-publishedAt)/3600000):72;
        if (ageHours>maxAge*24) continue;
        const traffic=trafficValue(item.traffic);
        const freshnessScore=Math.max(0,1-ageHours/(maxAge*24));
        const popularityScore=traffic?Math.min(1,Math.log10(traffic+1)/6):0.35;
        const priority=niche.priority==='Высокий'?10:niche.priority==='Низкий'?0:5;
        const score=Math.min(99,Math.round(35+match*30+freshnessScore*20+popularityScore*10+priority/2));
        const q=encodeURIComponent(item.title);
        trends.push({title:item.title,traffic:item.traffic,published:item.published||'Дата не указана',url:item.url||'https://trends.google.com/trending?geo='+item.feedRegion,niche:String(niche.name||'Другая'),score,region:item.feedRegion,videoUrl:'https://www.youtube.com/results?search_query='+q});
      }
    }
    let resultSource='Google Trends RSS';
    // Google Trends RSS only exposes a small general trending list, not niche-specific feeds.
    // If it has no suitable match, use recent public YouTube search results as a niche-aware fallback.
    if (!trends.length && process.env.YOUTUBE_API_KEY) {
      const key=process.env.YOUTUBE_API_KEY;
      const languageCodes:Record<string,string>={'Русский':'ru','Английский':'en','Немецкий':'de','Испанский':'es'};
      const fallbackNiches=niches.slice(0,6);
      const searches=await Promise.all(fallbackNiches.map(async niche=>{
        const days=Math.max(1,Math.min(30,Number(niche.freshness)||7));
        const selectedRegion=String(niche.region||region||'Весь мир');
        const code=selectedRegion==='Весь мир'?'':(REGION_CODES[selectedRegion]||'');
        const language=niche.language&&niche.language!=='Любой'?String(niche.language):String(body?.language||'Любой');
        const params=new URLSearchParams({part:'snippet',type:'video',q:String(niche.name||''),maxResults:'5',order:'date',publishedAfter:new Date(now-days*86400000).toISOString(),key});
        if(code) params.set('regionCode',code);
        if(languageCodes[language]) params.set('relevanceLanguage',languageCodes[language]);
        const response=await fetch('https://www.googleapis.com/youtube/v3/search?'+params.toString(),{signal:AbortSignal.timeout(12000),cache:'no-store'});
        const data=await response.json();
        if(!response.ok) throw new Error(data?.error?.message||'YouTube Search API error '+response.status);
        return {niche,items:Array.isArray(data.items)?data.items:[]};
      }));
      const ids=[...new Set(searches.flatMap(s=>s.items.map((item:any)=>item?.id?.videoId).filter(Boolean)))].slice(0,50);
      if(ids.length){
        const params=new URLSearchParams({part:'snippet,statistics',id:ids.join(','),key});
        const response=await fetch('https://www.googleapis.com/youtube/v3/videos?'+params.toString(),{signal:AbortSignal.timeout(12000),cache:'no-store'});
        const data=await response.json();
        if(!response.ok) throw new Error(data?.error?.message||'YouTube Videos API error '+response.status);
        const nicheById=new Map<string,NicheInput>();
        for(const search of searches) for(const item of search.items){const id=item?.id?.videoId;if(id&&!nicheById.has(id))nicheById.set(id,search.niche);}
        for(const item of (Array.isArray(data.items)?data.items:[])){
          const niche=nicheById.get(item.id)||niches[0];
          const snippet=item.snippet||{}, stats=item.statistics||{};
          const publishedAt=Date.parse(snippet.publishedAt||'');
          const ageHours=Math.max(1,(now-(Number.isFinite(publishedAt)?publishedAt:now))/3600000);
          const views=Number(stats.viewCount||0);
          const viewsPerHour=views/ageHours;
          const engagement=(Number(stats.likeCount||0)+Number(stats.commentCount||0))/Math.max(1,views);
          const score=Math.min(99,Math.round(30+Math.min(45,Math.log10(viewsPerHour+1)*12)+Math.min(20,engagement*500)+Math.max(0,10-ageHours/24)));
          const selectedRegion=String(niche.region||region||'Весь мир');
          const regionCode=REGION_CODES[selectedRegion]||'';
          const videoUrl='https://www.youtube.com/watch?v='+encodeURIComponent(item.id);
          trends.push({title:String(snippet.title||'Без названия'),traffic:views.toLocaleString('ru-RU')+' просмотров',published:String(snippet.publishedAt||''),url:videoUrl,niche:String(niche.name||'Другая'),score,region:regionCode||'YouTube',videoUrl});
        }
      }
      resultSource='YouTube Data API (поиск по нишам)';
    }
    const unique=new Map<string,typeof trends[number]>();
    for(const item of trends){
      const key=item.title.toLocaleLowerCase().normalize('NFKC').replace(/[^\\p{L}\\p{N}]+/gu,' ').trim();
      const old=unique.get(key);
      if(!old||item.score>old.score) unique.set(key,item);
    }
    const result=[...unique.values()].sort((a,b)=>b.score-a.score).slice(0,40);
    return NextResponse.json({trends:result,source:resultSource,region:region,checkedAt:new Date().toISOString(),message:result.length?'':'В выбранных нишах пока не найдено свежих тем или видео. Попробуй изменить язык, регион или период свежести.'},{headers:{'Cache-Control':'s-maxage=900, stale-while-revalidate=1800'}});
  } catch(error:any) {
    console.error('ClipMaster trends error:',error);
    return NextResponse.json({message:error?.message||'Ошибка поиска трендов.'},{status:500});
  }
}
