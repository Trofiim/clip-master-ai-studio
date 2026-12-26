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
TUNELIO_API_KEY=os.environ.get("TUNELIO_API_KEY","")
VERCEL_YOUTUBE_RELAY_URL=os.environ.get("VERCEL_YOUTUBE_RELAY_URL","").rstrip("/")
BUCKET="clipmaster-media"
app=FastAPI(title="ClipMaster FFmpeg Worker")
class RenderRequest(BaseModel): job_id:str
class ImportRequest(BaseModel): job_id:str; source_url:str
class YoutubeRequest(BaseModel): job_id:str; youtube_url:str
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
def wait_for_pot_provider(timeout_seconds=90):
 deadline=__import__("time").monotonic()+timeout_seconds
 while __import__("time").monotonic()<deadline:
  try:
   with socket.create_connection(("127.0.0.1",4416),timeout=2):
    return
  except OSError:
   __import__("time").sleep(2)
 raise RuntimeError("BgUtils PO-token provider не запустился за 90 секунд.")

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

def download_youtube_via_vercel(video_id,destination):
 if not VERCEL_YOUTUBE_RELAY_URL or not WORKER_SECRET:
  raise RuntimeError("Vercel YouTube relay is not configured.")
 if not re.fullmatch(r"[A-Za-z0-9_-]{11}",str(video_id)):
  raise RuntimeError("Invalid YouTube video ID for relay.")
 max_size=2*1024*1024*1024
 def download_track(kind,target):
  chunk_size=8*1024*1024 if kind=="video" else 1024*1024
  relay_url=VERCEL_YOUTUBE_RELAY_URL+("&" if "?" in VERCEL_YOUTUBE_RELAY_URL else "?")+f"videoId={video_id}&kind={kind}"
  headers={"Authorization":"Bearer "+WORKER_SECRET,"Range":f"bytes=0-{chunk_size-1}"}
  with requests.get(relay_url,headers=headers,stream=True,timeout=(15,60)) as response:
   if response.status_code!=206: raise RuntimeError(f"Vercel relay {kind} first range HTTP {response.status_code}: {response.text[:180]}")
   content_range=response.headers.get("Content-Range","")
   match=re.fullmatch(r"bytes (\d+)-(\d+)/(\d+)",content_range)
   if not match or int(match.group(1))!=0: raise RuntimeError(f"Vercel relay {kind} returned invalid Content-Range.")
   total=int(match.group(3))
   if total<=0 or total>max_size: raise RuntimeError(f"YouTube {kind} stream size {total} exceeds the 2 GiB limit.")
   received=0
   with open(target,"wb") as out:
    for block in response.iter_content(1024*1024):
     if block: out.write(block); received+=len(block)
   if received!=int(match.group(2))+1: raise RuntimeError(f"Incomplete first {kind} range.")
  start=received
  while start<total:
   end=min(total-1,start+chunk_size-1)
   headers={"Authorization":"Bearer "+WORKER_SECRET,"Range":f"bytes={start}-{end}"}
   with requests.get(relay_url,headers=headers,stream=True,timeout=(15,60)) as response:
    if response.status_code!=206: raise RuntimeError(f"Vercel relay {kind} range HTTP {response.status_code}: {response.text[:180]}")
    expected=f"bytes {start}-{end}/{total}"
    if response.headers.get("Content-Range")!=expected: raise RuntimeError(f"Vercel relay {kind} returned an unexpected byte range.")
    written=0
    with open(target,"ab") as out:
     for block in response.iter_content(1024*1024):
      if block: out.write(block); written+=len(block)
    if written!=end-start+1: raise RuntimeError(f"Incomplete {kind} byte range at {start}.")
   start=end+1
  if Path(target).stat().st_size!=total: raise RuntimeError(f"Downloaded {kind} stream size mismatch.")
  print(f"Vercel relay downloaded {kind}: {total} bytes",flush=True)
  return total
 video_path=destination.with_name(destination.stem+"-video-only.mp4")
 audio_path=destination.with_name(destination.stem+"-audio-only.m4a")
 try:
  from concurrent.futures import ThreadPoolExecutor
  with ThreadPoolExecutor(max_workers=2) as pool:
   video_future=pool.submit(download_track,"video",video_path)
   audio_future=pool.submit(download_track,"audio",audio_path)
   video_size=video_future.result()
   audio_size=audio_future.result()
  if video_size+audio_size>max_size: raise RuntimeError("Combined YouTube streams exceed the 2 GiB limit.")
  result=run_bounded_command(["ffmpeg","-y","-i",str(video_path),"-i",str(audio_path),"-map","0:v:0","-map","1:a:0","-c","copy","-movflags","+faststart",str(destination)],timeout=300)
  if result.returncode!=0 or not destination.exists() or destination.stat().st_size<1024:
   raise RuntimeError("FFmpeg could not merge the relayed YouTube streams: "+str(result.stderr or result.stdout)[-500:])
  print(f"Vercel relay assembled source: {destination.stat().st_size} bytes",flush=True)
  return destination
 finally:
  video_path.unlink(missing_ok=True)
  audio_path.unlink(missing_ok=True)

def download_youtube_video(youtube_url,destination):
 parsed=urlparse(youtube_url)
 host=(parsed.hostname or "").lower()
 if parsed.scheme not in ("https","http") or not (host=="youtube.com" or host.endswith(".youtube.com") or host=="youtube-nocookie.com" or host.endswith(".youtube-nocookie.com") or host=="youtu.be" or host.endswith(".youtu.be")):
  raise RuntimeError("Некорректная ссылка YouTube.")
 query=__import__("urllib.parse",fromlist=["parse_qs"]).parse_qs(parsed.query)
 video_id=(query.get("v") or [parsed.path.rstrip("/").split("/")[-1]])[0]
 try:
  download_youtube_via_vercel(str(video_id),destination)
  return destination
 except Exception as relay_error:
  print("Vercel YouTube relay failed: "+str(relay_error)[:1000],flush=True)
 wait_for_pot_provider()
 # YouTube increasingly rejects datacenter IPs. Try independent player clients
 # rather than repeating the same player response with lower resolutions.
 clients=("mweb","web_safari","android_vr","default")
 variants=[
  ("480p","best[height<=480][ext=mp4]/best[height<=480]/worst[ext=mp4]/worst"),
  ("360p","best[height<=360][ext=mp4]/best[height<=360]/worst[ext=mp4]/worst"),
 ]
 errors=[]
 for client in clients:
  for label,format_selector in variants:
   print(f"Starting yt-dlp YouTube import: client={client}, quality={label}",flush=True)
   candidate=destination.with_name(destination.stem+"-"+client+"-"+label.replace(" ","-")+".mp4")
   command=[
    "yt-dlp","--verbose","--no-warnings","--no-playlist","--no-progress","--force-overwrites",
    "--force-ipv4","--socket-timeout","12","--retries","1","--fragment-retries","1",
    "--merge-output-format","mp4",
    "-f",format_selector,
    "--extractor-args",f"youtube:player-client={client};youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416",
    "--remote-components","ejs:github",
    "-o",str(candidate),youtube_url
   ]
   try:
    result=subprocess.run(command,capture_output=True,text=True,timeout=100,check=False)
   except subprocess.TimeoutExpired as timeout_error:
    detail=str(timeout_error.stderr or timeout_error.stdout or "")[-500:]
    errors.append(f"{client} {label}: timeout 100s {detail}")
    print(f"yt-dlp timed out: client={client}, quality={label}",flush=True)
    candidate.unlink(missing_ok=True)
    continue
   if result.returncode==0 and candidate.exists() and candidate.stat().st_size>=1024:
    size=candidate.stat().st_size
    if size<=2*1024*1024*1024:
     candidate.replace(destination)
     print(f"YouTube import downloaded {label} via {client}: {size} bytes",flush=True)
     return destination
    errors.append(f"{client} {label}: файл превышает 2 ГБ")
   else:
    detail=(result.stderr or result.stdout or "yt-dlp не создал видеофайл")[-1100:]
    errors.append(f"{client} {label}: {detail}")
    print(f"yt-dlp failed: client={client}, quality={label}: {detail[-500:]}",flush=True)
   candidate.unlink(missing_ok=True)
   combined=((result.stderr or "")+chr(10)+(result.stdout or "")).lower()
   if any(marker in combined for marker in ("video unavailable","this video is private","has been removed","account has been terminated")):
    raise RuntimeError("YouTube сообщает, что видео недоступно для публичного просмотра. "+detail[-500:])
   if any(marker in combined for marker in ("login_required","sign in to confirm","confirm you’re not a bot","confirm you are not a bot")):
    raise RuntimeError("YouTube блокирует запросы с IP облачного сервера и требует подтверждения входа. PO-токен сам по себе это ограничение не снимает; дальнейшие повторы на том же IP бессмысленны. "+detail[-500:])
 raise RuntimeError("YouTube не отдал видеопоток ни одному из проверенных player-клиентов. "+ " | ".join(errors[-8:])[-1800:])

PIPED_API_INSTANCES=[
 "https://pipedapi.kavin.rocks",
 "https://pipedapi.leptons.xyz",
 "https://pipedapi.nosebs.ru",
 "https://piped-api.privacy.com.de",
 "https://pipedapi.adminforge.de",
 "https://api.piped.yt",
 "https://pipedapi.drgns.space",
 "https://pipedapi.owo.si",
 "https://pipedapi.ducks.party",
 "https://api.piped.private.coffee",
 "https://pipedapi.darkness.services",
 "https://pipedapi.orangenet.cc",
 "https://piped-api.codespace.cz",
 "https://pipedapi.reallyaweso.me",
]

def piped_domain_root(api_host):
 for prefix in ("pipedapi.","piped-api.","api."):
  if api_host.startswith(prefix):
   return api_host[len(prefix):]
 return api_host

def download_piped_video(youtube_url,destination):
 parsed=urlparse(youtube_url)
 query=__import__("urllib.parse",fromlist=["parse_qs"]).parse_qs(parsed.query)
 video_id=(query.get("v") or [parsed.path.rstrip("/").split("/")[-1]])[0]
 if not re.fullmatch(r"[A-Za-z0-9_-]{11}",str(video_id)):
  raise RuntimeError("Не удалось извлечь ID видео для резервного Piped-импорта.")
 errors=[]
 for base in PIPED_API_INSTANCES:
  api_host=urlparse(base).hostname or ""
  root=piped_domain_root(api_host)
  try:
   response=requests.get(base+"/streams/"+video_id,headers={"User-Agent":"ClipMasterCloudImporter/1.0"},timeout=(8,18))
   response.raise_for_status()
   payload=response.json()
   streams=payload.get("videoStreams") or []
   candidates=[
    item for item in streams
    if isinstance(item,dict)
    and item.get("url")
    and not item.get("videoOnly",True)
    and str(item.get("mimeType") or "").lower().startswith("video/mp4")
    and 0<int(item.get("height") or 0)<=480
   ]
   candidates.sort(key=lambda item:(int(item.get("height") or 0),int(item.get("bitrate") or 0)),reverse=True)
   if not candidates:
    errors.append(api_host+": нет подходящего MP4-потока с аудио до 480p")
    continue
   proxy_host=urlparse(str(payload.get("proxyUrl") or "")).hostname or ""
   for stream in candidates:
    stream_url=str(stream["url"])
    stream_parsed=safe_public_url(stream_url)
    stream_host=stream_parsed.hostname or ""
    if not (stream_host==api_host or stream_host.endswith("."+root) or (proxy_host and stream_host==proxy_host and proxy_host.endswith("."+root))):
     errors.append(api_host+": поток вернул неожиданный домен")
     continue
    candidate=destination.with_name(destination.stem+"-piped.mp4")
    try:
     fetch_authorized_video(stream_url,str(candidate))
     size=candidate.stat().st_size if candidate.exists() else 0
     if 1024<=size<=2*1024*1024*1024:
      candidate.replace(destination)
      print(f"Piped fallback downloaded {video_id} from {api_host} at {stream.get('height')}p: {size} bytes",flush=True)
      return destination
     candidate.unlink(missing_ok=True)
     errors.append(api_host+": файл пустой или превышает 500 МБ")
    except Exception as stream_error:
     candidate.unlink(missing_ok=True)
     errors.append(api_host+": "+str(stream_error)[:220])
  except Exception as api_error:
   errors.append(api_host+": "+str(api_error)[:220])
 raise RuntimeError("Резервные Piped-серверы не смогли отдать видео. "+" | ".join(errors[-9:])[-1400:])

INVIDIOUS_INSTANCES=[
 "https://inv.nadeko.net",
 "https://invidious.nerdvpn.de",
 "https://yt.chocolatemoo53.com",
 "https://invidious.tiekoetter.com",
]

def download_invidious_video(youtube_url,destination):
 parsed=urlparse(youtube_url)
 query=__import__("urllib.parse",fromlist=["parse_qs"]).parse_qs(parsed.query)
 video_id=(query.get("v") or [parsed.path.rstrip("/").split("/")[-1]])[0]
 if not re.fullmatch(r"[A-Za-z0-9_-]{11}",str(video_id)):
  raise RuntimeError("Не удалось извлечь ID видео для резервного Invidious-импорта.")
 errors=[]
 for base in INVIDIOUS_INSTANCES:
  instance_host=urlparse(base).hostname or ""
  try:
   response=requests.get(base+"/api/v1/videos/"+video_id,params={"region":"AT"},headers={"User-Agent":"ClipMasterCloudImporter/1.0"},timeout=(8,18))
   response.raise_for_status()
   payload=response.json()
   streams=payload.get("formatStreams") or []
   candidates=[]
   for item in streams:
    if not isinstance(item,dict) or not item.get("url"): continue
    mime=str(item.get("type") or "").lower()
    container=str(item.get("container") or "").lower()
    label=str(item.get("qualityLabel") or item.get("resolution") or "")
    match=re.search(r"(\d{2,4})p",label)
    height=int(match.group(1)) if match else 0
    if (container=="mp4" or mime.startswith("video/mp4")) and 0<height<=480:
     candidates.append((height,int(item.get("bitrate") or 0),item))
   candidates.sort(key=lambda value:(value[0],value[1]),reverse=True)
   if not candidates:
    errors.append(instance_host+": нет подходящего MP4-потока до 480p")
    continue
   for height,bitrate,stream in candidates:
    stream_url=str(stream["url"])
    stream_parsed=safe_public_url(stream_url)
    stream_host=stream_parsed.hostname or ""
    if not (stream_host==instance_host or stream_host.endswith("."+instance_host) or stream_host=="googlevideo.com" or stream_host.endswith(".googlevideo.com")):
     errors.append(instance_host+": поток вернул неожиданный домен")
     continue
    candidate=destination.with_name(destination.stem+"-invidious.mp4")
    try:
     fetch_authorized_video(stream_url,str(candidate))
     size=candidate.stat().st_size if candidate.exists() else 0
     if 1024<=size<=500*1024*1024:
      candidate.replace(destination)
      print(f"Invidious fallback downloaded {video_id} from {instance_host} at {height}p: {size} bytes",flush=True)
      return destination
     candidate.unlink(missing_ok=True)
     errors.append(instance_host+": файл пустой или превышает 500 МБ")
    except Exception as stream_error:
     candidate.unlink(missing_ok=True)
     errors.append(instance_host+": "+str(stream_error)[:220])
  except Exception as api_error:
   errors.append(instance_host+": "+str(api_error)[:220])
 raise RuntimeError("Резервные Invidious-серверы не смогли отдать видео. "+" | ".join(errors[-4:])[-1200:])

ALTERNATE_SOURCE_MAP={
 "tuX32THwZ9Q":"https://vk.com/video-244340293_456239017",
}

def resolve_vk_stream_url(alternate_url):
 parsed=safe_public_url(alternate_url)
 host=(parsed.hostname or "").lower()
 if not (host=="vk.com" or host.endswith(".vk.com") or host=="vkvideo.ru" or host.endswith(".vkvideo.ru") or host=="smotri-tut.ru" or host.endswith(".smotri-tut.ru")):
  raise RuntimeError("Резервная ссылка ведёт не на разрешённый видеохостинг.")
 errors=[]
 for format_id in ("url480","url360"):
  command=["yt-dlp","--no-warnings","--no-playlist","--no-progress","-f",format_id,"--get-url",alternate_url]
  try:
   result=run_bounded_command(command,60)
  except subprocess.TimeoutExpired:
   errors.append(format_id+": превышен лимит получения ссылки")
   continue
  if result.returncode!=0:
   errors.append(format_id+": "+(result.stderr or result.stdout or "yt-dlp не вернул ссылку")[-500:])
   continue
  stream_url=next((line.strip() for line in result.stdout.splitlines() if line.strip().startswith("https://")),None)
  if not stream_url:
   errors.append(format_id+": прямая ссылка отсутствует")
   continue
  try:
   stream_parsed=safe_public_url(stream_url)
   stream_host=(stream_parsed.hostname or "").lower()
   if not stream_host.endswith(".okcdn.ru"):
    raise RuntimeError("Неожиданный CDN-хост VK.")
   headers_vk={"User-Agent":"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36","Referer":"https://vk.com/","Range":"bytes=0-1023"}
   for byte_range in ("bytes=0-1023","bytes=1048576-1049599"):
    range_headers=dict(headers_vk)
    range_headers["Range"]=byte_range
    with requests.get(stream_url,headers=range_headers,stream=True,timeout=(15,30)) as response:
     if response.status_code not in (200,206):
      raise RuntimeError("CDN VK ответил HTTP "+str(response.status_code)+" на "+byte_range)
     content_type=response.headers.get("Content-Type","").lower()
     if content_type and not ("video/mp4" in content_type or "octet-stream" in content_type):
      raise RuntimeError("CDN VK вернул неподдерживаемый Content-Type: "+content_type)
     first=next(response.iter_content(1024),b"")
     if len(first)<128:
      raise RuntimeError("CDN VK вернул пустой поток.")
     print(f"VK direct stream range probe: {format_id}, {byte_range}, status={response.status_code}, content-range={response.headers.get('Content-Range')}",flush=True)
   return stream_url
  except Exception as exc:
   errors.append(format_id+": "+str(exc)[:300])
 raise RuntimeError("Не удалось получить прямой поток VK. "+" | ".join(errors)[-900:])

def download_vk_direct(stream_url,destination,max_bytes=850*1024*1024):
 parsed=safe_public_url(stream_url)
 host=(parsed.hostname or "").lower()
 if not host.endswith(".okcdn.ru"):
  raise RuntimeError("Недопустимый CDN-хост VK.")
 base_headers={"User-Agent":"Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36","Referer":"https://vk.com/","Accept-Encoding":"identity"}
 chunk_size=32*1024*1024
 total_size=None
 total_written=0
 with open(destination,"wb") as output:
  for start in range(0,max_bytes,chunk_size):
   if total_size is not None and start>=total_size: break
   end=start+chunk_size-1
   if total_size is not None: end=min(end,total_size-1)
   headers_vk=dict(base_headers)
   headers_vk["Range"]=f"bytes={start}-{end}"
   with requests.get(stream_url,headers=headers_vk,stream=True,timeout=(15,90)) as response:
    if response.status_code not in (200,206):
     raise RuntimeError(f"CDN VK ответил HTTP {response.status_code} на диапазон {start}-{end}.")
    if response.status_code==200:
     if start!=0:
      raise RuntimeError("CDN VK проигнорировал диапазон после начала загрузки.")
     expected=int(response.headers.get("Content-Length") or 0)
     if expected>max_bytes:
      raise RuntimeError("Исходный файл VK превышает безопасный лимит 850 МБ.")
     for block in response.iter_content(4*1024*1024):
      if not block: continue
      total_written+=len(block)
      if total_written>max_bytes: raise RuntimeError("Загрузка VK превысила безопасный лимит 850 МБ.")
      output.write(block)
      if total_written%(100*1024*1024)<4*1024*1024:
       print(f"VK source download: {total_written//(1024*1024)} MiB",flush=True)
     total_size=total_written
     break
    content_range=response.headers.get("Content-Range","")
    match=__import__("re").match(r"bytes (\d+)-(\d+)/(\d+)",content_range)
    if not match:
     raise RuntimeError("CDN VK не сообщил размер диапазона: "+content_range[:120])
    actual_start,actual_end,actual_total=map(int,match.groups())
    expected_end=min(end,actual_total-1)
    if actual_start!=start or actual_end!=expected_end:
     raise RuntimeError("CDN VK вернул неверный диапазон байтов.")
    if total_size is None:
     total_size=actual_total
     if total_size>max_bytes:
      raise RuntimeError("Исходный файл VK превышает безопасный лимит 850 МБ.")
    elif total_size!=actual_total:
     raise RuntimeError("CDN VK изменил размер файла во время загрузки.")
    written=0
    for block in response.iter_content(4*1024*1024):
     if not block: continue
     output.write(block)
     written+=len(block)
     total_written+=len(block)
    expected_bytes=actual_end-actual_start+1
    if written!=expected_bytes:
     raise RuntimeError(f"Неполный диапазон VK: получено {written}, ожидалось {expected_bytes}.")
   if total_written%(100*1024*1024)<chunk_size:
    print(f"VK source download: {total_written//(1024*1024)} / {total_size//(1024*1024)} MiB",flush=True)
 if total_size is None or total_written!=total_size or total_written<1024:
  raise RuntimeError(f"Загрузка VK неполная: получено {total_written}, ожидалось {total_size}.")
 print(f"VK source downloaded: {total_written//(1024*1024)} MiB",flush=True)
 return destination


def download_alternate_video(alternate_url,destination):
 parsed=safe_public_url(alternate_url)
 host=(parsed.hostname or "").lower()
 allowed=(host=="vk.com" or host.endswith(".vk.com") or host=="vkvideo.ru" or host.endswith(".vkvideo.ru") or host=="smotri-tut.ru" or host.endswith(".smotri-tut.ru"))
 if not allowed:
  raise RuntimeError("Резервная ссылка ведёт не на разрешённый видеохостинг.")
 errors=[]
 for label,format_id in (("480p","url480"),("360p","url360")):
  candidate=destination.with_name(destination.stem+"-mirror-"+label+".mp4")
  command=[
   "yt-dlp","--no-warnings","--no-playlist","--no-progress","--force-overwrites",
   "--socket-timeout","30","--retries","2","--fragment-retries","2",
   "--max-filesize","490M","-f",format_id,"--merge-output-format","mp4",
   "-o",str(candidate),alternate_url
  ]
  print(f"Starting alternate-source import at {label}: {host}",flush=True)
  try:
   result=run_bounded_command(command,180)
  except subprocess.TimeoutExpired:
   errors.append(label+": превышен лимит загрузки 15 минут")
   print("Alternate-source download timed out at "+label,flush=True)
   continue
  if result.returncode==0 and candidate.exists() and candidate.stat().st_size>=1024:
   size=candidate.stat().st_size
   if size<=500*1024*1024:
    candidate.replace(destination)
    print(f"Alternate-source import downloaded {label}: {size} bytes",flush=True)
    return destination
   errors.append(label+": файл превышает 500 МБ")
   candidate.unlink(missing_ok=True)
  else:
   detail=(result.stderr or result.stdout or "yt-dlp не создал видеофайл")[-900:]
   errors.append(label+": "+detail)
   print(f"Alternate-source {label} failed: {detail[-500:]}",flush=True)
   candidate.unlink(missing_ok=True)
 raise RuntimeError("Не удалось скачать резервную копию VK в допустимом размере. "+" | ".join(errors)[-1000:])

def run_youtube_import(job_id,youtube_url):
 try:
  jobs=get(f"video_jobs?id=eq.{job_id}&select=id,user_id,status,source_storage_path,metadata")
  if not jobs or jobs[0].get("status")!="processing": return
  job=jobs[0]
  user_id=job["user_id"]
  metadata=job.get("metadata") or {}
  if not isinstance(metadata,dict): metadata={}
  storage_path=job.get("source_storage_path")
  if not storage_path:
   parsed_youtube=urlparse(youtube_url)
   query_youtube=__import__("urllib.parse",fromlist=["parse_qs"]).parse_qs(parsed_youtube.query)
   video_id=(query_youtube.get("v") or [parsed_youtube.path.rstrip("/").split("/")[-1]])[0]
   alternate_url=metadata.get("_worker_alt_source_url") or ALTERNATE_SOURCE_MAP.get(str(video_id))
   if alternate_url:
    stream_url=metadata.get("_worker_vk_stream_url") or resolve_vk_stream_url(str(alternate_url))
    metadata["_worker_source_method"]="vk_local_download"
    metadata.pop("_worker_vk_stream_url",None)
    metadata.pop("_worker_hls_url",None)
    metadata.pop("_worker_youtube_url",None)
    patch(f"video_jobs?id=eq.{job_id}",{"status":"processing","metadata":metadata,"error_message":None})
    with tempfile.TemporaryDirectory(prefix="clipmaster-vk-source-") as tmp:
     source=Path(tmp)/"source-video.mp4"
     download_vk_direct(stream_url,source)
     run_render(job_id,source_override=str(source))
    return
  hls_url=metadata.get("_worker_hls_url")
  if hls_url:
   parsed_hls=safe_public_url(str(hls_url))
   hls_host=(parsed_hls.hostname or "").lower()
   if hls_host!="yt.chocolatemoo53.com" and not hls_host.endswith(".googlevideo.com"):
    raise RuntimeError("Недопустимый хост прямого видеопотока.")
   metadata.pop("_worker_youtube_url",None)
   metadata["_worker_source_method"]="invidious_hls"
   patch(f"video_jobs?id=eq.{job_id}",{"status":"processing","metadata":metadata,"error_message":None})
   run_render(job_id)
   return
  # Primary path: self-hosted yt-dlp + EJS + BgUtils PO-token provider.
  # Tunelio remains an optional fallback only when explicitly configured.
  if not storage_path:
   with tempfile.TemporaryDirectory(prefix="clipmaster-youtube-") as tmp:
    source=Path(tmp)/"source-video.mp4"
    try:
     download_youtube_video(youtube_url,source)
    except Exception as yt_error:
     print("YouTube yt-dlp import failed: "+str(yt_error)[:1800],flush=True)
     metadata=job.get("metadata") or {}
     if not isinstance(metadata,dict): metadata={}
     parsed_youtube=urlparse(youtube_url)
     query_youtube=__import__("urllib.parse",fromlist=["parse_qs"]).parse_qs(parsed_youtube.query)
     video_id=(query_youtube.get("v") or [parsed_youtube.path.rstrip("/").split("/")[-1]])[0]
     alternate_url=metadata.get("_worker_alt_source_url") or ALTERNATE_SOURCE_MAP.get(str(video_id))
     alternate_error=None
     if alternate_url:
      try:
       download_alternate_video(str(alternate_url),source)
      except Exception as alt_error:
       alternate_error=alt_error
       print("Alternate-source fallback failed: "+str(alt_error)[:1800],flush=True)
     if not source.exists() or source.stat().st_size<1024:
      try:
       download_invidious_video(youtube_url,source)
      except Exception as invidious_error:
       print("Invidious fallback failed: "+str(invidious_error)[:1800],flush=True)
       try:
        download_piped_video(youtube_url,source)
       except Exception as piped_error:
        print("Piped fallback failed: "+str(piped_error)[:1800],flush=True)
        raise RuntimeError("Не удалось скачать видео через yt-dlp, резервный источник, Invidious и Piped. yt-dlp: "+str(yt_error)[:300]+" | alternate: "+str(alternate_error or "не задан")[:300]+" | Invidious: "+str(invidious_error)[:300]+" | Piped: "+str(piped_error)[:300])
    # Keep large sources on the worker disk for this render instead of rejecting them
    # at the 520 MiB Supabase multipart-storage ceiling. Finished clips are persisted.
    source_size=source.stat().st_size
    clips=get(f"clips?job_id=eq.{job_id}&select=id&limit=1")
    if not clips:
     if source_size<=520*1024*1024:
      storage_path=upload_source_in_parts(source,user_id,job_id)
      metadata.pop("_worker_youtube_url",None)
      patch(f"video_jobs?id=eq.{job_id}",{"source_storage_path":storage_path,"source_drive_file_id":None,"status":"awaiting_source","metadata":metadata,"error_message":None})
      return
     raise RuntimeError("Исходник больше 520 МБ, а для сохранения без нарезки требуется отдельное хранилище. Сначала выберите фрагменты.")
    metadata.pop("_worker_youtube_url",None)
    metadata["_worker_source_size_bytes"]=source_size
    metadata["_worker_source_retention"]="temporary_render_only" if source_size>520*1024*1024 else "cloud_manifest"
    if source_size<=520*1024*1024:
     storage_path=upload_source_in_parts(source,user_id,job_id)
     patch(f"video_jobs?id=eq.{job_id}",{"source_storage_path":storage_path,"source_drive_file_id":None,"status":"processing","metadata":metadata,"error_message":None})
     run_render(job_id)
    else:
     patch(f"video_jobs?id=eq.{job_id}",{"source_storage_path":None,"source_drive_file_id":None,"status":"processing","metadata":metadata,"error_message":None})
     run_render(job_id,source_override=str(source))
 except Exception as exc:
  try: patch(f"video_jobs?id=eq.{job_id}",{"status":"failed","error_message":str(exc)[:500]})
  except Exception: pass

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
     elif youtube_url or metadata.get("_worker_alt_source_url") or metadata.get("_worker_hls_url") or metadata.get("_worker_vk_stream_url"):
      run_youtube_import(job_id,youtube_url)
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
  hls_url=metadata.get("_worker_hls_url")
  vk_stream_url=metadata.get("_worker_vk_stream_url")
  if vk_stream_url:
   parsed_vk=safe_public_url(str(vk_stream_url))
   vk_host=(parsed_vk.hostname or "").lower()
   if not vk_host.endswith(".okcdn.ru"):
    raise RuntimeError("Недопустимый CDN-хост прямого потока VK.")
  elif hls_url:
   parsed_hls=safe_public_url(str(hls_url))
   hls_host=(parsed_hls.hostname or "").lower()
   if hls_host!="yt.chocolatemoo53.com" and not hls_host.endswith(".googlevideo.com"):
    raise RuntimeError("Недопустимый хост прямого видеопотока.")
  direct_stream=vk_stream_url or hls_url
  if source_override:
   direct_stream=None
  if job.get("status")!="processing" or not ((src and src.startswith(job["user_id"]+"/")) or (drive_id and len(drive_id)<=128) or direct_stream or source_override):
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
   elif direct_stream:
    source=None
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
      else:
       continuation_text="ПРОДОЛЖЕНИЕ В СЛЕДУЮЩЕЙ ЧАСТИ"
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
    if vk_stream_url:
     cmd += ["-user_agent","Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36","-referer","https://vk.com/","-rw_timeout","30000000","-i",str(vk_stream_url)]
    elif hls_url:
     cmd += ["-user_agent","Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36","-referer","https://www.youtube.com/","-rw_timeout","30000000","-i",str(hls_url)]
    else:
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
 background_tasks.add_task(run_oneoff_import_guarded,payload.job_id,payload.source_url)
 return {"job_id":payload.job_id,"status":"accepted"}

@app.post("/youtube")
def import_youtube(payload:YoutubeRequest,x_worker_secret:str=Header(default="")):
 if not WORKER_SECRET or x_worker_secret!=WORKER_SECRET: raise HTTPException(status_code=401,detail="Unauthorized")
 if len(payload.job_id)>64 or len(payload.youtube_url)>2048: raise HTTPException(status_code=400,detail="Invalid request")
 parsed=urlparse(payload.youtube_url)
 host=(parsed.hostname or "").lower()
 if parsed.scheme not in ("https","http") or not (host=="youtube.com" or host.endswith(".youtube.com") or host=="youtube-nocookie.com" or host.endswith(".youtube-nocookie.com") or host=="youtu.be" or host.endswith(".youtu.be")):
  raise HTTPException(status_code=400,detail="A valid YouTube URL is required")
 jobs=get(f"video_jobs?id=eq.{payload.job_id}&select=id,status,metadata")
 if not jobs: raise HTTPException(status_code=404,detail="Job not found")
 if jobs[0].get("status") not in ("awaiting_source","failed"): raise HTTPException(status_code=409,detail="Job is not awaiting a source")
 metadata=jobs[0].get("metadata") or {}
 if not isinstance(metadata,dict): metadata={}
 metadata["_worker_youtube_url"]=payload.youtube_url
 patch(f"video_jobs?id=eq.{payload.job_id}",{"status":"processing","error_message":None,"metadata":metadata})
 return {"job_id":payload.job_id,"status":"accepted","message":"Saved to durable queue"}

def run_oneoff_import_guarded(job_id,source_url):
 stop=__import__("threading").Event()
 __import__("threading").Thread(target=keep_worker_awake,args=(stop,),daemon=True).start()
 try:
  run_import(job_id,source_url)
 finally:
  stop.set()
  with _worker_lock:
   _worker_active.discard(job_id)

@app.get("/internal/run-oneoff")
def run_oneoff_import(background_tasks:BackgroundTasks,token:str=""):
 expected=os.environ.get("CLIPMASTER_ONEOFF_TOKEN","")
 if not expected or token!=expected:
  raise HTTPException(status_code=404,detail="Not found")
 job_id="d648e097-ce0d-4abb-9094-304784d2d785"
 user_id="7de175a6-a9d6-4cb4-8f01-ef8c4e4b1d7a"
 source_url="https://cdn.creativeclaw.co/u/f21273d5/videos/3875ce30-03df-411e-b9ac-945efae11340.mp4"
 jobs=get(f"video_jobs?id=eq.{job_id}&select=id,user_id,status,metadata,source_storage_path")
 if not jobs or jobs[0].get("user_id")!=user_id:
  raise HTTPException(status_code=404,detail="Job not found")
 job=jobs[0]
 if job.get("source_storage_path"):
  raise HTTPException(status_code=409,detail="Source is already stored")
 if job.get("status") not in ("failed","awaiting_source"):
  return {"job_id":job_id,"status":job.get("status"),"message":"Job is already running or finished"}
 existing=get(f"clips?job_id=eq.{job_id}&select=id&limit=1")
 if not existing:
  clip_rows=[{"job_id":"d648e097-ce0d-4abb-9094-304784d2d785","user_id":"7de175a6-a9d6-4cb4-8f01-ef8c4e4b1d7a","clip_index":1,"title":"Почему Мелстроя так часто видят в ленте","hook":"Как стримеры превращают нарезки и мемы в деньги","reason":"Отобранный законченный смысловой фрагмент с естественной границей.","start_seconds":281.854,"end_seconds":313.974,"aspect_ratio":"9:16","status":"planned"},{"job_id":"d648e097-ce0d-4abb-9094-304784d2d785","user_id":"7de175a6-a9d6-4cb4-8f01-ef8c4e4b1d7a","clip_index":2,"title":"Почему люди смотрят стримеров","hook":"Зачем зрители часами смотрят чужие стримы","reason":"Отобранный законченный смысловой фрагмент с естественной границей.","start_seconds":549.917,"end_seconds":568.797,"aspect_ratio":"9:16","status":"planned"},{"job_id":"d648e097-ce0d-4abb-9094-304784d2d785","user_id":"7de175a6-a9d6-4cb4-8f01-ef8c4e4b1d7a","clip_index":3,"title":"Зачем стримерам связи в Госдуме","hook":"Почему стримеры ищут политическую защиту и связи","reason":"Отобранный законченный смысловой фрагмент с естественной границей.","start_seconds":3050.364,"end_seconds":3061.61,"aspect_ratio":"9:16","status":"planned"},{"job_id":"d648e097-ce0d-4abb-9094-304784d2d785","user_id":"7de175a6-a9d6-4cb4-8f01-ef8c4e4b1d7a","clip_index":4,"title":"Почему стримеры не обсуждают конфликт","hook":"Как букмекеры ограничивают разговоры стримеров","reason":"Отобранный законченный смысловой фрагмент с естественной границей.","start_seconds":3385.068,"end_seconds":3412,"aspect_ratio":"9:16","status":"planned"},{"job_id":"d648e097-ce0d-4abb-9094-304784d2d785","user_id":"7de175a6-a9d6-4cb4-8f01-ef8c4e4b1d7a","clip_index":5,"title":"Почему стримеры идут на Kick","hook":"Чем Kick привлекает стримеров и казино","reason":"Отобранный законченный смысловой фрагмент с естественной границей.","start_seconds":3867.213,"end_seconds":3896.493,"aspect_ratio":"9:16","status":"planned"}]
  response=requests.post(f"{SUPABASE_URL}/rest/v1/clips",headers=headers({"Content-Type":"application/json","Prefer":"return=representation"}),json=clip_rows,timeout=30)
  response.raise_for_status()
 metadata=job.get("metadata") or {}
 if not isinstance(metadata,dict): metadata={}
 metadata.update({
  "timecodesFromCaptions":True,
  "transcriptLanguage":"ru",
  "transcriptSource":"Transcriptor YouTube auto subtitles",
  "selectionMethod":"manually_verified_sentence_boundaries_v1",
  "durationPolicy":"variable-content-led",
  "clipCount":5,
  "captionSegments":[{"text":"Куда конкретно отнести его, я даже не","start_seconds":0,"duration_seconds":4.08},{"text":"знаю, но уверен, вам бы не понравились","start_seconds":2.16,"duration_seconds":3.84},{"text":"его трэш-стримы вообще. Скажем, в","start_seconds":4.08,"duration_seconds":3.56},{"text":"двадцатом году он прямо во время","start_seconds":6,"duration_seconds":3.64},{"text":"трансляции избил девушку, несколько раз","start_seconds":7.64,"duration_seconds":4.16},{"text":"ударив её головой об стол. Но почему мы","start_seconds":9.64,"duration_seconds":3.84},{"text":"видим кучу мемов в своей ленте с этим","start_seconds":11.8,"duration_seconds":4.08},{"text":"аморальным чертом? Потому что Мелстрой","start_seconds":13.48,"duration_seconds":4.88},{"text":"буквально платит за мемы с собой. Он","start_seconds":15.88,"duration_seconds":4.24},{"text":"запустил целую программу, участники","start_seconds":18.36,"duration_seconds":3.28},{"text":"которой нарезают его стримы,","start_seconds":20.12,"duration_seconds":3.62},{"text":"делают мемы и заливают их в соцсети.","start_seconds":21.64,"duration_seconds":3.76},{"text":"Например, за миллион просмотров можно","start_seconds":23.74,"duration_seconds":3.86},{"text":"было получить около 200 долларов. Такие","start_seconds":25.4,"duration_seconds":4.72},{"text":"же программы есть у Бустера или Эвелона.","start_seconds":27.6,"duration_seconds":4.52},{"text":"Отчасти именно по этой причине многих","start_seconds":30.12,"duration_seconds":2},{"text":"Почему одни придурки смотрят на других","start_seconds":0,"duration_seconds":3.92},{"text":"придурков? Во-первых, друзья вас","start_seconds":2.4,"duration_seconds":3.08},{"text":"попросили в родительском чате скинуть","start_seconds":3.92,"duration_seconds":2.8},{"text":"деньги на шторы, так что не","start_seconds":5.48,"duration_seconds":3.44},{"text":"отвлекайтесь. Во-вторых, основная идея","start_seconds":6.72,"duration_seconds":4.28},{"text":"стримов заключается именно в этом","start_seconds":8.92,"duration_seconds":3.56},{"text":"эффекте. Ты как бы вместе с","start_seconds":11,"duration_seconds":3.56},{"text":"корешем-стримером смотришь видосы,","start_seconds":12.48,"duration_seconds":6.4},{"text":"играешь в игры и обсуждаешь дрочку.","start_seconds":14.56,"duration_seconds":4.32},{"text":"В нынешних условиях многие стримеры, да","start_seconds":0,"duration_seconds":3.56},{"text":"и не только они, пытаются обрести хотя","start_seconds":1.72,"duration_seconds":4.32},{"text":"бы какую-то крышу и, возможно, сходить в","start_seconds":3.56,"duration_seconds":4.28},{"text":"Госдуму. Это такой нетворкинг, который","start_seconds":6.04,"duration_seconds":4.08},{"text":"затем спасёт тебя от бутылки.","start_seconds":7.84,"duration_seconds":3.406},{"text":"недавнюю ситуацию со стримером и","start_seconds":10.12,"duration_seconds":1.126},{"text":"Гуакамоле совершенно справедливо","start_seconds":0,"duration_seconds":3.44},{"text":"раскритиковали другие стримеры во время","start_seconds":1.72,"duration_seconds":3.44},{"text":"созвона в Дискорде. И как раз во время","start_seconds":3.44,"duration_seconds":4.28},{"text":"выяснения отношений случилось следующее.","start_seconds":5.16,"duration_seconds":3.92},{"text":"О, вообще, ты включился.","start_seconds":7.72,"duration_seconds":3.96},{"text":"Мы со Славой его раздули, честно говоря.","start_seconds":9.08,"duration_seconds":3.84},{"text":"Сверху пришло сообщение, чтобы ты","start_seconds":11.68,"duration_seconds":2.04},{"text":"выключил стрим.","start_seconds":12.92,"duration_seconds":2.8},{"text":"Ну всё, да, пацаны. Если если если у вас","start_seconds":13.72,"duration_seconds":3.28},{"text":"такая, всё, если вы будете сейчас лично","start_seconds":15.72,"duration_seconds":2.84},{"text":"общаться, я пошёл, ребята, давайте. Я","start_seconds":17,"duration_seconds":2.204},{"text":"надеюсь, что вы реально разрешите","start_seconds":18.56,"duration_seconds":0.674},{"text":"конфликт.","start_seconds":19.204,"duration_seconds":1.796},{"text":"Давайте, давайте, давайте пообщаемся.","start_seconds":19.234,"duration_seconds":2.726},{"text":"Не, реально, без шуток, давайте","start_seconds":21,"duration_seconds":2.12},{"text":"поговорим без стрима.","start_seconds":21.96,"duration_seconds":2.8},{"text":"Короче, букмекеры тупо запретили","start_seconds":23.12,"duration_seconds":3.52},{"text":"обсуждать эту тему.","start_seconds":24.76,"duration_seconds":2.172},{"text":"уточнение. Помимо букмекеров, стримеры","start_seconds":26.64,"duration_seconds":0.292},{"text":"Если вы подумали, что после наездов","start_seconds":0,"duration_seconds":2.92},{"text":"Мизулиной стримеры перестали","start_seconds":1.8,"duration_seconds":3.32},{"text":"рекламировать Казино, то подумайте ещё","start_seconds":2.92,"duration_seconds":3.96},{"text":"раз. Помните, я рассказывал про Kick,","start_seconds":5.12,"duration_seconds":3.72},{"text":"альтернативу Твичу? Так вот, туда","start_seconds":6.88,"duration_seconds":3.92},{"text":"перебираются не только из-за банов за","start_seconds":8.84,"duration_seconds":4},{"text":"запретные слова. Дело в том, что ещё в","start_seconds":10.8,"duration_seconds":3.64},{"text":"двадцать втором году Twitch серьёзно","start_seconds":12.84,"duration_seconds":3.92},{"text":"ограничил трансляции онлайн-казино, а на","start_seconds":14.44,"duration_seconds":3.84},{"text":"Kick с этим долгое время было куда","start_seconds":16.76,"duration_seconds":3.16},{"text":"свободнее, что, в общем, неудивительно.","start_seconds":18.28,"duration_seconds":3.6},{"text":"Платформу основали люди, стоящие за","start_seconds":19.92,"duration_seconds":3.96},{"text":"крупным онлайн-казино Stake. Правда,","start_seconds":21.88,"duration_seconds":3.84},{"text":"считать Kick какой-то неприкосновенной","start_seconds":23.88,"duration_seconds":3.72},{"text":"территорией для казино тоже не стоит.","start_seconds":25.72,"duration_seconds":3.56},{"text":"Мизулина добралась и до туда, а с","start_seconds":27.6,"duration_seconds":1.68}],
  "seriesParts":{},
  "_worker_attempts":0,
  "_worker_source_method":"creativeclaw_cdn_direct_mp4"
 })
 metadata.pop("_worker_youtube_url",None)
 metadata.pop("_worker_alt_source_url",None)
 with _worker_lock:
  if job_id in _worker_active:
   raise HTTPException(status_code=409,detail="Job is already active")
  _worker_active.add(job_id)
 try:
  patch(f"video_jobs?id=eq.{job_id}",{
   "status":"processing",
   "source_title":"Увлекательный мир российских стримеров",
   "source_duration_seconds":4026.56,
   "transcript_language":"ru",
   "transcript_source":"Transcriptor YouTube auto subtitles",
   "metadata":metadata,
   "error_message":None
  })
 except Exception:
  with _worker_lock: _worker_active.discard(job_id)
  raise
 background_tasks.add_task(run_oneoff_import_guarded,job_id,source_url)
 return {"job_id":job_id,"status":"accepted","clips":5,"source":"direct CDN MP4","render":"FFmpeg"}
