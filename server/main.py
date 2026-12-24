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
from logging.handlers import RotatingFileHandler
import re
import threading
import time
from typing import Deque, Dict, List, Optional, Tuple
import urllib.request

import ctranslate2
from fastapi import FastAPI, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
import numpy as np
import uvicorn

from faster_whisper import WhisperModel
from faster_whisper.vad import get_vad_model

SERVER_DIR = os.path.dirname(os.path.abspath(__file__))
LOCK_FILE = os.path.join(SERVER_DIR, ".server_starting.lock")
LOG_FILE = os.path.join(SERVER_DIR, "server.log")
BASE_LOG_DIR = os.path.abspath(os.path.join(SERVER_DIR, "..", "log"))


def setup_logging() -> logging.Logger:
    root = logging.getLogger()
    root.setLevel(logging.INFO)
    fmt = logging.Formatter(
        "%(asctime)s [%(levelname)s] %(message)s",
        datefmt="%H:%M:%S",
    )

    has_file_handler = any(
        isinstance(h, RotatingFileHandler)
        and os.path.abspath(getattr(h, "baseFilename", "")) == os.path.abspath(LOG_FILE)
        for h in root.handlers
    )
    if not has_file_handler:
        fh = RotatingFileHandler(
            LOG_FILE,
            maxBytes=5 * 1024 * 1024,
            backupCount=2,
            encoding="utf-8",
        )
        fh.setFormatter(fmt)
        root.addHandler(fh)

    if sys.stderr is not None:
        has_stream_handler = any(
            type(h) is logging.StreamHandler for h in root.handlers
        )
        if not has_stream_handler:
            sh = logging.StreamHandler(sys.stderr)
            sh.setFormatter(fmt)
            root.addHandler(sh)

    return logging.getLogger("chzzk-subtitle-server")


logger = setup_logging()

SAMPLE_RATE = 16000
VAD_WINDOW_SAMPLES = 512  # 32ms @ 16kHz (Silero VAD v5/v6 표준 윈도우)
VAD_CONTEXT_SAMPLES = 64
CHUNK_MS = (VAD_WINDOW_SAMPLES / SAMPLE_RATE) * 1000.0  # 32.0ms
MAX_PROMPT_TOKENS = 150
HARD_SPLIT_SEARCH_CHUNKS = 25  # 약 0.8초 구간에서 최소 에너지 지점 탐색

DEFAULT_ALLOWED_ORIGINS = (
    "chrome-extension://dfdjadcmbjllnhealejifeoikikncnih",
    "https://chzzk.naver.com",
)


def _load_allowed_origins() -> Tuple[str, ...]:
    extra = os.environ.get("CHZZK_ALLOWED_ORIGINS", "").strip()
    if not extra:
        return DEFAULT_ALLOWED_ORIGINS
    merged = list(DEFAULT_ALLOWED_ORIGINS)
    for item in extra.split(","):
        cleaned = item.strip().rstrip("/")
        if cleaned and cleaned not in merged:
            merged.append(cleaned)
    return tuple(merged)


ALLOWED_ORIGINS = _load_allowed_origins()


def is_origin_allowed(origin: Optional[str]) -> bool:
    cleaned = (origin or "").strip().rstrip("/")
    # Origin 헤더가 없는 로컬 CLI/테스트 클라이언트는 허용, 브라우저 출처는 화이트리스트 검증
    if not cleaned:
        return True
    return cleaned in ALLOWED_ORIGINS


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


# Whisper 한국어/다국어 대표 환각(Hallucination) 문구 목록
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
    "thank you for watching",
    "thanks for watching",
    "subtitles by",
    "translated by",
    "이 시각",
    "뉴스데스크",
]

SHORT_EXACT_HALLUCINATIONS = {"mbc", "kbs", "sbs", "ytn"}


def is_hallucination(text: str) -> bool:
    cleaned = text.strip()
    if not cleaned:
        return True
    if not re.search(r"[가-힣a-zA-Z0-9]", cleaned):
        return True
    if re.search(r"(.)\1{6,}", cleaned) or re.search(r"(.{2,4})\1{4,}", cleaned):
        return True
    lowered = cleaned.lower()
    compact = re.sub(r"[^가-힣a-z0-9]", "", lowered)
    if compact in SHORT_EXACT_HALLUCINATIONS:
        return True
    for phrase in HALLUCINATION_PHRASES:
        if phrase.lower() in lowered and len(cleaned) <= len(phrase) + 12:
            return True
    return False


def _normalize_echo_text(text: str) -> str:
    return re.sub(r"[^가-힣a-z0-9\s]", " ", (text or "").lower()).strip()


def is_prompt_echo(text: str, base_prompt: str, avg_no_speech_prob: float) -> bool:
    """BGM/저음량 구간에서 initial_prompt 내용을 그대로 뱉는 환각(Prompt Echo)을 억제합니다."""
    if not text or not base_prompt or avg_no_speech_prob < 0.35:
        return False
    norm_text = _normalize_echo_text(text)
    norm_prompt = _normalize_echo_text(base_prompt)
    if not norm_text or not norm_prompt:
        return False

    compact_text = norm_text.replace(" ", "")
    compact_prompt = norm_prompt.replace(" ", "")
    if len(compact_text) >= 2 and compact_text in compact_prompt:
        return True

    text_tokens = [tok for tok in norm_text.split() if tok]
    prompt_tokens = {tok for tok in norm_prompt.split() if tok}
    if text_tokens and prompt_tokens and all(tok in prompt_tokens for tok in text_tokens):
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
        self._lock = threading.RLock()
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
        self._prompt_version: int = 0
        self._trimmed_version: int = -1
        self._cached_prompt: Optional[str] = None

    def mark_prompt_dirty(self) -> None:
        with self._lock:
            self._prompt_version += 1

    def get_base_prompt(self) -> str:
        with self._lock:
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
        with self._lock:
            base = self.get_base_prompt()
            history = " ".join(self.context_sentences).strip()
            if base and history:
                return f"{base}. {history}"
            if base:
                return base
            if history:
                return history
            return None

    def update_runtime_settings(self, data: dict) -> None:
        with self._lock:
            if "language" in data:
                self.language = data["language"]
            if "vad_threshold" in data:
                self.vad_threshold = float(data["vad_threshold"])
            if "min_silence_ms" in data:
                self.min_silence_ms = int(data["min_silence_ms"])
            if "stream_partial" in data:
                self.stream_partial = bool(data["stream_partial"])
            if "initial_prompt" in data:
                self.initial_prompt = str(data["initial_prompt"] or "")[:300]
                self._prompt_version += 1
            if "custom_prompt" in data:
                self.custom_prompt = str(data.get("custom_prompt") or "").strip()[:200]
                self._prompt_version += 1
            if data.get("category"):
                self.category = str(data.get("category") or "").strip()[:100]
                self._prompt_version += 1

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

        with self._lock:
            if channel_id and self.channel_id and channel_id != self.channel_id:
                logger.info(
                    f"채널 전환 감지 ({self.channel_id} -> {channel_id}): 메타데이터와 컨텍스트를 초기화합니다."
                )
                self.channel_id = channel_id
                self.streamer_name = "미상_스트리머"
                self.broadcast_title = "제목없음"
                self.category = ""
                self.open_date_str = ""
                self.open_datetime = datetime.now()
                self.log_file_path = None
                self.context_sentences.clear()
                self._api_fetched = False
                self._prompt_version += 1
            elif channel_id:
                self.channel_id = channel_id

            if category:
                self.category = category[:100]
                self._prompt_version += 1

            need_streamer = not streamer_name and self.streamer_name in ("", "미상_스트리머")
            need_title = not broadcast_title and self.broadcast_title in ("", "제목없음")
            need_open_date = not open_date_str and not self.open_date_str
            need_category = not category and not self.category
            target_channel_id = self.channel_id
            should_fetch_api = (
                bool(target_channel_id)
                and (need_streamer or need_title or need_open_date or need_category)
                and not self._api_fetched
            )
            if should_fetch_api:
                self._api_fetched = True

        # 네트워크 호출은 락 밖에서 실행하여 다른 스레드/추론 블로킹 방지
        api_meta: Dict[str, str] = {}
        if should_fetch_api:
            api_meta = fetch_chzzk_live_detail(target_channel_id)

        with self._lock:
            # API 대기 중 채널이 또 바뀐 경우 구 응답을 무시
            if should_fetch_api and self.channel_id != target_channel_id:
                return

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
            self._prompt_version += 1


def append_subtitle_log(config: StreamSessionConfig, text: str) -> None:
    with config._lock:
        if not config.log_file_path:
            config.update_broadcast_meta()
        log_path = config.log_file_path
        open_dt = config.open_datetime
    now = datetime.now()
    now_hms = now.strftime("%H:%M:%S")
    elapsed_sec = max(0, int((now - open_dt).total_seconds()))
    hours, rem = divmod(elapsed_sec, 3600)
    minutes, seconds = divmod(rem, 60)
    elapsed_hms = f"{hours:02d}:{minutes:02d}:{seconds:02d}"
    line = f"{now_hms}-{elapsed_hms}-{text}\n"
    with open(log_path, mode="a", encoding="utf-8") as f:
        f.write(line)
        f.flush()


class SileroOnnxStreamingVad:
    """
    faster-whisper 내장 silero_vad_v6.onnx(ONNX Runtime) 세션을 공유하면서
    스트리밍 세션별 LSTM 상태(h, c / context)만 가볍게 분리 유지합니다.
    """

    def __init__(self, session=None) -> None:
        if session is None:
            session = get_vad_model().session
        self.session = session
        input_names = [inp.name for inp in self.session.get_inputs()]
        self._is_v6 = "h" in input_names and "c" in input_names
        self.reset_states()

    def reset_states(self) -> None:
        self._h = np.zeros((1, 1, 128), dtype=np.float32)
        self._c = np.zeros((1, 1, 128), dtype=np.float32)
        self._state = np.zeros((2, 1, 128), dtype=np.float32)
        self._context = np.zeros((1, VAD_CONTEXT_SAMPLES), dtype=np.float32)

    def predict(self, chunk: np.ndarray, sample_rate: int = SAMPLE_RATE) -> float:
        x = np.asarray(chunk, dtype=np.float32).reshape(1, -1)
        if x.shape[1] != VAD_WINDOW_SAMPLES:
            raise ValueError(
                f"Expected {VAD_WINDOW_SAMPLES} samples, got {x.shape[1]}"
            )
        inp = np.concatenate([self._context, x], axis=1)
        if self._is_v6:
            out, h_next, c_next = self.session.run(
                None,
                {"input": inp, "h": self._h, "c": self._c},
            )
            self._h = h_next
            self._c = c_next
        else:
            out, state_next = self.session.run(
                None,
                {
                    "input": inp,
                    "state": self._state,
                    "sr": np.array(sample_rate, dtype=np.int64),
                },
            )
            self._state = state_next
        self._context = inp[:, -VAD_CONTEXT_SAMPLES:]
        return float(np.asarray(out).ravel()[0])


def get_effective_partial_interval_ms(base_interval_ms: int, conn_count: int) -> int:
    if conn_count >= 3:
        return max(base_interval_ms, 1100)
    if conn_count == 2:
        return max(base_interval_ms, 800)
    return base_interval_ms


class SileroStreamSegmenter:
    """
    16kHz 모노 오디오 스트림을 512 샘플(32ms) 단위로 받아
    - 발화 도중에는 누적 오디오 스냅샷('partial')을 주기적으로 반환하고
    - 발화 종료 시에는 전체 문장 오디오('final')를 반환합니다.
    """

    def __init__(self, config: StreamSessionConfig, vad_session=None) -> None:
        self.config = config
        self.vad_model = SileroOnnxStreamingVad(session=vad_session)
        self.utterance_id: int = 0
        self.reset()

    def reset(self) -> None:
        self.vad_model.reset_states()
        self.remainder = np.zeros(0, dtype=np.float32)
        self.pre_roll: Deque[np.ndarray] = deque(maxlen=8)
        self.pre_roll_probs: Deque[float] = deque(maxlen=8)
        self.speech_chunks: List[np.ndarray] = []
        self.speech_probs: List[float] = []
        self.in_speech: bool = False
        self.silence_chunks: int = 0
        self.active_speech_chunks: int = 0
        self.chunks_since_last_partial: int = 0

    def process_pcm_int16(
        self, raw_bytes: bytes, active_connections: int = 1
    ) -> List[Tuple[str, int, np.ndarray]]:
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
            ev = self._process_window(chunk, active_connections=active_connections)
            if ev is not None:
                events.append(ev)

        self.remainder = samples[offset:]
        return events

    def _process_window(
        self, chunk: np.ndarray, active_connections: int = 1
    ) -> Optional[Tuple[str, int, np.ndarray]]:
        speech_prob = self.vad_model.predict(chunk, SAMPLE_RATE)

        with self.config._lock:
            start_th = self.config.vad_threshold
            min_silence_ms = self.config.min_silence_ms
            min_speech_ms = self.config.min_speech_ms
            max_speech_s = self.config.max_speech_s
            stream_partial = self.config.stream_partial
            base_partial_ms = self.config.partial_interval_ms

        stop_th = max(0.15, start_th - 0.15)

        if not self.in_speech:
            self.pre_roll.append(chunk)
            self.pre_roll_probs.append(speech_prob)
            if speech_prob >= start_th:
                self.in_speech = True
                self.utterance_id += 1
                self.speech_chunks = list(self.pre_roll)
                self.speech_probs = list(self.pre_roll_probs)
                self.pre_roll.clear()
                self.pre_roll_probs.clear()
                self.silence_chunks = 0
                self.active_speech_chunks = 1
                self.chunks_since_last_partial = 0
            return None

        self.speech_chunks.append(chunk)
        self.speech_probs.append(speech_prob)
        self.chunks_since_last_partial += 1

        if speech_prob >= stop_th:
            self.silence_chunks = 0
            self.active_speech_chunks += 1
        else:
            self.silence_chunks += 1

        total_duration_ms = len(self.speech_chunks) * CHUNK_MS
        silence_duration_ms = self.silence_chunks * CHUNK_MS
        active_speech_ms = self.active_speech_chunks * CHUNK_MS

        is_silence_end = silence_duration_ms >= min_silence_ms
        is_soft_split = total_duration_ms >= 3500 and silence_duration_ms >= 160
        is_hard_split = total_duration_ms >= (max_speech_s * 1000.0)

        if is_hard_split and not is_silence_end and not is_soft_split:
            total_chunks = len(self.speech_chunks)
            search_start = max(1, total_chunks - HARD_SPLIT_SEARCH_CHUNKS)
            search_end = max(search_start + 1, total_chunks - 1)
            best_idx = search_start
            best_key: Optional[Tuple[float, float]] = None
            for idx in range(search_start, search_end):
                c = self.speech_chunks[idx]
                rms = float(np.sqrt(np.mean(np.square(c))))
                key = (self.speech_probs[idx], rms)
                if best_key is None or key < best_key:
                    best_key = key
                    best_idx = idx

            segment = np.concatenate(self.speech_chunks[:best_idx])
            utt_id = self.utterance_id
            left_active_ms = (
                sum(1 for p in self.speech_probs[:best_idx] if p >= stop_th) * CHUNK_MS
            )

            tail_chunks = self.speech_chunks[best_idx:]
            tail_probs = self.speech_probs[best_idx:]
            self.utterance_id += 1
            self.in_speech = True
            self.speech_chunks = tail_chunks
            self.speech_probs = tail_probs
            self.active_speech_chunks = sum(1 for p in tail_probs if p >= stop_th)
            trailing_silence = 0
            for p in reversed(tail_probs):
                if p < stop_th:
                    trailing_silence += 1
                else:
                    break
            self.silence_chunks = trailing_silence
            self.chunks_since_last_partial = 0
            self.pre_roll.clear()
            self.pre_roll_probs.clear()
            # 발화 도중 강제 분할에서는 VAD LSTM 상태를 유지해 직후 음절 누락을 방지합니다.

            if left_active_ms < min_speech_ms:
                return None
            return ("final", utt_id, segment)

        if is_silence_end or is_soft_split:
            segment = np.concatenate(self.speech_chunks)
            utt_id = self.utterance_id

            self.in_speech = False
            self.speech_chunks = []
            self.speech_probs = []
            self.silence_chunks = 0
            self.active_speech_chunks = 0
            self.chunks_since_last_partial = 0
            self.pre_roll.clear()
            self.pre_roll_probs.clear()
            if is_silence_end:
                self.vad_model.reset_states()

            if active_speech_ms < min_speech_ms:
                return None
            return ("final", utt_id, segment)

        effective_partial_ms = get_effective_partial_interval_ms(
            base_partial_ms, active_connections
        )
        if (
            stream_partial
            and active_speech_ms >= 450
            and (self.chunks_since_last_partial * CHUNK_MS) >= effective_partial_ms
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
    ) -> Optional[str]:
        with config._lock:
            if config._trimmed_version == config._prompt_version:
                return config._cached_prompt
            while config.context_sentences:
                prompt = config.build_combined_prompt()
                if not prompt or self.count_tokens(prompt) <= max_tokens:
                    break
                config.context_sentences.popleft()
            cached = config.build_combined_prompt()
            config._cached_prompt = cached
            config._trimmed_version = config._prompt_version
            return cached

    def add_final_sentence_to_context(
        self, config: StreamSessionConfig, text: str
    ) -> None:
        cleaned = (text or "").strip()
        if not cleaned:
            return
        with config._lock:
            if config.context_sentences and config.context_sentences[-1] == cleaned:
                return
            config.context_sentences.append(cleaned)
            config._prompt_version += 1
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
        with config._lock:
            lang = (
                config.language
                if config.language and config.language != "auto"
                else None
            )
            base_prompt = config.get_base_prompt()
            prompt = self.trim_context_to_budget(config, MAX_PROMPT_TOKENS)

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
        no_speech_probs = []
        for seg in segments:
            if seg.no_speech_prob > 0.70:
                continue
            t = seg.text.strip()
            if t and not is_hallucination(t):
                texts.append(t)
                no_speech_probs.append(float(seg.no_speech_prob))

        final_text = " ".join(texts).strip()
        if not final_text or is_hallucination(final_text):
            return None

        avg_no_speech = (
            sum(no_speech_probs) / len(no_speech_probs) if no_speech_probs else 0.0
        )
        if is_prompt_echo(final_text, base_prompt, avg_no_speech):
            logger.debug(
                f"프롬프트 에코 환각 필터링 (no_speech={avg_no_speech:.2f}): {final_text}"
            )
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


whisper_engine: Optional[WhisperEngine] = None
shared_vad_session = None
uvicorn_server: Optional[uvicorn.Server] = None
active_ws_count: int = 0
pending_finals: int = 0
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
    allow_origins=list(ALLOWED_ORIGINS),
    allow_methods=["GET", "POST", "OPTIONS"],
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
                f"{idle_timeout_sec}초 동안 활성 치지직 연결이 없어 로컬 서버를 정상 종료합니다."
            )
            for handler in logging.getLogger().handlers:
                try:
                    handler.flush()
                except Exception:
                    pass
            if uvicorn_server is not None:
                uvicorn_server.should_exit = True
                for _ in range(30):
                    await asyncio.sleep(0.1)
                    if not uvicorn_server.started:
                        return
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
        "pending_finals": pending_finals,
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
    global active_ws_count, pending_finals, last_activity_time
    origin = ws.headers.get("origin")
    if not is_origin_allowed(origin):
        logger.warning(f"허용되지 않은 WebSocket Origin 차단: {origin}")
        await ws.close(code=1008)
        return

    await ws.accept()
    active_ws_count += 1
    last_activity_time = time.monotonic()
    config = StreamSessionConfig()
    segmenter = await asyncio.to_thread(
        SileroStreamSegmenter, config, shared_vad_session
    )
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
        global pending_finals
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
                pending_finals = max(0, pending_finals - 1)
                final_queue.task_done()

    async def partial_worker():
        nonlocal latest_partial
        while not closed:
            await partial_event.wait()
            partial_event.clear()
            if closed or latest_partial is None:
                continue
            # 어느 탭이든 확정 자막(final)이 대기 중이면 중간 추론을 양보해 지연 방지
            if not final_queue.empty() or pending_finals > 0:
                continue

            try:
                async with whisper_engine.lock:
                    if (
                        closed
                        or latest_partial is None
                        or not final_queue.empty()
                        or pending_finals > 0
                    ):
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
                    and pending_finals == 0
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
                        config.update_runtime_settings(data)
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
                events = await asyncio.to_thread(
                    segmenter.process_pcm_int16,
                    message["bytes"],
                    active_ws_count,
                )
                for ev_type, utt_id, seg in events:
                    if ev_type == "final":
                        latest_partial = None
                        if final_queue.full():
                            try:
                                dropped_id, _ = final_queue.get_nowait()
                                final_queue.task_done()
                                pending_finals = max(0, pending_finals - 1)
                                logger.warning(
                                    f"확정 자막 큐 포화로 오래된 발화(#{dropped_id})를 건너뜁니다."
                                )
                            except asyncio.QueueEmpty:
                                pass
                        pending_finals += 1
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
        while not final_queue.empty():
            try:
                _ = final_queue.get_nowait()
                final_queue.task_done()
                pending_finals = max(0, pending_finals - 1)
            except asyncio.QueueEmpty:
                break
        logger.info(f"WebSocket 세션 정리 완료 (남은 활성 연결: {active_ws_count})")
        final_task.cancel()
        partial_task.cancel()


def detect_default_device() -> str:
    try:
        if ctranslate2.get_cuda_device_count() > 0:
            return "cuda"
    except Exception:
        pass
    return "cpu"


def parse_args():
    parser = argparse.ArgumentParser(
        description="Chzzk Live Subtitles Local Server (Silero VAD ONNX + faster-whisper large-v3-turbo INT8)"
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
    # 서버 시작 시 공유 ONNX Silero VAD 세션과 Whisper 모델을 미리 초기화
    shared_vad_session = get_vad_model().session
    whisper_engine = WhisperEngine(
        model_id=args.model,
        device=args.device,
        compute_type=args.compute_type,
    )
    uvicorn_config = uvicorn.Config(
        app,
        host=args.host,
        port=args.port,
        log_level="info",
        ws_ping_interval=20,
        ws_ping_timeout=30,
    )
    uvicorn_server = uvicorn.Server(uvicorn_config)
    uvicorn_server.run()
