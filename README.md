# 치지직 실시간 AI 자막 (Silero VAD + faster-whisper large-v3-turbo INT8)

로컬 GPU/CPU 환경에서 **Silero VAD**와 **faster-whisper (`large-v3-turbo`, INT8)**를 조합해 치지직(`chzzk.naver.com`) 생방송 음성을 실시간 자막으로 띄워주고 방송별 로그까지 자동 저장하는 **크롬 확장 프로그램 + 로컬 추론 서버**입니다.

---

## 1. 폴더 구조

```text
chzzk-live-subtitles/
├── server/
│   ├── main.py                  # FastAPI WebSocket 서버 (Silero VAD + faster-whisper, 컨텍스트/로그 관리)
│   ├── requirements.txt         # Python 의존성 목록
│   ├── run_server.bat           # Windows 원클릭 가상환경(.venv) 생성·설치 및 서버 실행 스크립트
│   ├── register_auto_start.bat  # Native Messaging 매니페스트 생성 및 레지스트리 등록 스크립트
│   ├── native_host.bat          # 브라우저 Native Messaging 호스트 실행 래퍼
│   └── native_host.py           # 치지직 탭 진입 시 로컬 서버 자동 실행 호스트
└── extension/
    ├── manifest.json            # Chrome Extension Manifest V3 (고정 확장 프로그램 ID 포함)
    ├── background.js            # Native Messaging 서버 자동 실행, 30초 유휴 하트비트, 다중 탭 세션 관리
    ├── content.js               # MediaStreamTrackProcessor 오디오 캡처, 자막 오버레이, 메타데이터 추출
    ├── content.css              # 자막 스타일 (드래그 이동 및 전체화면 지원)
    ├── offscreen.html           # Offscreen Document (tabCapture 폴백용)
    ├── offscreen.js             # Offscreen 오디오 스트리밍 폴백
    ├── pcm-worklet.js           # 16kHz Mono Int16 다운샘플링 AudioWorklet
    ├── popup.html               # 확장 프로그램 팝업 UI
    ├── popup.css                # 팝업 스타일
    ├── popup.js                 # 채널별 힌트 단어, 글자 크기, VAD 등 실시간 설정 제어
    └── icons/                   # 활성화(초록)/대기(회색) 툴바 아이콘
```

---

## 2. 로컬 추론 서버 설치 및 실행 (Windows)

### 방법 A: 배치 파일로 원클릭 실행 (권장)
`server/run_server.bat` 파일을 실행하면 아래 작업이 자동으로 진행됩니다.
1. 시스템에 Python 3.10~3.12가 없으면 공식 Python 3.11.9를 자동 다운로드·설치합니다.
2. `server/.venv` 가상환경을 생성하고 `requirements.txt` 패키지를 설치합니다.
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

## 3. 크롬 확장 프로그램 설치 방법

1. 크롬 브라우저 주소창에 `chrome://extensions` 입력 후 이동합니다.
2. 우측 상단의 **개발자 모드(Developer mode)** 스위치를 켭니다.
3. **압축해제된 확장 프로그램을 로드합니다(Load unpacked)** 버튼을 클릭하고 이 저장소의 `extension` 폴더를 선택합니다. (`manifest.json`의 `key`로 인해 확장 프로그램 ID가 `dfdjadcmbjllnhealejifeoikikncnih`로 고정됩니다.)
4. `server/run_server.bat` (또는 `server/register_auto_start.bat`)를 1회 실행해 Native Messaging 자동 실행을 등록합니다.
5. 이후 치지직(`https://chzzk.naver.com/live/...`) 방송 탭을 열면 로컬 서버가 자동으로 켜지며 실시간 자막이 표시됩니다.

---

## 4. 주요 기능

* **서버 자동 실행 / 자동 종료:** 치지직 생방송 탭에 진입하면 Native Messaging으로 로컬 서버를 자동 기동하고, 모든 치지직 라이브 탭을 닫으면 30초 후 서버를 자동 종료합니다.
* **다중 탭 동시 지원 & 자동 복구:** 여러 방송 탭을 동시에 띄워도 세션별로 독립 스트리밍되며, 페이지 새로고침(F5)·화질(해상도) 변경·오디오 트랙 스톨 발생 시 `MediaStreamTrackProcessor` 리더를 자동 재연결합니다.
* **150토큰 롤링 컨텍스트 & 채널별 힌트 단어:**
  * 확정 문장(짧은 추임새 포함)을 이전 문맥으로 누적하되 `initial_prompt` 전체 길이가 `150` 토큰을 넘지 않도록 가장 오래된 문장부터 자동 제거합니다.
  * 팝업에서 방송 채널별로 자주 나오는 고유명사/용어(힌트 단어)를 개별 저장해 적용할 수 있습니다.
  * 브라우저에서 방송 메타데이터를 읽지 못한 경우 서버(`main.py`)가 치지직 API로 2차 조회하여 스트리머명·카테고리·방제를 `initial_prompt`에 자동 병합합니다.
* **방송별 자막 로그 자동 저장:** 완성된 문장 단위 자막을 `log/<스트리머 이름>/<방송 시작 일시, 스트리머 이름, 방제>.txt` 경로에 `현재시각-업타임-문장` 형식으로 자동 기록합니다.
