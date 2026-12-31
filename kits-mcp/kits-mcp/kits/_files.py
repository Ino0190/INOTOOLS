"""正本（.calc.json / catalog-data.js / スライドHTML など）を読む・書く共通部。

流儀:
- 絶対パスはコードに埋めない。相対パスは KITS_ROOT から解く。
  KITS_ROOT = 環境変数 KITS_ROOT か、無ければ server.py の親フォルダ（＝KiroProjects）。
- 書く道具は必ず控えを取ってから書く:
  同じフォルダに `<名前>_before_<YYYYMMDD-HHMMSS>.<拡張子>` を残す。
- 書き込みは KITS_ROOT の下だけ。資格情報フォルダ（~/.aws, ~/.ssh …）は読み書きともに拒む。
"""
from __future__ import annotations

import json
import os
import shutil
from datetime import datetime
from pathlib import Path

# kits/_files.py → parents[2] = KiroProjects（server.py の親フォルダ）
_DEFAULT_ROOT = Path(__file__).resolve().parents[2]

_BLOCKED = (".aws", ".ssh", ".gnupg", ".config/gcloud")


def kits_root() -> Path:
    return Path(os.environ.get("KITS_ROOT") or _DEFAULT_ROOT).resolve()


def _is_sensitive(p: Path) -> bool:
    home = Path.home().resolve()
    try:
        rel = p.resolve().relative_to(home)
    except ValueError:
        return False
    first = str(rel).split(os.sep)
    return any(str(rel).startswith(b) or first[0] == b.split("/")[0] for b in _BLOCKED)


def resolve(path: str) -> Path:
    """相対パスは KITS_ROOT から、絶対パスはそのまま。資格情報は拒む。"""
    p = Path(path)
    p = p if p.is_absolute() else (kits_root() / p)
    p = p.resolve()
    if _is_sensitive(p):
        raise PermissionError(f"資格情報フォルダには触れない: {path}")
    return p


def _under_root(p: Path) -> bool:
    try:
        p.resolve().relative_to(kits_root())
        return True
    except ValueError:
        return False


def read_text(path: str) -> str:
    return resolve(path).read_text(encoding="utf-8")


def read_json(path: str):
    return json.loads(read_text(path))


def read_bytes(path: str) -> bytes:
    return resolve(path).read_bytes()


def backup_name(p: Path) -> Path:
    ts = datetime.now().strftime("%Y%m%d-%H%M%S")
    name = p.name
    if "." in name:
        base, _, rest = name.partition(".")
        bn = f"{base}_before_{ts}.{rest}"
    else:
        bn = f"{name}_before_{ts}"
    return p.with_name(bn)


def backup_and_write(path: str, data, *, is_json: bool = False) -> dict:
    """控えを取ってから書く。戻り値に控えのパスと書いたバイト数。"""
    p = resolve(path)
    if not _under_root(p):
        raise PermissionError(f"書き込みは KITS_ROOT の下だけ: {p}")
    p.parent.mkdir(parents=True, exist_ok=True)
    backup = None
    if p.exists():
        backup = backup_name(p)
        shutil.copy2(p, backup)
    if is_json:
        text = json.dumps(data, ensure_ascii=False, indent=1)
        p.write_text(text, encoding="utf-8")
    elif isinstance(data, bytes):
        p.write_bytes(data)
        text = None
    else:
        text = str(data)
        p.write_text(text, encoding="utf-8")
    return {
        "path": str(p),
        "backup": str(backup) if backup else None,
        "bytes": p.stat().st_size,
    }
