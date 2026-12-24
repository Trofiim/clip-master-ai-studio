FROM python:3.12-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates fonts-dejavu-core curl git unzip && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh
RUN git clone --depth 1 --branch 2.0.2 https://github.com/Brainicism/bgutil-ytdlp-pot-provider.git /opt/bgutil-ytdlp-pot-provider && cd /opt/bgutil-ytdlp-pot-provider/server && deno install --allow-scripts=npm:canvas --frozen
WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY main.py .
RUN python -m py_compile main.py
ENV PORT=10000
CMD ["sh","-c","(cd /opt/bgutil-ytdlp-pot-provider/server/node_modules && deno run --allow-env --allow-net --allow-ffi=. --allow-read=. ../src/main.ts -H 127.0.0.1 -p 4416) & for i in $(seq 1 30); do if python -c 'import socket; s=socket.socket(); s.settimeout(1); s.connect((\"127.0.0.1\",4416)); s.close()' >/dev/null 2>&1; then echo BGUTIL_PROVIDER_LISTENING; break; fi; sleep 1; done; python -c 'import socket; s=socket.socket(); s.settimeout(2); s.connect((\"127.0.0.1\",4416)); s.close(); print(\"BGUTIL_PROVIDER_READY\",flush=True)' || echo BGUTIL_PROVIDER_NOT_REACHABLE; exec uvicorn main:app --host 0.0.0.0 --port ${PORT:-10000}"]
