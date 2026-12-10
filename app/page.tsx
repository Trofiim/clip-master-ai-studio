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
};
type Job = {
  id: string;
  source_url: string;
  status: string;
  requested_clip_count: number;
  aspect_ratio: string;
  created_at: string;
  source_storage_path?: string | null;
  source_drive_file_id?: string | null;
  clips?: Clip[];
};

const statusLabel: Record<string,string> = {
  queued: 'В очереди',
  reading_captions: 'Получаем субтитры',
  analyzing: 'AI анализирует (бесплатная очередь)',
  awaiting_source: 'Моменты сохранены · ждём исходный файл с разрешением',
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
  const [count,setCount] = useState('5');
  const [duration,setDuration] = useState('30');
  const [ratio,setRatio] = useState('9:16');
  const [style,setStyle] = useState('Динамичный');
  const [status,setStatus] = useState('');
  const [busy,setBusy] = useState(false);
  const [clips,setClips] = useState<Clip[]>([]);
  const [jobs,setJobs] = useState<Job[]>([]);
  const [jobsBusy,setJobsBusy] = useState(false);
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

  const accessToken = useMemo(() => session?.access_token || '', [session?.access_token]);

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

  async function uploadSource(job: Job, file?: File) {
    if (!session || !file) return;
    if (!file.type.startsWith('video/')) { setAuthMessage('Выберите видеофайл.'); return; }
    const maxFileSize = 500 * 1024 * 1024;
    if (file.size > maxFileSize) { setAuthMessage('Файл больше 500 МБ. Уменьшите размер видео или выберите другой файл.'); return; }
    setAuthMessage('Подготавливаем видео к загрузке в облако…');
    try {
      const ext = file.name.split('.').pop()?.toLowerCase().replace(/[^a-z0-9]/g, '') || 'mp4';
      const basePath = session.user.id + '/' + job.id + '/';
      const manifestPath = basePath + 'source.manifest.json';
      const client = getSupabaseBrowserClient();
      const bucket = client.storage.from('clipmaster-media');
      const chunkSize = 40 * 1024 * 1024;
      const totalChunks = Math.ceil(file.size / chunkSize);
      for (let index = 0; index < totalChunks; index++) {
        const start = index * chunkSize;
        const end = Math.min(start + chunkSize, file.size);
        const part = file.slice(start, end, 'application/octet-stream');
        const partPath = basePath + 'source.parts/part-' + String(index).padStart(5, '0');
        setAuthMessage('Загружаем часть ' + (index + 1) + ' из ' + totalChunks + '…');
        const { error: partError } = await bucket.upload(partPath, part, { upsert: true, contentType: 'application/octet-stream' });
        if (partError) throw partError;
      }
      const manifest = {
        version: 1,
        original_name: file.name,
        extension: ext,
        content_type: file.type,
        size: file.size,
        chunk_size: chunkSize,
        chunks: Array.from({ length: totalChunks }, (_, index) =>
          basePath + 'source.parts/part-' + String(index).padStart(5, '0')
        )
      };
      const { error: manifestError } = await bucket.upload(
        manifestPath,
        new Blob([JSON.stringify(manifest)], { type: 'application/json' }),
        { upsert: true, contentType: 'application/json' }
      );
      if (manifestError) throw manifestError;
      const { error: updateError } = await client.from('video_jobs').update({ source_storage_path: manifestPath }).eq('id', job.id).eq('user_id', session.user.id);
      if (updateError) throw updateError;
      setAuthMessage('Исходник сохранён в приватном облаке.');
      await refreshJobs(session.access_token);
    } catch (error: any) { setAuthMessage(error?.message || 'Не удалось загрузить исходник.'); }
  }
  async function connectDriveSource(job: Job, driveUrl: string) {
    if (!session) return;
    setAuthMessage('Сохраняем ссылку Google Drive…');
    try {
      const response = await fetch('/api/source/drive', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + session.access_token },
        body: JSON.stringify({ jobId: job.id, driveUrl })
      });
      const data = await response.json();
      setAuthMessage(data.message || 'Источник Google Drive сохранён.');
      if (response.ok) await refreshJobs(session.access_token);
    } catch { setAuthMessage('Не удалось сохранить ссылку Google Drive.'); }
  }
  async function renderJob(job: Job) {
    if (!session) return;
    setAuthMessage('Отправляем задание облачному FFmpeg…');
    try {
      const response = await fetch('/api/render', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + session.access_token }, body: JSON.stringify({ jobId: job.id }) });
      const data = await response.json(); setAuthMessage(data.message || 'Запрос на монтаж отправлен.');
      await refreshJobs(session.access_token);
    } catch { setAuthMessage('Не удалось связаться с облачным рендерером.'); }
  }
  async function start() {
    if (!session) { setStatus('Сначала войдите в ClipMaster.'); return; }
    if (!url.trim()) { setStatus('Вставьте ссылку на видео.'); return; }
    if (!/youtube\.com|youtu\.be/i.test(url)) { setStatus('Пока принимаются ссылки YouTube.'); return; }
    setBusy(true); setStatus('Получаем субтитры и отправляем анализ в бесплатную очередь AI…'); setClips([]);
    try {
      const response = await fetch('/api/analyze',{
        method:'POST',
        headers:{'Content-Type':'application/json',Authorization:`Bearer ${session.access_token}`},
        body:JSON.stringify({url,count:Number(count),duration:Number(duration),ratio,style})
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
      <p className="lead">Вставь YouTube-ссылку. AI найдёт сильные моменты, а история заданий и планы клипов сохраняются в твоём облачном аккаунте.</p>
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
    <section className="panel">
      <div className="step"><span>01</span><div><h2>Источник видео</h2><p>Публичная ссылка YouTube с доступными субтитрами</p></div></div>
      <input className="url" type="url" placeholder="https://youtube.com/watch?v=..." value={url} onChange={e=>setUrl(e.target.value)}/>
      <div className="step second"><span>02</span><div><h2>Настройки клипов</h2><p>Настрой результат</p></div></div>
      <div className="settings">
        <label>Количество клипов<select value={count} onChange={e=>setCount(e.target.value)}>{['3','5','10','15','20'].map(x=><option key={x}>{x}</option>)}</select></label>
        <label>Длительность<select value={duration} onChange={e=>setDuration(e.target.value)}>{['15','30','45','60','90'].map(x=><option key={x} value={x}>{x} секунд</option>)}</select></label>
        <label>Формат<select value={ratio} onChange={e=>setRatio(e.target.value)}><option>9:16</option><option>1:1</option><option>16:9</option></select></label>
        <label>Стиль<select value={style} onChange={e=>setStyle(e.target.value)}><option>Динамичный</option><option>Подкаст</option><option>Обучающий</option><option>Юмор</option><option>Драматичный</option></select></label>
      </div>
      <div className="step second"><span>03</span><div><h2>Облачная библиотека</h2><p>Планы клипов хранятся в твоём аккаунте Supabase</p></div></div>
      <div className="platforms">
        <div><b>☁️ Supabase Storage</b><small>Приватное хранилище создано; MP4 появятся после подключения рендер-воркера.</small></div>
        <div><b>▶ YouTube Shorts</b><small>Подключение официальной публикации — следующий этап.</small></div>
        <div><b>♪ TikTok · ◎ Reels</b><small>Нужны OAuth-доступы и разрешения платформ.</small></div>
      </div>
      <button onClick={start} disabled={busy || !session}>{busy?'Анализируем…':'✦  Найти лучшие моменты'}</button>
      {status&&<div className="status">{status}</div>}
    </section>
    {clips.length>0&&<section className="panel results"><h2>Найденные моменты</h2><p>Таймкоды сохранены в облаке. Перед созданием MP4 нужен источник видео, который разрешено обрабатывать.</p>{clips.map((c,i)=><article key={i}><h3>{i+1}. {c.title}</h3><b>{time(c.start_seconds)} – {time(c.end_seconds)}</b><p>{c.hook}</p><small>{c.reason}</small></article>)}</section>}
    <section className="panel history">
      <div className="step"><span>04</span><div><h2>Мои задания</h2><p>История хранится в твоём аккаунте и доступна после входа.</p></div></div>
      {jobsBusy&&<p className="muted">Загружаем историю…</p>}
      {!jobsBusy && session && jobs.length===0&&<p className="muted">Пока нет сохранённых заданий.</p>}
      {!session&&<p className="muted">Войди, чтобы увидеть свою облачную библиотеку.</p>}
      {jobs.map(job=><article key={job.id} className="job-card">
        <div className="job-head"><b>{job.clips?.length || 0} клипов · {job.aspect_ratio}</b><span>{statusLabel[job.status] || job.status}</span></div>
        <a href={job.source_url} target="_blank" rel="noreferrer">Открыть исходное видео на YouTube ↗</a>
        <small>{new Date(job.created_at).toLocaleString()}</small>
        {job.status === 'awaiting_source' && <div className="source-actions">
          <label className="source-file">Ссылка на исходное видео в Google Drive
            <input type="url" placeholder="https://drive.google.com/file/d/..." id={'drive-' + job.id} />
          </label>
          <p className="muted">В Google Drive откройте доступ «Все, у кого есть ссылка — Читатель». Скачивать файл на устройство не нужно.</p>
          <button className="render-button" onClick={() => {
            const field = document.getElementById('drive-' + job.id) as HTMLInputElement | null;
            if (field?.value.trim()) void connectDriveSource(job, field.value.trim());
            else setAuthMessage('Вставьте ссылку Google Drive.');
          }}>Подключить Google Drive</button>
          {job.source_drive_file_id && <button className="render-button" onClick={() => void renderJob(job)}>Создать MP4 в облаке</button>}
        </div>}
        {job.status === 'ready' && <p className="muted">MP4 готовы и сохранены в приватном облаке.</p>}
        {(job.clips||[]).map(clip=><div className="saved-clip" key={clip.id || clip.clip_index}><b>{clip.clip_index}. {clip.title}</b><span>{time(clip.start_seconds)} – {time(clip.end_seconds)}</span></div>)}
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
