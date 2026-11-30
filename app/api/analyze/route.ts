import { NextResponse } from 'next/server';

export const runtime = 'nodejs';

function videoId(url: string) {
  try {
    const u = new URL(url);
    if (u.hostname.includes('youtu.be')) return u.pathname.slice(1).split('/')[0];
    if (u.hostname.includes('youtube.com')) return u.searchParams.get('v') || u.pathname.split('/').filter(Boolean).pop() || '';
  } catch {}
  return '';
}

async function getTranscript(id: string): Promise<string> {
  const watch = await fetch(`https://www.youtube.com/watch?v=${encodeURIComponent(id)}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36' },
    cache: 'no-store'
  });
  if (!watch.ok) throw new Error('YouTube не отдал страницу видео.');
  const html = await watch.text();
  // Extract only the captionTracks JSON array. This avoids relying on a page-wide
  // regular expression and works with TypeScript targets older than ES2018 too.
  const captionAt = html.indexOf('"captionTracks"');
  if (captionAt < 0) throw new Error('Не найдены субтитры. Видео может не иметь субтитров или YouTube ограничил доступ.');
  const tracksAt = html.indexOf('[', captionAt);
  if (tracksAt < 0) throw new Error('Не удалось найти список субтитров.');
  let depth = 0, end = -1, inString = false, escape = false;
  for (let i = tracksAt; i < html.length; i++) {
    const c = html[i];
    if (inString) {
      if (escape) escape = false;
      else if (c === '\\') escape = true;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '[') depth++;
    else if (c === ']') {
      depth--;
      if (depth === 0) { end = i; break; }
    }
  }
  if (end < 0) throw new Error('Список субтитров на странице YouTube повреждён или неполный.');
  let tracks: any[];
  try { tracks = JSON.parse(html.slice(tracksAt, end + 1)); }
  catch { throw new Error('Не удалось разобрать список субтитров YouTube.'); }
  const captionTracks = tracks;
  if (!captionTracks.length) throw new Error('Не удалось прочитать список субтитров.');
  const track = captionTracks.find((t:any)=>t.languageCode?.startsWith('ru')) || captionTracks.find((t:any)=>t.languageCode?.startsWith('en')) || captionTracks[0];
  const captionUrl = new URL(track.baseUrl);
  captionUrl.searchParams.set('fmt','json3');
  const captions = await fetch(captionUrl.toString(), {cache:'no-store'});
  if (!captions.ok) throw new Error('Не удалось загрузить субтитры.');
  const data = await captions.json();
  const text = (data.events || []).flatMap((e:any)=>e.segs||[]).map((s:any)=>s.utf8||'').join(' ').replace(/\s+/g,' ').trim();
  if (!text) throw new Error('Субтитры пустые.');
  return text;
}

export async function POST(req: Request) {
  try {
    const body = await req.json();
    const url = String(body?.url || '').trim();
    const id = videoId(url);
    if (!id || !/(youtube\.com|youtu\.be)/i.test(url)) return NextResponse.json({message:'Введите корректную ссылку YouTube.'},{status:400});
    if (!process.env.OPENAI_API_KEY) return NextResponse.json({message:'На сервере не настроен OPENAI_API_KEY. Добавьте ключ в Environment Variables Vercel.'},{status:503});
    let transcript: string;
    try { transcript = await getTranscript(id); }
    catch(e:any) { return NextResponse.json({message:e?.message || 'Не удалось получить субтитры. Попробуйте видео с доступными субтитрами.'},{status:422}); }
    const count = Math.max(1,Math.min(20,Number(body.count)||5));
    const duration = Math.max(15,Math.min(90,Number(body.duration)||30));
    const ratio = String(body.ratio || '9:16');
    const style = String(body.style || 'Динамичный');
    const prompt = `Ты редактор коротких видео. По тексту транскрипции выбери ${count} наиболее интересных фрагментов для клипов длиной около ${duration} секунд. Стиль: ${style}. Формат: ${ratio}. Не выдумывай таймкоды; транскрипт не содержит временных отметок, поэтому оцени время по скорости речи (примерно 150 слов в минуту) и укажи ориентировочные таймкоды. Выбери фрагменты с завершённой мыслью, сильным началом и концом. Ответь JSON объектом clips: массив, каждый объект: start_seconds, end_seconds, title, hook, reason. Транскрипт:\n${transcript.slice(0,45000)}`;
    const ai = await fetch('https://api.openai.com/v1/chat/completions',{method:'POST',headers:{'Authorization':`Bearer ${process.env.OPENAI_API_KEY}`,'Content-Type':'application/json'},body:JSON.stringify({model:process.env.OPENAI_MODEL||'gpt-4o-mini',temperature:0.4,response_format:{type:'json_object'},messages:[{role:'system',content:'Ты опытный редактор коротких видео. Выбирай только фрагменты, поддержанные транскриптом. Таймкоды ориентировочные, поскольку текст не содержит точных временных меток.'},{role:'user',content:prompt}]})});
    if(!ai.ok){const err=await ai.text();return NextResponse.json({message:`Ошибка AI-сервиса (${ai.status}). ${err.slice(0,300)}`},{status:502});}
    const result=await ai.json();
    let parsed:any;try{parsed=JSON.parse(result.choices?.[0]?.message?.content||'{}')}catch{return NextResponse.json({message:'AI вернул ответ, который не удалось разобрать.'},{status:502});}
    return NextResponse.json({message:'AI-анализ выполнен. Таймкоды ориентировочные — позже подключим точное распознавание времени и монтаж.',videoId:id,clips:parsed.clips||[],transcriptLength:transcript.length});
  } catch { return NextResponse.json({message:'Не удалось обработать запрос.'},{status:400}); }
}
