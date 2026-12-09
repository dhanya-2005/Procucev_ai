---
title: Voxnote
emoji: 🎙️
colorFrom: green
colorTo: gray
sdk: docker
app_port: 7860
---

# Voxnote

Voxnote streams microphone audio to a self-hosted Faster-Whisper model and shows interim text while you speak. You can edit the final draft and save it to a relational database. The dashboard supports viewing, searching, editing, and deleting saved transcripts.

## Try it

1. Open the app on HTTPS or localhost in a recent desktop Chrome, Edge, or Firefox.
2. Leave **Language** on **Auto-detect**, start recording, and allow microphone access.
3. Say “आज हमारी meeting दो बजे है। Please send me the project report before lunch.” Keep speaking for a few seconds to see an interim result.
4. Stop, review the text, and save it with a title. Open the saved entry from **Transcript history** to edit or delete it.

Whisper detects one primary language per decoding window. It can recognize both Hindi and English in a recording, but code-switching accuracy, transliteration, punctuation, and latency depend on the speaker, microphone, and CPU. Interim text can change until the window is finalized.

## Run locally

Python 3.12 is used for development and Docker.

```sh
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
uvicorn app.main:app --host 127.0.0.1 --port 7860 --ws-max-size 8192 --ws-max-queue 24
```

Open <http://localhost:7860>. The first launch downloads the multilingual model weights. Later launches reuse the Hugging Face cache. The app needs no transcription API key.

```sh
docker build -t voxnote .
docker run --rm -p 7860:7860 \
  -v voxnote-data:/app/data \
  -v voxnote-models:/app/.cache/huggingface \
  voxnote
```

## Deploy to Hugging Face Spaces

1. Create a **public** Hugging Face Space with the **Docker** SDK, a blank template, and **CPU Basic** hardware. [Create a Space](https://huggingface.co/new-space)
2. In the Space, go to **Files → Add file → Create new file**. Name the file `Dockerfile`, paste the deployment file's entire contents, and commit. If the Space already has a `Dockerfile`, edit that file instead. This deployment file pulls a pinned revision of the public GitHub source. [Deployment Dockerfile](deploy/huggingface/Dockerfile)
3. Wait for the Space to show **Running**. Open the standalone HTTPS app from **Embed this Space** so the browser can request microphone access. The initial model download may delay readiness. The standalone app's `/health` endpoint returns `{"status":"ok","model":"small"}` when it is ready.

You can also push this repository's files directly to the Space's Git remote. The root README metadata and Dockerfile supply the app port and startup command.

- **Persistent history** uses a PostgreSQL connection passed as the Space secret `DATABASE_URL`, or SQLite on a persistent disk. The default `sqlite:///data/voxnote.db` is useful for a demo. On an ephemeral Space filesystem it survives app restarts only when the underlying disk is retained.
- **PostgreSQL URL** example, with the provider's credentials and TLS settings supplied through secrets: `postgresql://user:password@host/database?sslmode=require`. On first boot the app creates the table and index.
- **CPU inference** defaults to multilingual Whisper `small` with INT8 quantization, two inference threads per request, and two live sessions on one worker. Set `WHISPER_MODEL=base` on smaller CPU hosts. Control concurrency via `WHISPER_THREADS` and `MAX_LIVE_SESSIONS`.
- **Public demos** should use HTTPS, preserve WebSocket upgrades on `/ws/transcribe`, and allow a long enough startup window for model initialization. Each recording is capped at two minutes.

## How it works

1. The browser's AudioWorklet reads microphone input at 16 kHz, batches mono PCM16 samples into 100 ms frames, and sends them over a WebSocket. No audio is stored.
2. FastAPI buffers the current utterance. The CPU model revisits short Mel spectrogram windows in a separate thread, with interim updates requested every 1.5 seconds while speech continues. Interim work can be skipped when the model is busy. A half-second pause, Stop, or a ten-second window boundary finalizes the utterance. The UI replaces each interim result and appends each final result once.
3. Confirmed text is saved through the REST API. SQLAlchemy supports SQLite and PostgreSQL. A random HTTP-only browser cookie scopes history so visitors sharing a deployment have separate workspaces. Clearing the cookie also clears access to that workspace from the browser.

The API schema is available at `/docs`. `/health` responds after database initialization and model load.

## Tests

```sh
pip install -r requirements-dev.txt
python -m unittest discover -s tests -v
```

The automated suite covers transcript CRUD, persistence, browser workspace isolation, and the WebSocket protocol with a deterministic recognizer. Use the microphone steps above to check actual model output.

This project uses [Faster-Whisper](https://github.com/SYSTRAN/faster-whisper) and the [multilingual Whisper small weights](https://huggingface.co/Systran/faster-whisper-small).
