FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HF_HOME=/app/.cache/huggingface
LABEL org.opencontainers.image.source="https://github.com/dhanya-2005/Procucev_ai"
WORKDIR /app

RUN groupadd --gid 1000 voxnote \
    && useradd --uid 1000 --gid 1000 --home-dir /app voxnote \
    && mkdir -p /app/data /app/.cache/huggingface \
    && chown -R voxnote:voxnote /app
ADD https://codeload.github.com/dhanya-2005/Procucev_ai/tar.gz/4fdd82018a03d1f44bff652d5076397470a10f60 /tmp/voxnote.tar.gz
RUN echo "d45052f275832c54ca66e1b3b8e22ce426a061cce638f6c9bff96b00b5769f34  /tmp/voxnote.tar.gz" | sha256sum -c - \
    && tar -xzf /tmp/voxnote.tar.gz --strip-components=1 --no-same-owner -C /app \
    && rm /tmp/voxnote.tar.gz \
    && chown -R voxnote:voxnote /app
RUN pip install --no-cache-dir -r requirements.txt

USER voxnote
EXPOSE 7860
CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --port \"${PORT:-7860}\" --ws-max-size 8192 --ws-max-queue 24"]
