#!/bin/zsh
set -eu
kit_dir=${0:A:h}
local_python="$kit_dir/.venv/bin/python"
imports='import rawpy, numpy, PIL.Image, lensfunpy, tifffile'

if [[ -x "$local_python" ]] && "$local_python" -c "$imports" >/dev/null 2>&1; then
  exec "$local_python" "$kit_dir/picturekit.py"
fi

# 個人版のフォルダをコピー・移動しても使えるように、環境はMac側に置く。
runtime="$HOME/Library/Application Support/PictureKit"
python="$runtime/venv/bin/python"
mkdir -p "$runtime"
zmodload zsh/system
: >> "$runtime/setup.lock"
zsystem flock -f setup_fd "$runtime/setup.lock"

if [[ ! -x "$python" ]]; then
  export PATH="$PATH:/opt/homebrew/bin:/usr/local/bin"
  base_python=''
  for candidate in python3 python3.14 python3.13 python3.12; do
    if command -v "$candidate" >/dev/null && "$candidate" -c 'import sys; sys.exit(sys.version_info < (3, 12))' 2>/dev/null; then
      base_python="$candidate"
      break
    fi
  done
  if [[ -z "$base_python" ]]; then
    print -u2 'PictureKitの初回準備にはPython 3.12以降が必要です。インストール後にもう一度開いてください。'
    exit 1
  fi
  "$base_python" -m venv "$runtime/venv"
fi

if ! cmp -s "$kit_dir/requirements.txt" "$runtime/requirements-installed.txt" ||
   ! "$python" -c "$imports" >/dev/null 2>&1; then
  print 'PictureKitの画像処理ライブラリを準備しています。'
  "$python" -m pip --disable-pip-version-check install -r "$kit_dir/requirements.txt"
  "$python" -c "$imports"
  cp "$kit_dir/requirements.txt" "$runtime/requirements-installed.txt"
fi
zsystem flock -u "$setup_fd"
exec "$python" "$kit_dir/picturekit.py"
