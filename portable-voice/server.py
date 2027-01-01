"""Offline VieNeu speech server for the studio web clients on this PC."""
from pathlib import Path
import os
import socket
from threading import Lock

ROOT = Path(__file__).resolve().parent
os.environ.update(
    HF_HOME=str(ROOT / "models"),
    HF_HUB_CACHE=str(ROOT / "models" / "hub"),
    HUGGINGFACE_HUB_CACHE=str(ROOT / "models" / "hub"),
    HF_HUB_OFFLINE="1",
    HF_HUB_DISABLE_TELEMETRY="1",
    TOKENIZERS_PARALLELISM="false",
)

import numpy as np
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool
from starlette.middleware.trustedhost import TrustedHostMiddleware
from vieneu import Vieneu

PORT = 8765
ORIGINS = [
    "https://16521803-star.github.io",
    "http://127.0.0.1:8765", "http://localhost:8765",
    "http://127.0.0.1:5173", "http://localhost:5173",
]
app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None)
app.add_middleware(CORSMiddleware, allow_origins=ORIGINS, allow_methods=["GET", "POST"],
                   allow_headers=["Content-Type"])
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["localhost", "127.0.0.1"])
busy = Lock()


class Speech(BaseModel):
    text: str = Field(min_length=1, max_length=3000)
    voice: str


@app.get("/")
def status():
    return {"VieNeu": "Ready", "voices": len(voices), "sample_rate": 48000}


@app.get("/voices")
def presets():
    return voices


@app.post("/speech")
async def speech(data: Speech, request: Request):
    if request.headers.get("origin") not in ORIGINS or request.headers.get("content-type") != "application/json":
        raise HTTPException(403)
    if data.voice not in voices or not data.text.strip():
        raise HTTPException(400)

    async def audio():
        stream = iter(engine.infer_stream(data.text, voice=data.voice))
        try:
            while True:
                chunk = await run_in_threadpool(next, stream, None)
                if chunk is None:
                    break
                yield (np.clip(chunk, -1, 1) * 32767).astype("<i2").tobytes()
        finally:
            if hasattr(stream, "close"):
                stream.close()

    return LocalAudio(audio(), media_type="application/octet-stream", headers={"Cache-Control": "no-store"})


class LocalAudio(StreamingResponse):
    async def __call__(self, scope, receive, send):
        if not busy.acquire(False):
            from fastapi.responses import Response
            await Response(status_code=409)(scope, receive, send)
            return
        try:
            await super().__call__(scope, receive, send)
        finally:
            busy.release()


if __name__ == "__main__":
    with socket.socket() as check:
        try:
            check.bind(("127.0.0.1", PORT))
        except OSError:
            print("Port 8765 dang duoc su dung. Kiem tra http://127.0.0.1:8765/voices")
            raise SystemExit(1)
    print("Dang nap VieNeu Turbo tren CPU. Vui long cho...", flush=True)
    engine = Vieneu(mode="v3turbo", backend="onnx", device="cpu")
    voices = {key: label for label, key in engine.list_preset_voices()}
    if not voices:
        raise RuntimeError("Khong nap duoc danh sach giong.")
    print(f"VieNeu san sang - {len(voices)} giong. Mo Studio va bam Ket noi VieNeu.")
    print("Giu cua so nay mo. Nhan Ctrl+C de dung.")
    uvicorn.run(app, host="127.0.0.1", port=PORT, access_log=False, proxy_headers=False)
