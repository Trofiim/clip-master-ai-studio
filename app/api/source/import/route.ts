import { NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
export const runtime = 'nodejs';
export const maxDuration = 30;
export async function POST(req: Request) {
  try {
    const authz=req.headers.get('authorization')||'';
    const token=authz.startsWith('Bearer ')?authz.slice(7).trim():'';
    if(!token) return NextResponse.json({message:'Войдите в аккаунт.'},{status:401});
    const url=process.env.NEXT_PUBLIC_SUPABASE_URL||process.env.SUPABASE_URL;
    const key=process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY||process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
    if(!url||!key) return NextResponse.json({message:'Supabase не настроен.'},{status:503});
    const sb=createClient(url,key,{auth:{persistSession:false,autoRefreshToken:false,detectSessionInUrl:false},global:{headers:{Authorization:'Bearer '+token}}});
    const {data:auth,error:authError}=await sb.auth.getUser(token);
    if(authError||!auth.user) return NextResponse.json({message:'Сессия истекла.'},{status:401});
    const body=await req.json();
    const jobId=String(body?.jobId||'');
    const sourceUrl=String(body?.sourceUrl||'').trim();
    if(!/^[0-9a-f-]{36}$/i.test(jobId)) return NextResponse.json({message:'Некорректный ID задания.'},{status:400});
    let parsed:URL;
    try { parsed=new URL(sourceUrl); } catch { return NextResponse.json({message:'Вставьте прямую HTTPS-ссылку на видеофайл.'},{status:400}); }
    if(parsed.protocol!=='https:'||parsed.username||parsed.password||sourceUrl.length>4096||/youtube\.com|youtu\.be/i.test(parsed.hostname))
      return NextResponse.json({message:'Нужна прямая HTTPS-ссылка на видеофайл, не ссылка YouTube.'},{status:400});
    const {data:job,error}=await sb.from('video_jobs').select('id,status').eq('id',jobId).eq('user_id',auth.user.id).single();
    if(error||!job) return NextResponse.json({message:'Задание не найдено.'},{status:404});
    if(!['awaiting_source','failed'].includes(job.status)) return NextResponse.json({message:'Задание уже обрабатывается или завершено.'},{status:409});
    const worker=process.env.RENDER_WORKER_URL,secret=process.env.RENDER_WORKER_SECRET;
    if(!worker||!secret) return NextResponse.json({message:'Облачный импортёр ещё не настроен на сервере.'},{status:503});
    const {error:updateError}=await sb.from('video_jobs').update({status:'processing',error_message:null}).eq('id',jobId).eq('user_id',auth.user.id);
    if(updateError) return NextResponse.json({message:'Не удалось поставить импорт в очередь.'},{status:500});
    try {
      const response=await fetch(worker.replace(/\/$/,'')+'/import',{method:'POST',headers:{'Content-Type':'application/json','X-Worker-Secret':secret},body:JSON.stringify({job_id:jobId,source_url:sourceUrl}),signal:AbortSignal.timeout(20000)});
      if(!response.ok) throw new Error('worker rejected');
      return NextResponse.json({message:'Облачный импорт принят. Сервер загрузит исходник в Supabase и затем создаст клипы.',jobId,status:'processing'},{status:202});
    } catch {
      await sb.from('video_jobs').update({status:'awaiting_source'}).eq('id',jobId).eq('user_id',auth.user.id);
      return NextResponse.json({message:'Не удалось связаться с облачным импортёром. Попробуйте позже.'},{status:503});
    }
  } catch(error) {
    console.error('ClipMaster source import error:',error);
    return NextResponse.json({message:'Ошибка запуска облачного импорта.'},{status:500});
  }
}
