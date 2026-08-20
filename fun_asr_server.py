#!/usr/bin/env python3
"""Small Fun-ASR HTTP server compatible with the existing /inference API."""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
import wave
import warnings
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

with warnings.catch_warnings():
    warnings.simplefilter("ignore", DeprecationWarning)
    import cgi


LANGUAGE_MAP = {
    "zh": "中文",
    "zh-cn": "中文",
    "cn": "中文",
    "chinese": "中文",
    "中文": "中文",
    "en": "英文",
    "english": "英文",
    "英文": "英文",
    "ja": "日文",
    "jp": "日文",
    "japanese": "日文",
    "日文": "日文",
    "日本語": "日文",
}

SPECIAL_TOKEN_PATTERN = re.compile(r"<\|[^|<>]+\|>")
SUPPORTED_MEDIA_SUFFIXES = {
    ".wav", ".mp3", ".m4a", ".aac", ".flac", ".ogg", ".opus", ".webm",
    ".mp4", ".mkv", ".mov", ".avi", ".mpeg", ".mpg",
}
VIDEO_MEDIA_SUFFIXES = {".webm", ".mp4", ".mkv", ".mov", ".avi", ".mpeg", ".mpg"}


def parse_bool(value: Any, default: bool = False) -> bool:
    if value is None:
        return default
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in {"1", "true", "yes", "y", "on"}


def first_field(form: cgi.FieldStorage, name: str, default: str | None = None) -> str | None:
    if name not in form:
        return default
    field = form[name]
    if isinstance(field, list):
        field = field[0]
    value = field.value
    if isinstance(value, bytes):
        return value.decode("utf-8", errors="replace")
    return str(value)


def parse_optional_int(value: Any) -> int | None:
    if value is None or value == "":
        return None
    return int(value)


def normalize_language(value: str | None) -> str | None:
    if not value:
        return None
    key = value.strip().lower()
    return LANGUAGE_MAP.get(key, value.strip())


def parse_hotwords(value: str | None) -> list[str]:
    if not value:
        return []
    text = value.strip()
    if not text:
        return []
    try:
        parsed = json.loads(text)
        if isinstance(parsed, list):
            return [str(item).strip() for item in parsed if str(item).strip()]
    except json.JSONDecodeError:
        pass
    return [item.strip() for item in re.split(r"[,，\n;；]+", text) if item.strip()]


def get_wav_duration(path: str) -> float | None:
    try:
        with wave.open(path, "rb") as wav_file:
            frames = wav_file.getnframes()
            frame_rate = wav_file.getframerate()
            return frames / frame_rate if frame_rate else None
    except wave.Error:
        return None


def install_tiktoken_special_token_patch() -> None:
    """Let FunASR encode generated Whisper-style control tokens without failing.

    Fun-ASR-Nano can occasionally emit tokens such as ``<|no|>`` while computing
    CTC timestamps. Some FunASR paths call ``tiktoken.Encoding.encode`` without
    passing ``allowed_special``/``disallowed_special``, which makes tiktoken raise
    a ValueError and turns an otherwise usable transcript into a 500 response.
    Keep explicit caller choices intact, but make the default path tolerant.
    """
    try:
        import tiktoken.core
    except ImportError:
        return

    encoding_cls = tiktoken.core.Encoding
    original_encode = encoding_cls.encode
    if getattr(original_encode, "_fun_asr_special_token_patch", False):
        return

    def encode_with_fun_asr_specials(self, text, *args, **kwargs):
        if (
            not args
            and "allowed_special" not in kwargs
            and "disallowed_special" not in kwargs
        ):
            kwargs["disallowed_special"] = ()
        return original_encode(self, text, *args, **kwargs)

    encode_with_fun_asr_specials._fun_asr_special_token_patch = True
    encoding_cls.encode = encode_with_fun_asr_specials


def strip_asr_control_tokens(text: Any) -> str:
    return SPECIAL_TOKEN_PATTERN.sub("", str(text or "")).strip()


class FunAsrState:
    def __init__(
        self,
        model_path: str,
        device: str,
        hub: str,
        vad_model: str | None,
        vad_max_single_segment_time: int,
        remote_code: str | None,
        disable_update: bool,
        enable_ctc_decoder: bool,
    ) -> None:
        self.model_path = model_path
        self.device = device
        self.hub = hub
        self.vad_model = vad_model
        self.vad_max_single_segment_time = vad_max_single_segment_time
        self.remote_code = remote_code
        self.disable_update = disable_update
        self.enable_ctc_decoder = enable_ctc_decoder
        self.model = None

    def load(self) -> None:
        install_tiktoken_special_token_patch()
        try:
            from funasr import AutoModel
        except ImportError as error:
            raise RuntimeError(
                "未安装 FunASR。请先运行: pip install -r requirements-fun-asr.txt"
            ) from error

        kwargs: dict[str, Any] = {
            "model": self.model_path,
            "trust_remote_code": True,
            "device": self.device,
            "hub": self.hub,
            "disable_update": self.disable_update,
        }
        if self.remote_code:
            kwargs["remote_code"] = self.remote_code
        if self.vad_model:
            kwargs["vad_model"] = self.vad_model
            kwargs["vad_kwargs"] = {"max_single_segment_time": self.vad_max_single_segment_time}

        # The Fun-ASR-Nano checkpoint used by this project does not contain the
        # optional CTC decoder weights. The LLM transcript path works without
        # them, while asking FunASR to construct the decoder produces a long
        # list of non-fatal "miss key in ckpt" messages during startup. CTC is
        # only needed for word-level timestamps, which the web app does not use.
        if not self.enable_ctc_decoder:
            kwargs["ctc_decoder"] = None

        self.model = AutoModel(**kwargs)


class Handler(BaseHTTPRequestHandler):
    server_version = "FunAsrHTTP/0.1"

    def do_GET(self) -> None:
        if self.path in {"/", "/health"}:
            self.send_json(
                200,
                {
                    "status": "ok",
                    "engine": "fun-asr-nano",
                    "model": self.server.state.model_path,  # type: ignore[attr-defined]
                },
            )
            return
        self.send_json(404, {"error": "Not found"})

    def do_POST(self) -> None:
        if self.path.split("?", 1)[0] != "/inference":
            self.send_json(404, {"error": "Not found"})
            return

        content_type = self.headers.get("content-type", "")
        if "multipart/form-data" not in content_type:
            self.send_json(400, {"error": "Expected multipart/form-data"})
            return

        try:
            form = cgi.FieldStorage(
                fp=self.rfile,
                headers=self.headers,
                environ={
                    "REQUEST_METHOD": "POST",
                    "CONTENT_TYPE": content_type,
                    "CONTENT_LENGTH": self.headers.get("content-length", "0"),
                },
            )
            if "file" not in form:
                self.send_json(400, {"error": "Missing file field"})
                return

            file_field = form["file"]
            if isinstance(file_field, list):
                file_field = file_field[0]
            audio_bytes = file_field.file.read()
            if not audio_bytes:
                self.send_json(400, {"error": "Empty audio file"})
                return

            state: FunAsrState = self.server.state  # type: ignore[attr-defined]
            language = normalize_language(first_field(form, "language"))
            itn = parse_bool(first_field(form, "itn"), default=True)
            hotwords = parse_hotwords(first_field(form, "hotwords"))
            batch_size = parse_optional_int(first_field(form, "batch_size")) or 1

            source_suffix = Path(file_field.filename or "audio.wav").suffix.lower()
            if source_suffix not in SUPPORTED_MEDIA_SUFFIXES:
                raise ValueError(f"Unsupported audio/video format: {source_suffix or 'unknown'}")

            with tempfile.NamedTemporaryFile(suffix=source_suffix, delete=False) as audio_file:
                audio_file.write(audio_bytes)
                audio_path = audio_file.name

            asr_path = audio_path
            try:
                if source_suffix in VIDEO_MEDIA_SUFFIXES:
                    asr_path = extract_video_audio_to_wav(audio_path)
                generate_kwargs: dict[str, Any] = {
                    "input": [asr_path],
                    "cache": {},
                    "batch_size": batch_size,
                    "itn": itn,
                }
                if language:
                    generate_kwargs["language"] = language
                if hotwords:
                    generate_kwargs["hotwords"] = hotwords

                result = state.model.generate(**generate_kwargs)
                item = normalize_result_item(result)
                text = strip_asr_control_tokens(item.get("text"))
                segments = build_segments(item, text, asr_path)
            finally:
                if asr_path != audio_path:
                    Path(asr_path).unlink(missing_ok=True)
                Path(audio_path).unlink(missing_ok=True)

            self.send_json(
                200,
                {
                    "text": text,
                    "segments": segments,
                    "language": language,
                    "language_probability": None,
                    "engine": "fun-asr-nano",
                },
            )
        except Exception as error:  # noqa: BLE001 - return errors to the local Node proxy.
            print(f"[fun-asr] inference error: {error}", file=sys.stderr, flush=True)
            self.send_json(500, {"error": str(error)})

    def log_message(self, format: str, *args: Any) -> None:
        print(f"[fun-asr] {self.address_string()} - {format % args}", file=sys.stderr, flush=True)

    def send_json(self, status_code: int, payload: dict[str, Any]) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status_code)
        self.send_header("content-type", "application/json; charset=utf-8")
        self.send_header("content-length", str(len(body)))
        self.send_header("access-control-allow-origin", "*")
        self.end_headers()
        self.wfile.write(body)


def normalize_result_item(result: Any) -> dict[str, Any]:
    if isinstance(result, list) and result:
        first = result[0]
        if isinstance(first, dict):
            return first
        if isinstance(first, list) and first and isinstance(first[0], dict):
            return first[0]
    if isinstance(result, dict):
        return result
    return {"text": str(result or "")}


def extract_video_audio_to_wav(video_path: str) -> str:
    """Decode a video audio track locally into a 16 kHz mono WAV for Fun-ASR.

    PyAV bundles FFmpeg libraries, so this does not depend on a system-wide
    ffmpeg executable. The caller owns and removes the returned temporary file.
    """
    try:
        import av
    except ImportError as error:
        raise RuntimeError(
            "视频转录需要 PyAV。请运行: pip install av"
        ) from error

    output_path: str | None = None
    container = None
    try:
        container = av.open(video_path)
        audio_stream = next(
            (stream for stream in container.streams if stream.type == "audio"),
            None,
        )
        if audio_stream is None:
            raise RuntimeError("该视频没有可用的音轨")

        with tempfile.NamedTemporaryFile(suffix=".wav", delete=False) as wav_file:
            output_path = wav_file.name

        resampler = av.audio.resampler.AudioResampler(
            format="s16", layout="mono", rate=16000
        )
        with wave.open(output_path, "wb") as wav_output:
            wav_output.setnchannels(1)
            wav_output.setsampwidth(2)
            wav_output.setframerate(16000)
            for packet in container.demux(audio_stream):
                for frame in packet.decode():
                    for resampled in resampler.resample(frame):
                        wav_output.writeframes(resampled.to_ndarray().tobytes())
            for resampled in resampler.resample(None):
                wav_output.writeframes(resampled.to_ndarray().tobytes())

        if get_wav_duration(output_path) is None:
            raise RuntimeError("无法从视频中解码有效音频")
        return output_path
    except Exception:
        if output_path:
            Path(output_path).unlink(missing_ok=True)
        raise
    finally:
        if container is not None:
            container.close()


def build_segments(item: dict[str, Any], text: str, audio_path: str) -> list[dict[str, Any]]:
    sentence_info = item.get("sentence_info")
    if isinstance(sentence_info, list) and sentence_info:
        segments = []
        for sentence in sentence_info:
            if not isinstance(sentence, dict):
                continue
            start_ms = sentence.get("start")
            end_ms = sentence.get("end")
            segment_text = sentence.get("text") or sentence.get("sentence") or ""
            segments.append(
                {
                    "start": millis_to_seconds(start_ms),
                    "end": millis_to_seconds(end_ms),
                    "text": strip_asr_control_tokens(segment_text),
                    "speaker": sentence.get("spk"),
                }
            )
        if segments:
            return segments

    timestamps = item.get("timestamps") or item.get("timestamp")
    if isinstance(timestamps, list) and timestamps:
        return [{"start": 0, "end": get_wav_duration(audio_path), "text": text, "words": timestamps}]

    return [{"start": 0, "end": get_wav_duration(audio_path), "text": text}] if text else []


def millis_to_seconds(value: Any) -> float | None:
    if value is None:
        return None
    try:
        return float(value) / 1000
    except (TypeError, ValueError):
        return None


def main() -> int:
    parser = argparse.ArgumentParser(description="Fun-ASR-Nano /inference server")
    parser.add_argument("--host", default=os.environ.get("FUN_ASR_HOST", "127.0.0.1"))
    parser.add_argument("--port", type=int, default=int(os.environ.get("FUN_ASR_PORT", "8177")))
    parser.add_argument("--model", default=os.environ.get("FUN_ASR_MODEL", "FunAudioLLM/Fun-ASR-Nano-2512"))
    parser.add_argument("--device", default=os.environ.get("FUN_ASR_DEVICE", "cpu"))
    parser.add_argument("--hub", default=os.environ.get("FUN_ASR_HUB", "hf"))
    parser.add_argument("--vad-model", default=os.environ.get("FUN_ASR_VAD_MODEL", "funasr/fsmn-vad"))
    parser.add_argument(
        "--vad-max-single-segment-time",
        type=int,
        default=int(os.environ.get("FUN_ASR_VAD_MAX_SINGLE_SEGMENT_TIME", "30000")),
    )
    parser.add_argument("--remote-code", default=os.environ.get("FUN_ASR_REMOTE_CODE"))
    parser.add_argument("--disable-update", action="store_true", default=parse_bool(os.environ.get("FUN_ASR_DISABLE_UPDATE")))
    parser.add_argument(
        "--enable-ctc-decoder",
        action="store_true",
        default=parse_bool(os.environ.get("FUN_ASR_ENABLE_CTC_DECODER")),
        help="Enable the optional CTC decoder for word timestamps; disabled by default because the checkpoint omits its weights.",
    )
    args = parser.parse_args()

    state = FunAsrState(
        model_path=args.model,
        device=args.device,
        hub=args.hub,
        vad_model=args.vad_model or None,
        vad_max_single_segment_time=args.vad_max_single_segment_time,
        remote_code=args.remote_code,
        disable_update=args.disable_update,
        enable_ctc_decoder=args.enable_ctc_decoder,
    )
    print(
        "[fun-asr] loading "
        f"model={state.model_path} device={state.device} hub={state.hub} vad_model={state.vad_model}",
        file=sys.stderr,
        flush=True,
    )
    state.load()

    server = ThreadingHTTPServer((args.host, args.port), Handler)
    server.state = state  # type: ignore[attr-defined]
    print(f"[fun-asr] listening on http://{args.host}:{args.port}", file=sys.stderr, flush=True)
    server.serve_forever()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
