"""
Free AI Lip-Sync Worker for DinCox Live Studio
==============================================
Combines free Vietnamese Neural TTS (`edge-tts`: Hoai My / Nam Minh) with
open-source Lip-Sync models (`TMElyralab/MuseTalk` v1.5 or `Rudrabha/Wav2Lip`)
and outputs H.264/AAC MP4 clips ready for Web Studio & OBS Overlay.

Run locally or on Google Colab Free T4 GPU:
  uvicorn server:app --host 0.0.0.0 --port 8000
"""

from __future__ import annotations

import asyncio
import math
import os
import shutil
import subprocess
import tempfile
import time
import uuid
from pathlib import Path
from typing import Optional

import edge_tts
import yaml
from fastapi import FastAPI, File, Form, HTTPException, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response

MUSETALK_DIR = Path(os.environ.get("MUSETALK_DIR", "/content/MuseTalk")).resolve()
WAV2LIP_DIR = Path(os.environ.get("WAV2LIP_DIR", "/content/Wav2Lip")).resolve()
WAV2LIP_CKPT = Path(
    os.environ.get("WAV2LIP_CKPT", str(WAV2LIP_DIR / "checkpoints" / "wav2lip_gan.pth"))
).resolve()
MUSETALK_VERSION = os.environ.get("MUSETALK_VERSION", "v15")

# In-memory async job store to avoid 100s Cloudflare Tunnel HTTP timeout on long renders
JOBS: dict[str, dict] = {}

app = FastAPI(title="DinCox Free AI Lip-Sync Worker", version="1.0.0")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
    expose_headers=["X-LipSync-Engine", "X-LipSync-Duration"],
)


def _detect_cuda() -> tuple[bool, str, float]:
    """Detect NVIDIA CUDA availability and VRAM (GB) without crashing on CPU-only hosts."""
    try:
        import torch  # type: ignore

        if torch.cuda.is_available():
            props = torch.cuda.get_device_properties(0)
            vram_gb = round(props.total_memory / (1024 ** 3), 1)
            return True, props.name, vram_gb
    except Exception:
        pass
    return False, "CPU Only", 0.0


def _has_musetalk() -> bool:
    return (MUSETALK_DIR / "scripts" / "inference.py").is_file()


def _has_wav2lip() -> bool:
    return (WAV2LIP_DIR / "inference.py").is_file() and WAV2LIP_CKPT.is_file()


def _resolve_engine(requested: str, has_cuda: bool) -> str:
    req = (requested or "auto").strip().lower()
    if req == "musetalk":
        if not (_has_musetalk() and has_cuda):
            raise HTTPException(
                status_code=400,
                detail="MuseTalk is not installed or CUDA GPU is unavailable on this worker.",
            )
        return "musetalk"
    if req == "wav2lip":
        if not _has_wav2lip():
            raise HTTPException(
                status_code=400,
                detail="Wav2Lip repository or checkpoint is not found on this worker.",
            )
        return "wav2lip"
    if req == "ffmpeg_loop":
        return "ffmpeg_loop"

    # Auto selection: MuseTalk (best quality) -> Wav2Lip -> FFmpeg loop fallback
    if _has_musetalk() and has_cuda:
        return "musetalk"
    if _has_wav2lip():
        return "wav2lip"
    return "ffmpeg_loop"


def _run_cmd(cmd: list[str], cwd: Optional[Path] = None, timeout: int = 300) -> None:
    env = os.environ.copy()
    # Prevent Colab/Jupyter inherited MPLBACKEND=module://matplotlib_inline from crashing isolated Python envs
    env["MPLBACKEND"] = "Agg"
    proc = subprocess.run(
        cmd,
        cwd=str(cwd) if cwd else None,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=timeout,
    )
    if proc.returncode != 0:
        err_tail = (proc.stderr or proc.stdout or "")[-1200:]
        raise RuntimeError(f"Command failed ({cmd[0]}): {err_tail}")


def _probe_duration(media_path: Path) -> float:
    """Return media duration in seconds using ffprobe."""
    try:
        proc = subprocess.run(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                str(media_path),
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=15,
        )
        val = float((proc.stdout or "0").strip())
        return max(0.5, val)
    except Exception:
        return 0.0


def _format_edge_rate(rate: float) -> str:
    """Convert numeric rate (e.g. 1.05, 0.95) to edge-tts percentage string (+5%, -5%)."""
    pct = int(round((rate - 1.0) * 100))
    pct = max(-50, min(100, pct))
    return f"+{pct}%" if pct >= 0 else f"{pct}%"


async def _synthesize_edge_tts(
    text: str,
    voice: str,
    rate: float,
    out_mp3: Path,
) -> None:
    clean_text = (text or "").strip()
    if not clean_text:
        raise HTTPException(status_code=400, detail="Text must not be empty.")
    voice_name = voice.strip() if voice else "vi-VN-HoaiMyNeural"
    rate_str = _format_edge_rate(rate)

    last_err: Optional[Exception] = None
    # Edge TTS WebSocket occasionally returns NoAudioReceived on first handshake; retry up to 4 times
    rate_attempts = [rate_str, rate_str, "+0%", "+0%"]
    for idx, cur_rate in enumerate(rate_attempts):
        try:
            communicate = edge_tts.Communicate(clean_text, voice_name, rate=cur_rate)
            await communicate.save(str(out_mp3))
            if out_mp3.is_file() and out_mp3.stat().st_size > 200:
                return
        except Exception as err:
            last_err = err
            await asyncio.sleep(0.4 * (idx + 1))

    # Ultimate free fallback: gTTS Vietnamese if Microsoft Edge endpoint blocks datacenter IP
    try:
        from gtts import gTTS  # type: ignore

        await asyncio.to_thread(lambda: gTTS(text=clean_text, lang="vi").save(str(out_mp3)))
        if out_mp3.is_file() and out_mp3.stat().st_size > 200:
            return
    except Exception as gtts_err:
        last_err = gtts_err

    raise RuntimeError(f"TTS failed after retries: {last_err}")


def _prepare_face_video_for_audio(
    face_path: Path,
    audio_dur: float,
    work_dir: Path,
) -> Path:
    """
    Normalize input face media (image or video) into a 25fps H.264 video matching
    or exceeding the target audio duration so lip-sync covers the entire speech.
    """
    ext = face_path.suffix.lower()
    is_image = ext in {".png", ".jpg", ".jpeg", ".webp", ".bmp"}
    prepared = work_dir / "prepared_face.mp4"
    target_dur = max(1.0, audio_dur + 0.25)

    if is_image:
        _run_cmd(
            [
                "ffmpeg",
                "-y",
                "-loop",
                "1",
                "-i",
                str(face_path),
                "-t",
                f"{target_dur:.2f}",
                "-vf",
                "scale='min(720,iw)':-2,scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=25",
                "-c:v",
                "libx264",
                "-preset",
                "veryfast",
                "-pix_fmt",
                "yuv420p",
                str(prepared),
            ]
        )
        return prepared

    src_dur = _probe_duration(face_path)
    loops = max(1, math.ceil(target_dur / max(0.5, src_dur))) if src_dur > 0 else 4
    _run_cmd(
        [
            "ffmpeg",
            "-y",
            "-stream_loop",
            str(loops - 1),
            "-i",
            str(face_path),
            "-t",
            f"{target_dur:.2f}",
            "-an",
            "-vf",
            "scale='min(720,iw)':-2,scale=trunc(iw/2)*2:trunc(ih/2)*2,fps=25",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-pix_fmt",
            "yuv420p",
            str(prepared),
        ]
    )
    return prepared


def _run_musetalk(
    face_video: Path,
    audio_path: Path,
    bbox_shift: int,
    work_dir: Path,
) -> Path:
    """Invoke TMElyralab/MuseTalk inference script and return generated MP4 path."""
    out_dir = work_dir / "musetalk_out"
    out_dir.mkdir(parents=True, exist_ok=True)
    cfg_path = work_dir / "musetalk_task.yaml"
    cfg = {
        "task_0": {
            "video_path": str(face_video),
            "audio_path": str(audio_path),
            "bbox_shift": int(bbox_shift),
        }
    }
    cfg_path.write_text(yaml.safe_dump(cfg, sort_keys=False), encoding="utf-8")

    # Supports both MuseTalk v1.5 and v1.0 CLI flags with FP16 Tensor Core acceleration
    cmd = [
        os.environ.get("PYTHON_BIN", "python"),
        "-m",
        "scripts.inference",
        "--inference_config",
        str(cfg_path),
        "--result_dir",
        str(out_dir),
        "--use_float16",
        "--batch_size",
        "16",
    ]
    if MUSETALK_VERSION == "v15":
        unet_v15 = MUSETALK_DIR / "models" / "musetalkV15" / "unet.pth"
        cfg_v15 = MUSETALK_DIR / "models" / "musetalkV15" / "musetalk.json"
        if unet_v15.is_file() and cfg_v15.is_file():
            cmd.extend(
                [
                    "--version",
                    "v15",
                    "--unet_model_path",
                    str(unet_v15),
                    "--unet_config",
                    str(cfg_v15),
                ]
            )

    _run_cmd(cmd, cwd=MUSETALK_DIR, timeout=600)
    mp4_files = sorted(out_dir.rglob("*.mp4"), key=lambda p: p.stat().st_mtime, reverse=True)
    if not mp4_files:
        raise RuntimeError("MuseTalk completed without producing an MP4 file.")
    return mp4_files[0]


def _run_wav2lip(face_video: Path, audio_path: Path, work_dir: Path) -> Path:
    """Invoke Rudrabha/Wav2Lip inference script and return generated MP4 path."""
    raw_out = work_dir / "wav2lip_raw.mp4"
    _run_cmd(
        [
            os.environ.get("PYTHON_BIN", "python"),
            "inference.py",
            "--checkpoint_path",
            str(WAV2LIP_CKPT),
            "--face",
            str(face_video),
            "--audio",
            str(audio_path),
            "--outfile",
            str(raw_out),
            "--nosmooth",
        ],
        cwd=WAV2LIP_DIR,
        timeout=300,
    )
    if not raw_out.is_file():
        raise RuntimeError("Wav2Lip completed without producing an MP4 file.")
    return raw_out


def _finalize_browser_mp4(video_path: Path, audio_path: Path, out_mp4: Path) -> None:
    """Re-encode to browser-friendly H.264 + AAC MP4 with faststart metadata."""
    _run_cmd(
        [
            "ffmpeg",
            "-y",
            "-i",
            str(video_path),
            "-i",
            str(audio_path),
            "-map",
            "0:v:0",
            "-map",
            "1:a:0",
            "-c:v",
            "libx264",
            "-preset",
            "veryfast",
            "-pix_fmt",
            "yuv420p",
            "-c:a",
            "aac",
            "-b:a",
            "128k",
            "-movflags",
            "+faststart",
            "-shortest",
            str(out_mp4),
        ]
    )


@app.get("/health")
def health() -> dict:
    has_cuda, gpu_name, vram_gb = _detect_cuda()
    has_musetalk = _has_musetalk() and has_cuda
    has_wav2lip = _has_wav2lip()
    active_engine = "musetalk" if has_musetalk else ("wav2lip" if has_wav2lip else "ffmpeg_loop")
    return {
        "ok": True,
        "cuda": has_cuda,
        "gpu": gpu_name,
        "vram_gb": vram_gb,
        "engines": {
            "musetalk": has_musetalk,
            "wav2lip": has_wav2lip,
            "edge_tts": True,
            "ffmpeg_loop": shutil.which("ffmpeg") is not None,
        },
        "default_engine": active_engine,
    }


@app.post("/api/generate-tts")
async def generate_tts_endpoint(
    text: str = Form(...),
    voice: str = Form("vi-VN-HoaiMyNeural"),
    rate: float = Form(1.05),
):
    with tempfile.TemporaryDirectory(prefix="dincox_tts_") as tmp:
        out_mp3 = Path(tmp) / "speech.mp3"
        await _synthesize_edge_tts(text, voice, rate, out_mp3)
        data = out_mp3.read_bytes()
        dur = _probe_duration(out_mp3)
        return Response(
            content=data,
            media_type="audio/mpeg",
            headers={"X-Audio-Duration": f"{dur:.2f}"},
        )


async def _execute_lipsync_pipeline(
    face_bytes: bytes,
    face_filename: str,
    audio_bytes: Optional[bytes],
    audio_filename: str,
    text: str,
    voice: str,
    rate: float,
    selected_engine: str,
    bbox_shift: int,
    on_progress=None,
) -> tuple[bytes, float, float]:
    work_dir = Path(tempfile.mkdtemp(prefix=f"dincox_ls_{uuid.uuid4().hex[:6]}_"))
    t0 = time.time()
    try:
        face_ext = Path(face_filename or "face.mp4").suffix or ".mp4"
        face_path = work_dir / f"source{face_ext}"
        face_path.write_bytes(face_bytes)

        audio_mp3 = work_dir / "speech.mp3"
        if audio_bytes is not None:
            if on_progress:
                on_progress("Đang chuẩn hóa audio...")
            audio_ext = Path(audio_filename or "audio.mp3").suffix or ".mp3"
            raw_audio = work_dir / f"uploaded_audio{audio_ext}"
            raw_audio.write_bytes(audio_bytes)
            await asyncio.to_thread(
                _run_cmd, ["ffmpeg", "-y", "-i", str(raw_audio), "-c:a", "libmp3lame", str(audio_mp3)]
            )
        else:
            if on_progress:
                on_progress("Đang tạo giọng đọc edge-tts...")
            await _synthesize_edge_tts(text, voice, rate, audio_mp3)

        audio_dur = _probe_duration(audio_mp3)
        if on_progress:
            on_progress("Đang chuẩn bị video nguồn (720p)...")
        prepared_face = await asyncio.to_thread(_prepare_face_video_for_audio, face_path, audio_dur, work_dir)

        if selected_engine == "musetalk":
            if on_progress:
                on_progress("Đang chạy MuseTalk v1.5 trên GPU T4...")
            synced_video = await asyncio.to_thread(_run_musetalk, prepared_face, audio_mp3, bbox_shift, work_dir)
        elif selected_engine == "wav2lip":
            if on_progress:
                on_progress("Đang chạy Wav2Lip trên GPU...")
            synced_video = await asyncio.to_thread(_run_wav2lip, prepared_face, audio_mp3, work_dir)
        else:
            synced_video = prepared_face

        if on_progress:
            on_progress("Đang đóng gói MP4 H.264/AAC...")
        final_mp4 = work_dir / "final_lipsync.mp4"
        await asyncio.to_thread(_finalize_browser_mp4, synced_video, audio_mp3, final_mp4)
        video_bytes = final_mp4.read_bytes()
        elapsed = round(time.time() - t0, 2)
        return video_bytes, audio_dur, elapsed
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)


@app.post("/api/generate-lipsync")
async def generate_lipsync_endpoint(
    face_media: UploadFile = File(...),
    text: str = Form(""),
    voice: str = Form("vi-VN-HoaiMyNeural"),
    rate: float = Form(1.05),
    engine: str = Form("auto"),
    bbox_shift: int = Form(0),
    audio_file: Optional[UploadFile] = File(None),
):
    if shutil.which("ffmpeg") is None:
        raise HTTPException(status_code=500, detail="ffmpeg binary is not installed on worker host.")

    has_cuda, _, _ = _detect_cuda()
    selected_engine = _resolve_engine(engine, has_cuda)
    face_bytes = await face_media.read()
    audio_bytes = await audio_file.read() if audio_file is not None else None

    try:
        video_bytes, audio_dur, elapsed = await _execute_lipsync_pipeline(
            face_bytes=face_bytes,
            face_filename=face_media.filename or "face.mp4",
            audio_bytes=audio_bytes,
            audio_filename=audio_file.filename if audio_file else "audio.mp3",
            text=text,
            voice=voice,
            rate=rate,
            selected_engine=selected_engine,
            bbox_shift=bbox_shift,
        )
        return Response(
            content=video_bytes,
            media_type="video/mp4",
            headers={
                "X-LipSync-Engine": selected_engine,
                "X-LipSync-Duration": f"{audio_dur:.2f}",
                "X-Render-Seconds": str(elapsed),
            },
        )
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Lip-Sync generation failed: {exc}") from exc


@app.post("/api/generate-lipsync-async")
async def generate_lipsync_async_endpoint(
    face_media: UploadFile = File(...),
    text: str = Form(""),
    voice: str = Form("vi-VN-HoaiMyNeural"),
    rate: float = Form(1.05),
    engine: str = Form("auto"),
    bbox_shift: int = Form(0),
    audio_file: Optional[UploadFile] = File(None),
):
    if shutil.which("ffmpeg") is None:
        raise HTTPException(status_code=500, detail="ffmpeg binary is not installed on worker host.")

    has_cuda, _, _ = _detect_cuda()
    selected_engine = _resolve_engine(engine, has_cuda)
    face_bytes = await face_media.read()
    face_name = face_media.filename or "face.mp4"
    audio_bytes = await audio_file.read() if audio_file is not None else None
    audio_name = audio_file.filename if audio_file else "audio.mp3"

    # Prune old completed jobs to keep memory bounded
    if len(JOBS) > 20:
        oldest = sorted(JOBS.keys(), key=lambda k: JOBS[k].get("created_at", 0))[:-10]
        for k in oldest:
            JOBS.pop(k, None)

    job_id = uuid.uuid4().hex[:12]
    JOBS[job_id] = {
        "status": "running",
        "progress": "Đã nhận yêu cầu, đang xếp hàng xử lý...",
        "engine": selected_engine,
        "created_at": time.time(),
    }

    async def _runner():
        try:
            video_bytes, audio_dur, elapsed = await _execute_lipsync_pipeline(
                face_bytes=face_bytes,
                face_filename=face_name,
                audio_bytes=audio_bytes,
                audio_filename=audio_name,
                text=text,
                voice=voice,
                rate=rate,
                selected_engine=selected_engine,
                bbox_shift=bbox_shift,
                on_progress=lambda msg: JOBS[job_id].update({"progress": msg}),
            )
            JOBS[job_id].update(
                {
                    "status": "done",
                    "progress": "Hoàn tất",
                    "video_bytes": video_bytes,
                    "duration": audio_dur,
                    "elapsed": elapsed,
                }
            )
        except Exception as exc:
            JOBS[job_id].update({"status": "error", "error": str(exc)})

    asyncio.create_task(_runner())
    return {"job_id": job_id, "engine": selected_engine}


@app.get("/api/job/{job_id}")
def get_job_status(job_id: str):
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found")
    return {
        "status": job["status"],
        "progress": job.get("progress", ""),
        "engine": job.get("engine", ""),
        "duration": job.get("duration", 0.0),
        "elapsed": job.get("elapsed", 0.0),
        "error": job.get("error", ""),
    }


@app.get("/api/job/{job_id}/result")
def get_job_result(job_id: str):
    job = JOBS.get(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="Job not found")
    if job["status"] == "error":
        raise HTTPException(status_code=500, detail=job.get("error", "Unknown error"))
    if job["status"] != "done" or "video_bytes" not in job:
        raise HTTPException(status_code=202, detail="Job is still running")

    data = job.pop("video_bytes")
    return Response(
        content=data,
        media_type="video/mp4",
        headers={
            "X-LipSync-Engine": job.get("engine", "musetalk"),
            "X-LipSync-Duration": f"{job.get('duration', 0.0):.2f}",
            "X-Render-Seconds": str(job.get("elapsed", 0.0)),
        },
    )
