import os
import sys

# Windows에서 pip로 설치된 nvidia-cublas-cu12 / nvidia-cudnn-cu12 DLL 경로를 자동 등록
if sys.platform == "win32":
    nvidia_bins = [
        os.path.join(sys.prefix, "Lib", "site-packages", "nvidia", "cublas", "bin"),
        os.path.join(sys.prefix, "Lib", "site-packages", "nvidia", "cudnn", "bin"),
    ]
    for bin_path in nvidia_bins:
        if os.path.isdir(bin_path):
            os.add_dll_directory(bin_path)
            os.environ["PATH"] = bin_path + os.pathsep + os.environ.get("PATH", "")

import argparse
import asyncio
from collections import deque
from contextlib import asynccontextmanager
from datetime import datetime, timedelta
import json
import logging
import re
import time
from typing import Deque, Dict, List, Optional, Tuple
import urllib.request

import ctranslate2
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
import numpy as np
import torch
import uvicorn

from faster_whisper import WhisperModel
from silero_vad import load_silero_vad

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(message)s",
    datefmt="%H:%M:%S",
)
logger = logging.getLogger("chzzk-subtitle-server")

SAMPLE_RATE = 16000
VAD_WINDOW_SAMPLES = 512  # 32ms @ 16kHz (Silero VAD v5 표준 윈도우)
CHUNK_MS = (VAD_WINDOW_SAMPLES / SAMPLE_RATE) * 1000.0  # 32.0ms
MAX_PROMPT_TOKENS = 150
BASE_LOG_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "log"))


def sanitize_filename_part(name: str, fallback: str, max_len: int = 80) -> str:
    cleaned = re.sub(r'[<>:"/\\|?*\x00-\x1f\r\n]+', "_", (name or "").strip())
    cleaned = re.sub(r"\s+", " ", cleaned).strip(" .")
    if not cleaned:
        return fallback
    return cleaned[:max_len].strip(" .") or fallback


def fetch_chzzk_live_detail(channel_id: str) -> Dict[str, str]:
    if not channel_id:
        return {}
    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
            "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36"
        ),
        "Origin": "https://chzzk.naver.com",
        "Referer": f"https://chzzk.naver.com/live/{channel_id}",
    }
    meta: Dict[str, str] = {"streamer": "", "title": "", "open_date": "", "category": ""}
    for ver in ("v3", "v2", "v1"):
        url = f"https://api.chzzk.naver.com/service/{ver}/channels/{channel_id}/live-detail"
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=3.0) as resp:
                if resp.status != 200:
                    continue
                payload = json.loads(resp.read().decode("utf-8"))
                content = payload.get("content") or {}
                if not content:
                    continue
                channel_info = content.get("channel") or {}
                if not meta["streamer"] and channel_info.get("channelName"):
                    meta["streamer"] = str(channel_info.get("channelName")).strip()
                if not meta["title"] and content.get("liveTitle"):
                    meta["title"] = str(content.get("liveTitle")).strip()
                if not meta["open_date"] and content.get("openDate"):
                    meta["open_date"] = str(content.get("openDate")).strip()
                cat_val = content.get("liveCategoryValue") or content.get("liveCategory")
                if not meta["category"] and cat_val:
                    meta["category"] = str(cat_val).strip()
                if meta["open_date"] and meta["streamer"] and meta["title"]:
                    break
        except Exception as e:
            logger.warning(f"치지직 {ver} live-detail 조회 실패 ({channel_id}): {e}")

    if not meta["title"] or not meta["open_date"]:
        for ver in ("v2", "v1"):
            url = f"https://api.chzzk.naver.com/service/{ver}/channels/{channel_id}/live-status"
            try:
                req = urllib.request.Request(url, headers=headers)
                with urllib.request.urlopen(req, timeout=3.0) as resp:
                    if resp.status != 200:
                        continue
                    payload = json.loads(resp.read().decode("utf-8"))
                    content = payload.get("content") or {}
                    if not content:
                        continue
                    if not meta["title"] and content.get("liveTitle"):
                        meta["title"] = str(content.get("liveTitle")).strip()
                    if not meta["open_date"] and content.get("openDate"):
                        meta["open_date"] = str(content.get("openDate")).strip()
                    cat_val = content.get("liveCategoryValue") or content.get("liveCategory")
                    if not meta["category"] and cat_val:
                        meta["category"] = str(cat_val).strip()
                    if meta["title"] and meta["open_date"]:
                        break
            except Exception as e:
                logger.warning(f"치지직 {ver} live-status 조회 실패 ({channel_id}): {e}")

    if not meta["streamer"]:
        url = f"https://api.chzzk.naver.com/service/v1/channels/{channel_id}"
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=3.0) as resp:
                if resp.status == 200:
                    payload = json.loads(resp.read().decode("utf-8"))
                    content = payload.get("content") or {}
                    meta["streamer"] = str(content.get("channelName") or "").strip()
        except Exception as e:
            logger.warning(f"치지직 채널 정보 조회 실패 ({channel_id}): {e}")

    if any(meta.values()):
        logger.info(
            f"치지직 API 조회 성공 ({channel_id}): streamer='{meta['streamer']}', "
            f"category='{meta['category']}', title='{meta['title']}', open_date='{meta['open_date']}'"
        )
    return meta

# Whisper 한국어 대표 환각(Hallucination) 문구 목록
HALLUCINATION_PHRASES = [
    "시청해주셔서 감사합니다",
    "시청해 주셔서 감사합니다",
    "구독과 좋아요",
    "좋아요와 구독",
    "알림 설정",
    "MBC 뉴스",
    "KBS 뉴스",
    "SBS 뉴스",
    "YTN 뉴스",
    "자막 제공",
    "자막제작",
    "한글자막",
    "번역 및 자막",
    "다음 영상에서 만나요",
    "끝까지 시청",
]


def is_hallucination(text: str) -> bool:
    cleaned = text.strip()
    if not cleaned:
        return True
    if not re.search(r"[가-힣a-zA-Z0-9]", cleaned):
        return True
    if re.search(r"(.)\1{6,}", cleaned) or re.search(r"(.{2,4})\1{4,}", cleaned):
        return True
    lowered = cleaned.lower()
    for phrase in HALLUCINATION_PHRASES:
        if phrase.lower() in lowered and len(cleaned) <= len(phrase) + 12:
            return True
    return False


def find_existing_broadcast_log(
    streamer_dir: str,
    target_dt: datetime,
    safe_streamer: str,
    safe_title: str,
    tolerance_sec: int = 300,
) -> Optional[Tuple[datetime, str]]:
    if not os.path.isdir(streamer_dir):
        return None
    pattern = re.compile(
        r"^(\d{4})-(\d{2})-(\d{2}) (\d{2})[\u2236:](\d{2})[\u2236:](\d{2}), (.*)\.txt$"
    )
    best_match: Optional[Tuple[float, datetime, str]] = None
    try:
        entries = os.listdir(streamer_dir)
    except OSError:
        return None

    for fname in entries:
        m = pattern.match(fname)
        if not m:
            continue
        if safe_streamer != "미상_스트리머" and "미상_스트리머" in fname:
            continue
        if safe_title != "제목없음" and "제목없음" in fname:
            continue
        try:
            file_dt = datetime(
                int(m.group(1)),
                int(m.group(2)),
                int(m.group(3)),
                int(m.group(4)),
                int(m.group(5)),
                int(m.group(6)),
            )
        except ValueError:
            continue
        diff = abs((file_dt - target_dt).total_seconds())
        if diff <= tolerance_sec:
            if best_match is None or diff < best_match[0]:
                best_match = (diff, file_dt, os.path.join(streamer_dir, fname))

    if best_match is not None:
        return (best_match[1], best_match[2])
    return None


class StreamSessionConfig:
    def __init__(self) -> None:
        self.language: Optional[str] = "ko"
        self.vad_threshold: float = 0.5
        self.min_silence_ms: int = 450
        self.min_speech_ms: int = 250
        self.max_speech_s: float = 6.0
        self.stream_partial: bool = True
        self.partial_interval_ms: int = 550
        self.initial_prompt: str = ""
        self.custom_prompt: str = ""
        self.category: str = ""
        self.context_sentences: Deque[str] = deque()
        self.channel_id: str = ""
        self.streamer_name: str = "미상_스트리머"
        self.broadcast_title: str = "제목없음"
        self.open_date_str: str = ""
        self.open_datetime: datetime = datetime.now()
        self.log_file_path: Optional[str] = None
        self._api_fetched: bool = False

    def get_base_prompt(self) -> str:
        streamer = self.streamer_name if self.streamer_name != "미상_스트리머" else ""
        title = self.broadcast_title if self.broadcast_title != "제목없음" else ""
        parts = [
            p.strip()
            for p in (streamer, self.category, title, self.custom_prompt)
            if p and p.strip()
        ]
        if parts:
            return ", ".join(parts)
        return self.initial_prompt.strip()

    def build_combined_prompt(self) -> Optional[str]:
        base = self.get_base_prompt()
        history = " ".join(self.context_sentences).strip()
        if base and history:
            return f"{base}. {history}"
        if base:
            return base
        if history:
            return history
        return None

    def update_broadcast_meta(
        self,
        channel_id: str = "",
        streamer_name: str = "",
        broadcast_title: str = "",
        open_date_str: str = "",
        uptime_seconds: int = 0,
        category: str = "",
    ) -> None:
        channel_id = (channel_id or "").strip()
        streamer_name = (streamer_name or "").strip()
        broadcast_title = (broadcast_title or "").strip()
        open_date_str = (open_date_str or "").strip()
        category = (category or "").strip()

        if channel_id:
            if channel_id != self.channel_id:
                self._api_fetched = False
            self.channel_id = channel_id
        if category:
            self.category = category[:100]

        need_streamer = not streamer_name and self.streamer_name in ("", "미상_스트리머")
        need_title = not broadcast_title and self.broadcast_title in ("", "제목없음")
        need_open_date = not open_date_str and not self.open_date_str
        need_category = not category and not self.category

        if (
            self.channel_id
            and (need_streamer or need_title or need_open_date or need_category)
            and not self._api_fetched
        ):
            self._api_fetched = True
            api_meta = fetch_chzzk_live_detail(self.channel_id)
            if not open_date_str and api_meta.get("open_date"):
                open_date_str = api_meta["open_date"]
            if not streamer_name and api_meta.get("streamer"):
                streamer_name = api_meta["streamer"]
            if not broadcast_title and api_meta.get("title"):
                broadcast_title = api_meta["title"]
            if not category and api_meta.get("category"):
                category = api_meta["category"]

        if streamer_name:
            self.streamer_name = streamer_name
        if broadcast_title:
            self.broadcast_title = broadcast_title
        if category:
            self.category = category[:100]

        if open_date_str:
            for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S"):
                try:
                    self.open_datetime = datetime.strptime(open_date_str[:19], fmt)
                    self.open_date_str = open_date_str
                    break
                except ValueError:
                    continue
        elif uptime_seconds > 0 and not self.open_date_str:
            self.open_datetime = datetime.now() - timedelta(seconds=int(uptime_seconds))
            self.open_date_str = self.open_datetime.strftime("%Y-%m-%d %H:%M:%S")

        old_log_path = self.log_file_path
        safe_streamer = sanitize_filename_part(self.streamer_name, "미상_스트리머", max_len=50)
        safe_title = sanitize_filename_part(self.broadcast_title, "제목없음", max_len=80)
        dt = self.open_datetime
        open_dt_part = (
            f"{dt.year:04d}-{dt.month:02d}-{dt.day:02d} "
            f"{dt.hour:02d}\u2236{dt.minute:02d}\u2236{dt.second:02d}"
        )

        streamer_dir = os.path.join(BASE_LOG_DIR, safe_streamer)
        os.makedirs(streamer_dir, exist_ok=True)
        matched = None
        if safe_streamer != "미상_스트리머":
            matched = find_existing_broadcast_log(
                streamer_dir, self.open_datetime, safe_streamer, safe_title
            )
        if matched is not None:
            matched_dt, new_log_path = matched
            self.open_datetime = matched_dt
        else:
            filename = f"{open_dt_part}, {safe_streamer}, {safe_title}.txt"
            new_log_path = os.path.join(streamer_dir, filename)

        if (
            old_log_path
            and new_log_path != old_log_path
            and ("미상_스트리머" in old_log_path or "제목없음" in old_log_path)
            and os.path.isfile(old_log_path)
        ):
            try:
                with open(old_log_path, mode="r", encoding="utf-8") as src:
                    old_content = src.read()
                if old_content:
                    with open(new_log_path, mode="a", encoding="utf-8") as dst:
                        dst.write(old_content)
                        dst.flush()
                os.remove(old_log_path)
                old_dir = os.path.dirname(old_log_path)
                if os.path.isdir(old_dir) and not os.listdir(old_dir):
                    os.rmdir(old_dir)
                logger.info(f"임시 로그를 정식 파일로 병합했습니다: {new_log_path}")
            except Exception as migrate_err:
                logger.warning(f"임시 로그 파일 병합 실패: {migrate_err}")

        self.log_file_path = new_log_path
        base_prompt = self.get_base_prompt()
        if base_prompt:
            self.initial_prompt = base_prompt[:300]


def append_subtitle_log(config: StreamSessionConfig, text: str) -> None:
    if not config.log_file_path:
        config.update_broadcast_meta()
    now = datetime.now()
    now_hms = now.strftime("%H:%M:%S")
    elapsed_sec = max(0, int((now - config.open_datetime).total_seconds()))
    hours, rem = divmod(elapsed_sec, 3600)
    minutes, seconds = divmod(rem, 60)
    elapsed_hms = f"{hours:02d}:{minutes:02d}:{seconds:02d}"
    line = f"{now_hms}-{elapsed_hms}-{text}\n"
    with open(config.log_file_path, mode="a", encoding="utf-8") as f:
        f.write(line)
        f.flush()


class SileroStreamSegmenter:
    """
    16kHz 모노 오디오 스트림을 512 샘플(32ms) 단위로 받아
    - 발화 도중에는 누적 오디오 스냅샷('partial')을 주기적으로 반환하고
    - 발화 종료 시에는 전체 문장 오디오('final')를 반환합니다.
    """

    def __init__(self, config: StreamSessionConfig) -> None:
        self.config = config
        self.vad_model = load_silero_vad(onnx=False)
        self.utterance_id: int = 0
        self.reset()

    def reset(self) -> None:
        self.vad_model.reset_states()
        self.remainder = np.zeros(0, dtype=np.float32)
        self.pre_roll: Deque[np.ndarray] = deque(maxlen=8)
        self.speech_chunks: List[np.ndarray] = []
        self.in_speech: bool = False
        self.silence_chunks: int = 0
        self.active_speech_chunks: int = 0
        self.chunks_since_last_partial: int = 0

    def process_pcm_int16(self, raw_bytes: bytes) -> List[Tuple[str, int, np.ndarray]]:
        if not raw_bytes:
            return []
        pcm_int16 = np.frombuffer(raw_bytes, dtype=np.int16)
        samples = pcm_int16.astype(np.float32) / 32768.0
        if self.remainder.size > 0:
            samples = np.concatenate([self.remainder, samples])

        events: List[Tuple[str, int, np.ndarray]] = []
        offset = 0
        total = samples.size

        while offset + VAD_WINDOW_SAMPLES <= total:
            chunk = samples[offset : offset + VAD_WINDOW_SAMPLES]
            offset += VAD_WINDOW_SAMPLES
            ev = self._process_window(chunk)
            if ev is not None:
                events.append(ev)

        self.remainder = samples[offset:]
        return events

    def _process_window(self, chunk: np.ndarray) -> Optional[Tuple[str, int, np.ndarray]]:
        with torch.no_grad():
            tensor_chunk = torch.from_numpy(chunk)
            speech_prob = float(self.vad_model(tensor_chunk, SAMPLE_RATE).item())

        start_th = self.config.vad_threshold
        stop_th = max(0.15, start_th - 0.15)

        if not self.in_speech:
            self.pre_roll.append(chunk)
            if speech_prob >= start_th:
                self.in_speech = True
                self.utterance_id += 1
                self.speech_chunks = list(self.pre_roll)
                self.pre_roll.clear()
                self.silence_chunks = 0
                self.active_speech_chunks = 1
                self.chunks_since_last_partial = 0
            return None

        self.speech_chunks.append(chunk)
        self.chunks_since_last_partial += 1

        if speech_prob >= stop_th:
            self.silence_chunks = 0
            self.active_speech_chunks += 1
        else:
            self.silence_chunks += 1

        total_duration_ms = len(self.speech_chunks) * CHUNK_MS
        silence_duration_ms = self.silence_chunks * CHUNK_MS
        active_speech_ms = self.active_speech_chunks * CHUNK_MS

        is_silence_end = silence_duration_ms >= self.config.min_silence_ms
        is_soft_split = total_duration_ms >= 3500 and silence_duration_ms >= 160
        is_hard_split = total_duration_ms >= (self.config.max_speech_s * 1000.0)

        if is_silence_end or is_soft_split or is_hard_split:
            segment = np.concatenate(self.speech_chunks)
            utt_id = self.utterance_id
            overlap_chunks = self.speech_chunks[-5:] if is_hard_split else []

            self.in_speech = False
            self.speech_chunks = []
            self.silence_chunks = 0
            self.active_speech_chunks = 0
            self.chunks_since_last_partial = 0
            self.pre_roll.clear()
            for c in overlap_chunks:
                self.pre_roll.append(c)
            self.vad_model.reset_states()

            if active_speech_ms < self.config.min_speech_ms:
                return None
            return ("final", utt_id, segment)

        # 발화 진행 중: 일정 주기(기본 550ms)마다 누적된 오디오 전체를 중간 추론('partial')
        if (
            self.config.stream_partial
            and active_speech_ms >= 450
            and (self.chunks_since_last_partial * CHUNK_MS) >= self.config.partial_interval_ms
        ):
            self.chunks_since_last_partial = 0
            partial_segment = np.concatenate(self.speech_chunks)
            return ("partial", self.utterance_id, partial_segment)

        return None


class WhisperEngine:
    def __init__(self, model_id: str, device: str, compute_type: str) -> None:
        self.model_id = model_id
        self.device = device
        self.compute_type = compute_type
        self.lock = asyncio.Lock()

        logger.info(
            f"Whisper 모델 로딩 중... (model={model_id}, device={device}, compute_type={compute_type})"
        )
        t0 = time.perf_counter()
        try:
            self.model = WhisperModel(
                model_id,
                device=device,
                compute_type=compute_type,
            )
        except Exception as e:
            if device == "cuda":
                logger.warning(
                    f"CUDA 초기화 실패 ({e}). CPU (int8) 모드로 자동 전환합니다."
                )
                self.device = "cpu"
                self.compute_type = "int8"
                self.model = WhisperModel(
                    model_id,
                    device="cpu",
                    compute_type="int8",
                )
            else:
                raise
        elapsed = time.perf_counter() - t0
        logger.info(
            f"Whisper 모델 로딩 완료! ({elapsed:.2f}초, active_device={self.device}, compute_type={self.compute_type})"
        )

    def count_tokens(self, text: str) -> int:
        if not text:
            return 0
        return len(self.model.hf_tokenizer.encode(text, add_special_tokens=False).ids)

    def trim_context_to_budget(
        self, config: StreamSessionConfig, max_tokens: int = MAX_PROMPT_TOKENS
    ) -> None:
        while config.context_sentences:
            prompt = config.build_combined_prompt()
            if not prompt or self.count_tokens(prompt) <= max_tokens:
                break
            config.context_sentences.popleft()

    def add_final_sentence_to_context(
        self, config: StreamSessionConfig, text: str
    ) -> None:
        cleaned = (text or "").strip()
        if not cleaned:
            return
        if config.context_sentences and config.context_sentences[-1] == cleaned:
            return
        config.context_sentences.append(cleaned)
        self.trim_context_to_budget(config, MAX_PROMPT_TOKENS)

    def transcribe_sync(
        self,
        audio: np.ndarray,
        config: StreamSessionConfig,
        is_partial: bool = False,
        utterance_id: int = 0,
    ) -> Optional[dict]:
        # 극단적으로 작은 볼륨(무음)은 추론 생략하여 환각 방지
        rms = float(np.sqrt(np.mean(np.square(audio)))) if audio.size > 0 else 0.0
        if rms < 0.002:
            return None

        t0 = time.perf_counter()
        lang = config.language if config.language and config.language != "auto" else None
        self.trim_context_to_budget(config, MAX_PROMPT_TOKENS)
        prompt = config.build_combined_prompt()

        segments, info = self.model.transcribe(
            audio,
            language=lang,
            task="transcribe",
            beam_size=1,
            best_of=1,
            temperature=0.0,
            repetition_penalty=1.2,
            no_repeat_ngram_size=3,
            condition_on_previous_text=False,
            initial_prompt=prompt,
            no_speech_threshold=0.6,
            log_prob_threshold=-1.0,
            compression_ratio_threshold=2.2,
            vad_filter=False,
        )

        texts = []
        for seg in segments:
            if seg.no_speech_prob > 0.70:
                continue
            t = seg.text.strip()
            if t and not is_hallucination(t):
                texts.append(t)

        final_text = " ".join(texts).strip()
        if not final_text or is_hallucination(final_text):
            return None

        latency_ms = int((time.perf_counter() - t0) * 1000)
        audio_sec = round(len(audio) / SAMPLE_RATE, 2)
        return {
            "type": "subtitle",
            "text": final_text,
            "is_partial": is_partial,
            "utterance_id": utterance_id,
            "language": info.language,
            "latency_ms": latency_ms,
            "audio_sec": audio_sec,
        }


SERVER_DIR = os.path.dirname(os.path.abspath(__file__))
LOCK_FILE = os.path.join(SERVER_DIR, ".server_starting.lock")

whisper_engine: Optional[WhisperEngine] = None
active_ws_count: int = 0
last_activity_time: float = time.monotonic()
idle_timeout_sec: int = 30


@asynccontextmanager
async def lifespan(_app: FastAPI):
    global last_activity_time
    last_activity_time = time.monotonic()
    if os.path.isfile(LOCK_FILE):
        try:
            os.remove(LOCK_FILE)
        except OSError:
            pass
    monitor_task = asyncio.create_task(idle_shutdown_monitor())
    try:
        yield
    finally:
        monitor_task.cancel()


app = FastAPI(title="Chzzk Live Subtitle Local Server", lifespan=lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


async def idle_shutdown_monitor():
    global last_activity_time
    while True:
        await asyncio.sleep(1.0)
        if idle_timeout_sec <= 0:
            continue
        if active_ws_count > 0:
            last_activity_time = time.monotonic()
            continue
        idle_elapsed = time.monotonic() - last_activity_time
        if idle_elapsed >= idle_timeout_sec:
            logger.info(
                f"{idle_timeout_sec}초 동안 활성 치지직 연결이 없어 로컬 서버를 자동 종료합니다."
            )
            for handler in logging.getLogger().handlers:
                try:
                    handler.flush()
                except Exception:
                    pass
            await asyncio.sleep(0.2)
            os._exit(0)


@app.get("/health")
async def health_check():
    return {
        "status": "ok",
        "model": whisper_engine.model_id if whisper_engine else None,
        "device": whisper_engine.device if whisper_engine else None,
        "compute_type": whisper_engine.compute_type if whisper_engine else None,
        "active_ws": active_ws_count,
        "idle_timeout": idle_timeout_sec,
    }


@app.post("/heartbeat")
@app.get("/heartbeat")
async def heartbeat():
    global last_activity_time
    last_activity_time = time.monotonic()
    return {
        "status": "ok",
        "active_ws": active_ws_count,
    }


@app.websocket("/ws")
async def websocket_endpoint(ws: WebSocket):
    global active_ws_count, last_activity_time
    await ws.accept()
    active_ws_count += 1
    last_activity_time = time.monotonic()
    config = StreamSessionConfig()
    segmenter = await asyncio.to_thread(SileroStreamSegmenter, config)
    final_queue: asyncio.Queue[Tuple[int, np.ndarray]] = asyncio.Queue(maxsize=3)
    latest_partial: Optional[Tuple[int, np.ndarray]] = None
    last_finalized_id: int = -1
    partial_event = asyncio.Event()
    closed = False

    logger.info(f"크롬 확장 프로그램 WebSocket 연결됨 (활성 연결: {active_ws_count})")
    await ws.send_json(
        {
            "type": "status",
            "message": f"실시간 자막 작동 중 ({whisper_engine.device.upper()} / {whisper_engine.compute_type})",
        }
    )

    async def final_worker():
        nonlocal last_finalized_id
        while not closed:
            utt_id, audio_segment = await final_queue.get()
            last_finalized_id = max(last_finalized_id, utt_id)
            try:
                async with whisper_engine.lock:
                    result = await asyncio.to_thread(
                        whisper_engine.transcribe_sync,
                        audio_segment,
                        config,
                        False,
                        utt_id,
                    )
                if result and not closed:
                    whisper_engine.add_final_sentence_to_context(config, result["text"])
                    logger.info(
                        f"[확정 자막 #{utt_id}] ({result['audio_sec']}s -> {result['latency_ms']}ms): {result['text']}"
                    )
                    try:
                        await asyncio.to_thread(
                            append_subtitle_log, config, result["text"]
                        )
                    except Exception as log_err:
                        logger.error(f"자막 로그 저장 오류: {log_err}")
                    await ws.send_json(result)
            except Exception as err:
                logger.error(f"확정 자막 추론 오류: {err}")
            finally:
                final_queue.task_done()

    async def partial_worker():
        nonlocal latest_partial
        while not closed:
            await partial_event.wait()
            partial_event.clear()
            if closed or latest_partial is None:
                continue
            # 확정 자막이 대기 중이면 중간(partial) 추론은 건너뛰어 지연 방지
            # (다른 방송이 잠깐 GPU 락을 쥐고 있는 경우에는 락 대기 후 최신 스냅샷 추론)
            if not final_queue.empty():
                continue

            try:
                async with whisper_engine.lock:
                    if closed or latest_partial is None or not final_queue.empty():
                        continue
                    utt_id, audio_snapshot = latest_partial
                    latest_partial = None
                    if utt_id <= last_finalized_id:
                        continue
                    result = await asyncio.to_thread(
                        whisper_engine.transcribe_sync,
                        audio_snapshot,
                        config,
                        True,
                        utt_id,
                    )
                if (
                    result
                    and not closed
                    and final_queue.empty()
                    and utt_id > last_finalized_id
                ):
                    logger.info(
                        f"[실시간 갱신 #{utt_id}] ({result['audio_sec']}s -> {result['latency_ms']}ms): {result['text']}"
                    )
                    await ws.send_json(result)
            except Exception as err:
                logger.debug(f"중간 자막 추론 오류: {err}")

    final_task = asyncio.create_task(final_worker())
    partial_task = asyncio.create_task(partial_worker())

    try:
        while True:
            message = await ws.receive()
            last_activity_time = time.monotonic()
            if message.get("type") == "websocket.disconnect":
                break

            if "text" in message and message["text"] is not None:
                try:
                    data = json.loads(message["text"])
                    msg_type = data.get("type")
                    if msg_type == "config":
                        if "language" in data:
                            config.language = data["language"]
                        if "vad_threshold" in data:
                            config.vad_threshold = float(data["vad_threshold"])
                        if "min_silence_ms" in data:
                            config.min_silence_ms = int(data["min_silence_ms"])
                        if "stream_partial" in data:
                            config.stream_partial = bool(data["stream_partial"])
                        if "initial_prompt" in data:
                            config.initial_prompt = str(data["initial_prompt"])[:300]
                        if "custom_prompt" in data:
                            config.custom_prompt = str(data.get("custom_prompt") or "").strip()[:200]
                        if data.get("category"):
                            config.category = str(data.get("category") or "").strip()[:100]
                        await asyncio.to_thread(
                            config.update_broadcast_meta,
                            data.get("channel_id", ""),
                            data.get("streamer_name", ""),
                            data.get("broadcast_title", ""),
                            data.get("open_date", ""),
                            int(data.get("uptime_seconds") or 0),
                            data.get("category", ""),
                        )
                        whisper_engine.trim_context_to_budget(config, MAX_PROMPT_TOKENS)
                        logger.info(
                            f"세션 설정 업데이트: lang={config.language}, "
                            f"vad={config.vad_threshold}, partial={config.stream_partial}, "
                            f"custom_prompt='{config.custom_prompt}', base_prompt='{config.get_base_prompt()}', "
                            f"log_file='{config.log_file_path}'"
                        )
                    elif msg_type == "ping":
                        await ws.send_json({"type": "pong"})
                except json.JSONDecodeError:
                    pass

            elif "bytes" in message and message["bytes"] is not None:
                events = segmenter.process_pcm_int16(message["bytes"])
                for ev_type, utt_id, seg in events:
                    if ev_type == "final":
                        latest_partial = None
                        if final_queue.full():
                            try:
                                _ = final_queue.get_nowait()
                                final_queue.task_done()
                            except asyncio.QueueEmpty:
                                pass
                        await final_queue.put((utt_id, seg))
                    elif ev_type == "partial":
                        if utt_id > last_finalized_id:
                            latest_partial = (utt_id, seg)
                            partial_event.set()

    except WebSocketDisconnect:
        logger.info("크롬 확장 프로그램 WebSocket 연결 종료됨")
    except Exception as e:
        logger.error(f"WebSocket 세션 오류: {e}")
    finally:
        closed = True
        active_ws_count = max(0, active_ws_count - 1)
        last_activity_time = time.monotonic()
        logger.info(f"WebSocket 세션 정리 완료 (남은 활성 연결: {active_ws_count})")
        final_task.cancel()
        partial_task.cancel()


def detect_default_device() -> str:
    try:
        if ctranslate2.get_cuda_device_count() > 0:
            return "cuda"
    except Exception:
        pass
    return "cuda" if torch.cuda.is_available() else "cpu"


def parse_args():
    parser = argparse.ArgumentParser(
        description="Chzzk Live Subtitles Local Server (Silero VAD + faster-whisper large-v3-turbo INT8)"
    )
    parser.add_argument(
        "--model",
        type=str,
        default="deepdml/faster-whisper-large-v3-turbo-ct2",
        help="faster-whisper 모델 ID 또는 로컬 경로 (기본값: deepdml/faster-whisper-large-v3-turbo-ct2)",
    )
    parser.add_argument(
        "--device",
        type=str,
        default=detect_default_device(),
        choices=["cuda", "cpu"],
        help="추론 디바이스 (기본값: cuda 가능 시 cuda, 아니면 cpu)",
    )
    parser.add_argument(
        "--compute-type",
        type=str,
        default="int8",
        help="CTranslate2 연산 정밀도 (VRAM 4GB 권장: int8 또는 int8_float16)",
    )
    parser.add_argument("--host", type=str, default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8765)
    parser.add_argument(
        "--idle-timeout",
        type=int,
        default=30,
        help="활성 치지직 연결이 모두 종료된 후 자동 종료까지 대기 시간(초, 0이면 비활성화)",
    )
    return parser.parse_args()


if __name__ == "__main__":
    args = parse_args()
    idle_timeout_sec = max(0, int(args.idle_timeout))
    # 서버 시작 시 VAD 및 Whisper 모델을 미리 초기화하고 웜업
    _ = load_silero_vad(onnx=False)
    whisper_engine = WhisperEngine(
        model_id=args.model,
        device=args.device,
        compute_type=args.compute_type,
    )
    uvicorn.run(
        app,
        host=args.host,
        port=args.port,
        log_level="info",
        ws_ping_interval=20,
        ws_ping_timeout=30,
    )
