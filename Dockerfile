FROM python:3.12-slim

ENV PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1 \
    HF_HOME=/app/.cache/huggingface
WORKDIR /app

RUN groupadd --gid 1000 voxnote \
    && useradd --uid 1000 --gid 1000 --home-dir /app voxnote \
    && mkdir -p /app/data /app/.cache/huggingface \
    && chown -R voxnote:voxnote /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt
COPY --chown=voxnote:voxnote app ./app

USER voxnote
EXPOSE 7860
CMD ["sh", "-c", "exec uvicorn app.main:app --host 0.0.0.0 --port \"${PORT:-7860}\" --ws-max-size 8192 --ws-max-queue 24"]
