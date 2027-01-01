FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates fonts-dejavu-core && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY main.py source_engine.py source_service.py ./
RUN python -m py_compile main.py source_engine.py source_service.py
ENV PORT=10000
CMD ["sh","-c","exec uvicorn source_service:app --host 0.0.0.0 --port ${PORT:-10000}"]
