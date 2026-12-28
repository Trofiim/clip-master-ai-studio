import os,tempfile,subprocess,json,socket,ipaddress,re,signal
from urllib.parse import urlparse
from pathlib import Path
import requests
import gdown
from fastapi import FastAPI,Header,HTTPException,BackgroundTasks
from pydantic import BaseModel
SUPABASE_URL=os.environ.get("SUPABASE_URL","").rstrip("/")
SERVICE_KEY=os.environ.get("SUPABASE_SERVICE_ROLE_KEY","")
WORKER_SECRET=os.environ.get("RENDER_WORKER_SECRET","")
BUCKET="clipmaster-media"
app=FastAPI(title="ClipMaster FFmpeg Worker")
class RenderRequest(BaseModel): job_id:str
class ImportRequest(BaseModel): job_id:str; source_url:str
def headers(extra=None):
 if not SUPABASE_URL or not SERVICE_KEY: raise RuntimeError("Supabase credentials missing")
 h={"apikey":SERVICE_KEY}
 if extra:h.update(extra)
 return h
def get(path):
 r=requests.get(f"{SUPABASE_URL}/rest/v1/{path}",headers=headers(),timeout=30);r.raise_for_status();return r.json()
def create_storage_signed_url(path,expires_in=86400):
 # Create a short-lived URL for Metricool to fetch a private MP4 directly from Storage.
 from urllib.parse import quote
 encoded_path=quote(path,safe="/")
 response=requests.post(
  f"{SUPABASE_URL}/storage/v1/object/sign/{BUCKET}/{encoded_path}",
  headers=headers({"Content-Type":"application/json"}),
  json={"expiresIn":expires_in},
  timeout=30
 )
 response.raise_for_status()
 payload=response.json()
 signed=payload.get("signedURL") or payload.get("signedUrl")
 if not signed: raise RuntimeError("Supabase не вернул подписанную ссылку на клип.")
 if signed.startswith("http://") or signed.startswith("https://"): return signed
 if not signed.startswith("/"): signed="/"+signed
 if signed.startswith("/storage/v1/"): return SUPABASE_URL+signed
 return SUPABASE_URL+"/storage/v1"+signed
def process_metricool_export_requests():
 # Only jobs explicitly queued by an authenticated owner/admin are processed.
 jobs=get("video_jobs?metadata->>_metricool_export_requested=eq.true&select=id,user_id,status,metadata&order=created_at.asc&limit=5")
 for job in jobs:
  job_id=job.get("id"); user_id=job.get("user_id")
  if not job_id or not user_id: continue
  metadata=job.get("metadata") or {}
  if not isinstance(metadata,dict): metadata={}
  try:
   clips=get(f"clips?job_id=eq.{job_id}&user_id=eq.{user_id}&select=id,clip_index,title,storage_path,status&order=clip_index.asc")
   if not clips or any(c.get("status")!="ready" or not c.get("storage_path") for c in clips):
    raise RuntimeError("Не все клипы задания готовы в Storage.")
   exports=[]
   for clip in clips:
    path=str(clip["storage_path"])
    if not path.startswith(str(user_id)+"/") or not path.lower().endswith(".mp4"):
     raise RuntimeError("Обнаружен недопустимый путь клипа.")
    exports.append({
     "clip_id":clip["id"],
     "clip_index":clip.get("clip_index"),
     "title":clip.get("title") or "Клип",
     "media_url":create_storage_signed_url(path,86400)
    })
   metadata["_metricool_export_requested"]=False
   metadata["_metricool_export_urls"]=exports
   metadata["_metricool_export_created_at"]=__import__("datetime").datetime.now(__import__("datetime").timezone.utc).isoformat()
   metadata.pop("_metricool_export_error",None)
   patch(f"video_jobs?id=eq.{job_id}",{"metadata":metadata})
  except Exception as exc:
   attempts=int(metadata.get("_metricool_export_attempts") or 0)+1
   metadata["_metricool_export_attempts"]=attempts
   metadata["_metricool_export_error"]=str(exc)[:400]
   if attempts>=5: metadata["_metricool_export_requested"]=False
   patch(f"video_jobs?id=eq.{job_id}",{"metadata":metadata})
def patch(path,payload):
 r=requests.patch(f"{SUPABASE_URL}/rest/v1/{path}",headers=headers({"Content-Type":"application/json","Prefer":"return=minimal"}),json=payload,timeout=30);r.raise_for_status()
def download(path,dest):
 with requests.get(f"{SUPABASE_URL}/storage/v1/object/{BUCKET}/{path}",headers=headers(),stream=True,timeout=120) as r:
  r.raise_for_status()
  with open(dest,"wb") as out:
   for chunk in r.iter_content(1024*1024):
    if chunk:out.write(chunk)
def download_source(path,dest):
 if not path.endswith("source.manifest.json"):
  download(path,dest)
  return
 r=requests.get(f"{SUPABASE_URL}/storage/v1/object/{BUCKET}/{path}",headers=headers(),timeout=60)
 r.raise_for_status()
 manifest=r.json()
 chunks=manifest.get("chunks")
 prefix=str(Path(path).parent).replace("\\\\","/")+"/source.parts/part-"
 if manifest.get("version")!=1 or not isinstance(chunks,list) or not chunks or len(chunks)>13:
  raise RuntimeError("Некорректное описание частей исходного видео.")
 with open(dest,"wb") as out:
  for index,part_path in enumerate(chunks):
   if not isinstance(part_path,str) or not part_path.startswith(prefix) or ".." in part_path:
    raise RuntimeError("Недопустимый путь части исходного видео.")
   with requests.get(f"{SUPABASE_URL}/storage/v1/object/{BUCKET}/{part_path}",headers=headers(),stream=True,timeout=120) as part:
    part.raise_for_status()
    for block in part.iter_content(1024*1024):
     if block:out.write(block)
 expected=manifest.get("size")
 if isinstance(expected,int) and dest.stat().st_size!=expected:
  raise RuntimeError("Размер собранного исходного видео не совпадает с исходным.")
def upload(path,source):
 with open(source,"rb") as data:
  r=requests.post(f"{SUPABASE_URL}/storage/v1/object/{BUCKET}/{path}",headers=headers({"Content-Type":"video/mp4","x-upsert":"true"}),data=data,timeout=300)
 r.raise_for_status()
def upload_manifest(path,payload):
 body=json.dumps(payload,separators=(",",":")).encode("utf-8")
 r=requests.post(f"{SUPABASE_URL}/storage/v1/object/{BUCKET}/{path}",headers=headers({"Content-Type":"video/mp4","x-upsert":"true"}),data=body,timeout=120)
 r.raise_for_status()
def upload_source_in_parts(source,user_id,job_id):
 size=source.stat().st_size
 part_size=40*1024*1024
 max_parts=13
 if size<=0: raise RuntimeError("Tunelio вернул пустой видеофайл.")
 if size>part_size*max_parts: raise RuntimeError("Видео превышает облачный лимит 520 МБ.")
 chunks=[]
 with open(source,"rb") as src:
  index=0
  while True:
   block=src.read(part_size)
   if not block: break
   part_path=f"{user_id}/{job_id}/source.parts/part-{index:02d}.mp4"
   with tempfile.NamedTemporaryFile(prefix="clipmaster-part-",suffix=".mp4",delete=False) as tmp:
    tmp.write(block)
    tmp_path=tmp.name
   try: upload(part_path,tmp_path)
   finally:
    try: os.unlink(tmp_path)
    except OSError: pass
   chunks.append(part_path)
   index+=1
 manifest_path=f"{user_id}/{job_id}/source.manifest.json"
 upload_manifest(manifest_path,{"version":1,"size":size,"chunks":chunks})
 return manifest_path
def video_filter(ratio):
 # Fill the target canvas instead of adding black bars. The center crop keeps
 # the 9:16 frame native-sized and bounded for Render's 512 MiB free instance.
 if ratio=="9:16":return "scale=720:1280:force_original_aspect_ratio=increase,crop=720:1280"
 if ratio=="1:1":return "scale=720:720:force_original_aspect_ratio=increase,crop=720:720"
 return "scale=1280:720:force_original_aspect_ratio=increase,crop=1280:720"

def safe_public_url(raw):
 try:
  parsed=urlparse(raw)
  if parsed.scheme!="https" or not parsed.hostname or parsed.username or parsed.password: raise ValueError()
  host=parsed.hostname.lower()
  if host in ("localhost",) or host.endswith((".localhost",".local",".internal")): raise ValueError()
  addresses=socket.getaddrinfo(host,443,type=socket.SOCK_STREAM)
  if not addresses: raise ValueError()
  for item in addresses:
   ip=ipaddress.ip_address(item[4][0])
   if not ip.is_global: raise ValueError()
  return parsed
 except Exception:
  raise RuntimeError("Разрешены только публичные HTTPS-ссылки на прямой видеофайл.")
def request_with_retry(method,url,**kwargs):
 # Tunelio occasionally returns 503 while preparing or serving a video.
 # Retry transient HTTP/network failures with bounded exponential backoff.
 last_error=None
 for attempt in range(4):
  response=None
  try:
   response=requests.request(method,url,**kwargs)
   if response.status_code not in (429,500,502,503,504):
    return response
   if attempt==3:
    response.raise_for_status()
    return response
   retry_after=response.headers.get("Retry-After")
   try: delay=min(max(float(retry_after),1),20) if retry_after else min(2*(2**attempt),12)
   except Exception: delay=min(2*(2**attempt),12)
   response.close()
   __import__("time").sleep(delay)
  except requests.RequestException as exc:
   last_error=exc
   if response is not None:
    try: response.close()
    except Exception: pass
   if attempt==3: raise
   __import__("time").sleep(min(2*(2**attempt),12))
 if last_error: raise last_error
 raise RuntimeError("Tunelio временно недоступен после повторных попыток.")
def fetch_authorized_video(raw,dest):
 current=raw
 for redirect in range(4):
  parsed=safe_public_url(current)
  with request_with_retry("GET",current,stream=True,timeout=(15,60),allow_redirects=False,headers={"User-Agent":"ClipMasterCloudImporter/1.0"}) as response:
   if response.is_redirect:
    location=response.headers.get("Location")
    if not location or redirect==3: raise RuntimeError("Слишком много перенаправлений источника.")
    from urllib.parse import urljoin
    current=urljoin(current,location)
    continue
   response.raise_for_status()
   ctype=response.headers.get("Content-Type","").split(";")[0].lower()
   if ctype not in ("video/mp4","video/quicktime","video/webm","application/octet-stream"):
    raise RuntimeError("По ссылке не найден поддерживаемый видеофайл (MP4, MOV или WebM).")
   length=int(response.headers.get("Content-Length") or 0)
   if length>500*1024*1024: raise RuntimeError("Видео превышает лимит 500 МБ.")
   total=0
   with open(dest,"wb") as out:
    for block in response.iter_content(1024*1024):
     if not block: continue
     total+=len(block)
     if total>500*1024*1024: raise RuntimeError("Видео превышает лимит 500 МБ.")
     out.write(block)
   if total<1024: raise RuntimeError("Полученный файл слишком мал или пуст.")
   return
 raise RuntimeError("Не удалось получить видеофайл.")
def run_bounded_command(command,timeout):
 process=subprocess.Popen(command,stdout=subprocess.PIPE,stderr=subprocess.PIPE,text=True,start_new_session=True)
 try:
  stdout,stderr=process.communicate(timeout=timeout)
 except subprocess.TimeoutExpired:
  try: os.killpg(process.pid,signal.SIGKILL)
  except Exception:
   try: process.kill()
   except Exception: pass
  stdout,stderr=process.communicate()
  raise subprocess.TimeoutExpired(command,timeout,output=stdout,stderr=stderr)
 return subprocess.CompletedProcess(command,process.returncode,stdout,stderr)

def run_import(job_id,source_url):
 try:
  jobs=get(f"video_jobs?id=eq.{job_id}&select=id,user_id,status")
  if not jobs or jobs[0].get("status")!="processing": return
  user_id=jobs[0]["user_id"]
  with tempfile.TemporaryDirectory(prefix="clipmaster-import-") as tmp:
   source=Path(tmp)/"source-video"
   fetch_authorized_video(source_url,str(source))
   clips=get(f"clips?job_id=eq.{job_id}&select=id&limit=20")
   if clips:
    # Render selected clips directly from the temporary local source.
    # This avoids the Supabase single-object upload limit for large originals.
    patch(f"video_jobs?id=eq.{job_id}",{"source_storage_path":None,"source_drive_file_id":None,"status":"processing","error_message":None})
    run_render(job_id,source)
   else:
    # Keep the source in cloud storage only when the editor needs to review it first.
    storage_path=f"{user_id}/{job_id}/source-upload.mp4"
    upload(storage_path,source)
    patch(f"video_jobs?id=eq.{job_id}",{"source_storage_path":storage_path,"source_drive_file_id":None,"status":"awaiting_source","error_message":None})
 except Exception as exc:
  try: patch(f"video_jobs?id=eq.{job_id}",{"status":"failed","error_message":str(exc)[:500]})
  except Exception: pass

@app.get("/health")
def health():return {"ok":True,"service":"clipmaster-ffmpeg-worker"}
# Supabase-backed recovery loop survives Render process restarts.
_worker_active=set()
_worker_lock=__import__("threading").Lock()
def keep_worker_awake(stop_event):
 while not stop_event.wait(240):
  try:
   requests.get("https://clipmaster-ffmpeg-worker.onrender.com/health",timeout=15)
  except Exception:
   pass

def recover_pending_jobs():
 while True:
  try:
   jobs=get("video_jobs?status=eq.processing&select=id,user_id,status,source_url,source_storage_path,source_drive_file_id,metadata&order=created_at.asc&limit=10")
   for job in jobs:
    job_id=job.get("id")
    if not job_id: continue
    with _worker_lock:
     if job_id in _worker_active: continue
     _worker_active.add(job_id)
    heartbeat_stop=__import__("threading").Event()
    __import__("threading").Thread(target=keep_worker_awake,args=(heartbeat_stop,),daemon=True).start()
    try:
     metadata=job.get("metadata") or {}
     if not isinstance(metadata,dict): metadata={}
     attempts=int(metadata.get("_worker_attempts") or 0)
     if attempts>=3:
      patch(f"video_jobs?id=eq.{job_id}",{"status":"failed","error_message":"Обработка остановлена после 3 аварийных попыток. Исходник сохранён; можно повторить задачу после исправления лимита ресурсов."})
      continue
     metadata["_worker_attempts"]=attempts+1
     patch(f"video_jobs?id=eq.{job_id}",{"metadata":metadata})
     youtube_url=metadata.get("_worker_youtube_url") or job.get("source_url") or ""
     if job.get("source_storage_path") or job.get("source_drive_file_id"):
      run_render(job_id)
     else:
      metadata["_worker_import_state"]="awaiting_authorized_source"
      patch(f"video_jobs?id=eq.{job_id}",{
       "status":"awaiting_source",
       "metadata":metadata,
       "error_message":"Для создания MP4 нужен разрешённый исходный видеофайл или прямой HTTPS URL, контролируемый правообладателем. Автоматическое скачивание YouTube отключено."
      })
    except Exception as exc:
     try: patch(f"video_jobs?id=eq.{job_id}",{"status":"failed","error_message":str(exc)[:500]})
     except Exception: pass
    finally:
     heartbeat_stop.set()
     with _worker_lock: _worker_active.discard(job_id)
   process_metricool_export_requests()
  except Exception:
   pass
  __import__("time").sleep(10)

@app.on_event("startup")
def start_recovery_worker():
 import threading
 threading.Thread(target=recover_pending_jobs,daemon=True,name="clipmaster-recovery").start()

def validate_rendered_mp4(path,expected_duration,ratio):
 try:
  probe=subprocess.run(
   ["ffprobe","-v","error","-show_entries","format=duration:stream=codec_type,codec_name,width,height","-of","json",str(path)],
   capture_output=True,text=True,timeout=30
  )
  if probe.returncode!=0:
   return "ffprobe не смог прочитать MP4: "+(probe.stderr or "неизвестная ошибка")[-500:]
  data=json.loads(probe.stdout or "{}")
  video=next((stream for stream in data.get("streams",[]) if stream.get("codec_type")=="video"),None)
  if not video:
   return "В MP4 отсутствует видеодорожка."
  if video.get("codec_name")!="h264":
   return "Неожиданный видеокодек: "+str(video.get("codec_name"))
  expected_dimensions={"9:16":(720,1280),"1:1":(720,720),"16:9":(1280,720)}
  expected=expected_dimensions.get(ratio,expected_dimensions["9:16"])
  actual=(int(video.get("width") or 0),int(video.get("height") or 0))
  if actual!=expected:
   return f"Неверное разрешение MP4: {actual[0]}x{actual[1]}, ожидалось {expected[0]}x{expected[1]}."
  actual_duration=float((data.get("format") or {}).get("duration") or 0)
  tolerance=max(2.5,expected_duration*0.03)
  if actual_duration<=0 or abs(actual_duration-expected_duration)>tolerance:
   return f"Неверная длительность MP4: {actual_duration:.2f} сек. вместо {expected_duration:.2f} сек."
  if path.stat().st_size<10000:
   return "MP4 слишком мал для корректного видео."
  decode=subprocess.run(
   ["ffmpeg","-v","error","-i",str(path),"-f","null","-"],
   capture_output=True,text=True,timeout=120
  )
  if decode.returncode!=0:
   return "Ошибка декодирования MP4: "+(decode.stderr or "неизвестная ошибка")[-500:]
  return None
 except Exception as exc:
  return "Проверка MP4 завершилась ошибкой: "+str(exc)[:400]

def run_render(job_id,source_override=None):
 try:
  jobs=get(f"video_jobs?id=eq.{job_id}&select=id,user_id,status,aspect_ratio,source_storage_path,source_drive_file_id,metadata")
  if not jobs:return
  job=jobs[0];src=job.get("source_storage_path");drive_id=job.get("source_drive_file_id")
  metadata=job.get("metadata") or {}
  if not isinstance(metadata,dict): metadata={}
  if job.get("status")!="processing" or not ((src and src.startswith(job["user_id"]+"/")) or (drive_id and len(drive_id)<=128) or source_override):
   patch(f"video_jobs?id=eq.{job_id}",{"status":"failed","error_message":"Исходный файл или прямой видеопоток недоступен."});return
  clips=get(f"clips?job_id=eq.{job_id}&select=id,user_id,clip_index,start_seconds,end_seconds,status,storage_path&order=clip_index.asc")
  if not clips:
   patch(f"video_jobs?id=eq.{job_id}",{"status":"failed","error_message":"Нет выбранных фрагментов."});return
  with tempfile.TemporaryDirectory(prefix="clipmaster-") as tmp:
   root=Path(tmp);source=root/"source.mp4"
   if source_override:
    source=Path(source_override)
    if not source.exists() or source.stat().st_size<1024:
     raise RuntimeError("Локальный исходник VK не найден или пуст.")
   elif drive_id:
    downloaded=gdown.download(id=drive_id,output=str(source),quiet=True,fuzzy=True)
    if not downloaded or not source.exists() or source.stat().st_size==0: raise RuntimeError("Не удалось получить видео из Google Drive. Проверьте доступ «Все, у кого есть ссылка — Читатель».")
    if source.stat().st_size>500*1024*1024: raise RuntimeError("Видео из Google Drive превышает лимит 500 МБ.")
   else: download_source(src,source)
   ready=sum(1 for clip in clips if clip.get("user_id")==job["user_id"] and clip.get("status")=="ready" and clip.get("storage_path"))
   for clip in clips:
    if clip.get("user_id")!=job["user_id"]:continue
    if clip.get("status")=="ready" and clip.get("storage_path"):continue
    start=max(0,float(clip["start_seconds"]));duration=float(clip["end_seconds"])-start
    if duration<=0 or duration>240:patch(f"clips?id=eq.{clip['id']}",{"status":"failed"});continue
    out=root/(clip["id"]+".mp4")
    # Compact, accentuated captions: two lines maximum, lower safe area, no full-width panel.
    caption_segments=(job.get("metadata") or {}).get("captionSegments") or []
    selected=[]
    for segment in caption_segments:
     try:
      seg_start=max(0.0,float(segment.get("start_seconds",0)))
      seg_end=seg_start+max(0.0,float(segment.get("duration_seconds",0)))
      text=str(segment.get("text") or "").replace("\\n"," ").strip()
      if text and seg_end>start and seg_start<start+duration:
       selected.append((max(0.0,seg_start-start),min(duration,seg_end-start),text))
     except (TypeError,ValueError,AttributeError):
      continue
    selected.sort(key=lambda item:item[0])
    for index in range(len(selected)-1):
     current=selected[index]
     next_start=selected[index+1][0]
     if next_start<current[1]:
      selected[index]=(current[0],max(current[0]+0.25,next_start),current[2])
    vf=video_filter(job.get("aspect_ratio","9:16"))
    if selected:
     # Show a continuation card only for clips explicitly linked by analysis.
     series_parts=(job.get("metadata") or {}).get("seriesParts") or {}
     part_info=series_parts.get(str(clip.get("clip_index"))) or {}
     if isinstance(part_info,dict):
      part_number=int(part_info.get("part") or 0)
      if part_number>0:
       continuation_text=(f"ЧАСТЬ {part_number} • ПРОДОЛЖЕНИЕ В СЛЕДУЮЩЕЙ ЧАСТИ" if part_info.get("has_next") else f"ЧАСТЬ {part_number} • ЗАВЕРШЕНИЕ ИСТОРИИ")
       selected.append((0.0,min(3.2,duration),continuation_text))
       selected.sort(key=lambda item:item[0])
     import re,textwrap
     subtitle_file=root/(clip["id"]+".ass")
     def ass_time(value):
      centis=max(0,int(round(value*100)))
      hours,centis=divmod(centis,360000)
      minutes,centis=divmod(centis,6000)
      seconds,centis=divmod(centis,100)
      return f"{hours}:{minutes:02d}:{seconds:02d}.{centis:02d}"
     def ass_escape(value):
      return str(value).replace("\\","\\\\").replace("{","\\{").replace("}","\\}").replace("\n","\\N")
     accent_terms=("Audi TT","Volkswagen","Porsche","Chery","Changan","Exeed","Zeekr","Geely","Skoda","Golf","Jetta","Octavia","Made in Japan","Made in Germany","Made in China","ESP")
     def accent_caption(value):
      escaped=ass_escape(value)
      match=None
      for term in sorted(accent_terms,key=len,reverse=True):
       found=re.search(re.escape(term),escaped,re.IGNORECASE)
       if found:
        match=found
        break
      if match:
       return escaped[:match.start()]+"{\\c&H0057C8FF&\\b1}"+escaped[match.start():match.end()]+"{\\rDefault}"+escaped[match.end():]
      words=list(re.finditer(r"(?<![\w])[^\W\d_]{5,}(?![\w])",escaped,re.UNICODE))
      if words:
       found=words[0]
       return escaped[:found.start()]+"{\\c&H0057C8FF&\\b1}"+escaped[found.start():found.end()]+"{\\rDefault}"+escaped[found.end():]
      return escaped
     def compact_lines(value):
      words=value.split()
      lines=[]
      current=""
      for word in words:
       candidate=(current+" "+word).strip()
       if len(candidate)<=34 or not current:
        current=candidate
       else:
        lines.append(current)
        current=word
      if current: lines.append(current)
      if len(lines)>2:
       midpoint=(len(words)+1)//2
       lines=[" ".join(words[:midpoint])," ".join(words[midpoint:])]
      return "\n".join(lines[:2])
     with open(subtitle_file,"w",encoding="utf-8") as subs:
      subs.write("[Script Info]\nScriptType: v4.00+\nPlayResX: 720\nPlayResY: 1280\nWrapStyle: 2\nScaledBorderAndShadow: yes\n\n")
      subs.write("[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n")
      subs.write("Style: Default,DejaVu Sans,17,&H00FFFFFF,&H000000FF,&H99000000,&H00000000,-1,0,0,0,100,100,0,0,1,1.2,0.8,2,48,48,185,1\n\n")
      subs.write("[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n")
      for sub_start,sub_end,sub_text in selected:
       if sub_end<=sub_start: continue
       display=compact_lines(sub_text)
       display=accent_caption(display)
       subs.write(f"Dialogue: 0,{ass_time(sub_start)},{ass_time(sub_end)},Default,,0,0,0,,{display}\n")
     vf += f",ass=filename='{subtitle_file.as_posix()}'"
    cmd=["ffmpeg","-y","-threads","1","-filter_threads","1","-ss",str(start)]
    cmd += ["-i",str(source)]
    cmd += ["-t",str(duration),"-vf",vf,"-c:v","libx264","-threads","1","-preset","veryfast","-crf","22","-c:a","aac","-b:a","160k","-movflags","+faststart","-pix_fmt","yuv420p",str(out)]
    result=run_bounded_command(cmd,900)
    if result.returncode or not out.exists() or out.stat().st_size==0:
     print(f"FFmpeg render failed for clip {clip['id']}: {result.stderr[-4000:]}",flush=True)
     patch(f"clips?id=eq.{clip['id']}",{"status":"failed"});continue
    validation_error=validate_rendered_mp4(out,duration,job.get("aspect_ratio","9:16"))
    if validation_error:
     print(f"MP4 validation failed for clip {clip['id']}: {validation_error}",flush=True)
     patch(f"clips?id=eq.{clip['id']}",{"status":"failed"});continue
    path=f"{job['user_id']}/{job_id}/{clip['id']}.mp4";upload(path,out)
    patch(f"clips?id=eq.{clip['id']}",{"status":"ready","storage_path":path});ready+=1
  all_ready=ready==len(clips)
  patch(f"video_jobs?id=eq.{job_id}",{"status":"ready" if all_ready else "failed","error_message":None if all_ready else f"Готово клипов: {ready} из {len(clips)}."})
 except Exception as exc:
  try:patch(f"video_jobs?id=eq.{job_id}",{"status":"failed","error_message":str(exc)[:500]})
  except Exception:pass
def run_render_guarded(job_id):
 with _worker_lock:
  if job_id in _worker_active:return
  _worker_active.add(job_id)
 try:run_render(job_id)
 finally:
  with _worker_lock:_worker_active.discard(job_id)

@app.post("/render")
def render(payload:RenderRequest,background_tasks:BackgroundTasks,x_worker_secret:str=Header(default="")):
 if not WORKER_SECRET or x_worker_secret!=WORKER_SECRET:raise HTTPException(status_code=401,detail="Unauthorized")
 jobs=get(f"video_jobs?id=eq.{payload.job_id}&select=id,status")
 if not jobs:raise HTTPException(status_code=404,detail="Job not found")
 if jobs[0].get("status")!="processing":raise HTTPException(status_code=409,detail="Job is not queued")
 background_tasks.add_task(run_render_guarded,payload.job_id)
 return {"job_id":payload.job_id,"status":"accepted"}

def run_import_guarded(job_id,source_url):
 try:
  run_import(job_id,source_url)
 finally:
  with _worker_lock:
   _worker_active.discard(job_id)


@app.post("/import")
def import_video(payload:ImportRequest,background_tasks:BackgroundTasks,x_worker_secret:str=Header(default="")):
 if not WORKER_SECRET or x_worker_secret!=WORKER_SECRET: raise HTTPException(status_code=401,detail="Unauthorized")
 if len(payload.job_id)>64 or len(payload.source_url)>4096: raise HTTPException(status_code=400,detail="Invalid request")
 jobs=get(f"video_jobs?id=eq.{payload.job_id}&select=id,status")
 if not jobs: raise HTTPException(status_code=404,detail="Job not found")
 if jobs[0].get("status") not in ("awaiting_source","failed"): raise HTTPException(status_code=409,detail="Job is not awaiting a source")
 safe_public_url(payload.source_url)
 with _worker_lock:
  if payload.job_id in _worker_active: raise HTTPException(status_code=409,detail="Job is already active")
  _worker_active.add(payload.job_id)
 try:
  patch(f"video_jobs?id=eq.{payload.job_id}",{"status":"processing","error_message":None})
 except Exception:
  with _worker_lock: _worker_active.discard(payload.job_id)
  raise
 background_tasks.add_task(run_import_guarded,payload.job_id,payload.source_url)
 return {"job_id":payload.job_id,"status":"accepted"}

@app.post("/youtube")
def import_youtube(x_worker_secret:str=Header(default="")):
 if not WORKER_SECRET or x_worker_secret!=WORKER_SECRET: raise HTTPException(status_code=401,detail="Unauthorized")
 raise HTTPException(status_code=410,detail="Автоматический импорт видеопотока YouTube отключён. Передайте разрешённый исходный MP4 или прямой HTTPS URL, контролируемый правообладателем, через /import.")


def run_oneoff_import_guarded(job_id,source_url):
 stop=__import__("threading").Event()
 __import__("threading").Thread(target=keep_worker_awake,args=(stop,),daemon=True).start()
 try:
  run_import(job_id,source_url)
 finally:
  stop.set()
  with _worker_lock:
   _worker_active.discard(job_id)