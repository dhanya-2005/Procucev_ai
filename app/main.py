import asyncio
import json
import logging
import os
import re
import secrets
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException, Query, Request, Response, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, ConfigDict, Field, field_serializer
from sqlalchemy import select

from .database import Transcript, connect
from .recognition import (
    FRAME_BYTES,
    MAX_RECORDING_SECONDS,
    SAMPLE_RATE,
    UtteranceBuffer,
    WhisperRecognizer,
)

STATIC = Path(__file__).resolve().parent / "static"
COOKIE = "voxnote_workspace"
COOKIE_PATTERN = re.compile(r"[a-f0-9]{64}")
logger = logging.getLogger(__name__)


class TranscriptInput(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    title: str = Field(min_length=1, max_length=120)
    text: str = Field(min_length=1, max_length=20_000)


class TranscriptView(TranscriptInput):
    model_config = ConfigDict(from_attributes=True, str_strip_whitespace=True)
    id: str
    created_at: datetime
    updated_at: datetime

    @field_serializer("created_at", "updated_at")
    def serialize_timestamp(self, value: datetime):
        return value.replace(tzinfo=value.tzinfo or timezone.utc).isoformat()


class TranscriptPage(BaseModel):
    items: list[TranscriptView]
    has_more: bool


def workspace(request: Request, response: Response) -> str:
    current = request.cookies.get(COOKIE, "")
    if COOKIE_PATTERN.fullmatch(current):
        return current
    current = secrets.token_hex(32)
    response.set_cookie(
        COOKIE,
        current,
        max_age=60 * 60 * 24 * 365,
        httponly=True,
        secure=request.url.scheme == "https" or request.headers.get("x-forwarded-proto") == "https",
        samesite="lax",
    )
    return current


def find_transcript(db, workspace_id, transcript_id):
    result = db.scalar(
        select(Transcript)
        .where(Transcript.id == transcript_id, Transcript.workspace_id == workspace_id)
    )
    if result is None:
        raise HTTPException(404, "Transcript not found.")
    return result


def create_app(database_url=None, recognizer_factory=WhisperRecognizer):
    @asynccontextmanager
    async def lifespan(app):
        engine, app.state.sessions = connect(database_url)
        try:
            app.state.recognizer = await asyncio.to_thread(recognizer_factory)
            app.state.live_slots = asyncio.Semaphore(int(os.environ.get("MAX_LIVE_SESSIONS", "2")))
            yield
        finally:
            engine.dispose()

    app = FastAPI(title="Voxnote", version="1.0.0", lifespan=lifespan)
    app.mount("/static", StaticFiles(directory=STATIC), name="static")

    @app.get("/", include_in_schema=False)
    def home(request: Request):
        response = FileResponse(STATIC / "index.html", headers={"Cache-Control": "no-store"})
        workspace(request, response)
        return response

    @app.get("/health")
    def health():
        return {"status": "ok", "model": app.state.recognizer.name}

    @app.get("/api/transcripts", response_model=TranscriptPage)
    def list_transcripts(
        request: Request,
        response: Response,
        q: str = Query(default="", max_length=120),
        offset: int = Query(default=0, ge=0),
    ):
        workspace_id = workspace(request, response)
        response.headers["Cache-Control"] = "no-store"
        statement = select(Transcript).where(Transcript.workspace_id == workspace_id)
        if q.strip():
            term = q.strip()
            statement = statement.where(
                Transcript.title.icontains(term, autoescape=True)
                | Transcript.text.icontains(term, autoescape=True)
            )
        with app.state.sessions() as db:
            entries = db.scalars(
                statement.order_by(Transcript.updated_at.desc(), Transcript.id.desc())
                .offset(offset).limit(21)
            ).all()
        return {"items": entries[:20], "has_more": len(entries) > 20}

    @app.post("/api/transcripts", response_model=TranscriptView, status_code=201)
    def add_transcript(data: TranscriptInput, request: Request, response: Response):
        entry = Transcript(workspace_id=workspace(request, response), **data.model_dump())
        with app.state.sessions() as db:
            db.add(entry)
            db.commit()
        return entry

    @app.get("/api/transcripts/{transcript_id}", response_model=TranscriptView)
    def read_transcript(transcript_id: str, request: Request, response: Response):
        workspace_id = workspace(request, response)
        response.headers["Cache-Control"] = "no-store"
        with app.state.sessions() as db:
            return find_transcript(db, workspace_id, transcript_id)

    @app.put("/api/transcripts/{transcript_id}", response_model=TranscriptView)
    def update_transcript(
        transcript_id: str, data: TranscriptInput, request: Request, response: Response
    ):
        workspace_id = workspace(request, response)
        with app.state.sessions() as db:
            entry = find_transcript(db, workspace_id, transcript_id)
            entry.title = data.title
            entry.text = data.text
            db.commit()
        return entry

    @app.delete("/api/transcripts/{transcript_id}", status_code=204)
    def delete_transcript(transcript_id: str, request: Request, response: Response):
        workspace_id = workspace(request, response)
        with app.state.sessions() as db:
            db.delete(find_transcript(db, workspace_id, transcript_id))
            db.commit()

    @app.websocket("/ws/transcribe")
    async def transcribe(socket: WebSocket):
        origin = socket.headers.get("origin")
        hosts = {socket.headers.get("host"), socket.headers.get("x-forwarded-host")}
        if origin and urlsplit(origin).netloc not in hosts:
            await socket.close(code=1008)
            return
        if not COOKIE_PATTERN.fullmatch(socket.cookies.get(COOKIE, "")):
            await socket.close(code=1008)
            return

        await socket.accept()
        slots = app.state.live_slots
        if slots.locked():
            await socket.send_json({"type": "error", "message": "All recording slots are busy. Try again shortly."})
            await socket.close(code=1013)
            return

        async with slots:
            await handle_recording(socket, app.state.recognizer)

    return app


async def handle_recording(socket, recognizer):
    buffer = UtteranceBuffer()
    pending = asyncio.Queue(maxsize=3)
    decoding = False

    async def send_decodes(language):
        nonlocal decoding
        while (decode := await pending.get()) is not None:
            decoding = True
            text = await asyncio.to_thread(recognizer.transcribe, decode, language)
            await socket.send_json({"type": "final" if decode.final else "partial", "text": text})
            decoding = False
        await socket.send_json({"type": "done"})

    async def receive_audio():
        samples = 0
        while samples < SAMPLE_RATE * MAX_RECORDING_SECONDS:
            message = await asyncio.wait_for(socket.receive(), timeout=12)
            if message["type"] == "websocket.disconnect":
                return False
            frame = message.get("bytes")
            if message.get("text") == "stop":
                break
            if frame is None or not 0 < len(frame) <= FRAME_BYTES or len(frame) % 2:
                raise ValueError("Invalid audio frame.")
            samples += len(frame) // 2
            decode = buffer.accept(frame)
            if decode is not None and (decode.final or (not decoding and pending.empty())):
                await pending.put(decode)

        if (last := buffer.finish()) is not None:
            await pending.put(last)
        await pending.put(None)
        return True

    try:
        async with asyncio.timeout(MAX_RECORDING_SECONDS + 30):
            control = await asyncio.wait_for(socket.receive_text(), timeout=10)
            command = json.loads(control)
            if not isinstance(command, dict) or command.get("type") != "start":
                raise ValueError("Expected a start message.")
            language = {"auto": None, "hi": "hi", "en": "en"}[command.get("language", "auto")]
            await socket.send_json({"type": "ready"})

            receiver = asyncio.create_task(receive_audio())
            sender = asyncio.create_task(send_decodes(language))
            try:
                completed, _ = await asyncio.wait((receiver, sender), return_when=asyncio.FIRST_COMPLETED)
                if sender in completed:
                    sender.result()
                if not await receiver:
                    return
                await sender
            finally:
                receiver.cancel()
                sender.cancel()
                await asyncio.gather(receiver, sender, return_exceptions=True)
        await socket.close()
    except WebSocketDisconnect:
        return
    except (KeyError, TypeError, ValueError):
        await socket.send_json({"type": "error", "message": "The audio stream could not be read."})
        await socket.close(code=1008)
    except TimeoutError:
        await socket.send_json({"type": "error", "message": "The recording timed out."})
        await socket.close(code=1008)
    except Exception:
        logger.exception("Transcription failed")
        await socket.send_json({"type": "error", "message": "Transcription failed. Please try again."})
        await socket.close(code=1011)


app = create_app()
