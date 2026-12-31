"""SlideKit の道具。

キット本体に依存する入口（SlideKit/*.py。Chrome 不要）:
  html_to_pptx.py <slides.html> [out.pptx]   … スライドHTML → PPTX
  pptx_to_html.py <in.pptx> [out.html]       … PPTX → スライドHTML
正本の形式: スライド HTML（data-x/data-y/data-font-size などの data 属性の表・文字）

道具:
  slidekit_to_pptx(html_path, out?)
  slidekit_from_pptx(pptx_path, out?)
  slidekit_read_deck(path)   … スライドHTMLを枚ごとの文字に分解して返す（簡易）
"""
from __future__ import annotations

import html.parser
import json
import re
import shutil
import subprocess

from . import _files

SLIDEKIT = "SlideKit"
_PY = None


def _py():
    """SlideKit のスクリプトを回す python3 を選ぶ（python-pptx が要る＝venv ではなくシステム側）。"""
    global _PY
    if _PY:
        return _PY
    cands = [shutil.which("python3"), "/opt/homebrew/bin/python3",
             "/usr/local/bin/python3", "/usr/bin/python3"]
    for c in cands:
        if c and subprocess.run([c, "-c", "import pptx"], capture_output=True).returncode == 0:
            _PY = c
            return c
    _PY = shutil.which("python3") or "python3"
    return _PY


def _run(script, in_path, out_path):
    src = _files.resolve(in_path)
    out = _files.resolve(out_path)
    skdir = _files.resolve(SLIDEKIT)
    proc = subprocess.run(
        [_py(), str(skdir / script), str(src), str(out)],
        cwd=str(skdir), capture_output=True, text=True, timeout=600,
    )
    return {
        "cmd": f"python3 {SLIDEKIT}/{script} {src.name} {out.name}",
        "exit": proc.returncode,
        "out": str(out) if out.exists() else None,
        "bytes": out.stat().st_size if out.exists() else 0,
        "log": (proc.stdout + proc.stderr).strip()[-800:],
    }


class _SlideText(html.parser.HTMLParser):
    def __init__(self):
        super().__init__()
        self.slides = []
        self._depth = None
        self._buf = []

    def handle_starttag(self, tag, attrs):
        d = dict(attrs)
        cls = d.get("class", "")
        if self._depth is None and ("slide" in cls.split() or "data-slide" in d or tag == "section"):
            self._depth = 0
            self._buf = []
        elif self._depth is not None:
            self._depth += 1

    def handle_endtag(self, tag):
        if self._depth is not None:
            if self._depth == 0:
                self.slides.append(" ".join(" ".join(self._buf).split()))
                self._depth = None
            else:
                self._depth -= 1

    def handle_data(self, data):
        if self._depth is not None and data.strip():
            self._buf.append(data.strip())


def register(mcp):
    @mcp.tool()
    def slidekit_to_pptx(html_path: str, out_path: str = "") -> dict:
        """スライドHTML を PPTX に変換する（SlideKit/html_to_pptx.py）。"""
        if not out_path:
            out_path = str(_files.resolve(html_path).with_suffix(".pptx"))
        return _run("html_to_pptx.py", html_path, out_path)

    @mcp.tool()
    def slidekit_from_pptx(pptx_path: str, out_path: str = "") -> dict:
        """PPTX をスライドHTML に変換する（SlideKit/pptx_to_html.py）。"""
        if not out_path:
            out_path = str(_files.resolve(pptx_path).with_suffix(".html"))
        return _run("pptx_to_html.py", pptx_path, out_path)

    @mcp.tool()
    def slidekit_read_deck(path: str) -> dict:
        """スライドHTML を枚ごとの文字に分解して返す（簡易パース）。"""
        text = _files.read_text(path)
        parser = _SlideText()
        parser.feed(text)
        slides = [s for s in parser.slides if s]
        return {
            "path": str(_files.resolve(path)),
            "slides": len(slides),
            "text": [{"index": i + 1, "text": s[:400]} for i, s in enumerate(slides)],
        }

    @mcp.tool()
    def slidekit_timing(path: str, limit_min: float = 0, cpm: int = 300) -> dict:
        """スライドHTML の発表時間を見積もる（SlideKit/deck_timing.py）。
        発表者ノート（data-notes）があればその字数、無ければ本文の6割を 300字/分で割る。1枚の下限8秒・図だけの頁20秒。
        limit_min（持ち時間・分）を渡すと超過と「削る目安の枚数」も返す。返り: total_sec・total_text・confidence・rows[]（枚ごとの秒と根拠）。"""
        src = _files.resolve(path)
        skdir = _files.resolve(SLIDEKIT)
        args = [_py(), str(skdir / "deck_timing.py"), str(src), "--json", "--cpm", str(int(cpm))]
        if limit_min:
            args += ["--limit", str(limit_min)]
        proc = subprocess.run(args, capture_output=True, text=True, timeout=120)
        if not proc.stdout.strip().startswith("{"):
            raise RuntimeError("deck_timing が JSON を返さない: " + (proc.stderr or proc.stdout)[-400:])
        return json.loads(proc.stdout)

    @mcp.tool()
    def slidekit_lint(path: str) -> dict:
        """スライドHTML をデッキ全体で検査する（SlideKit/deck_lint.py）。タイトル一覧（上から読んで話が通るか）・
        表記ゆれ（terms.md）・数値の食い違い・タイトルの数と連番の不一致・禁止語（顧客名など）。
        返り: titles[]・warns[]・fails[]・ok（fails が 0）。AI が作ったデッキを AI が直す輪に使う。"""
        src = _files.resolve(path)
        skdir = _files.resolve(SLIDEKIT)
        proc = subprocess.run([_py(), str(skdir / "deck_lint.py"), str(src)],
                              capture_output=True, text=True, timeout=120)
        out = proc.stdout.splitlines()
        titles, warns, fails = [], [], []
        for ln in out:
            m = re.match(r"\s*(\d+)\s{2}(.*)$", ln)
            if m and not ln.startswith(("⚠", "🚨", "deck-lint", "読んだ表", "タイトル一覧")):
                titles.append({"index": int(m.group(1)), "title": m.group(2).strip()})
            elif ln.startswith("⚠"):
                warns.append(ln[1:].strip())
            elif ln.startswith("🚨"):
                fails.append(ln[1:].strip())
        return {"path": str(src), "titles": titles, "warns": warns, "fails": fails,
                "ok": proc.returncode == 0 and not fails, "exit": proc.returncode}
