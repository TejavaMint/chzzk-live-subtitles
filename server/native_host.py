import json
import os
import struct
import subprocess
import sys
import time
import urllib.request

SERVER_DIR = os.path.dirname(os.path.abspath(__file__))
MAIN_PY = os.path.join(SERVER_DIR, "main.py")
HEALTH_URL = "http://127.0.0.1:8765/health"
LOCK_FILE = os.path.join(SERVER_DIR, ".server_starting.lock")


def read_native_message():
    raw_len = sys.stdin.buffer.read(4)
    if not raw_len or len(raw_len) < 4:
        return None
    msg_len = struct.unpack("<I", raw_len)[0]
    if msg_len == 0:
        return {}
    raw_msg = sys.stdin.buffer.read(msg_len)
    if not raw_msg:
        return None
    return json.loads(raw_msg.decode("utf-8"))


def send_native_message(payload):
    encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    sys.stdout.buffer.write(struct.pack("<I", len(encoded)))
    sys.stdout.buffer.write(encoded)
    sys.stdout.buffer.flush()


def is_server_healthy():
    try:
        with urllib.request.urlopen(HEALTH_URL, timeout=0.5) as resp:
            return resp.status == 200
    except Exception:
        return False


def ensure_server_started():
    if is_server_healthy():
        return {"ok": True, "status": "already_running"}

    # 동시 다중 탭 오픈 시 중복 서버 실행 방지 (15초 이내 락 파일 체크)
    if os.path.isfile(LOCK_FILE):
        try:
            age = time.time() - os.path.getmtime(LOCK_FILE)
            if age < 15:
                return {"ok": True, "status": "starting"}
        except OSError:
            pass

    try:
        with open(LOCK_FILE, "w", encoding="utf-8") as lf:
            lf.write(str(os.getpid()))
    except OSError:
        pass

    venv_python = os.path.join(SERVER_DIR, ".venv", "Scripts", "python.exe")
    python_exe = venv_python if os.path.isfile(venv_python) else sys.executable

    creationflags = 0
    if sys.platform == "win32":
        creationflags = (
            getattr(subprocess, "CREATE_NO_WINDOW", 0x08000000)
            | getattr(subprocess, "DETACHED_PROCESS", 0x00000008)
            | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0x00000200)
        )

    env = os.environ.copy()
    env["PYTHONUTF8"] = "1"
    env["PYTHONIOENCODING"] = "utf-8"

    # main.py가 RotatingFileHandler로 server.log를 직접 관리하므로 파일 락 충돌을 피하기 위해 DEVNULL 사용
    subprocess.Popen(
        [python_exe, MAIN_PY, "--compute-type", "int8", "--idle-timeout", "30"],
        cwd=SERVER_DIR,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        close_fds=True,
        creationflags=creationflags,
    )

    return {"ok": True, "status": "started"}


def main():
    while True:
        msg = read_native_message()
        if msg is None:
            break
        action = msg.get("action", "ensure_server")
        try:
            if action == "ensure_server":
                res = ensure_server_started()
                send_native_message(res)
            elif action == "ping":
                send_native_message({"ok": True, "healthy": is_server_healthy()})
            else:
                send_native_message({"ok": False, "error": f"Unknown action: {action}"})
        except Exception as err:
            send_native_message({"ok": False, "error": str(err)})


if __name__ == "__main__":
    main()
