#!/bin/zsh
set -eu
cd "${0:A:h}"
export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
exec python3 -u - <<'PY'
import errno
import os
import subprocess
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

requested = os.environ.get("CADKIT_PORT")
if requested:
    if not requested.isascii() or not requested.isdigit() or not 0 <= int(requested) <= 65535:
        raise SystemExit("CADKIT_PORTには0〜65535のポート番号を指定してください。")
    ports = [int(requested)]
else:
    ports = range(8765, 8785)

for port in ports:
    try:
        server = ThreadingHTTPServer(("127.0.0.1", port), SimpleHTTPRequestHandler)
        break
    except OSError as error:
        if error.errno != errno.EADDRINUSE:
            raise
else:
    message = f"指定のポート {requested} は使用中です。" if requested else "8765〜8784に空きポートがありません。"
    raise SystemExit("CadKitを起動できません。" + message)

with server:
    url = f"http://127.0.0.1:{server.server_port}/index.html"
    print(f"CadKit: {url}")
    print("終了するにはこの画面で Control+C")
    subprocess.run(["open", url], check=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
PY
