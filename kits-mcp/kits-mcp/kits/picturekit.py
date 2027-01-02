"""picturekit の道具（12キットで唯一のサーバー型）。

キット本体（読むだけ・触らない）:
  PictureKit/picturekit.py … http.server の RAW 現像サーバー。127.0.0.1 のみ。
  .venv/bin/python picturekit.py で起動し、8765〜8784 のどれかで待つ。
  主な API（すべて 127.0.0.1）:
    GET  /api/status            … 生きているか（エンジン・カメラ一覧など）
    GET  /api/export-presets    … 書き出しプリセット
    POST /api/open?name=<名>    … 写真の中身を上げて開く → {token, recipe, width, height}
    POST /api/export            … settings(JSON＋token) を送り現像画像を受け取る
    POST /api/mask-outline      … 選択マスクの輪郭 SVG（maskIndex 指定）
正本: PictureKit/images/ の写真と、写真ごとの recipe（recipes/<sha256>.json・
      旧 images/<stem>-<指紋>.json）。非破壊補正・星(rating)・キーワード・クロップ。

道具:
  picturekit_library(query?, stars_min?, since?, camera?)   … 写真一覧（サーバー不要）
  picturekit_recipe(name)                                    … recipe を読む（サーバー不要）
  picturekit_set_recipe(name, patch)                         … recipe を部分更新（控え付き）
  picturekit_export(name, preset?, format?, long_edge?, quality?, out_path?)
  picturekit_outline_svg(name, out_path?)                    … マスク輪郭 → SVG

流儀: 外へ出さない（サーバーは 127.0.0.1 だけ）・書く時は控え・キット本体は読むだけ。
"""
from __future__ import annotations

import atexit
import hashlib
import json
import os
import re
import struct
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime
from pathlib import Path

from . import _files

PICTUREKIT = "PictureKit"
PORTS = range(8765, 8785)
ALLOWED_EXT = {".pef", ".dng", ".arw", ".jpg", ".jpeg", ".png", ".tif", ".tiff"}
_FMT_EXT = {"jpeg": "jpg", "jpg": "jpg", "png": "png",
            "tiff": "tif", "tiff16": "tif"}

_server_url = None       # いま使っているサーバーの URL
_spawned = None          # 自分が起こした Popen（利用者のものは None のまま）


# ── サーバーの面倒（0） ──────────────────────────────────────────────
def _pkdir() -> Path:
    return _files.resolve(PICTUREKIT)


def _status(url: str, timeout: float = 1.0):
    try:
        with urllib.request.urlopen(url + "/api/status", timeout=timeout) as r:
            if r.status == 200:
                return json.loads(r.read().decode("utf-8"))
    except (urllib.error.URLError, OSError, ValueError):
        return None
    return None


def _running_ports() -> set:
    return {p for p in PORTS
            if _status(f"http://127.0.0.1:{p}", timeout=0.4) is not None}


def _ensure_server() -> str:
    """/api/status が返るサーバーの URL を返す。無ければ自分で起こす。
    すでに利用者が開いているサーバーがあればそれを使い、止めない。"""
    global _server_url, _spawned
    if _server_url and _status(_server_url) is not None:
        return _server_url

    before = _running_ports()
    if before:                                   # 既に誰かが開いている → 使う
        _server_url = f"http://127.0.0.1:{min(before)}"
        return _server_url

    py = _pkdir() / ".venv" / "bin" / "python"
    if not py.exists():
        raise RuntimeError(f"PictureKit の venv が無い: {py}")
    env = {**os.environ, "BROWSER": "true"}       # ブラウザを開かせない
    _spawned = subprocess.Popen(
        [str(py), str(_pkdir() / "picturekit.py")],
        cwd=str(_pkdir()), env=env,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    atexit.register(_stop_server)
    deadline = time.time() + 45
    while time.time() < deadline:
        if _spawned.poll() is not None:
            raise RuntimeError("PictureKit サーバーが起動直後に終了した")
        new = _running_ports() - before          # 自分が足したポートだけ拾う
        if new:
            _server_url = f"http://127.0.0.1:{min(new)}"
            return _server_url
        time.sleep(0.5)
    raise RuntimeError("PictureKit サーバーが応答しない（/api/status 45秒待ち）")


def _stop_server():
    global _spawned
    if _spawned and _spawned.poll() is None:
        _spawned.terminate()
        try:
            _spawned.wait(timeout=5)
        except subprocess.TimeoutExpired:
            _spawned.kill()
    _spawned = None


# ── HTTP（127.0.0.1 のみ） ──────────────────────────────────────────
def _post(url: str, path_q: str, data: bytes, content_type: str,
          timeout: float = 300.0):
    req = urllib.request.Request(url + path_q, data=data, method="POST")
    req.add_header("Content-Type", content_type)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read(), dict(r.headers)
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8", "replace")
        try:
            msg = json.loads(body).get("error", body)
        except ValueError:
            msg = body
        raise RuntimeError(f"PictureKit {path_q}: {msg}") from e


def _post_json(url: str, path_q: str, obj, timeout: float = 300.0):
    status, body, _ = _post(url, path_q,
                            json.dumps(obj, ensure_ascii=False).encode("utf-8"),
                            "application/json", timeout)
    return json.loads(body.decode("utf-8"))


def _open_image(url: str, name: str):
    """写真の中身を上げて開く → {token, recipe, width, height, ...}。"""
    match = re.fullmatch(r"catalog:([0-9]+):([0-9a-f]{64})", name)
    if match:
        return _post_json(url, "/api/catalog/open", {"id": int(match[1]), "fingerprint": match[2]})
    img = _files.resolve(f"{PICTUREKIT}/images/{Path(name).name}")
    if not img.exists():
        raise FileNotFoundError(f"写真が無い: {img}")
    q = "/api/open?name=" + urllib.parse.quote(img.name)
    status, body, _ = _post(url, q, img.read_bytes(), "application/octet-stream")
    return json.loads(body.decode("utf-8"))


# ── recipe をファイルから直に読む（サーバー不要） ──────────────────────
def _recipe_paths(img: Path):
    data = img.read_bytes()
    fp2 = hashlib.sha256(data).hexdigest()
    fp1 = hashlib.sha256(data[:4 * 1024 * 1024]
                         + str(len(data)).encode()).hexdigest()[:32]
    images = img.parent
    stem = re.sub(r"[^\w.-]+", "_", img.stem)
    primary = images / "recipes" / f"{fp2}.json"
    legacy = images / f"{stem}-{fp1}.json"
    return primary, legacy, data


def _load_recipe(img: Path):
    primary, legacy, _ = _recipe_paths(img)
    src = primary if primary.exists() else (legacy if legacy.exists() else None)
    if src is None:
        return None, None
    try:
        return json.loads(src.read_text(encoding="utf-8")), src
    except (OSError, ValueError):
        return None, src


# ── stdlib だけの EXIF 読み（機種・撮影日。PIL は kits-mcp venv に無い） ──
_TYPE_SIZE = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8,
              11: 4, 12: 8}


def _tiff_fields(data: bytes, base: int):
    """TIFF（DNG/TIF、JPEG 内 Exif も）から 機種(0x0110)・撮影日時 を拾う。"""
    model = dt = dto = ""
    try:
        bo = data[base:base + 2]
        endian = "<" if bo == b"II" else ">" if bo == b"MM" else None
        if endian is None:
            return "", ""
        (ifd0,) = struct.unpack_from(endian + "I", data, base + 4)
        exif_ptr = 0

        def walk(offset):
            nonlocal model, dt, dto, exif_ptr
            if offset <= 0 or base + offset + 2 > len(data):
                return 0
            (count,) = struct.unpack_from(endian + "H", data, base + offset)
            p = base + offset + 2
            for _ in range(count):
                if p + 12 > len(data):
                    break
                tag, typ, cnt = struct.unpack_from(endian + "HHI", data, p)
                size = _TYPE_SIZE.get(typ, 1) * cnt
                voff = p + 8 if size <= 4 else \
                    base + struct.unpack_from(endian + "I", data, p + 8)[0]
                if typ == 2 and tag in (0x0110, 0x0132, 0x9003, 0x9004) \
                        and 0 <= voff <= len(data):
                    s = data[voff:voff + cnt].split(b"\x00", 1)[0] \
                        .decode("ascii", "replace").strip()
                    if tag == 0x0110:
                        model = s
                    elif tag == 0x0132:
                        dt = s
                    elif tag == 0x9003:
                        dto = s
                elif tag == 0x8769 and 0 <= voff + 4 <= len(data):
                    exif_ptr = struct.unpack_from(endian + "I", data, voff)[0]
                p += 12
            return 0
        walk(ifd0)
        if exif_ptr:
            walk(exif_ptr)
    except (struct.error, IndexError, ValueError):
        pass
    return model, (dto or dt)


def _exif(data: bytes, suffix: str):
    try:
        if suffix in (".jpg", ".jpeg") and data[:2] == b"\xff\xd8":
            i = 2
            while i + 4 < len(data):
                if data[i] != 0xFF:
                    break
                marker = data[i + 1]
                if marker in (0xDA, 0xD9):
                    break
                (seglen,) = struct.unpack_from(">H", data, i + 2)
                if marker == 0xE1 and data[i + 4:i + 10] == b"Exif\x00\x00":
                    return _tiff_fields(data[i + 4:i + 2 + seglen], 6)
                i += 2 + seglen
            return "", ""
        if data[:2] in (b"II", b"MM"):            # TIFF / DNG / PEF
            return _tiff_fields(data, 0)
    except (struct.error, IndexError):
        pass
    return "", ""


def _norm_date(s: str) -> str:
    """'YYYY:MM:DD HH:MM:SS' → 'YYYY-MM-DD'。読めなければ空。"""
    m = re.match(r"\s*(\d{4})[:\-](\d{2})[:\-](\d{2})", s or "")
    return f"{m.group(1)}-{m.group(2)}-{m.group(3)}" if m else ""


# ── 出力画像の寸法を stdlib で読む（返り値用） ─────────────────────────
def _img_dims(data: bytes):
    try:
        if data[:8] == b"\x89PNG\r\n\x1a\n":
            w, h = struct.unpack_from(">II", data, 16)
            return int(w), int(h)
        if data[:2] == b"\xff\xd8":               # JPEG: SOF マーカー
            i = 2
            while i + 9 < len(data):
                if data[i] != 0xFF:
                    i += 1
                    continue
                marker = data[i + 1]
                if marker in (0xD8, 0xD9) or 0xD0 <= marker <= 0xD7:
                    i += 2
                    continue
                (seglen,) = struct.unpack_from(">H", data, i + 2)
                if 0xC0 <= marker <= 0xCF and marker not in (0xC4, 0xC8, 0xCC):
                    h, w = struct.unpack_from(">HH", data, i + 5)
                    return int(w), int(h)
                i += 2 + seglen
        if data[:2] in (b"II", b"MM"):            # TIFF
            endian = "<" if data[:2] == b"II" else ">"
            (ifd,) = struct.unpack_from(endian + "I", data, 4)
            (count,) = struct.unpack_from(endian + "H", data, ifd)
            w = h = 0
            p = ifd + 2
            for _ in range(count):
                tag, typ, _cnt = struct.unpack_from(endian + "HHI", data, p)
                val = struct.unpack_from(endian + "I", data, p + 8)[0]
                if typ == 3:
                    val = struct.unpack_from(endian + "H", data, p + 8)[0]
                if tag == 0x0100:
                    w = val
                elif tag == 0x0101:
                    h = val
                p += 12
            return int(w), int(h)
    except (struct.error, IndexError):
        pass
    return 0, 0


# ── 道具 ────────────────────────────────────────────────────────────
def register(mcp):

    @mcp.tool()
    def picturekit_catalog(query: str = "", folder: int = 0, stars_min: int = 0,
                           pick: str = "all", offset: int = 0, keyword: str = "", collection: str = "") -> dict:
        """PictureKitの登録フォルダを横断検索。folderは返りのfoldersのID、0で全体。pickはall/pick（採用）/reject（見送り）/空文字（未判定）。
        keywordはキーワードの完全一致。collectionsには保存済みの検索名と条件が入る。collectionでその条件を再評価する。
        撮影日時順で最大100枚。返りのphotos[].refをこの順でpicturekit_to_slideのnamesに渡せる。"""
        if not 0 <= stars_min <= 5 or pick not in ("all", "pick", "reject", "") or offset < 0:
            raise ValueError("星・採否・offsetを確認してください")
        if collection and (query or folder or stars_min or pick != "all" or keyword):
            raise ValueError("保存済み検索はcollectionとoffsetで指定してください")
        result = _post_json(_ensure_server(), "/api/catalog/list", {"query":query, "folder":folder,
                            "min_stars":stars_min, "pick":pick, "offset":offset, "chronological":True, "keyword":keyword, "collection":collection})
        for photo in result["photos"]:
            digest = photo.pop("fingerprint")
            photo["ref"] = f"catalog:{photo['id']}:{digest}" if digest else None
        result["next_offset"] = offset+len(result["photos"]) if offset+len(result["photos"]) < result["count"] else None
        return result

    @mcp.tool()
    def picturekit_library(query: str = "", stars_min: int = 0,
                           since: str = "", camera: str = "") -> dict:
        """PictureKit/images/ の写真一覧（サーバー不要・ファイルを読むだけ）。

        recipe（recipes/<sha256>.json・旧 images/<stem>-<指紋>.json）から 星・
        キーワードを、EXIF から 機種・撮影日を拾う。recipe が無ければ名と更新日だけ。
        query=名/キーワードの部分一致・stars_min=星の下限・since='YYYY-MM-DD' 以降
        （撮影日が無ければ更新日で）・camera=機種の部分一致。
        """
        images = _files.resolve(f"{PICTUREKIT}/images")
        if not images.is_dir():
            raise FileNotFoundError(f"images フォルダが無い: {images}")
        q = query.strip().casefold()
        cam_q = camera.strip().casefold()
        items = []
        for f in sorted(images.iterdir()):
            if not f.is_file() or f.suffix.lower() not in ALLOWED_EXT:
                continue
            recipe, src = _load_recipe(f)
            stars = 0
            keywords = []
            if isinstance(recipe, dict):
                try:
                    stars = max(0, min(5, int(recipe.get("rating", 0) or 0)))
                except (TypeError, ValueError):
                    stars = 0
                kw = recipe.get("keywords")
                keywords = [str(x) for x in kw] if isinstance(kw, list) else []
            model, shot = _exif(f.read_bytes(), f.suffix.lower())
            shot_date = _norm_date(shot)
            mtime = datetime.fromtimestamp(f.stat().st_mtime)
            mod_date = mtime.strftime("%Y-%m-%d")
            eff_date = shot_date or mod_date      # since 判定に使う日

            if q and q not in f.name.casefold() \
                    and not any(q in k.casefold() for k in keywords):
                continue
            if stars < max(0, stars_min):
                continue
            if since and eff_date < since:
                continue
            if cam_q and cam_q not in model.casefold():
                continue
            items.append({
                "name": f.name,
                "size_bytes": f.stat().st_size,
                "stars": stars,
                "keywords": keywords,
                "camera": model,
                "shot_date": shot_date,
                "modified": mtime.strftime("%Y-%m-%d %H:%M:%S"),
                "has_recipe": src is not None,
            })
        return {"dir": str(images), "count": len(items), "items": items}

    @mcp.tool()
    def picturekit_recipe(name: str) -> dict:
        """その写真の recipe（補正値・星・キーワード・クロップ）を返す。サーバー不要。"""
        img = _files.resolve(f"{PICTUREKIT}/images/{Path(name).name}")
        if not img.exists():
            raise FileNotFoundError(f"写真が無い: {img}")
        recipe, src = _load_recipe(img)
        return {
            "name": img.name,
            "recipe_path": str(src) if src else None,
            "has_recipe": recipe is not None,
            "recipe": recipe,
        }

    @mcp.tool()
    def picturekit_set_recipe(name: str, patch: dict) -> dict:
        """recipe を部分更新（星・キーワード・補正値など）。控えを取って
        recipes/<sha256>.json へ書く（サーバーの /api/recipe が書く形と同じ）。"""
        if not isinstance(patch, dict) or not patch:
            raise ValueError("patch は空でない辞書で渡す（例 {\"rating\": 4}）")
        img = _files.resolve(f"{PICTUREKIT}/images/{Path(name).name}")
        if not img.exists():
            raise FileNotFoundError(f"写真が無い: {img}")
        primary, _legacy, _data = _recipe_paths(img)
        current, _src = _load_recipe(img)
        merged = dict(current) if isinstance(current, dict) else {}
        merged.update(patch)
        merged.pop("token", None)
        merged.pop("transient", None)
        merged.pop("viewport", None)
        if "rating" in merged:
            try:
                merged["rating"] = max(0, min(5, int(round(float(merged["rating"])))))
            except (TypeError, ValueError):
                merged["rating"] = 0
        if "keywords" in merged and not isinstance(merged["keywords"], list):
            merged["keywords"] = []
        merged.update({"pictureKit": 2, "pipeline": "libraw-linear-v1"})
        # recipes/ フォルダが無ければ _files が親を作る
        res = _files.backup_and_write(str(primary), merged, is_json=True)
        return {"name": img.name, "recipe_path": res["path"],
                "backup": res["backup"], "bytes": res["bytes"],
                "updated_keys": sorted(patch.keys())}

    @mcp.tool()
    def picturekit_export(name: str, preset: str = "", format: str = "jpeg",
                          long_edge: int = 0, quality: int = 0,
                          out_path: str = "") -> dict:
        """サーバーで現像して書き出す。保存した recipe を土台に、preset か
        format/long_edge/quality を上書きして /api/export を呼ぶ。
        返り: path・bytes・width・height。書き出し先が既存なら控えを取る。"""
        url = _ensure_server()
        opened = _open_image(url, name)
        settings = dict(opened.get("recipe") or {})
        for k in ("token", "transient", "viewport"):
            settings.pop(k, None)

        if preset:
            with urllib.request.urlopen(url + "/api/export-presets",
                                        timeout=10) as r:   # プリセットは GET
                presets = json.loads(r.read().decode("utf-8")).get("presets", [])
            pr = next((p for p in presets if p.get("name") == preset), None)
            if pr is None:
                names = [p.get("name") for p in presets]
                raise ValueError(f"preset『{preset}』が無い。ある preset: {names}")
            settings["exportFormat"] = pr.get("format", "jpeg")
            settings["exportSize"] = pr.get("size", 0)
            settings["quality"] = pr.get("quality", 92)
            settings["exportSharpen"] = bool(pr.get("sharpen"))

        fmt = (format or settings.get("exportFormat") or "jpeg").lower()
        if fmt not in _FMT_EXT:
            raise ValueError(f"format は jpeg/png/tiff/tiff16 のどれか（受理: {fmt}）")
        settings["exportFormat"] = fmt
        if long_edge:
            settings["exportSize"] = int(long_edge)
        if quality:
            settings["quality"] = int(quality)
        settings["token"] = opened["token"]

        status, body, _hdr = _post(url, "/api/export",
                                   json.dumps(settings, ensure_ascii=False)
                                   .encode("utf-8"), "application/json")
        ext = _FMT_EXT[fmt]
        out = out_path or f"kits-mcp/out/{Path(name).stem}_developed.{ext}"
        res = _files.backup_and_write(out, body)
        w, h = _img_dims(body)
        return {"path": res["path"], "backup": res["backup"],
                "bytes": res["bytes"], "format": fmt, "width": w, "height": h}

    @mcp.tool()
    def picturekit_outline_svg(name: str, out_path: str = "") -> dict:
        """選択マスクの輪郭を SVG に（BezierKit/CadKit に渡す用・/api/mask-outline）。
        マスクの無い写真では {masks: false, message: 'マスクなし'} を返す。"""
        url = _ensure_server()
        opened = _open_image(url, name)
        recipe = opened.get("recipe") or {}
        masks = recipe.get("masks")
        if not isinstance(masks, list) or not masks:
            return {"name": Path(name).name, "masks": False,
                    "message": "マスクなし"}
        idx = next((i for i, m in enumerate(masks)
                    if isinstance(m, dict) and m.get("enabled", True)), 0)
        settings = dict(recipe)
        for k in ("token", "transient", "viewport"):
            settings.pop(k, None)
        settings["token"] = opened["token"]
        settings["maskIndex"] = idx
        resp = _post_json(url, "/api/mask-outline", settings)
        svg = resp.get("svg", "")
        out = out_path or f"kits-mcp/out/{Path(name).stem}_mask.svg"
        res = _files.backup_and_write(out, svg)
        return {"path": res["path"], "backup": res["backup"],
                "masks": True, "mask_index": idx,
                "paths": resp.get("paths"), "points": resp.get("points")}


# ====================================================================
# つなぐ道具（2026-11-14）: スライド化・一覧・配色・自動補正
#   ・画像処理（一覧の並べ・主要色）は PIL が要るので PictureKit/.venv/bin/python を subprocess で使う
#     （kits-mcp の venv には PIL が無い・PictureKit 本体は読むだけ）
#   ・スライドは capturekit.py の部品（_tb・_image_div・_SLIDE_HEAD・_pptx_python・_pptx_render_png）を再利用
# ====================================================================
import subprocess as _sp2
from . import capturekit as _ck


def _pk_python() -> str:
    cand = _files.resolve(f"{PICTUREKIT}/.venv/bin/python")
    if cand.exists():
        return str(cand)
    raise RuntimeError("PictureKit/.venv が無い（PictureKit.command の案内どおり venv を作る）")


def _develop_small(url: str, name: str, long_edge: int, quality: int = 88) -> tuple[bytes, dict]:
    """recipe を土台に長辺 long_edge の JPEG を現像して返す（bytes, opened）。"""
    opened = _open_image(url, name)
    settings = dict(opened.get("recipe") or {})
    for k in ("token", "transient", "viewport"):
        settings.pop(k, None)
    settings.update({"exportFormat": "jpeg", "exportSize": int(long_edge), "quality": int(quality), "token": opened["token"]})
    try:
        _status, body, _hdr = _post(url, "/api/export", json.dumps(settings, ensure_ascii=False).encode("utf-8"), "application/json")
        return body, opened
    finally:
        _post_json(url, "/api/close", {"token": opened["token"]})


def _lib_items(query="", stars_min=0, since="", camera="") -> list:
    """picturekit_library と同じ絞り込み（道具の中から呼ぶ用）。"""
    images = _files.resolve(f"{PICTUREKIT}/images")
    out = []
    q, cq = query.strip().casefold(), camera.strip().casefold()
    for f in sorted(images.iterdir()):
        if not f.is_file() or f.suffix.lower() not in ALLOWED_EXT:
            continue
        recipe, _src = _load_recipe(f)
        stars, kws = 0, []
        if isinstance(recipe, dict):
            try:
                stars = max(0, min(5, int(recipe.get("rating", 0) or 0)))
            except (TypeError, ValueError):
                stars = 0
            kws = [str(x) for x in recipe.get("keywords", [])] if isinstance(recipe.get("keywords"), list) else []
        model, shot = _exif(f.read_bytes(), f.suffix.lower())
        shot_date = _norm_date(shot) or datetime.fromtimestamp(f.stat().st_mtime).strftime("%Y-%m-%d")
        if q and q not in f.name.casefold() and not any(q in k.casefold() for k in kws):
            continue
        if stars < max(0, int(stars_min or 0)):
            continue
        if since and shot_date < since:
            continue
        if cq and cq not in model.casefold():
            continue
        out.append({"name": f.name, "stars": stars, "keywords": kws, "camera": model, "shot_date": shot_date})
    return out


_SHEET_PY = r"""
import json, sys
from PIL import Image, ImageDraw, ImageFont
spec = json.load(open(sys.argv[1], encoding="utf-8"))
cols, cell, cap = spec["cols"], spec["cell"], 56
items = spec["items"]
rows = max(1, -(-len(items) // cols))
pad = 16
W = pad + cols * (cell + pad)
H = pad + rows * (cell + cap + pad)
im = Image.new("RGB", (W, H), "#fafafa")
d = ImageDraw.Draw(im)
def font(sz):
    for f in ("/System/Library/Fonts/ヒラギノ角ゴシック W4.ttc", "/System/Library/Fonts/Hiragino Sans GB.ttc", "/Library/Fonts/Arial Unicode.ttf"):
        try: return ImageFont.truetype(f, sz)
        except Exception: pass
    return ImageFont.load_default()
f1, f2 = font(15), font(13)
for i, it in enumerate(items):
    r, c = divmod(i, cols)
    x0 = pad + c * (cell + pad); y0 = pad + r * (cell + cap + pad)
    try:
        th = Image.open(it["thumb"]).convert("RGB")
        th.thumbnail((cell, cell))
        im.paste(th, (x0 + (cell - th.width) // 2, y0 + (cell - th.height) // 2))
    except Exception as e:
        d.rectangle([x0, y0, x0 + cell, y0 + cell], outline="#718096")
        d.text((x0 + 8, y0 + 8), "読めない", fill="#c62828", font=f2)
    name = it["name"] if len(it["name"]) <= 22 else it["name"][:21] + "…"
    d.text((x0, y0 + cell + 6), name, fill="#121212", font=f1)
    stars = "★" * it["stars"] + "☆" * (5 - it["stars"])
    d.text((x0, y0 + cell + 28), stars + "  " + (it.get("shot_date") or "") + ("  " + it["camera"] if it.get("camera") else ""), fill="#5e5e5e", font=f2)
im.save(spec["out"])
print(json.dumps({"width": W, "height": H, "count": len(items)}))
"""

_PALETTE_PY = r"""
import json, sys
from PIL import Image
spec = json.load(open(sys.argv[1], encoding="utf-8"))
im = Image.open(spec["src"]).convert("RGB")
im.thumbnail((320, 320))
n = int(spec["n"])
q = im.quantize(colors=max(n * 2, 8), method=Image.Quantize.MEDIANCUT)
pal = q.getpalette()[: 256 * 3]
counts = sorted(q.getcolors(), reverse=True)  # [(count, index)]
cols = []
for cnt, idx in counts:
    r, g, b = pal[idx * 3: idx * 3 + 3]
    # ほぼ同じ色（距離 40 未満）はまとめる
    if any((r - c[1]) ** 2 + (g - c[2]) ** 2 + (b - c[3]) ** 2 < 40 ** 2 for c in cols):
        continue
    cols.append((cnt, r, g, b))
    if len(cols) >= n:
        break
total = sum(c[0] for c in cols) or 1
out = [{"hex": "#%02x%02x%02x" % (r, g, b), "share": round(c / total, 3), "rgb": [r, g, b]} for c, r, g, b in cols]
# 明るさ順の見本 SVG（BezierKit の配色差し替えは明るさ順に当てる）
by_l = sorted(out, key=lambda o: 0.2126 * o["rgb"][0] + 0.7152 * o["rgb"][1] + 0.0722 * o["rgb"][2])
sw = 80
svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %d 120" width="%d" height="120">' % (sw * len(by_l), sw * len(by_l))
for i, o in enumerate(by_l):
    svg += '<rect x="%d" y="0" width="%d" height="90" fill="%s"/>' % (i * sw, sw, o["hex"])
    svg += '<text x="%d" y="110" font-size="13" font-family="Meiryo UI, sans-serif" fill="#121212">%s</text>' % (i * sw + 6, o["hex"])
svg += "</svg>"
open(spec["out_svg"], "w", encoding="utf-8").write(svg)
print(json.dumps({"colors": out, "by_lightness": [o["hex"] for o in by_l]}))
"""


def _run_pk(script: str, spec: dict) -> dict:
    tmp = _files.resolve("kits-mcp/out/_pk_spec.json")
    tmp.write_text(json.dumps(spec, ensure_ascii=False), encoding="utf-8")
    proc = _sp2.run([_pk_python(), "-c", script, str(tmp)], capture_output=True, text=True, timeout=300)
    if proc.returncode != 0:
        raise RuntimeError("PictureKit venv の画像処理に失敗: " + proc.stderr[-500:])
    return json.loads(proc.stdout.strip().splitlines()[-1])


def register_connect(mcp):
    @mcp.tool()
    def picturekit_to_slide(names: list, title: str = "", note: str = "", long_edge: int = 1600, out_path: str = "") -> dict:
        """namesは写真名またはpicturekit_catalogのref。指定順に写真を現像して SlideKit の型で 1枚/写真 の PPTX にする（slide-guard 停止0 の基準）。
        題は title か写真名、注は note か「撮影日・機種・★」。写真は 1152×500 に縦横比を保って収める。
        現像は recipe を土台に JPEG 長辺 long_edge（既定1600）。返り: path・bytes・slides・html_path・files・guard。"""
        if isinstance(names, str):
            names = [names]
        if not names:
            raise ValueError("names が空")
        url = _ensure_server()
        lib = {it["name"]: it for it in _lib_items()} if any(not n.startswith("catalog:") for n in names) else {}
        stem = re.sub(r"[^\w\-]+", "_", str(title or Path(names[0]).stem))[:40] or "photos"
        outp = _files.resolve(out_path) if out_path else _files.resolve(f"kits-mcp/out/{stem}.pptx")
        html_path = str(outp.with_suffix(".slides.html"))
        html_dir = str(Path(html_path).parent)
        body, files = "", []
        for i, nm in enumerate(names):
            nm = Path(nm).name
            reference = nm
            jpg, opened = _develop_small(url, reference, long_edge, 90)
            nm = opened["name"]
            suffix = "_" + reference.split(":")[1] if reference.startswith("catalog:") else ""
            img_path = _files.resolve(f"kits-mcp/out/_slide_{Path(nm).stem}{suffix}.jpg")
            _files.backup_and_write(str(img_path), jpg)
            w, h = _img_dims(jpg)
            meta = lib.get(nm, {}) if not reference.startswith("catalog:") else {
                "shot_date": opened.get("info", {}).get("date"), "camera": opened.get("model"),
                "stars": (opened.get("recipe") or {}).get("rating")}
            ttl = title if (title and len(names) == 1) else (f"{title}（{i+1}/{len(names)}）" if title else Path(nm).stem)
            nt = note or " ・ ".join([x for x in (meta.get("shot_date", ""), meta.get("camera", ""),
                                               ("★" * meta["stars"]) if meta.get("stars") else "") if x])
            s = _ck._tb(64, 44, 1152, 44, 28, _ck._esc(ttl), "#183251", True)
            if nt:
                s += _ck._tb(64, 96, 1152, 30, 22, _ck._esc(nt), "#21537f")
            s += _ck._image_div(img_path, html_dir, w, h)
            s += _ck._tb(64, 668, 1152, 24, 15, f"※ PictureKit で現像（{_ck._esc(nm)}）", "#718096")
            body += (f"<!-- SLIDE: {_ck._esc(ttl)} [CUSTOM: 写真] -->\n"
                     f'<div class="slide" data-bg="#fafafa" style="background:#fafafa">\n{s}</div>\n<!-- /SLIDE -->\n\n')
            files.append(nm)
        html = _ck._SLIDE_HEAD % {"title": _ck._esc(title or stem)} + body + "</body>\n</html>\n"
        _files.backup_and_write(html_path, html)
        backup = None
        if outp.exists():
            backup = _files.backup_and_write(str(outp), outp.read_bytes()).get("backup")
        proc = _sp2.run([_ck._pptx_python(), str(_files.resolve(f"{_ck.SLIDEKIT}/html_to_pptx.py")), html_path, "-o", str(outp)],
                        capture_output=True, text=True, timeout=600, cwd=str(_files.resolve(_ck.SLIDEKIT)))
        log = proc.stdout + proc.stderr
        if proc.returncode != 0 or not outp.exists():
            raise RuntimeError("html_to_pptx 失敗: " + log[-600:])
        stop = sum(1 for ln in log.splitlines() if "🚨" in ln and "slide-guard" in ln)
        warn = sum(1 for ln in log.splitlines() if "⚠" in ln and "slide-guard" in ln)
        return {"path": str(outp), "bytes": outp.stat().st_size, "backup": backup, "slides": len(files),
                "html_path": html_path, "files": files, "guard": {"stop": stop, "warn": warn}}

    @mcp.tool()
    def picturekit_contact_sheet(query: str = "", stars_min: int = 0, since: str = "", camera: str = "",
                                 cols: int = 4, cell: int = 320, limit: int = 24, out_path: str = "") -> dict:
        """絞り込んだ写真（picturekit_library と同じ条件）をサムネイルの一覧 PNG に並べる（名・★・撮影日・機種を下に）。
        中身を見比べて選ぶ用。各写真は recipe を土台に長辺 cell で現像。返り: path・count・width・height・items。"""
        items = _lib_items(query, stars_min, since, camera)[: max(1, int(limit))]
        if not items:
            return {"count": 0, "path": None, "items": []}
        url = _ensure_server()
        for it in items:
            jpg, _o = _develop_small(url, it["name"], int(cell), 85)
            tp = _files.resolve(f"kits-mcp/out/_thumb_{Path(it['name']).stem}.jpg")
            tp.write_bytes(jpg)
            it["thumb"] = str(tp)
        out = _files.resolve(out_path) if out_path else _files.resolve("kits-mcp/out/picturekit_contact_sheet.png")
        backup = None
        if out.exists():
            backup = _files.backup_and_write(str(out), out.read_bytes()).get("backup")
        res = _run_pk(_SHEET_PY, {"cols": int(cols), "cell": int(cell), "items": items, "out": str(out)})
        for it in items:
            it.pop("thumb", None)
        return {"path": str(out), "backup": backup, "count": res["count"], "width": res["width"], "height": res["height"], "items": items}

    @mcp.tool()
    def picturekit_palette(name: str, n: int = 6, out_path: str = "") -> dict:
        """写真の主要色を n 色抜く（現像後の長辺 320 を MEDIANCUT で量子化・近い色はまとめる）。
        返り: colors[{hex, share, rgb}]（多い順）・by_lightness（明るさ順の hex。bezierkit_recolor の palette にそのまま渡せる）・svg_path（見本）。"""
        url = _ensure_server()
        jpg, _o = _develop_small(url, Path(name).name, 320, 90)
        src = _files.resolve(f"kits-mcp/out/_pal_{Path(name).stem}.jpg")
        src.write_bytes(jpg)
        out_svg = _files.resolve(out_path) if out_path else _files.resolve(f"kits-mcp/out/{Path(name).stem}_palette.svg")
        res = _run_pk(_PALETTE_PY, {"src": str(src), "n": max(2, min(12, int(n))), "out_svg": str(out_svg)})
        return {"name": Path(name).name, "colors": res["colors"], "by_lightness": res["by_lightness"], "svg_path": str(out_svg)}

    @mcp.tool()
    def picturekit_auto(names: list, write: bool = True) -> dict:
        """自動補正（/api/auto。ヒストグラム駆動で露出・ハイライト・シャドウ・白黒レベル・コントラストを解く）を
        写真ごとに計算し、write=true なら recipe に控え付きで書く（星・キーワード・切り抜き・プロファイルはそのまま）。
        返り: results[{name, auto:{...}, recipe_path?, backup?}]。"""
        if isinstance(names, str):
            names = [names]
        url = _ensure_server()
        results = []
        for nm in names:
            nm = Path(nm).name
            opened = _open_image(url, nm)
            settings = dict(opened.get("recipe") or {})
            for k in ("token", "transient", "viewport"):
                settings.pop(k, None)
            settings["token"] = opened["token"]
            auto = _post_json(url, "/api/auto", settings)
            auto = {k: v for k, v in (auto or {}).items() if k not in ("token", "transient", "viewport")}
            row = {"name": nm, "auto": auto}
            if write and auto:
                img = _files.resolve(f"{PICTUREKIT}/images/{nm}")
                primary, _legacy, _data = _recipe_paths(img)
                current, _src = _load_recipe(img)
                merged = dict(current) if isinstance(current, dict) else {}
                merged.update(auto)
                merged.update({"pictureKit": 2, "pipeline": "libraw-linear-v1"})
                wr = _files.backup_and_write(str(primary), merged, is_json=True)
                row.update({"recipe_path": wr["path"], "backup": wr["backup"]})
            results.append(row)
        return {"count": len(results), "results": results}


_register_base_pk = register


def register(mcp):  # noqa: F811
    _register_base_pk(mcp)
    register_connect(mcp)

