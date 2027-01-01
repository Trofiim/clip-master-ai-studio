"use client";

import { useEffect, useRef, useState } from "react";

function clock(value: number) {
  const seconds = Math.max(0, Math.floor(value || 0));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export default function PlayerPage() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const stopTimerRef = useRef<number | null>(null);
  const [url, setUrl] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [objectUrl, setObjectUrl] = useState("");
  const [remoteUrl, setRemoteUrl] = useState("");
  const [start, setStart] = useState("0");
  const [end, setEnd] = useState("30");
  const [duration, setDuration] = useState(0);
  const [current, setCurrent] = useState(0);
  const [recording, setRecording] = useState(false);
  const [message, setMessage] = useState("Добавьте разрешённый MP4-файл или прямую ссылку на MP4.");
  const [outputUrl, setOutputUrl] = useState("");

  useEffect(() => () => {
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    if (outputUrl) URL.revokeObjectURL(outputUrl);
    if (stopTimerRef.current) window.clearTimeout(stopTimerRef.current);
    if (recorderRef.current && recorderRef.current.state !== "inactive") recorderRef.current.stop();
    streamRef.current?.getTracks().forEach(track => track.stop());
  }, [objectUrl, outputUrl]);

  function clearOutput() {
    if (outputUrl) URL.revokeObjectURL(outputUrl);
    setOutputUrl("");
  }

  function loadFile(next: File | null) {
    if (!next) return;
    if (!next.type.startsWith("video/")) {
      setMessage("Выберите видеофайл.");
      return;
    }
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    const nextUrl = URL.createObjectURL(next);
    setFile(next);
    setUrl("");
    setRemoteUrl("");
    setObjectUrl(nextUrl);
    clearOutput();
    setDuration(0);
    setCurrent(0);
    setMessage("Файл открыт. Укажите начало и конец фрагмента.");
  }

  function loadUrl() {
    const value = url.trim();
    if (!/^https:\/\//i.test(value) || !/\.mp4(?:$|[?#])/i.test(value)) {
      setMessage("Нужна прямая HTTPS-ссылка на MP4. Ссылки на страницы YouTube здесь не поддерживаются.");
      return;
    }
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    setFile(null);
    setObjectUrl("");
    setRemoteUrl(value);
    clearOutput();
    setDuration(0);
    setCurrent(0);
    setMessage("Загружаем видео. Для захвата удалённый сервер должен разрешать CORS.");
  }

  function seekTo(value: number) {
    const video = videoRef.current;
    if (!video || video.readyState < 1 || !Number.isFinite(value)) return;
    video.currentTime = Math.max(0, Math.min(value, duration || value));
  }

  function finishRecording(recorder: MediaRecorder) {
    if (stopTimerRef.current) window.clearTimeout(stopTimerRef.current);
    stopTimerRef.current = null;
    const mimeType = recorder.mimeType || "video/webm";
    const blob = new Blob(chunksRef.current, { type: mimeType });
    streamRef.current?.getTracks().forEach(track => track.stop());
    streamRef.current = null;
    setRecording(false);
    if (!blob.size) {
      setMessage("Браузер не передал данные записи. Проверьте источник и попробуйте локальный MP4.");
      return;
    }
    clearOutput();
    setOutputUrl(URL.createObjectURL(blob));
    setMessage("Фрагмент записан. Можно скачать файл WebM.");
  }

  async function recordSegment() {
    const video = videoRef.current;
    if (!video || video.readyState < 2) {
      setMessage("Сначала дождитесь загрузки видео.");
      return;
    }
    const from = Number(start);
    const to = Number(end);
    if (!Number.isFinite(from) || !Number.isFinite(to) || from < 0 || to <= from || (duration && to > duration)) {
      setMessage("Проверьте таймкоды: конец должен быть позже начала и находиться внутри видео.");
      return;
    }
    const captureVideo = video as HTMLVideoElement & { captureStream?: () => MediaStream };
    if (typeof captureVideo.captureStream !== "function") {
      setMessage("Этот браузер не поддерживает захват медиапотока. Попробуйте актуальный Chrome или Edge.");
      return;
    }
    if (typeof MediaRecorder === "undefined") {
      setMessage("В этом браузере недоступна запись MediaRecorder.");
      return;
    }
    let stream: MediaStream | null = null;
    let recorder: MediaRecorder | null = null;
    try {
      clearOutput();
      if (!video.paused) video.pause();
      if (Math.abs(video.currentTime - from) > 0.05) {
        await new Promise<void>((resolve, reject) => {
          const timeout = window.setTimeout(() => reject(new Error("Не удалось перейти к выбранному времени.")), 10000);
          video.addEventListener("seeked", () => { window.clearTimeout(timeout); resolve(); }, { once: true });
          video.currentTime = from;
        });
      }
      stream = captureVideo.captureStream();
      streamRef.current = stream;
      if (!stream.getVideoTracks().length) throw new Error("Браузер не получил видеодорожку для записи.");
      const mimeType = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"].find(type => MediaRecorder.isTypeSupported(type));
      if (!mimeType) throw new Error("Браузер не поддерживает подходящий формат записи WebM.");
      recorder = new MediaRecorder(stream, { mimeType });
      recorderRef.current = recorder;
      chunksRef.current = [];
      recorder.ondataavailable = event => { if (event.data.size) chunksRef.current.push(event.data); };
      recorder.onstop = () => finishRecording(recorder!);
      recorder.onerror = () => {
        stream?.getTracks().forEach(track => track.stop());
        streamRef.current = null;
        setRecording(false);
        setMessage("Ошибка записи. Источник мог запретить захват видео или звука.");
      };
      recorder.start(250);
      setRecording(true);
      setMessage(`Записываем выбранный фрагмент: ${clock(from)}–${clock(to)}.`);
      await video.play();
      stopTimerRef.current = window.setTimeout(() => {
        if (recorder && recorder.state !== "inactive") recorder.stop();
        video.pause();
      }, (to - from) * 1000);
    } catch (error) {
      if (recorder && recorder.state !== "inactive") recorder.stop();
      else {
        stream?.getTracks().forEach(track => track.stop());
        streamRef.current = null;
      }
      setRecording(false);
      setMessage(error instanceof Error ? error.message : "Не удалось записать фрагмент.");
    }
  }

  function stopRecording() {
    if (stopTimerRef.current) window.clearTimeout(stopTimerRef.current);
    stopTimerRef.current = null;
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") recorder.stop();
    videoRef.current?.pause();
  }

  return (
    <main style={{minHeight:"100vh",background:"#101114",color:"#f4f4f6",padding:"32px 18px",fontFamily:"Arial,sans-serif"}}>
      <div style={{maxWidth:900,margin:"0 auto"}}>
        <a href="/" style={{color:"#aab0ff",textDecoration:"none"}}>← ClipMaster AI</a>
        <h1 style={{fontSize:30,margin:"22px 0 8px"}}>Player & Capture</h1>
        <p style={{color:"#a4a5ad",marginTop:0}}>Просмотр и запись выбранных фрагментов разрешённых видеоисточников.</p>
        <section style={{background:"#191a20",border:"1px solid #2b2c35",borderRadius:16,padding:18,marginTop:22}}>
          <label style={{display:"block",fontWeight:600,marginBottom:8}}>Открыть MP4 по прямой ссылке</label>
          <div style={{display:"flex",gap:8,flexWrap:"wrap"}}>
            <input value={url} onChange={e=>setUrl(e.target.value)} placeholder="https://example.com/video.mp4" style={{flex:"1 1 300px",minWidth:0,padding:12,borderRadius:9,border:"1px solid #383944",background:"#101114",color:"white"}} />
            <button onClick={loadUrl} style={buttonStyle}>Открыть ссылку</button>
          </div>
          <div style={{margin:"16px 0",color:"#8f9099",textAlign:"center"}}>или</div>
          <label style={{display:"inline-block",padding:"11px 14px",borderRadius:9,background:"#292a33",cursor:"pointer"}}>
            Выбрать видеофайл
            <input type="file" accept="video/*" onChange={e=>loadFile(e.target.files?.[0] || null)} style={{display:"none"}} />
          </label>
          {file && <span style={{marginLeft:12,color:"#b9bac3",fontSize:13}}>{file.name}</span>}
        </section>
        <section style={{marginTop:18,background:"#191a20",border:"1px solid #2b2c35",borderRadius:16,padding:14}}>
          <video ref={videoRef} crossOrigin="anonymous" src={objectUrl || remoteUrl || undefined} controls playsInline onLoadedMetadata={e=>{setDuration(e.currentTarget.duration || 0);setEnd(String(Math.min(30,Math.floor(e.currentTarget.duration || 30))));}} onTimeUpdate={e=>setCurrent(e.currentTarget.currentTime)} onError={()=>setMessage("Не удалось загрузить видео. Проверьте прямую MP4-ссылку, доступ и CORS.")} style={{width:"100%",maxHeight:500,background:"#080809",borderRadius:10}} />
          <div style={{display:"flex",justifyContent:"space-between",color:"#a4a5ad",fontSize:13,marginTop:8}}>
            <span>Позиция: {clock(current)}</span><span>Длительность: {duration ? clock(duration) : "—"}</span>
          </div>
          <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(150px,1fr))",gap:12,marginTop:20}}>
            <label style={{fontSize:13,color:"#b7b8c1"}}>Начало, сек.
              <input type="number" min="0" step="0.1" value={start} onChange={e=>setStart(e.target.value)} style={inputStyle}/>
            </label>
            <label style={{fontSize:13,color:"#b7b8c1"}}>Конец, сек.
              <input type="number" min="0" step="0.1" value={end} onChange={e=>setEnd(e.target.value)} style={inputStyle}/>
            </label>
          </div>
          <div style={{display:"flex",gap:8,flexWrap:"wrap",marginTop:14}}>
            <button onClick={()=>seekTo(Number(start))} style={buttonStyle}>Перейти к началу</button>
            <button onClick={()=>seekTo(Number(end))} style={buttonStyle}>Перейти к концу</button>
            {!recording ? <button onClick={recordSegment} style={{...buttonStyle,background:"#5b68ff"}}>Записать фрагмент</button> : <button onClick={stopRecording} style={{...buttonStyle,background:"#a33d4b"}}>Остановить запись</button>}
          </div>
          {outputUrl && <a href={outputUrl} download="clipmaster-segment.webm" style={{display:"inline-block",marginTop:16,color:"#bfc4ff",fontWeight:600}}>Скачать готовый фрагмент (WebM) ↓</a>}
        </section>
        <p role="status" style={{padding:14,background:"#191a20",borderRadius:10,color:"#c4c5ce",lineHeight:1.5,marginTop:16}}>{message}</p>
        <p style={{fontSize:12,color:"#777983",lineHeight:1.5}}>Захват доступен только для источников, которые разрешают воспроизведение и запись. Для прямых ссылок сторонний сервер должен разрешать кросс-доменное воспроизведение (CORS). Страница YouTube не является источником MP4 для этого инструмента. Запись формируется в браузере и пока не отправляется в облако.</p>
      </div>
    </main>
  );
}

const buttonStyle: React.CSSProperties = {padding:"11px 14px",border:0,borderRadius:9,background:"#30313a",color:"#fff",cursor:"pointer",fontWeight:600};
const inputStyle: React.CSSProperties = {display:"block",width:"100%",boxSizing:"border-box",marginTop:7,padding:11,borderRadius:9,border:"1px solid #383944",background:"#101114",color:"#fff"};
