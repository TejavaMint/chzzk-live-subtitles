import logging
from logging.handlers import RotatingFileHandler
import os
import sys
import tempfile
from unittest.mock import patch

import numpy as np

ROOT_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
SERVER_DIR = os.path.join(ROOT_DIR, "server")
if SERVER_DIR not in sys.path:
    sys.path.insert(0, SERVER_DIR)

import main  # noqa: E402


def test_silero_onnx_streaming_vad_runs_and_resets():
    vad = main.SileroOnnxStreamingVad()
    silence = np.zeros(main.VAD_WINDOW_SAMPLES, dtype=np.float32)
    p1 = vad.predict(silence, main.SAMPLE_RATE)
    assert 0.0 <= p1 <= 1.0
    p2 = vad.predict(silence, main.SAMPLE_RATE)
    assert 0.0 <= p2 <= 1.0
    vad.reset_states()
    p3 = vad.predict(silence, main.SAMPLE_RATE)
    assert abs(p3 - p1) < 1e-5


def test_smart_hard_split_keeps_vad_state_and_splits_at_min_energy():
    cfg = main.StreamSessionConfig()
    cfg.max_speech_s = 1.6  # 짧은 테스트용 강제 분할 한도 (50청크)
    cfg.min_silence_ms = 2000
    cfg.stream_partial = False

    seg = main.SileroStreamSegmenter(cfg)
    reset_calls = 0
    orig_reset = seg.vad_model.reset_states

    def spy_reset():
        nonlocal reset_calls
        reset_calls += 1
        orig_reset()

    seg.vad_model.reset_states = spy_reset

    # 강제 분할 탐색 구간 내 특정 인덱스(step 40)에만 낮은 확률(0.36) 주입
    step = 0
    probs = [0.95] * 60
    probs[40] = 0.36  # stop_th(0.35) 이상이라 silence_end는 아니지만 최소 에너지 분할점

    def fake_predict(chunk, sr=16000):
        nonlocal step
        p = probs[min(step, len(probs) - 1)]
        step += 1
        return p

    seg.vad_model.predict = fake_predict

    emitted = []
    for _ in range(52):
        chunk = np.full(main.VAD_WINDOW_SAMPLES, 0.05, dtype=np.float32)
        ev = seg._process_window(chunk, active_connections=1)
        if ev is not None:
            emitted.append(ev)

    finals = [e for e in emitted if e[0] == "final"]
    assert len(finals) == 1, f"Expected 1 hard-split final, got {len(finals)}"
    assert finals[0][1] == 1
    assert seg.in_speech is True
    assert seg.utterance_id == 2
    assert len(seg.speech_chunks) > 0
    # 강제 분할 시에는 VAD LSTM 상태를 초기화하지 않아야 함
    assert reset_calls == 0


def test_dynamic_partial_interval_scaling():
    assert main.get_effective_partial_interval_ms(550, 1) == 550
    assert main.get_effective_partial_interval_ms(550, 2) == 800
    assert main.get_effective_partial_interval_ms(550, 3) == 1100
    assert main.get_effective_partial_interval_ms(1200, 3) == 1200


def test_hallucination_and_prompt_echo_filters():
    assert main.is_hallucination("Thank you for watching!") is True
    assert main.is_hallucination("Thanks for watching") is True
    assert main.is_hallucination("Subtitles by someone") is True
    assert main.is_hallucination("MBC") is True
    assert main.is_hallucination("오늘 진짜 재밌네요") is False

    base_prompt = "김스트리머, 마인크래프트, 오늘의 방송 제목, 네더라이트"
    # BGM/저음량(no_speech >= 0.35)에서 프롬프트 단어만 그대로 뱉으면 차단
    assert main.is_prompt_echo("김스트리머 마인크래프트", base_prompt, 0.45) is True
    assert main.is_prompt_echo("오늘의 방송 제목", base_prompt, 0.50) is True
    # 실제 명확한 발화(no_speech < 0.35)는 통과
    assert main.is_prompt_echo("마인크래프트", base_prompt, 0.10) is False
    # 프롬프트에 없는 새 문장은 통과
    assert main.is_prompt_echo("여기 다이아 발견했어요", base_prompt, 0.45) is False


def test_channel_switch_resets_meta_and_context():
    with tempfile.TemporaryDirectory() as tmpdir:
        with patch.object(main, "BASE_LOG_DIR", tmpdir):
            cfg = main.StreamSessionConfig()
            cfg.update_broadcast_meta(
                channel_id="ch_alpha",
                streamer_name="알파스트리머",
                broadcast_title="알파방송",
                open_date_str="2026-12-24 10:00:00",
                category="게임A",
            )
            cfg.context_sentences.append("이전 채널 발화")
            old_log = cfg.log_file_path
            assert old_log is not None

            with patch.object(
                main,
                "fetch_chzzk_live_detail",
                return_value={
                    "streamer": "베타스트리머",
                    "title": "베타방송",
                    "open_date": "2026-12-24 12:00:00",
                    "category": "게임B",
                },
            ) as mock_fetch:
                cfg.update_broadcast_meta(channel_id="ch_beta")
                mock_fetch.assert_called_once_with("ch_beta")

            assert cfg.channel_id == "ch_beta"
            assert cfg.streamer_name == "베타스트리머"
            assert cfg.broadcast_title == "베타방송"
            assert cfg.category == "게임B"
            assert list(cfg.context_sentences) == []
            assert "베타스트리머, 베타방송.txt" in cfg.log_file_path


def test_prompt_token_cache_skips_redundant_encoding():
    cfg = main.StreamSessionConfig()
    cfg.streamer_name = "테스터"
    cfg.broadcast_title = "캐시 테스트"

    calls = 0
    engine = object.__new__(main.WhisperEngine)

    def count_tokens(text):
        nonlocal calls
        calls += 1
        return len(text.split()) * 4 if text else 0

    engine.count_tokens = count_tokens
    engine.add_final_sentence_to_context(cfg, "첫 번째 문장")
    first_calls = calls
    assert first_calls >= 1

    # 동일 상태에서 반복 호출 시 토크나이저를 다시 호출하지 않아야 함
    cached1 = engine.trim_context_to_budget(cfg, main.MAX_PROMPT_TOKENS)
    cached2 = engine.trim_context_to_budget(cfg, main.MAX_PROMPT_TOKENS)
    assert cached1 == cached2
    assert calls == first_calls

    # 설정 변경 시에만 재계산
    cfg.update_runtime_settings({"custom_prompt": "신규힌트"})
    updated = engine.trim_context_to_budget(cfg, main.MAX_PROMPT_TOKENS)
    assert "신규힌트" in updated
    assert calls > first_calls


def test_origin_validation_and_ws_reject():
    assert main.is_origin_allowed("chrome-extension://dfdjadcmbjllnhealejifeoikikncnih") is True
    assert main.is_origin_allowed("https://chzzk.naver.com") is True
    assert main.is_origin_allowed("") is True
    assert main.is_origin_allowed(None) is True
    assert main.is_origin_allowed("https://evil.example.com") is False

    # CORS allow_origins에 와일드카드 '*'가 없어야 함
    cors_mw = [m for m in main.app.user_middleware if "CORSMiddleware" in str(m.cls)]
    assert len(cors_mw) == 1
    assert "*" not in cors_mw[0].kwargs.get("allow_origins", [])

    # socketpair를 만들지 않고 코루틴을 한 스텝 구동해 1008 거부 검증
    class FakeRejectWs:
        def __init__(self, origin):
            self.headers = {"origin": origin}
            self.closed_code = None
            self.accepted = False

        async def accept(self):
            self.accepted = True

        async def close(self, code=1000):
            self.closed_code = code

    ws = FakeRejectWs("https://evil.example.com")
    coro = main.websocket_endpoint(ws)
    try:
        coro.send(None)
        assert False, "Expected StopIteration"
    except StopIteration:
        pass
    assert ws.accepted is False
    assert ws.closed_code == 1008


def test_rotating_utf8_log_handler_configured():
    root_handlers = logging.getLogger().handlers
    rotating = [h for h in root_handlers if isinstance(h, RotatingFileHandler)]
    assert len(rotating) >= 1
    handler = rotating[0]
    assert handler.maxBytes == 5 * 1024 * 1024
    assert handler.backupCount == 2
    assert (handler.encoding or "").lower() == "utf-8"
