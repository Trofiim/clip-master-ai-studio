'use client';

import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { Session } from '@supabase/supabase-js';
import { getSupabaseBrowserClient } from '../lib/supabase/client';

type Clip = {
  id?: string;
  clip_index?: number;
  start_seconds: number;
  end_seconds: number;
  title: string;
  hook: string;
  reason: string;
  status?: string;
  storage_path?: string | null;
  download_url?: string | null;
};
type Niche = { id:string; name:string; enabled:boolean; language:string; region:string; minViews:string; freshness:string; priority:string; };
type Job = {
  id: string;
  source_url: string;
  source_type?: string;
  status: string;
  requested_clip_count: number;
  target_duration_seconds?: number;
  aspect_ratio: string;
  created_at: string;
  source_storage_path?: string | null;
  source_drive_file_id?: string | null;
  error_message?: string | null;
  clips?: Clip[];
};

const statusLabel: Record<string,string> = {
  queued: 'В очереди',
  reading_captions: 'Получаем субтитры',
  analyzing: 'AI анализирует (бесплатная очередь)',
  awaiting_source: 'Исходник сохранён · выберите фрагменты и запустите монтаж',
  processing: 'Создаём клипы',
  ready: 'Готово',
  failed: 'Ошибка',
  cancelled: 'Отменено',
};

export default function Home() {
  const [session,setSession] = useState<Session|null>(null);
  const [email,setEmail] = useState('');
  const [password,setPassword] = useState('');
  const [authMode,setAuthMode] = useState<'signin'|'signup'>('signin');
  const [authMessage,setAuthMessage] = useState('');
  const [authBusy,setAuthBusy] = useState(false);
  const [url,setUrl] = useState('');
  const [sourceUrl,setSourceUrl] = useState('');
  const [sourceMode,setSourceMode] = useState<'youtube'|'upload'>('youtube');
  const [uploadFile,setUploadFile] = useState<File|null>(null);
  const [uploadBusy,setUploadBusy] = useState(false);
  const [count,setCount] = useState('5');
  const [duration,setDuration] = useState('30');
  const [ratio,setRatio] = useState('9:16');
  const [style,setStyle] = useState('Динамичный');
  const [status,setStatus] = useState('');
  const [busy,setBusy] = useState(false);
  const [clips,setClips] = useState<Clip[]>([]);
  const [jobs,setJobs] = useState<Job[]>([]);
  const [jobsBusy,setJobsBusy] = useState(false);
  const [jobActionBusy,setJobActionBusy] = useState<string|null>(null);
  const [jobActionMessage,setJobActionMessage] = useState<Record<string,string>>({});
  const [niches,setNiches] = useState<Niche[]>([
    {id:'podcasts',name:'Интервью и подкасты',enabled:true,language:'Любой',region:'Весь мир',minViews:'10000',freshness:'7',priority:'Высокий'},
    {id:'humor',name:'Юмор и развлечения',enabled:true,language:'Любой',region:'Весь мир',minViews:'20000',freshness:'3',priority:'Высокий'},
    {id:'technology',name:'Технологии и ИИ',enabled:true,language:'Русский',region:'Весь мир',minViews:'5000',freshness:'7',priority:'Высокий'},
    {id:'business',name:'Бизнес и финансы',enabled:false,language:'Русский',region:'Весь мир',minViews:'10000',freshness:'14',priority:'Средний'},
    {id:'gaming',name:'Игры и киберспорт',enabled:false,language:'Любой',region:'Весь мир',minViews:'20000',freshness:'3',priority:'Средний'},
    {id:'sport',name:'Спорт',enabled:false,language:'Любой',region:'Весь мир',minViews:'20000',freshness:'3',priority:'Средний'},
    {id:'psychology',name:'Психология и саморазвитие',enabled:false,language:'Русский',region:'Весь мир',minViews:'5000',freshness:'14',priority:'Низкий'},
    {id:'news',name:'Новости и события',enabled:false,language:'Любой',region:'Весь мир',minViews:'10000',freshness:'1',priority:'Средний'},
    {id:'cinema',name:'Кино и сериалы',enabled:false,language:'Любой',region:'Весь мир',minViews:'10000',freshness:'7',priority:'Низкий'},
    {id:'fitness',name:'Здоровье и фитнес',enabled:false,language:'Любой',region:'Весь мир',minViews:'5000',freshness:'14',priority:'Низкий'},
  ]);
  const [customNiche,setCustomNiche] = useState('');
  const [trendRegion,setTrendRegion] = useState('Весь мир');
  const [trendLanguage,setTrendLanguage] = useState('Любой');
  const [trendSaved,setTrendSaved] = useState(false);
  const [trendBusy,setTrendBusy] = useState(false);
  const [trendError,setTrendError] = useState('');
  const [trendItems,setTrendItems] = useState<Array<{title:string;traffic:string;published:string;url:string;niche:string;score:number;videoUrl?:string;region?:string}>>([]);
  const [videoBusy,setVideoBusy] = useState(false);
  const [videoError,setVideoError] = useState('');
  const [videoNote,setVideoNote] = useState('');
  const [videoDiagnostics,setVideoDiagnostics] = useState<{trendsQueried:number;searchCandidates:number;uniqueCandidates:number;detailsFetched:number;longVideos:number;shortsFilteredOut:number;weakFilteredOut:number;duplicatesRemoved:number;searchWindowDays:number;minDurationSeconds:number}|null>(null);
  const [videoItems,setVideoItems] = useState<Array<{id:string;title:string;channel:string;publishedAt:string;thumbnail:string;views:number;likes:number;comments:number;viewsPerHour:number;engagementRate:number;score:number;niche:string;region?:string;url:string}>>([]);
  const [trackingBusy,setTrackingBusy] = useState(false);
  const [trackingEnabled,setTrackingEnabled] = useState(false);
  const [trackingMessage,setTrackingMessage] = useState('');
  const [trackingHistory,setTrackingHistory] = useState<Array<{videoId:string;title:string;channel:string;niche:string;views:number;previousViews:number|null;viewsDelta:number|null;viewsPerHourSinceLast:number|null;samples:number;capturedAt:string}>>([]);
  const time = (n:number) => {
    const s = Math.max(0,Math.round(Number(n)||0));
    return `${Math.floor(s/60)}:${String(s%60).padStart(2,'0')}`;
  };

  useEffect(() => {
    let alive = true;
    try {
      const client = getSupabaseBrowserClient();
      client.auth.getSession().then(({data}) => { if (alive) setSession(data.session); });
      const { data: { subscription } } = client.auth.onAuthStateChange((_event,nextSession) => {
        if (alive) {
          setSession(nextSession);
          if (nextSession) setAuthMessage('');
        }
      });
      return () => { alive = false; subscription.unsubscribe(); };
    } catch (error:any) {
      setAuthMessage(error?.message || 'Supabase не настроен.');
      return () => { alive = false; };
    }
  }, []);

  useEffect(() => {
    try {
      const saved = window.localStorage.getItem('clipmaster-trend-settings-v1');
      if (saved) {
        const parsed = JSON.parse(saved);
        if (Array.isArray(parsed.niches)) setNiches(parsed.niches);
        if (parsed.region) setTrendRegion(parsed.region);
        if (parsed.language) setTrendLanguage(parsed.language);
      }
    } catch {}
  }, []);

  function saveTrendSettings() {
    try {
      window.localStorage.setItem('clipmaster-trend-settings-v1', JSON.stringify({niches,region:trendRegion,language:trendLanguage}));
      setTrendSaved(true);
      window.setTimeout(() => setTrendSaved(false), 2500);
    } catch { setTrendSaved(false); }
  }

  function updateNiche(id:string, patch:Partial<Niche>) {
    setNiches(current => current.map(n => n.id===id ? {...n,...patch} : n));
  }

  function addCustomNiche() {
    const name=customNiche.trim();
    if (!name) return;
    setNiches(current => [...current,{id:'custom-'+Date.now(),name,enabled:true,language:trendLanguage,region:trendRegion,minViews:'5000',freshness:'7',priority:'Средний'}]);
    setCustomNiche('');
  }

  async function findTrends() {
    const active=niches.filter(n=>n.enabled);
    if (!active.length) { setTrendError('Включи хотя бы одну нишу.'); return; }
    setTrendBusy(true); setTrendError(''); setTrendItems([]);
    try {
      const response=await fetch('/api/trends',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({niches:active,region:trendRegion,language:trendLanguage})});
      const data=await response.json();
      if (!response.ok) throw new Error(data.message||'Не удалось получить тренды.');
      setTrendItems(data.trends||[]);
      if (!(data.trends||[]).length) setTrendError(data.message||'По выбранным фильтрам тренды не найдены.');
    } catch(error:any) { setTrendError(error?.message||'Ошибка поиска трендов.'); }
    finally { setTrendBusy(false); }
  }

  async function findVideos() {
    if (!trendItems.length) { setVideoError('Сначала найди трендовые темы.'); return; }
    setVideoBusy(true); setVideoError(''); setVideoItems([]); setVideoNote(''); setVideoDiagnostics(null);
    try {
      const response=await fetch('/api/videos',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({trends:trendItems.slice(0,6),niches:niches.filter(n=>n.enabled)})});
      const data=await response.json();
      if (!response.ok) throw new Error(data.message||'Не удалось найти видео.');
      setVideoItems(data.videos||[]); setVideoNote(data.note||''); setVideoDiagnostics(data.diagnostics||null);
      if (!(data.videos||[]).length) setVideoError(data.message||'Свежих видео по этим темам пока нет.');
    } catch(error:any) { setVideoError(error?.message||'Ошибка поиска видео.'); }
    finally { setVideoBusy(false); }
  }

  const accessToken = useMemo(() => session?.access_token || '', [session?.access_token]);

  async function loadTrackingHistory(token=accessToken) {
    if (!token) return;
    try {
      const response=await fetch('/api/tracking/snapshots',{headers:{Authorization:`Bearer ${token}`}});
      const data=await response.json();
      if (response.ok) setTrackingHistory(data.videos||[]);
    } catch {}
  }

  async function captureVideoSnapshots(token=accessToken) {
    if (!token || !videoItems.length || trackingBusy) return;
    setTrackingBusy(true); setTrackingMessage('');
    try {
      const response=await fetch('/api/tracking/snapshots',{
        method:'POST',
        headers:{'Content-Type':'application/json',Authorization:`Bearer ${token}`},
        body:JSON.stringify({videos:videoItems.map(v=>({id:v.id,title:v.title,channel:v.channel,niche:v.niche,region:v.region}))})
      });
      const data=await response.json();
      if (!response.ok) throw new Error(data.message||'Не удалось сохранить статистику.');
      setTrackingMessage(`Сохранено новых снимков: ${data.saved}. Следующий снимок можно сделать через 30 минут.`);
      await loadTrackingHistory(token);
    } catch(error:any) { setTrackingMessage(error?.message||'Ошибка сохранения статистики.'); }
    finally { setTrackingBusy(false); }
  }

  useEffect(() => {
    if (!trackingEnabled || !accessToken || !videoItems.length) return;
    const timer=window.setInterval(()=>{void captureVideoSnapshots(accessToken);},30*60*1000);
    return ()=>window.clearInterval(timer);
  },[trackingEnabled,accessToken,videoItems.length]);

  useEffect(() => { if (accessToken) void loadTrackingHistory(accessToken); },[accessToken]);

  async function refreshJobs(token = accessToken) {
    if (!token) { setJobs([]); return; }
    setJobsBusy(true);
    try {
      const response = await fetch('/api/jobs',{headers:{Authorization:`Bearer ${token}`}});
      const data = await response.json();
      if (response.ok) setJobs(data.jobs || []);
      else setAuthMessage(data.message || 'Не удалось загрузить историю.');
    } catch {
      setAuthMessage('Не удалось связаться с облаком.');
    } finally { setJobsBusy(false); }
  }

  useEffect(() => { void refreshJobs(accessToken); }, [accessToken]);

  const hasPendingJobs = jobs.some((job) => ['analyzing','processing'].includes(job.status));
  useEffect(() => {
    if (!accessToken || !hasPendingJobs) return;
    const timer = window.setInterval(() => { void refreshJobs(accessToken); }, 5000);
    return () => window.clearInterval(timer);
  }, [accessToken, hasPendingJobs]);

  async function authenticate(event:FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setAuthBusy(true); setAuthMessage('');
    try {
      const client = getSupabaseBrowserClient();
      const result = authMode === 'signup'
        ? await client.auth.signUp({email:email.trim(),password})
        : await client.auth.signInWithPassword({email:email.trim(),password});
      if (result.error) throw result.error;
      if (authMode === 'signup' && !result.data.session) {
        setAuthMessage('Аккаунт создан. Проверьте почту и подтвердите адрес, затем войдите.');
      } else {
        setSession(result.data.session);
        setAuthMessage('Вход выполнен.');
      }
    } catch (error:any) {
      setAuthMessage(error?.message || 'Ошибка авторизации.');
    } finally { setAuthBusy(false); }
  }

  async function signOut() {
    try { await getSupabaseBrowserClient().auth.signOut(); setSession(null); setJobs([]); setAuthMessage('Вы вышли из аккаунта.'); }
    catch (error:any) { setAuthMessage(error?.message || 'Не удалось выйти.'); }
  }


  async function importYouTube(job:Job) {
    if (!session) return;
    setAuthMessage('Запрашиваем исходное видео у Tunelio и передаём его в облако…');
    try {
      const response = await fetch('/api/source/youtube', {
        method:'POST',
        headers:{'Content-Type':'application/json',Authorization:`Bearer ${session.access_token}`},
        body:JSON.stringify({jobId:job.id})
      });
      const data = await response.json();
      setAuthMessage(data.message || (response.ok ? 'Импорт исходника запущен.' : 'Не удалось получить видео.'));
      if (response.ok) await refreshJobs(session.access_token);
    } catch { setAuthMessage('Не удалось связаться с облачным импортёром.'); }
  }

  async function importSource(job:Job) {
    if (!session) return;
    if (!sourceUrl.trim()) { setAuthMessage('Вставьте прямую HTTPS-ссылку на разрешённый видеофайл MP4.'); return; }
    setAuthMessage('Отправляем исходник в облако…');
    try {
      const response = await fetch('/api/source/import', {
        method:'POST',
        headers:{'Content-Type':'application/json',Authorization:`Bearer ${session.access_token}`},
        body:JSON.stringify({jobId:job.id,sourceUrl:sourceUrl.trim()})
      });
      const data = await response.json();
      setAuthMessage(data.message || (response.ok ? 'Импорт принят.' : 'Не удалось импортировать видео.'));
      if (response.ok) { setSourceUrl(''); await refreshJobs(session.access_token); }
    } catch { setAuthMessage('Не удалось связаться с облачным импортёром.'); }
  }

  async function saveClipEdit(job:Job,clip:Clip) {
    if (!session || !clip.id) return;
    const title = (document.getElementById('clip-title-' + clip.id) as HTMLInputElement | null)?.value || '';
    const startSeconds = Number((document.getElementById('clip-start-' + clip.id) as HTMLInputElement | null)?.value);
    const endSeconds = Number((document.getElementById('clip-end-' + clip.id) as HTMLInputElement | null)?.value);
    setAuthMessage('Сохраняем изменения фрагмента…');
    try {
      const response = await fetch('/api/clips', { method:'PATCH', headers:{'Content-Type':'application/json',Authorization:'Bearer ' + session.access_token}, body:JSON.stringify({jobId:job.id,clipId:clip.id,title,startSeconds,endSeconds}) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Не удалось сохранить клип.');
      setAuthMessage('Изменения фрагмента сохранены.');
      await refreshJobs(session.access_token);
    } catch (error:any) { setAuthMessage(error?.message || 'Ошибка сохранения фрагмента.'); }
  }

  async function renderJob(job:Job) {
    if (!session) return;
    try {
      const response = await fetch('/api/render',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer ' + session.access_token},body:JSON.stringify({jobId:job.id})});
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Не удалось запустить монтаж.');
      setAuthMessage(data.message || 'Монтаж запущен.');
      await refreshJobs(session.access_token);
    } catch (error:any) { setAuthMessage(error?.message || 'Ошибка запуска монтажа.'); }
  }

  async function startClipRender(job:Job) {
    if (!session) { setAuthMessage('Сначала войдите в аккаунт.'); return; }
    if (!job.clips?.length) {
      setJobActionMessage(current=>({...current,[job.id]:'Сначала выберите хотя бы один момент.'}));
      return;
    }
    if (jobActionBusy) return;
    setJobActionBusy(job.id);
    setJobActionMessage(current=>({...current,[job.id]:!job.source_storage_path && !job.source_drive_file_id ? 'Запрашиваем исходное видео и сохраняем его в облако…' : 'Отправляем клипы на монтаж…'}));
    try {
      const endpoint = !job.source_storage_path && !job.source_drive_file_id ? '/api/source/youtube' : '/api/render';
      const response = await fetch(endpoint, {
        method:'POST',
        headers:{'Content-Type':'application/json',Authorization:'Bearer ' + session.access_token},
        body:JSON.stringify({jobId:job.id})
      });
      const data = await response.json().catch(()=>({}));
      if (!response.ok) throw new Error(data.message || 'Не удалось запустить операцию.');
      setJobActionMessage(current=>({...current,[job.id]:data.message || 'Запрос принят. Обновляем задание…'}));
      await refreshJobs(session.access_token);
    } catch (error:any) {
      setJobActionMessage(current=>({...current,[job.id]:error?.message || 'Ошибка запуска операции.'}));
    } finally {
      setJobActionBusy(null);
    }
  }

  async function addManualClip(job:Job) {
    if (!session) return;
    const title = (document.getElementById('manual-title-' + job.id) as HTMLInputElement | null)?.value || 'Мой фрагмент';
    const startSeconds = Number((document.getElementById('manual-start-' + job.id) as HTMLInputElement | null)?.value);
    const endSeconds = Number((document.getElementById('manual-end-' + job.id) as HTMLInputElement | null)?.value);
    try {
      const response = await fetch('/api/clips',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer ' + session.access_token},body:JSON.stringify({jobId:job.id,title,startSeconds,endSeconds})});
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Не удалось добавить фрагмент.');
      setAuthMessage('Фрагмент добавлен.');
      await refreshJobs(session.access_token);
    } catch (error:any) { setAuthMessage(error?.message || 'Ошибка добавления фрагмента.'); }
  }

  async function uploadToLibrary() {
    if (!session) { setStatus('Сначала войдите в ClipMaster.'); return; }
    if (!uploadFile) { setStatus('Выберите видеофайл.'); return; }
    if (!['video/mp4','video/webm','video/quicktime'].includes(uploadFile.type)) { setStatus('Поддерживаются MP4, MOV и WebM.'); return; }
    if (uploadFile.size > 50 * 1024 * 1024) { setStatus('Файл превышает текущий лимит облачного хранилища 50 МБ.'); return; }
    setUploadBusy(true); setStatus('Загружаем исходник в личное облако…');
    try {
      const safeName = uploadFile.name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(-100) || 'video.mp4';
      const path = `${session.user.id}/${crypto.randomUUID()}/${safeName}`;
      const storage = getSupabaseBrowserClient().storage.from('clipmaster-media');
      const uploaded = await storage.upload(path, uploadFile, {contentType:uploadFile.type, upsert:false});
      if (uploaded.error) throw uploaded.error;
      const response = await fetch('/api/library/upload', {method:'POST',headers:{'Content-Type':'application/json',Authorization:`Bearer ${session.access_token}`},body:JSON.stringify({path,fileName:uploadFile.name,mimeType:uploadFile.type,size:uploadFile.size,count:Number(count),duration:Number(duration),ratio,style})});
      const data = await response.json();
      if (!response.ok) throw new Error(data.message || 'Не удалось сохранить запись в библиотеке.');
      setStatus('Исходник сохранён в личном облаке. Автоматическая расшифровка и AI-анализ загруженных файлов — следующий этап интеграции.');
      setUploadFile(null);
      const picker = document.getElementById('clipmaster-upload') as HTMLInputElement | null; if (picker) picker.value='';
      await refreshJobs(session.access_token);
    } catch (error:any) { setStatus(error?.message || 'Не удалось загрузить видео.'); }
    finally { setUploadBusy(false); }
  }

  async function start(selectedUrl = url) {
    const targetUrl = selectedUrl.trim();
    if (!session) {
      setStatus('Чтобы запустить AI-анализ и сохранить клипы, сначала войдите в аккаунт ClipMaster.');
      document.querySelector('.auth-panel')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    if (!targetUrl) { setStatus('Вставьте ссылку на видео.'); return; }
    let parsedYouTube: URL; try { parsedYouTube = new URL(targetUrl); } catch { setStatus('Вставьте корректную ссылку YouTube.'); return; }
    const youtubeHost = parsedYouTube.hostname.toLowerCase().replace(/^www\./, '');
    if (!['youtube.com','m.youtube.com','music.youtube.com','youtu.be','youtube-nocookie.com'].includes(youtubeHost)) { setStatus('Вставьте корректную ссылку YouTube.'); return; }
    setUrl(targetUrl);
    setBusy(true); setStatus('Получаем субтитры и отправляем анализ в бесплатную очередь AI…'); setClips([]);
    try {
      const response = await fetch('/api/analyze',{
        method:'POST',
        headers:{'Content-Type':'application/json',Authorization:`Bearer ${session.access_token}`},
        body:JSON.stringify({url:targetUrl,count:Number(count),duration:Number(duration),ratio,style})
      });
      const data = await response.json();
      setStatus(data.message || 'Запрос обработан.');
      if (data.clips) setClips(data.clips);
      await refreshJobs(session.access_token);
    } catch {
      setStatus('Сервер API пока не доступен.');
    } finally { setBusy(false); }
  }

  return <main>
    <header>
      <div className="brand"><div className="logo">CM</div><div><b>ClipMaster</b><span>AI STUDIO</span></div></div>
      <div className="pill">CLOUD VIDEO WORKFLOW</div>
    </header>
    <section className="hero">
      <p className="eyebrow">AI VIDEO CONTENT STUDIO</p>
      <h1>Превращай длинные видео<br/><em>в короткие клипы</em></h1>
      <p className="lead">Ищи перспективные темы, добавляй YouTube-ссылки или загружай свои видео. Все материалы собраны в одной облачной библиотеке.</p>
    </section>
    <section className="panel auth-panel">
      <div className="step"><span>00</span><div><h2>{session ? 'Облачный аккаунт подключён' : 'Вход в ClipMaster'}</h2><p>{session ? session.user.email : 'Создай аккаунт или войди, чтобы сохранять задания в личном облаке.'}</p></div></div>
      {session ? <button className="secondary-button" onClick={signOut}>Выйти из аккаунта</button> : <form onSubmit={authenticate}>
        <div className="auth-fields">
          <input type="email" placeholder="Электронная почта" value={email} onChange={e=>setEmail(e.target.value)} required autoComplete="email"/>
          <input type="password" placeholder="Пароль (не менее 6 символов)" value={password} onChange={e=>setPassword(e.target.value)} required minLength={6} autoComplete={authMode==='signup'?'new-password':'current-password'}/>
        </div>
        <div className="auth-actions">
          <button type="submit" disabled={authBusy}>{authBusy?'Подождите…':authMode==='signin'?'Войти':'Создать аккаунт'}</button>
          <button type="button" className="secondary-button" onClick={()=>{setAuthMode(authMode==='signin'?'signup':'signin');setAuthMessage('');}}>{authMode==='signin'?'Регистрация':'У меня уже есть аккаунт'}</button>
        </div>
      </form>}
      {authMessage&&<div className="status">{authMessage}</div>}
    </section>
    <section className="panel niche-panel">
      <div className="step"><span>01</span><div><h2>Поиск по нишам и трендам</h2><p>Выбери направления для поиска. Настройки сохраняются в этом браузере.</p></div></div>
      <div className="trend-global">
        <label>Основной язык<select value={trendLanguage} onChange={e=>setTrendLanguage(e.target.value)}><option>Любой</option><option>Русский</option><option>Английский</option><option>Испанский</option><option>Немецкий</option></select></label>
        <label>Основной регион<select value={trendRegion} onChange={e=>setTrendRegion(e.target.value)}><option>Весь мир</option><option>США</option><option>Великобритания</option><option>Европа</option><option>Россия</option><option>Беларусь</option><option>Казахстан</option></select></label>
      </div>
      <div className="niche-list">{niches.map(n=><article className={n.enabled?'niche-card active':'niche-card'} key={n.id}>
        <div className="niche-top"><label className="niche-toggle"><input type="checkbox" checked={n.enabled} onChange={e=>updateNiche(n.id,{enabled:e.target.checked})}/><b>{n.name}</b></label><span>{n.priority}</span></div>
        <div className="niche-options">
          <label>Язык<select value={n.language} onChange={e=>updateNiche(n.id,{language:e.target.value})}><option>Любой</option><option>Русский</option><option>Английский</option><option>Испанский</option><option>Немецкий</option></select></label>
          <label>Регион<select value={n.region} onChange={e=>updateNiche(n.id,{region:e.target.value})}><option>Весь мир</option><option>США</option><option>Великобритания</option><option>Европа</option><option>Россия</option><option>Беларусь</option><option>Казахстан</option></select></label>
          <label>Мин. интерес<select value={n.minViews} onChange={e=>updateNiche(n.id,{minViews:e.target.value})}><option value="1000">1 тыс.</option><option value="5000">5 тыс.</option><option value="10000">10 тыс.</option><option value="20000">20 тыс.</option><option value="50000">50 тыс.</option><option value="100000">100 тыс.</option></select></label>
          <label>Свежесть<select value={n.freshness} onChange={e=>updateNiche(n.id,{freshness:e.target.value})}><option value="1">За 24 часа</option><option value="3">За 3 дня</option><option value="7">За неделю</option><option value="14">За 2 недели</option><option value="30">За месяц</option></select></label>
          <label>Приоритет<select value={n.priority} onChange={e=>updateNiche(n.id,{priority:e.target.value})}><option>Высокий</option><option>Средний</option><option>Низкий</option></select></label>
        </div></article>)}</div>
      <div className="add-niche"><input value={customNiche} onChange={e=>setCustomNiche(e.target.value)} placeholder="Добавить свою нишу, например: кулинария"/><button className="secondary-button" onClick={addCustomNiche} disabled={!customNiche.trim()}>Добавить нишу</button></div>
      <div className="trend-actions"><button onClick={saveTrendSettings}>Сохранить настройки ниш</button><button className="secondary-button" onClick={()=>void findTrends()} disabled={trendBusy}>{trendBusy?'Ищем тренды…':'Найти тренды по выбранным нишам'}</button></div>
      {trendSaved&&<div className="status">Настройки ниш сохранены.</div>}{trendError&&<div className="status">{trendError}</div>}
      {trendItems.length>0&&<div className="trend-results"><h3>Обнаруженные трендовые темы</h3><p className="muted">Оценка отражает совпадение темы и свежесть сигнала, а не просмотры ролика.</p>{trendItems.map((item,i)=><article key={item.url+i}><div><b>{item.title}</b><span>{item.niche} · {({US:'США',GB:'Великобритания',DE:'Германия',RU:'Россия',BY:'Беларусь',KZ:'Казахстан'} as Record<string,string>)[item.region||'']||item.region||'регион не указан'} · сигнал {item.score}/100</span></div><small>{(item.traffic ? 'Оценочный поисковый интерес Google Trends: ≈'+String(item.traffic).replace(/\s*(просмотров|views)\s*/i,'')+' · ' : '')+item.published}</small><a href={item.url} target="_blank" rel="noreferrer">Открыть источник ↗</a>{item.videoUrl&&<a href={item.videoUrl} target="_blank" rel="noreferrer">Найти видео на YouTube ↗</a>}</article>)}</div>}
      {trendItems.length>0&&<div className="video-discovery">
        <button className="secondary-button" onClick={()=>void findVideos()} disabled={videoBusy}>{videoBusy?"Ищем и оцениваем ролики…":"Найти конкретные видео и оценить статистику"}</button>
        {videoError&&<div className="status">{videoError}</div>}
        {videoDiagnostics&&<div className="status"><b>Диагностика поиска</b><br/>Тем проверено: {videoDiagnostics.trendsQueried} · кандидатов от YouTube: {videoDiagnostics.searchCandidates} · уникальных: {videoDiagnostics.uniqueCandidates}<br/>Получено карточек со статистикой: {videoDiagnostics.detailsFetched} · длинных видео: {videoDiagnostics.longVideos} · Shorts/коротких отсеяно: {videoDiagnostics.shortsFilteredOut} · слабых по статистике отсеяно: {videoDiagnostics.weakFilteredOut} · дублей убрано: {videoDiagnostics.duplicatesRemoved}<br/>Период поиска: {videoDiagnostics.searchWindowDays} дн. · минимальная длина: 3:01</div>}
        {videoItems.length>0&&<div className="video-results"><h3>Перспективные видео</h3><p className="muted">Рейтинг учитывает средний темп просмотров с момента публикации и вовлечённость. Это не подтверждённый рост просмотров. Нажми «Нарезать это видео», чтобы AI выбрал фрагменты по субтитрам. Для создания MP4 потребуется исходный файл, на обработку которого у тебя есть разрешение.</p>
          <div className="auth-actions"><button className="secondary-button" onClick={()=>void captureVideoSnapshots()} disabled={!session||trackingBusy}>{trackingBusy?'Сохраняем…':'Снять статистику сейчас'}</button><button type="button" className="secondary-button" onClick={()=>setTrackingEnabled(v=>!v)} disabled={!session}>{trackingEnabled?'Выключить мониторинг':'Мониторинг каждые 30 минут'}</button></div>
          {!session&&<p className="muted">Войди в аккаунт, чтобы сохранять историю изменений.</p>}
          {trackingMessage&&<div className="status">{trackingMessage}</div>}
          {videoItems.map(v=><article key={v.id}>{v.thumbnail&&<img src={v.thumbnail} alt="" onError={e=>{const img=e.currentTarget;if(!img.dataset.fallback){img.dataset.fallback='1';img.src=`https://i.ytimg.com/vi/${v.id}/hqdefault.jpg`;}else{img.style.display='none';}}} />}<div className="video-copy"><b>{v.title}</b><span>{v.channel} · {v.niche} · оценка {v.score}/100</span><small>{v.views.toLocaleString("ru-RU")} просмотров · {v.likes.toLocaleString("ru-RU")} лайков · {v.comments.toLocaleString("ru-RU")} комментариев</small><small>В среднем {v.viewsPerHour.toLocaleString("ru-RU")} просмотров/час · вовлечённость {v.engagementRate}%</small><a href={v.url} target="_blank" rel="noreferrer">Открыть ролик на YouTube ↗</a><button type="button" className="secondary-button" onClick={()=>void start(v.url)} disabled={busy}>{busy&&url===v.url?'Отправляем на анализ…':session?'Нарезать это видео':'Войти, чтобы нарезать'}</button></div></article>)}
          {trackingHistory.length>0&&<div className="tracking-history"><h4>Динамика отслеживаемых видео</h4>{trackingHistory.map(item=><p key={item.videoId}><b>{item.title}</b> — {item.previousViews===null?'Первый снимок, ожидаем следующий':`+${Math.max(0,item.viewsDelta||0).toLocaleString("ru-RU")} просмотров с прошлого снимка · ${item.viewsPerHourSinceLast} в час`}</p>)}</div>}
        </div>}
        {videoNote&&<p className="muted niche-note">{videoNote}</p>}
      </div>}
      <p className="muted niche-note">Трендовые темы и их поисковый интерес поступают из Google Trends. Для поиска конкретных роликов и их статистики нужен YouTube Data API key в настройках Preview Vercel.</p>
    </section>
    <section className="panel source-panel">
      <div className="step"><span>02</span><div><h2>Добавить видео в общую библиотеку</h2><p>Один редактор для всех источников. Выбери способ добавления материала.</p></div></div>
      <div className="auth-actions source-tabs"><button type="button" className={sourceMode==='youtube'?'':'secondary-button'} onClick={()=>setSourceMode('youtube')}>YouTube</button><button type="button" className={sourceMode==='upload'?'':'secondary-button'} onClick={()=>setSourceMode('upload')}>Загрузить файл</button></div>
      {sourceMode==='youtube'&&<div className="source-entry"><label>Ссылка на YouTube<input className="url" type="url" placeholder="https://youtube.com/watch?v=..." value={url} onChange={e=>setUrl(e.target.value)}/></label><button onClick={()=>void start()} disabled={busy||!session}>{busy?'Анализируем…':'✦ Анализировать видео'}</button><p className="muted">AI анализирует доступные субтитры, выбирает лучшие моменты и сохраняет проект в облаке. Для создания MP4 нужен разрешённый исходный файл.</p></div>}
      {sourceMode==='upload'&&<div className="source-entry"><label>Видео с устройства<input id="clipmaster-upload" className="url" type="file" accept="video/mp4,video/webm,video/quicktime" onChange={e=>setUploadFile(e.target.files?.[0]||null)}/></label><p className="muted">Файл MP4, MOV или WebM загрузится напрямую в приватное облако Supabase. Текущий лимит — 50 МБ. AI-транскрибация локальных файлов ещё не подключена.</p><button onClick={()=>void uploadToLibrary()} disabled={uploadBusy||!session||!uploadFile}>{uploadBusy?'Загружаем…':'Сохранить в облачную библиотеку'}</button></div>}
      <div className="step second"><span>03</span><div><h2>Настройки клипов</h2><p>Общие настройки редактора для добавляемых видео</p></div></div>
      <div className="settings">
        <label>Количество клипов<select value={count} onChange={e=>setCount(e.target.value)}>{['3','5','10','15','20'].map(x=><option key={x}>{x}</option>)}</select></label>
        <label>Длительность<select value={duration} onChange={e=>setDuration(e.target.value)}>{['15','30','45','60','90'].map(x=><option key={x} value={x}>{x} секунд</option>)}</select></label>
        <label>Формат<select value={ratio} onChange={e=>setRatio(e.target.value)}><option>9:16</option><option>1:1</option><option>16:9</option></select></label>
        <label>Стиль<select value={style} onChange={e=>setStyle(e.target.value)}><option>Динамичный</option><option>Подкаст</option><option>Обучающий</option><option>Юмор</option><option>Драматичный</option></select></label>
      </div>
      <div className="step second"><span>04</span><div><h2>Облачная библиотека</h2><p>Планы клипов хранятся в твоём аккаунте Supabase</p></div></div>
      <div className="platforms">
        <div><b>☁️ Supabase Storage</b><small>Приватное хранилище создано; MP4 появятся после подключения рендер-воркера.</small></div>
        <div><b>▶ YouTube Shorts</b><small>Подключение официальной публикации — следующий этап.</small></div>
        <div><b>♪ TikTok · ◎ Reels</b><small>Нужны OAuth-доступы и разрешения платформ.</small></div>
      </div>
      {status&&<div className="status">{status}</div>}
    </section>
    {clips.length>0&&<section className="panel results"><h2>Найденные моменты</h2><p>Таймкоды сохранены в облаке. Перед созданием MP4 нужен источник видео, который разрешено обрабатывать.</p>{clips.map((c,i)=><article key={i}><h3>{i+1}. {c.title}</h3><b>{time(c.start_seconds)} – {time(c.end_seconds)}</b><p>{c.hook}</p><small>{c.reason}</small></article>)}</section>}
    <section className="panel history">
      <div className="step"><span>05</span><div><h2>Мои задания</h2><p>История хранится в твоём аккаунте и доступна после входа.</p></div></div>
      {jobsBusy&&<p className="muted">Загружаем историю…</p>}
      {!jobsBusy && session && jobs.length===0&&<p className="muted">Пока нет сохранённых заданий.</p>}
      {!session&&<p className="muted">Войди, чтобы увидеть свою облачную библиотеку.</p>}
      {jobs.map(job=><article key={job.id} className="job-card">
        <div className="job-head"><b>{job.clips?.length || 0} клипов · {job.aspect_ratio}</b><span>{job.status === 'awaiting_source' && !job.source_storage_path && !job.source_drive_file_id ? 'Анализ завершён · получите исходное видео' : statusLabel[job.status] || job.status}</span></div>
        {job.source_type === 'user_upload' ? <p className="muted">Файл: {job.source_url.replace(/^upload:\/\//, '')}</p> : <a href={job.source_url} target="_blank" rel="noreferrer">Открыть исходный материал ↗</a>}
        <small>{new Date(job.created_at).toLocaleString()}</small>
        {job.error_message && <div className="status"><b>Ошибка:</b> {job.error_message}</div>}
        {job.source_type === 'youtube' && job.source_storage_path && <p className="muted">Исходное видео сохранено в приватном облаке Supabase.</p>}
        {(job.status === 'awaiting_source' || job.status === 'failed') && job.source_type === 'youtube' && !job.source_storage_path && <div className="source-actions">
          <p className="muted">Импорт исходного видео можно запустить отдельно от AI-субтитров. Используйте только видео, на обработку которого у вас есть права.</p>
          <button className="render-button" onClick={() => void importYouTube(job)}>Получить исходное видео в облако</button>
          <details><summary>Или указать прямую ссылку на свой MP4 / MOV / WebM</summary>
            <input className="url" type="url" placeholder="https://ваше-хранилище.example/video.mp4" value={sourceUrl} onChange={e=>setSourceUrl(e.target.value)} />
            <button className="secondary-button" onClick={() => void importSource(job)}>Импортировать прямую ссылку</button>
          </details>
        </div>}
        {job.source_type === 'user_upload' && <p className="muted">Исходник уже находится в приватном облаке. AI-транскрибация и подбор моментов для загруженных файлов ещё подключаются.</p>}
        {job.source_storage_path && ['awaiting_source','failed'].includes(job.status) && <details className="source-actions">
          <summary>Добавить фрагмент вручную</summary>
          <p className="muted">Если AI не смог получить субтитры, укажи начало и конец фрагмента самостоятельно. Исходник уже находится в облаке.</p>
          <label>Название<input className="url" id={'manual-title-' + job.id} defaultValue="Мой фрагмент"/></label>
          <div className="settings"><label>Начало, сек.<input className="url" id={'manual-start-' + job.id} type="number" min="0" step="0.1" defaultValue="0"/></label><label>Конец, сек.<input className="url" id={'manual-end-' + job.id} type="number" min="0.1" step="0.1" defaultValue={String(job.target_duration_seconds || 30)}/></label></div>
          <button className="secondary-button" onClick={()=>void addManualClip(job)}>Добавить фрагмент</button>
        </details>}
        {(job.clips||[]).length>0 && ['awaiting_source','failed'].includes(job.status) && <><button className="render-button" disabled={jobActionBusy===job.id} onClick={()=>void startClipRender(job)}>{jobActionBusy===job.id ? 'Подождите…' : job.source_storage_path || job.source_drive_file_id ? 'Нарезать видео' : 'Нарезать видео · сначала получить исходник'}</button>{jobActionMessage[job.id]&&<div className="status">{jobActionMessage[job.id]}</div>}</>}
        {job.status === 'ready' && <p className="muted">MP4 готовы и сохранены в приватном облаке.</p>}
        {(job.clips||[]).map(clip=><div className="saved-clip" key={clip.id || clip.clip_index}>
          <div><b>{clip.clip_index}. {clip.title}</b><span>{time(clip.start_seconds)} – {time(clip.end_seconds)}</span></div>
          {job.source_type !== 'user_upload' && <a href={job.source_url + (job.source_url.includes('?') ? '&' : '?') + 't=' + Math.floor(clip.start_seconds)} target="_blank" rel="noreferrer">Посмотреть момент ↗</a>}
          {clip.download_url && <a className="secondary-button" href={clip.download_url} download>Скачать MP4</a>}
          {clip.id && ['awaiting_source','failed'].includes(job.status) && <details><summary>Редактировать таймкоды и название</summary>
            <label>Название<input className="url" id={'clip-title-' + clip.id} defaultValue={clip.title}/></label>
            <div className="settings"><label>Начало, сек.<input className="url" id={'clip-start-' + clip.id} type="number" min="0" step="0.1" defaultValue={clip.start_seconds}/></label><label>Конец, сек.<input className="url" id={'clip-end-' + clip.id} type="number" min="0.1" step="0.1" defaultValue={clip.end_seconds}/></label></div>
            <button className="secondary-button" onClick={()=>void saveClipEdit(job,clip)}>Сохранить фрагмент</button>
          </details>}
        </div>)}
      </article>)}
    </section>
    <section className="features">
      <div><span>✦</span><h3>AI подбор моментов</h3><p>Анализ субтитров и поиск сильных фрагментов.</p></div>
      <div><span>☁</span><h3>Личное облако</h3><p>История и планы клипов защищены аккаунтом.</p></div>
      <div><span>↗</span><h3>Автопубликация</h3><p>Следующий этап — официальные API площадок.</p></div>
    </section>
    <footer>CLIPMASTER AI STUDIO <span>·</span> CLOUD FOUNDATION</footer>
  </main>;
}
