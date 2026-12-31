"""headless Chrome を1つ立てて CDP で呼ぶ共通部。

接続・フレーム処理は BezierKit/cdp-check.py と CadKit/cdp-run.py の接続部を1本にまとめたもの
（元のファイルは触っていない）。流儀:
- Chrome は道具ごとに立てず、サーバーが1つを持ち回る。
- ポート固定・`--mute-audio`・`--allow-file-access-from-files`・`--headless=new`。
- 5分使わなければ自動で閉じる。キットのページを開き直すのはキットが変わった時だけ。
- localhost の Chrome とローカルファイルにしか触らない（外へは出ない）。
"""
from __future__ import annotations

import base64
import json
import os
import socket
import struct
import subprocess
import threading
import time
import urllib.request
from contextlib import contextmanager
from urllib.parse import urlparse

CHROME = os.environ.get(
    "KITS_MCP_CHROME",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
)
PORT = int(os.environ.get("KITS_MCP_CDP_PORT", "9256"))
PROFILE_DIR = f"/tmp/kits-mcp-chrome-{PORT}"
IDLE_CLOSE_SEC = int(os.environ.get("KITS_MCP_IDLE_SEC", "300"))  # 5分


def _exact(sock, size):
    data = b""
    while len(data) < size:
        part = sock.recv(size - len(data))
        if not part:
            raise EOFError("closed")
        data += part
    return data


def _send_frame(sock, obj):
    data = json.dumps(obj).encode()
    mask = os.urandom(4)
    size = len(data)
    if size < 126:
        head = bytes([0x81, 0x80 | size])
    elif size < 65536:
        head = bytes([0x81, 0xFE]) + struct.pack("!H", size)
    else:
        head = bytes([0x81, 0xFF]) + struct.pack("!Q", size)
    sock.sendall(head + mask + bytes(v ^ mask[i % 4] for i, v in enumerate(data)))


def _recv_frame(sock):
    first, second = _exact(sock, 2)
    opcode, size = first & 0x0F, second & 0x7F
    if size == 126:
        size = struct.unpack("!H", _exact(sock, 2))[0]
    elif size == 127:
        size = struct.unpack("!Q", _exact(sock, 8))[0]
    if second & 0x80:
        mask = _exact(sock, 4)
        return opcode, bytes(v ^ mask[i % 4] for i, v in enumerate(_exact(sock, size)))
    return opcode, _exact(sock, size)


class _Chrome:
    """1つの headless Chrome を持ち回る。スレッド安全（1度に1操作）。"""

    def __init__(self):
        self._lock = threading.RLock()
        self._proc = None
        self._sock = None
        self._page = None
        self._msg_id = 0
        self._last_used = 0.0
        self._watch = None

    # ---- 起動・接続 ----
    def _alive(self) -> bool:
        if not self._proc or self._proc.poll() is not None:
            return False
        try:
            urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json", timeout=1)
            return True
        except Exception:
            return False

    def _launch(self):
        subprocess.run(["pkill", "-f", PROFILE_DIR], capture_output=True)
        time.sleep(0.3)
        self._proc = subprocess.Popen(
            [
                CHROME, "--headless=new", f"--remote-debugging-port={PORT}",
                "--mute-audio", "--allow-file-access-from-files",
                f"--user-data-dir={PROFILE_DIR}", "--no-first-run",
                "--window-size=1500,1000", "--hide-scrollbars", "about:blank",
            ],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            start_new_session=True,
        )
        self._page = None

    def _connect(self):
        deadline = time.time() + 20
        ws = None
        while time.time() < deadline:
            try:
                targets = json.load(urllib.request.urlopen(f"http://127.0.0.1:{PORT}/json", timeout=3))
                ws = next(t["webSocketDebuggerUrl"] for t in targets if t["type"] == "page")
                break
            except Exception:
                time.sleep(0.3)
        if not ws:
            raise RuntimeError("CDP に接続できない")
        p = urlparse(ws)
        sock = socket.create_connection((p.hostname, p.port), timeout=10)
        key = base64.b64encode(os.urandom(16)).decode()
        sock.sendall(
            (f"GET {p.path} HTTP/1.1\r\nHost: {p.netloc}\r\nUpgrade: websocket\r\n"
             f"Connection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
             f"Sec-WebSocket-Version: 13\r\n\r\n").encode()
        )
        resp = b""
        while b"\r\n\r\n" not in resp:
            resp += sock.recv(4096)
        if b" 101 " not in resp.split(b"\r\n", 1)[0]:
            raise RuntimeError(resp.decode(errors="ignore"))
        sock.settimeout(600)
        self._sock = sock
        self._call("Runtime.enable")
        self._call("Page.enable")

    def _ensure(self):
        if not self._alive():
            self._launch()
            self._connect()
        self._arm_watchdog()

    # ---- 低レベル呼び出し ----
    def _call(self, method, params=None, timeout=180):
        self._msg_id += 1
        mid = self._msg_id
        _send_frame(self._sock, {"id": mid, "method": method, "params": params or {}})
        deadline = time.time() + timeout
        while time.time() < deadline:
            opcode, raw = _recv_frame(self._sock)
            if opcode != 1:
                continue
            m = json.loads(raw)
            if m.get("id") == mid:
                return m.get("result", {})
        raise TimeoutError(method)

    def _eval(self, expr, await_promise=False, timeout=180):
        r = self._call(
            "Runtime.evaluate",
            {"expression": expr, "returnByValue": True, "awaitPromise": await_promise},
            timeout,
        )
        if "exceptionDetails" in r:
            raise RuntimeError(json.dumps(r["exceptionDetails"])[:800])
        return r.get("result", {}).get("value")

    # ---- 公開 ----
    @contextmanager
    def session(self):
        """Keep the shared page from being navigated between dependent CDP calls."""
        with self._lock:
            yield

    def open(self, page_url, ready_expr=None, ready_timeout=180):
        """キットのページを開く（開いているキットが同じなら開き直さない）。"""
        with self._lock:
            self._ensure()
            if self._page != page_url:
                self._call("Page.navigate", {"url": "about:blank"})
                time.sleep(0.2)
                self._call("Page.navigate", {"url": page_url})
                self._page = page_url
                if ready_expr:
                    deadline = time.time() + ready_timeout
                    last = None
                    while time.time() < deadline:
                        try:
                            if self._eval(ready_expr):
                                break
                        except Exception as e:
                            last = e
                        time.sleep(0.3)
                    else:
                        raise TimeoutError(f"ページの準備が整わない: {page_url} ({last})")
            self._last_used = time.time()

    def ev(self, expr, await_promise=False, timeout=180):
        with self._lock:
            self._last_used = time.time()
            return self._eval(expr, await_promise, timeout)

    def ev_if_open(self, expr):
        """Inspect a live document without starting Chrome or navigating."""
        with self._lock:
            if self._page and self._alive():
                return self._eval(expr)
            return None

    def call(self, method, params=None, timeout=180):
        with self._lock:
            self._last_used = time.time()
            return self._call(method, params, timeout)

    # ---- 5分で閉じる番犬 ----
    def _arm_watchdog(self):
        if self._watch and self._watch.is_alive():
            return

        def loop():
            while True:
                time.sleep(30)
                with self._lock:
                    if not self._proc or self._proc.poll() is not None:
                        return
                    if time.time() - self._last_used > IDLE_CLOSE_SEC:
                        self.shutdown()
                        return

        self._watch = threading.Thread(target=loop, daemon=True)
        self._watch.start()

    def shutdown(self):
        try:
            if self._sock:
                self._sock.close()
        except Exception:
            pass
        self._sock = None
        self._page = None
        if self._proc and self._proc.poll() is None:
            try:
                self._proc.terminate()
            except Exception:
                pass
        subprocess.run(["pkill", "-f", PROFILE_DIR], capture_output=True)
        self._proc = None


POOL = _Chrome()


def file_url(rel_path, query="", frag=""):
    from ._files import resolve

    url = "file://" + str(resolve(rel_path))
    if query:
        url += "?" + query
    if frag:
        url += "#" + frag
    return url
