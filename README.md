# 치지직 실시간 AI 자막 (Silero VAD ONNX + faster-whisper large-v3-turbo INT8)

로컬 GPU/CPU 환경에서 **Silero VAD(ONNX Runtime)**와 **faster-whisper (`large-v3-turbo`, INT8)**를 조합해 치지직(`chzzk.naver.com`) 생방송 음성을 실시간 자막으로 띄워주고 방송별 로그까지 자동 저장하는 **크롬 확장 프로그램 + 로컬 추론 서버**입니다.

> **v0.4.0 주요 변화:** `torch`/`torchaudio`/`silero-vad` 의존성을 제거하고 `faster-whisper` 내장 `silero_vad_v6.onnx`로 전환해 설치 용량을 크게 줄이고 기동 속도를 개선했습니다. 또한 GitHub Actions 자동 검증·패키징·릴리즈 업로드를 지원합니다.

---

## 1. 다운로드 (GitHub Releases)

[Releases](https://github.com/TejavaMint/chzzk-live-subtitles/releases) 페이지에서 GitHub Actions로 자동 빌드된 ZIP 파일을 받을 수 있습니다.

* **`chzzk-live-subtitles-windows.zip`** — Windows 통합 패키지 (`server/` + `extension/` + `README.md`)
* **`chzzk-live-subtitles-extension.zip`** — 크롬 확장 프로그램 단독 패키지 (`extension/` 내용)

---

## 2. 폴더 구조

```text
chzzk-live-subtitles/
├── .github/workflows/
│   └── build-release.yml        # GitHub Actions 검증 · ZIP 패키징 · Release 업로드
├── server/
│   ├── main.py                  # FastAPI WebSocket 서버 (ONNX Silero VAD + faster-whisper, 로테이션 로그, 보안)
│   ├── requirements.txt         # 경량 Python 의존성 목록 (PyTorch/torchaudio 제외)
│   ├── run_server.bat           # Windows 원클릭 .venv 생성 · 해시 캐시 설치 · 서버 실행
│   ├── register_auto_start.bat  # Native Messaging 매니페스트 생성 및 레지스트리 등록
│   ├── native_host.bat          # 브라우저 Native Messaging 호스트 실행 래퍼
│   └── native_host.py           # 치지직 탭 진입 시 로컬 서버 자동 실행 호스트 (UTF-8)
├── extension/
│   ├── manifest.json            # Chrome Extension Manifest V3 (v0.4.0, alarms 포함)
│   ├── background.js            # 서버 자동 실행, alarms 하트비트, 커스텀 serverUrl, 다중 탭 관리
│   ├── content.js               # 안티앨리어싱 리샘플링, 오버레이 위치(%) 저장·클릭 통과, 자동 복구
│   ├── content.css              # 자막 스타일 (드래그 이동 · 잠금 클릭 통과 · 전체화면 지원)
│   ├── offscreen.html           # Offscreen Document (tabCapture 폴백용)
│   ├── offscreen.js             # Offscreen 오디오 스트리밍 폴백
│   ├── pcm-worklet.js           # 안티앨리어싱 16kHz Mono Int16 AudioWorklet
│   ├── popup.html               # 확장 프로그램 팝업 UI
│   ├── popup.css                # 팝업 스타일
│   ├── popup.js                 # 디바운스 설정 저장, 실시간 상태 갱신, 채널별 힌트 단어
│   └── icons/                   # 활성화(초록)/대기(회색) 툴바 아이콘
└── tests/
    ├── test_server.py           # ONNX VAD · 강제 분할 · 환각/에코 · Origin · 캐시 테스트
    └── test_extension.js        # 리샘플러 · Base64 · utteranceId · 클램핑 · 소스 가드 테스트
```

---

## 3. 로컬 추론 서버 설치 및 실행 (Windows)

### 방법 A: 배치 파일로 원클릭 실행 (권장)
`server/run_server.bat` 파일을 실행하면 아래 작업이 자동으로 진행됩니다.
1. 시스템에 Python 3.10~3.12가 없으면 공식 Python 3.11.9를 자동 다운로드·설치합니다.
2. `server/.venv` 가상환경을 생성하고 `requirements.txt` 패키지를 설치합니다(SHA256 해시 캐시로 변경 시에만 재설치하며 `--reinstall`로 강제 재설치 가능).
3. `register_auto_start.bat`을 호출해 현재 폴더 기준으로 `native_host_manifest.json`을 생성하고 Chrome / Edge / Brave Native Messaging 호스트를 등록합니다.
4. 로컬 추론 서버(`ws://127.0.0.1:8765/ws`, 유휴 타임아웃 30초)를 시작합니다.

### 방법 B: 수동 설치 및 실행
```powershell
cd server
python -m venv .venv
.\.venv\Scripts\activate
pip install -r requirements.txt
.\register_auto_start.bat

# GPU(CUDA) 환경
python main.py --device cuda --compute-type int8 --idle-timeout 30

# CPU 테스트 환경
python main.py --device cpu --compute-type int8 --idle-timeout 30
```
> **참고:** 최초 실행 시 Hugging Face에서 `deepdml/faster-whisper-large-v3-turbo-ct2` 모델(약 1.5GB)을 자동으로 다운로드합니다.

---

## 4. 크롬 확장 프로그램 설치 방법

1. 크롬 브라우저 주소창에 `chrome://extensions` 입력 후 이동합니다.
2. 우측 상단의 **개발자 모드(Developer mode)** 스위치를 켭니다.
3. **압축해제된 확장 프로그램을 로드합니다(Load unpacked)** 버튼을 클릭하고 `extension` 폴더를 선택합니다. (`manifest.json`의 `key`로 확장 프로그램 ID가 `dfdjadcmbjllnhealejifeoikikncnih`로 고정됩니다.)
4. `server/run_server.bat` (또는 `server/register_auto_start.bat`)를 1회 실행해 Native Messaging 자동 실행을 등록합니다.
5. 이후 치지직(`https://chzzk.naver.com/live/...`) 방송 탭을 열면 로컬 서버가 자동으로 켜지며 실시간 자막이 표시됩니다.

---

## 5. 주요 기능 및 v0.4.0 개선 사항

* **경량 ONNX VAD & 비동기 파이프라인:** `faster-whisper` 내장 `silero_vad_v6.onnx` 세션을 전 탭이 공유하고 워커 스레드에서 처리해 이벤트 루프 지연과 설치 용량을 대폭 줄였습니다.
* **안티앨리어싱 리샘플링 & 스마트 분할:** `48kHz/44.1kHz → 16kHz` 연속 박스카(영역 평균) 필터로 고주파 앨리어싱을 줄였고, 6초 강제 분할 시 최소 에너지 지점을 선택하며 VAD LSTM 상태를 유지합니다.
* **다중 탭 전역 `final` 우선순위:** 어느 탭이든 확정 문장이 대기 중이면 모든 탭의 `partial` 추론이 양보하며, 동시 탭 수에 따라 중간 갱신 주기를 동적으로 완화합니다.
* **로컬 보안 & UTF-8 로테이션 로그:** CORS 및 WebSocket `Origin`을 확장 프로그램·치지직 출처로 제한(`CHZZK_ALLOWED_ORIGINS`로 확장 가능)하고, `server/server.log`를 UTF-8 `RotatingFileHandler`(5MB × 2)로 관리합니다.
* **150토큰 롤링 컨텍스트 · 채널별 힌트 · Prompt Echo 억제:** 짧은 추임새 포함 확정 문장을 150토큰 상한으로 유지하고, 채널 전환 시 구 메타/문맥을 초기화하며, BGM 구간 프롬프트 에코와 다국어 단골 환각을 억제합니다.
* **오버레이 UX & 자동 복구:** 드래그 위치를 `%`로 저장하고 화면 경계 내로 클램핑하며, **자막 위치 고정(클릭 통과)** 토글·슬라이더 디바운스·`chrome.alarms` 하트비트·커스텀 `serverUrl` 재연결·새로고침/해상도 변경 복구를 지원합니다.
* **방송별 자막 로그 자동 저장:** 완성된 문장 단위 자막을 `log/<스트리머 이름>/<방송 시작 일시, 스트리머 이름, 방제>.txt` 경로에 `현재시각-업타임-문장` 형식으로 기록합니다.
