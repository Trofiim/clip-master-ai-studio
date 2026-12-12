import os,tempfile,subprocess,json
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
def headers(extra=None):
 if not SUPABASE_URL or not SERVICE_KEY: raise RuntimeError("Supabase credentials missing")
 h={"apikey":SERVICE_KEY}
 if extra:h.update(extra)
 return h
def get(path):
 r=requests.get(f"{SUPABASE_URL}/rest/v1/{path}",headers=headers(),timeout=30);r.raise_for_status();return r.json()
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
def video_filter(ratio):
 if ratio=="9:16":return "scale=1080:1920:force_original_aspect_ratio=decrease,pad=1080:1920:(ow-iw)/2:(oh-ih)/2"
 if ratio=="1:1":return "scale=1080:1080:force_original_aspect_ratio=decrease,pad=1080:1080:(ow-iw)/2:(oh-ih)/2"
 return "scale=1920:1080:force_original_aspect_ratio=decrease,pad=1920:1080:(ow-iw)/2:(oh-ih)/2"
@app.get("/health")
def health():return {"ok":True,"service":"clipmaster-ffmpeg-worker"}
def run_render(job_id):
 try:
  jobs=get(f"video_jobs?id=eq.{job_id}&select=id,user_id,status,aspect_ratio,source_storage_path,source_drive_file_id,metadata")
  if not jobs:return
  job=jobs[0];src=job.get("source_storage_path");drive_id=job.get("source_drive_file_id")
  if job.get("status")!="processing" or not ((src and src.startswith(job["user_id"]+"/")) or (drive_id and len(drive_id)<=128)):
   patch(f"video_jobs?id=eq.{job_id}",{"status":"failed","error_message":"Исходный файл не найден или недоступен."});return
  clips=get(f"clips?job_id=eq.{job_id}&select=id,user_id,start_seconds,end_seconds&order=clip_index.asc")
  if not clips:
   patch(f"video_jobs?id=eq.{job_id}",{"status":"failed","error_message":"Нет выбранных фрагментов."});return
  with tempfile.TemporaryDirectory(prefix="clipmaster-") as tmp:
   root=Path(tmp);source=root/"source.mp4"
   if drive_id:
    downloaded=gdown.download(id=drive_id,output=str(source),quiet=True,fuzzy=True)
    if not downloaded or not source.exists() or source.stat().st_size==0: raise RuntimeError("Не удалось получить видео из Google Drive. Проверьте доступ «Все, у кого есть ссылка — Читатель».")
    if source.stat().st_size>500*1024*1024: raise RuntimeError("Видео из Google Drive превышает лимит 500 МБ.")
   else: download_source(src,source)
   ready=0
   for clip in clips:
    if clip.get("user_id")!=job["user_id"]:continue
    start=max(0,float(clip["start_seconds"]));duration=float(clip["end_seconds"])-start
    if duration<=0 or duration>240:patch(f"clips?id=eq.{clip['id']}",{"status":"failed"});continue
    out=root/(clip["id"]+".mp4")
    # Burn in available YouTube caption segments, synchronized to this clip.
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
    vf=video_filter(job.get("aspect_ratio","9:16"))
    if selected:
     subtitle_file=root/(clip["id"]+".srt")
     def srt_time(value):
      millis=max(0,int(round(value*1000)))
      hours,millis=divmod(millis,3600000)
      minutes,millis=divmod(millis,60000)
      seconds,millis=divmod(millis,1000)
      return f"{hours:02d}:{minutes:02d}:{seconds:02d},{millis:03d}"
     with open(subtitle_file,"w",encoding="utf-8") as subs:
      for number,(sub_start,sub_end,sub_text) in enumerate(selected,1):
       safe_text=sub_text.replace("-->","→")
       subs.write(f"{number}\\n{srt_time(sub_start)} --> {srt_time(sub_end)}\\n{safe_text}\\n\\n")
     vf += f",subtitles=filename='{subtitle_file.as_posix()}':force_style='FontName=DejaVu Sans,FontSize=22,Outline=2,Shadow=1,Alignment=2,MarginV=110'"
    cmd=["ffmpeg","-y","-ss",str(start),"-i",str(source),"-t",str(duration),"-vf",vf,"-c:v","libx264","-preset","veryfast","-crf","23","-c:a","aac","-b:a","128k","-movflags","+faststart","-pix_fmt","yuv420p",str(out)]
    result=subprocess.run(cmd,capture_output=True,text=True,timeout=900)
    if result.returncode or not out.exists() or out.stat().st_size==0:patch(f"clips?id=eq.{clip['id']}",{"status":"failed"});continue
    path=f"{job['user_id']}/{job_id}/{clip['id']}.mp4";upload(path,out)
    patch(f"clips?id=eq.{clip['id']}",{"status":"ready","storage_path":path});ready+=1
  patch(f"video_jobs?id=eq.{job_id}",{"status":"ready" if ready else "failed","error_message":None if ready else "FFmpeg не смог создать клипы."})
 except Exception as exc:
  try:patch(f"video_jobs?id=eq.{job_id}",{"status":"failed","error_message":str(exc)[:500]})
  except Exception:pass
@app.post("/render")
def render(payload:RenderRequest,background_tasks:BackgroundTasks,x_worker_secret:str=Header(default="")):
 if not WORKER_SECRET or x_worker_secret!=WORKER_SECRET:raise HTTPException(status_code=401,detail="Unauthorized")
 jobs=get(f"video_jobs?id=eq.{payload.job_id}&select=id,status")
 if not jobs:raise HTTPException(status_code=404,detail="Job not found")
 if jobs[0].get("status")!="processing":raise HTTPException(status_code=409,detail="Job is not queued")
 background_tasks.add_task(run_render,payload.job_id)
 return {"job_id":payload.job_id,"status":"accepted"}
