"""CaptureKit の道具（Chrome 不要）。

正本の形式: CaptureKit/catalog-data.js = `window.CATALOG={updated, base, items:[{file,date,time,kind,size,w,h,tags,group,note}]}`

道具:
  capturekit_catalog(query?, since?, snagit_only?, limit?)  … 条件に合う項目を返す
"""
from __future__ import annotations

import json

from . import _files

CATALOG = "CaptureKit/catalog-data.js"


def _load(path: str = CATALOG):
    text = _files.read_text(path)
    # `window.CATALOG = {...};` の中身だけ取り出す
    body = text.split("=", 1)[1].strip()
    if body.endswith(";"):
        body = body[:-1]
    return json.loads(body)


def register(mcp):
    @mcp.tool()
    def capturekit_catalog(query: str = "", since: str = "", snagit_only: bool = False,
                           limit: int = 50) -> dict:
        """CaptureKit の記録（catalog-data.js）から、条件に合う画像・動画を返す。
        query=ファイル名/メモ/タグ/OCR文字の部分一致、since='YYYY-MM-DD' 以降、snagit_only=snagit タグのみ。"""
        cat = _load()
        items = cat.get("items", [])
        q = query.lower()
        out = []
        for it in items:
            if snagit_only and "snagit" not in (it.get("tags") or []):
                continue
            if since and (it.get("date") or "") < since:
                continue
            if q:
                hay = " ".join([
                    str(it.get("file", "")), str(it.get("note", "")),
                    str(it.get("ocr", "")),
                    " ".join(it.get("tags") or []), str(it.get("group", "")),
                ]).lower()
                if q not in hay:
                    continue
            out.append(it)
        out.sort(key=lambda x: (x.get("date", ""), x.get("time", "")), reverse=True)
        return {
            "updated": cat.get("updated"),
            "base": cat.get("base"),
            "total": len(items),
            "matched": len(out),
            "items": out[:limit],
        }


# ====================================================================
# 書き戻し＋スライド化（2026-11-14）: catalog-data.js にタグ/メモを足す道具と、
# 画像を SlideKit の型で PPTX にする道具。dashboardkit.py の register_pptx と同じ末尾ブロック方式。
#   ・書き戻しは scan.js 80行と同じ形（window.CATALOG= + JSON.stringify(data,null,1) + ;\n・ensure_ascii=False）で控え付き
#   ・スライドは slide-guard 停止0 の基準（許容色65色・data-font-size≥15px・許可クラスのみ）
# ====================================================================
import os as _os
import re as _re
import shutil as _shutil
import subprocess as _sp
from pathlib import Path as _Path

SLIDEKIT = "SlideKit"


def _dump_catalog(data: dict) -> str:
    """scan.js 80行と同じ書き方: window.CATALOG= + JSON.stringify(data,null,1) + ;\\n"""
    return "window.CATALOG=" + json.dumps(data, ensure_ascii=False, indent=1) + ";\n"


def _norm_file(f: str) -> str:
    """先頭の CaptureKit/ を落として catalog の file と同じ形にする。"""
    f = (f or "").strip()
    if f.startswith("CaptureKit/"):
        f = f[len("CaptureKit/"):]
    return f


def _esc(s) -> str:
    return str(s or "").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _tb(x, y, w, h, fs, text, color="#121212", bold=False) -> str:
    st = f"left:{x}px;top:{y}px;width:{w}px;height:{h}px;font-size:{fs}px;{'font-weight:700;' if bold else ''}color:{color}"
    return (f'  <div class="tb" data-x="{x}" data-y="{y}" data-w="{w}" data-h="{h}" data-font-size="{fs}" '
            f'{"data-bold=\"1\" " if bold else ""}data-color="{color}" style="{st}">{text}</div>\n')


_SLIDE_HEAD = """<!DOCTYPE html>
<html lang="ja" data-palette="custom" data-structure="off">
<head><meta charset="utf-8"><title>%(title)s</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Meiryo UI','Yu Gothic','Noto Sans JP',sans-serif;background:#3a4756;display:flex;flex-direction:column;align-items:center;padding:20px 0 60px}
.slide{width:1280px;height:720px;position:relative;overflow:hidden;margin:12px 0;background:#fafafa}
.tb{position:absolute;overflow:hidden;line-height:1.5}
</style></head>
<body>
"""


def _note_head(note: str) -> str:
    """note の前半を題に。最初の — か （ か 。 までを使う（無ければ先頭40字）。"""
    s = str(note or "").strip()
    if not s:
        return ""
    for sep in ("—", "（", "。", " - "):
        if sep in s:
            s = s.split(sep, 1)[0].strip()
            break
    return s[:40]


def _image_div(abs_img: _Path, html_dir: str, nw, nh) -> str:
    """64,150 から 1152x500 に縦横比を保って収め中央寄せ（拡大はしない）。
    add_image は img の親 div の data-x/y/w/h を読むので、同座標の div で包む。"""
    FW, FH, OX, OY = 1152, 500, 64, 150
    w = float(nw) if nw else FW
    h = float(nh) if nh else FH
    sc = min(FW / w, FH / h, 1.0)  # 元が小さければ実寸（拡大しない）
    dw, dh = max(1, round(w * sc)), max(1, round(h * sc))
    x = OX + (FW - dw) // 2
    y = OY + (FH - dh) // 2
    rel = _os.path.relpath(str(abs_img), html_dir)
    return (f'  <div data-x="{x}" data-y="{y}" data-w="{dw}" data-h="{dh}" '
            f'style="position:absolute;left:{x}px;top:{y}px;width:{dw}px;height:{dh}px">'
            f'<img src="{_esc(rel)}" style="position:absolute;left:0;top:0;width:100%;height:100%"></div>\n')


def _capture_slide(item: dict, abs_img: _Path, html_dir: str, title: str, note: str) -> str:
    """画像1枚を 1 スライドに（型 [CUSTOM: 画面の記録]）。"""
    ttl = title or _note_head(item.get("note")) or _os.path.basename(item.get("file", ""))
    if note:
        nt = note
    else:
        d = (item.get("date") or "").strip()
        t = (item.get("time") or "").strip()
        app = (item.get("app") or "").strip()
        nt = (d + " " + t).strip()
        if app:
            nt = (nt + "・" + app).strip("・ ")
    body = _tb(64, 44, 1152, 44, 28, _esc(ttl), "#183251", True)
    if nt:
        body += _tb(64, 96, 1152, 30, 19, _esc(nt), "#21537f")
    body += _image_div(abs_img, html_dir, item.get("w"), item.get("h"))
    body += _tb(64, 665, 1152, 24, 15, "※ CaptureKit の記録（" + _esc(_os.path.basename(item.get("file", ""))) + "）", "#718096")
    return (f"<!-- SLIDE: {_esc(ttl)} [CUSTOM: 画面の記録] -->\n"
            f'<div class="slide" data-bg="#fafafa" style="background:#fafafa">\n{body}</div>\n<!-- /SLIDE -->\n\n')


def _pptx_python() -> str:
    """python-pptx の入っている python3（kits-mcp の .venv には無い）。"""
    for c in (_shutil.which("python3"), "/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"):
        if c and _sp.run([c, "-c", "import pptx"], capture_output=True).returncode == 0:
            return c
    raise RuntimeError("python-pptx の入った python3 が見つからない（pip install python-pptx）")


def _pptx_render_png(pptx: _Path) -> str:
    """PPTX を LibreOffice で PDF に→ 先頭ページを PNG に（私が目で見る用）。失敗しても握りつぶす。"""
    try:
        soffice = _shutil.which("soffice") or "/opt/homebrew/bin/soffice"
        outdir = _files.resolve("kits-mcp/out/_pptxrender")
        outdir.mkdir(parents=True, exist_ok=True)
        _sp.run([soffice, "--headless", "--convert-to", "pdf", "--outdir", str(outdir), str(pptx)],
                capture_output=True, timeout=180)
        pdf = outdir / (pptx.stem + ".pdf")
        if not pdf.exists():
            return ""
        png = outdir / "capture"
        pt = _shutil.which("pdftoppm")
        if pt:
            _sp.run([pt, "-png", "-r", "110", "-f", "1", "-l", "1", "-singlefile", str(pdf), str(png)],
                    capture_output=True, timeout=120)
            out = outdir / "capture.png"
            return str(out) if out.exists() else ""
        # 予備: fitz の入った python3 に投げる
        py = _pptx_python()
        code = (f"import fitz;d=fitz.open(r'{pdf}');"
                f"d[0].get_pixmap(matrix=fitz.Matrix(1.5,1.5)).save(r'{outdir/'capture.png'}')")
        _sp.run([py, "-c", code], capture_output=True, timeout=120)
        out = outdir / "capture.png"
        return str(out) if out.exists() else ""
    except Exception:
        return ""


def register_capture_write(mcp):
    @mcp.tool()
    def capturekit_tag(files: list, tags: list = None, add_tags: list = None,
                       group: str = None, note: str = None, catalog_path: str = "") -> dict:
        """CaptureKit の記録（catalog-data.js）の項目にタグ・班・メモを足す／替える。
        files=ファイルの配列（'shots/2026-08-01/snagit_233703.png' の完全一致・先頭 CaptureKit/ はあってもよい）。
        tags=置き換え、add_tags=追加（重複なし）、group/note=文字なら置き換え（None は触らない）。
        snagit タグは tags 置き換えでも残す。書き戻しは控え付き。catalog_path 省略は正本。
        返り: updated（直した件数）・not_found・backup・path。"""
        path = catalog_path or CATALOG
        data = _load(path)
        items = data.get("items", [])
        want = [_norm_file(f) for f in (files or [])]
        wantset = set(want)
        found = set()
        for it in items:
            if it.get("file") not in wantset:
                continue
            found.add(it.get("file"))
            cur = list(it.get("tags") or [])
            if tags is not None:
                base = list(dict.fromkeys(str(t) for t in tags))
                if "snagit" in cur and "snagit" not in base:
                    base = base + ["snagit"]  # scan.js がファイル名から付け直すので整合のため残す
                it["tags"] = base
            if add_tags is not None:
                base = list(it.get("tags") or [])
                for t in add_tags:
                    t = str(t)
                    if t not in base:
                        base.append(t)
                it["tags"] = base
            if isinstance(group, str):
                it["group"] = group
            if isinstance(note, str):
                it["note"] = note
        wr = _files.backup_and_write(path, _dump_catalog(data))
        # 書いた後に読めることを確かめる
        _load(path)
        return {
            "updated": len(found),
            "not_found": [f for f in want if f not in found],
            "backup": wr.get("backup"),
            "path": wr.get("path"),
        }

    @mcp.tool()
    def capturekit_to_slide(files: list = None, query: str = "", title: str = "",
                            note: str = "", out_path: str = "", limit: int = 5) -> dict:
        """CaptureKit の画像（1枚〜数枚）を SlideKit の型で 1枚/画像 の PPTX にする。
        files が空なら query で capturekit_catalog と同じ検索をして新しい順に最大 limit（既定5）枚。
        動画（kind=video）は除く。題は title か各項目の note の前半、注は note か『日付 時刻・アプリ』。
        画像は 64,150 から 1152x500 に縦横比を保って収め中央寄せ（拡大しない）。
        返り: path・bytes・slides・html_path・files（使った画像）・guard:{stop,warn}。slide-guard 停止0 が基準。"""
        cat = _load()
        base = cat.get("base") or ""
        items = cat.get("items", [])
        chosen = []
        if files:
            byfile = {it.get("file"): it for it in items}
            for f in files:
                it = byfile.get(_norm_file(f))
                if it and it.get("kind") != "video":
                    chosen.append(it)
        else:
            q = (query or "").lower()
            for it in items:
                if it.get("kind") == "video":
                    continue
                if q:
                    hay = " ".join([
                        str(it.get("file", "")), str(it.get("note", "")), str(it.get("ocr", "")),
                        " ".join(it.get("tags") or []), str(it.get("group", "")),
                    ]).lower()
                    if q not in hay:
                        continue
                chosen.append(it)
            chosen.sort(key=lambda x: (x.get("date", ""), x.get("time", "")), reverse=True)
            chosen = chosen[:max(1, int(limit))]
        if not chosen:
            raise ValueError("画像が見つからない（files か query を確かめる。動画は除く）")

        stem = _re.sub(r"[^\w\-]+", "_", str(title or _os.path.basename(chosen[0].get("file", "")) or "capture"))[:40] or "capture"
        outp = _files.resolve(out_path) if out_path else _files.resolve(f"kits-mcp/out/{stem}.pptx")
        html_path = str(outp.with_suffix(".slides.html"))
        html_dir = _os.path.dirname(str(_files.resolve(html_path)))

        slides, used = [], []
        for it in chosen:
            abs_img = _Path(base) / it.get("file", "") if base else _files.resolve("CaptureKit/" + it.get("file", ""))
            slides.append(_capture_slide(it, abs_img, html_dir, title, note))
            used.append(it.get("file"))
        html = _SLIDE_HEAD % {"title": _esc(title or stem)} + "".join(slides) + "</body>\n</html>\n"
        _files.backup_and_write(html_path, html)

        backup = None
        if outp.exists():
            backup = _files.backup_and_write(str(outp), outp.read_bytes()).get("backup")
        py = _pptx_python()
        proc = _sp.run([py, str(_files.resolve(SLIDEKIT) / "html_to_pptx.py"), html_path, "-o", str(outp)],
                       capture_output=True, text=True, timeout=600, cwd=str(_files.resolve(SLIDEKIT)))
        log = proc.stdout + proc.stderr
        if proc.returncode != 0 or not outp.exists():
            raise RuntimeError("html_to_pptx 失敗: " + log[-600:])
        stop = sum(1 for ln in log.splitlines() if "🚨" in ln and "slide-guard" in ln)
        warn = sum(1 for ln in log.splitlines() if "⚠" in ln and "slide-guard" in ln)
        return {"path": str(outp), "bytes": outp.stat().st_size, "backup": backup,
                "slides": len(slides), "html_path": html_path, "files": used,
                "guard": {"stop": stop, "warn": warn}}


_register_base = register


def register(mcp):  # noqa: F811  既存の register に2道具を足す（呼び出し側は変えない）
    _register_base(mcp)
    register_capture_write(mcp)
