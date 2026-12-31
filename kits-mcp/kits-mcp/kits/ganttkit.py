"""GanttKit の道具。

正本の形式: データ js（IIFE で window.TL_* を定義する）。
  window.TL_CONFIG       … {start,end,today,storageKey,...}（'YYYY-MM'）
  window.TL_MILESTONES   … 縦線 [{id,date,label,...}]
  window.TL_ANNUAL_FOCUS … 年度帯 [{fy,text}]
  window.TL_PLANS        … 上部の帯 [{id,name,start,end,color}]
  window.TL_CATEGORIES   … [{id,name,color}]
  window.TL_ITEMS        … [{id,cat,name,assignee,versions:[{ver,start,end,desc}]}]
  window.TL_AWS_MAP ほか … 任意

キット本体に依存するもの（変わったらここだけ直す）:
  GanttKit/index.html が `gym-gantt-data.js` を <script> で読む形（?data= は無い）→
    描画は index.html のコピーに任意のデータ js を読ませて行う。
  PNG 書き出しボタン: #bpng（gantt.js の exportPNG を呼ぶ）。

道具:
  ganttkit_read(data_path)                 … データ js → JSON（node で評価。Chrome 不要）
  ganttkit_write(data_path, doc)           … JSON → データ js（gantt-check を通してから・控え付き）
  ganttkit_update_items(data_path, edits)  … items を部分更新（read→直す→write）
  ganttkit_render(data_path, out?, today?) … headless Chrome で開いて PNG
"""
from __future__ import annotations

import base64
import json
import os
import shutil
import subprocess
import time
from datetime import datetime
from pathlib import Path

from . import _files
from ._chrome import POOL, file_url

KIT = "GanttKit"
INDEX = f"{KIT}/index.html"
GANTT_CHECK = f"{KIT}/gantt-check.js"
SLIDEKIT = "SlideKit"
HTML2PPTX = f"{SLIDEKIT}/html_to_pptx.py"

_SK_PY = None


def _sk_py() -> str:
    """SlideKit の html_to_pptx.py を回す python3（python-pptx が要る＝システム側）。"""
    global _SK_PY
    if _SK_PY:
        return _SK_PY
    for c in (shutil.which("python3"), "/opt/homebrew/bin/python3",
              "/usr/local/bin/python3", "/usr/bin/python3"):
        if c and subprocess.run([c, "-c", "import pptx"],
                                capture_output=True).returncode == 0:
            _SK_PY = c
            return c
    _SK_PY = shutil.which("python3") or "python3"
    return _SK_PY

# window.TL_* ↔ doc の読みやすいキー（往復はこの対応で）
_TL_ORDER = [
    "TL_CONFIG", "TL_MILESTONES", "TL_ANNUAL_FOCUS", "TL_PLANS",
    "TL_CATEGORIES", "TL_ITEMS", "TL_AWS_MAP", "TL_DEPS",
]
_TL2KEY = {
    "TL_CONFIG": "config", "TL_MILESTONES": "milestones",
    "TL_ANNUAL_FOCUS": "annual_focus", "TL_PLANS": "plans",
    "TL_CATEGORIES": "categories", "TL_ITEMS": "items",
    "TL_AWS_MAP": "aws_map", "TL_DEPS": "deps",
    "TL_BASELINES": "baselines",   # 控え（2026-11-14 以降の GanttKit）。往復でも落とさない
}
_KEY2TL = {v: k for k, v in _TL2KEY.items()}

_NODE_READ = (
    "const fs=require('fs');global.window={};"
    "(0,eval)(fs.readFileSync(process.argv[1],'utf8'));"
    "const o={};for(const k of Object.keys(global.window))"
    "if(k.indexOf('TL_')===0)o[k]=global.window[k];"
    "process.stdout.write(JSON.stringify(o));"
)


def _node() -> str:
    for c in (shutil.which("node"), "/opt/homebrew/bin/node",
              "/usr/local/bin/node", "/usr/bin/node"):
        if c and Path(c).exists():
            return c
    raise RuntimeError("node が見つからない（GanttKit の読み書きに必要）")


def _eval_data(abs_path: Path) -> dict:
    """データ js を node で評価し window.TL_* を dict で返す。"""
    r = subprocess.run(
        [_node(), "-e", _NODE_READ, str(abs_path)],
        capture_output=True, text=True, timeout=60,
    )
    if r.returncode != 0:
        raise RuntimeError(f"データ js を読めない: {r.stderr.strip()[:500]}")
    return json.loads(r.stdout or "{}")


def _to_doc(raw: dict) -> dict:
    """window.TL_* dict → 読みやすいキーの doc。未知の TL_* はそのまま残す。"""
    doc = {}
    for k, v in raw.items():
        doc[_TL2KEY.get(k, k)] = v
    return doc


def _gantt_check(abs_path: Path) -> subprocess.CompletedProcess:
    return subprocess.run(
        [_node(), str(_files.resolve(GANTT_CHECK)), str(abs_path)],
        capture_output=True, text=True, timeout=60,
    )


def _serialize(doc: dict) -> str:
    """doc → データ js（元のファイルと同じ IIFE で window.TL_* を定義）。"""
    ordered = []  # (TL_name, value)
    used = set()
    for tl in _TL_ORDER:
        key = _TL2KEY[tl]
        if key in doc:
            ordered.append((tl, doc[key]))
            used.add(key)
    # doc に残った未知キー（TL_ で始まるものだけ足す）
    for k, v in doc.items():
        if k in used:
            continue
        if k in _KEY2TL:
            ordered.append((_KEY2TL[k], v))
        elif k.startswith("TL_"):
            ordered.append((k, v))
    lines = [
        "// GanttKit データ（ganttkit_write が書き出し）",
        "(function(){",
        "'use strict';",
    ]
    for name, val in ordered:
        lines.append(f"window.{name} = "
                     + json.dumps(val, ensure_ascii=False, indent=2) + ";")
    lines.append("})();")
    return "\n".join(lines) + "\n"


def _counts(doc: dict) -> dict:
    return {
        "milestones": len(doc.get("milestones", []) or []),
        "plans": len(doc.get("plans", []) or []),
        "categories": len(doc.get("categories", []) or []),
        "items": len(doc.get("items", []) or []),
    }


def _validate_then_write(data_path: str, doc: dict) -> dict:
    """doc を js にして gantt-check を通し、通れば控え付きで書く。"""
    text = _serialize(doc)
    out_dir = _files.resolve("kits-mcp/out")
    out_dir.mkdir(parents=True, exist_ok=True)
    tmp = out_dir / f"_gantt_validate_{os.getpid()}_{int(time.time()*1000)}.js"
    tmp.write_text(text, encoding="utf-8")
    try:
        chk = _gantt_check(tmp)
        if chk.returncode != 0:
            raise ValueError(
                "gantt-check NG（書かずに中止）:\n"
                + (chk.stderr or chk.stdout).strip()[:800]
            )
    finally:
        try:
            tmp.unlink()
        except OSError:
            pass
    res = _files.backup_and_write(data_path, text)
    res.update(_counts(doc))
    res["gantt_check"] = "OK"
    return res


def _status_impl(data_path: str, date: str = "") -> dict:

    abs_path = _files.resolve(data_path)
    doc = _to_doc(_eval_data(abs_path))
    cfg = dict(doc.get("config") or {})
    cfg["storageKey"] = f"ganttkit_status_{int(time.time()*1000)}"
    doc["config"] = cfg
    kit_dir = _files.resolve(INDEX).parent
    tag = f"_mcp_status_{os.getpid()}_{int(time.time()*1000)}"
    tmp_data = kit_dir / f"{tag}.js"; tmp_html = kit_dir / f"{tag}.html"
    try:
        tmp_data.write_text(_serialize(doc), encoding="utf-8")
        html = _files.resolve(INDEX).read_text(encoding="utf-8").replace('src="gym-gantt-data.js"', f'src="{tmp_data.name}"')
        tmp_html.write_text(html, encoding="utf-8")
        rel = tmp_html.resolve().relative_to(_files.kits_root())
        POOL.open(file_url(str(rel)), "!!window.TL_ITEMS && window.TL_ITEMS.length>0 && !!window.GanttKit && typeof window.GanttKit.buildStatus==='function'", ready_timeout=90)
        d = json.dumps(date) if date else "undefined"
        res = json.loads(POOL.ev(f"""(()=>{{
          var st = window.GanttKit.buildStatus({d});
          var slips = (typeof window.GanttKit.getSlips==='function') ? window.GanttKit.getSlips() : [];
          var prog = (typeof window.GanttKit.getProgress==='function') ? window.GanttKit.getProgress({d}) : [];
          var late = slips.filter(function(x){{return x.slipDays>0;}});
          var behind = prog.filter(function(x){{return (x.behindPt||0)>=10;}});
          return JSON.stringify({{status: st, slips: slips, slipSummary: {{late: late.length, maxDays: late.length? Math.max.apply(null, late.map(function(x){{return x.slipDays;}})) : 0}},
                                 progress: prog, behind: behind}});
        }})()""", timeout=60))
    finally:
        for f in (tmp_data, tmp_html):
            try: f.unlink()
            except Exception: pass
    st = res.get("status") or {}
    return {"path": str(abs_path), "date": st.get("date"), "text": st.get("text"),
            "in_progress": st.get("inProgress"), "starting_this_month": st.get("startingThisMonth"),
            "ending_this_month": st.get("endingThisMonth"), "not_started": st.get("notStarted"), "done": st.get("done"),
            "next_milestone": st.get("nextMilestone"),
            "slips": res.get("slips"), "slip_summary": res.get("slipSummary"),
            "progress": res.get("progress"), "behind": res.get("behind")}


def register(mcp):
    @mcp.tool()
    def ganttkit_read(data_path: str) -> dict:
        """GanttKit のデータ js（window.TL_* を定義する js）を読んで JSON にする。
        正規表現ではなく node で評価するので式や結合も確実。
        返り: config・milestones・plans・categories・items（各数）と、往復用の doc 全体。"""
        abs_path = _files.resolve(data_path)
        raw = _eval_data(abs_path)
        doc = _to_doc(raw)
        return {
            "path": str(abs_path),
            "config": doc.get("config", {}),
            "counts": _counts(doc),
            "doc": doc,
        }

    @mcp.tool()
    def ganttkit_write(data_path: str, doc: dict) -> dict:
        """JSON（ganttkit_read の doc の形）を GanttKit のデータ js に書き戻す。
        書く前に node gantt-check.js で形状を検査し、NG なら書かずにエラーを返す。控え付き。
        doc は {config, milestones, plans, categories, items, ...} の読みやすいキー。"""
        if "items" not in doc and "TL_ITEMS" not in doc:
            raise ValueError("doc に items が無い（ganttkit_read の doc をもとに渡す）")
        return _validate_then_write(data_path, doc)

    @mcp.tool()
    def ganttkit_update_items(data_path: str, edits: list) -> dict:
        """items を部分更新する（read→直す→write）。AI から一番使う形。
        edits=[{id, ver?, start?, end?, name?, assignee?, desc?, ...}]。
        start/end/desc は versions を持つ項目では該当 ver（省略時は末尾の版）に、
        name/assignee など他のキーは項目そのものに当てる。書き戻しは gantt-check 付き。"""
        abs_path = _files.resolve(data_path)
        doc = _to_doc(_eval_data(abs_path))
        items = doc.get("items") or []
        by_id = {it.get("id"): it for it in items}
        changed, missing = [], []
        _VER_KEYS = ("start", "end", "desc")
        for e in edits:
            iid = e.get("id")
            it = by_id.get(iid)
            if not it:
                missing.append(iid)
                continue
            vername = e.get("ver")
            versions = it.get("versions")
            for k, v in e.items():
                if k in ("id", "ver"):
                    continue
                if k in _VER_KEYS and isinstance(versions, list) and versions:
                    tgt = None
                    if vername is not None:
                        tgt = next((x for x in versions
                                    if x.get("ver") == vername), None)
                    if tgt is None:
                        tgt = versions[-1]
                    tgt[k] = v
                else:
                    it[k] = v
            changed.append(iid)
        if missing:
            raise ValueError(f"id が見つからない: {missing}")
        res = _validate_then_write(data_path, doc)
        res["changed"] = changed
        return res

    @mcp.tool()
    def ganttkit_render(data_path: str, out_path: str = "", today: str = "") -> dict:
        """GanttKit を headless Chrome で開いて PNG に書き出す。
        data_path のデータを index.html のコピーに読ませて描く（正本 gym-gantt-data.js は触らない）。
        out_path 省略時は kits-mcp/out/<stem>_gantt.png。today='YYYY-MM' でカーソル位置を上書き。"""
        abs_path = _files.resolve(data_path)
        stem = abs_path.stem
        if not out_path:
            out_path = f"kits-mcp/out/{stem}_gantt.png"
        out_abs = _files.resolve(out_path)
        out_abs.parent.mkdir(parents=True, exist_ok=True)

        # データ js を doc にし、localStorage 衝突を避ける一意の storageKey を入れる
        doc = _to_doc(_eval_data(abs_path))
        cfg = dict(doc.get("config") or {})
        cfg["storageKey"] = f"ganttkit_render_{int(time.time()*1000)}"
        if today:
            cfg["today"] = today
        doc["config"] = cfg

        kit_dir = _files.resolve(INDEX).parent
        tag = f"_mcp_render_{os.getpid()}_{int(time.time()*1000)}"
        tmp_data = kit_dir / f"{tag}.js"
        tmp_html = kit_dir / f"{tag}.html"
        dl_dir = _files.resolve(f"kits-mcp/out/{tag}_dl")
        dl_dir.mkdir(parents=True, exist_ok=True)
        try:
            tmp_data.write_text(_serialize(doc), encoding="utf-8")
            html = _files.resolve(INDEX).read_text(encoding="utf-8")
            html = html.replace(
                'src="gym-gantt-data.js"',
                f'src="{tmp_data.name}"',
            )
            # 念のため storageKey 衝突を断つ（データ側で一意化済だが二重の保険）
            tmp_html.write_text(html, encoding="utf-8")

            rel = tmp_html.resolve().relative_to(_files.kits_root())
            ready = ("!!document.getElementById('tl-canvas') && "
                     "!!window.TL_ITEMS && window.TL_ITEMS.length>0")
            POOL.open(file_url(str(rel)), ready, ready_timeout=90)
            # 全体表示にしてから書き出し
            try:
                POOL.ev("(()=>{var b=document.getElementById('bfit');"
                        "if(b)b.click();return true;})()")
            except Exception:
                pass
            time.sleep(0.4)

            png_bytes = None
            # まず既存の PNG ボタン（exportPNG）をダウンロードとして受ける
            try:
                POOL.call("Browser.setDownloadBehavior",
                          {"behavior": "allow", "downloadPath": str(dl_dir)})
            except Exception:
                try:
                    POOL.call("Page.setDownloadBehavior",
                              {"behavior": "allow", "downloadPath": str(dl_dir)})
                except Exception:
                    pass
            try:
                POOL.ev("(()=>{var b=document.getElementById('bpng');"
                        "if(b){b.click();return true;}return false;})()")
                deadline = time.time() + 15
                while time.time() < deadline:
                    pngs = [p for p in dl_dir.glob("*.png")
                            if not p.name.endswith(".crdownload")]
                    if pngs and pngs[0].stat().st_size > 0:
                        time.sleep(0.2)
                        png_bytes = pngs[0].read_bytes()
                        break
                    time.sleep(0.3)
            except Exception:
                png_bytes = None
            how = "exportPNG(#bpng)"

            # 取れなければ画面キャンバスを直に書き出す
            if not png_bytes:
                data_url = POOL.ev(
                    "(()=>{var c=document.getElementById('tl-canvas');"
                    "return c?c.toDataURL('image/png'):'';})()")
                if data_url and "," in data_url:
                    png_bytes = base64.b64decode(data_url.split(",", 1)[1])
                    how = "canvas#tl-canvas"

            if not png_bytes:
                raise RuntimeError("PNG を取得できなかった")

            backup = None
            if out_abs.exists():
                backup = _files.backup_name(out_abs)
                shutil.copy2(out_abs, backup)
            out_abs.write_bytes(png_bytes)
            return {
                "path": str(out_abs),
                "bytes": out_abs.stat().st_size,
                "how": how,
                "today": cfg.get("today"),
                "backup": str(backup) if backup else None,
            }
        finally:
            for p in (tmp_data, tmp_html):
                try:
                    p.unlink()
                except OSError:
                    pass
            try:
                shutil.rmtree(dl_dir, ignore_errors=True)
            except OSError:
                pass

    # ===== この時点の状況（GanttKit buildStatus・getSlips・getProgress を1つに。2026-11-14）=====
    @mcp.tool()
    def ganttkit_status(data_path: str, date: str = "") -> dict:
        """ある日時点の工程表の状況を返す（AI が「今の状況を教えて」に答える用）。
        進行中（残り日数つき）・今月開始／終了・未着手／完了の数・次のマイルストーン（あと N 日）・
        計画の控え（TL_BASELINES）からの遅れ（件数・最大日数・項目ごと）・進捗率の遅れ（あるべき%と実%）・
        1段落の日本語 text。date は 'YYYY-MM-DD'（省略は TL_CONFIG.today）。正本は触らない（index.html のコピーに読ませる）。"""
        return _status_impl(data_path, date)

    # ===== SlideKit へ「めっちゃいい感じに」貼れる PPTX 書き出し（2026-11-14）=====
    @mcp.tool()
    def ganttkit_to_pptx(data_path: str, out_path: str = "", today: str = "",
                         cursor: bool = True) -> dict:
        """GanttKit を SlideKit 形式の PPTX に書き出す（「これをPPTXにして」の完成形）。
        index.html のコピーにデータを読ませ、cursor=True なら #btc（タイムカーソル）を押してから
        window.GanttKit.buildSlideHtml() を取り、kits-mcp/out/<stem>-slide.html に書き、
        SlideKit/html_to_pptx.py（python-pptx 必須のシステム python3）で PPTX にする。
        控えの帯・終了ずれ・進捗の塗り・右上の遅れバッジを載せ、cursor時は2枚目「この時点の状況」（表つき）も出す。
        返り: {html_path, pptx_path, bytes, slides, guard_stop(0 のはず), guard_warn, log}。既存なら控え。
        today='YYYY-MM' でタイムカーソルの位置を上書き。"""
        abs_path = _files.resolve(data_path)
        stem = abs_path.stem
        html_out = _files.resolve(out_path) if out_path else _files.resolve(
            f"kits-mcp/out/{stem}-slide.html")
        if html_out.suffix.lower() == ".pptx":          # out_path が pptx 指定なら隣に html
            pptx_out = html_out
            html_out = html_out.with_suffix(".html")
        else:
            pptx_out = html_out.with_suffix(".pptx")
        html_out.parent.mkdir(parents=True, exist_ok=True)

        doc = _to_doc(_eval_data(abs_path))
        cfg = dict(doc.get("config") or {})
        cfg["storageKey"] = f"ganttkit_pptx_{int(time.time()*1000)}"
        if today:
            cfg["today"] = today
        doc["config"] = cfg

        kit_dir = _files.resolve(INDEX).parent
        tag = f"_mcp_pptx_{os.getpid()}_{int(time.time()*1000)}"
        tmp_data = kit_dir / f"{tag}.js"
        tmp_html = kit_dir / f"{tag}.html"
        try:
            tmp_data.write_text(_serialize(doc), encoding="utf-8")
            page = _files.resolve(INDEX).read_text(encoding="utf-8").replace(
                'src="gym-gantt-data.js"', f'src="{tmp_data.name}"')
            tmp_html.write_text(page, encoding="utf-8")
            rel = tmp_html.resolve().relative_to(_files.kits_root())
            ready = ("!!window.TL_ITEMS && window.TL_ITEMS.length>0 && !!window.GanttKit "
                     "&& typeof window.GanttKit.buildSlideHtml==='function'")
            POOL.open(file_url(str(rel)), ready, ready_timeout=90)
            if cursor:
                POOL.ev("(()=>{var b=document.getElementById('btc');"
                        "if(b&&!b.classList.contains('on'))b.click();return true;})()")
                time.sleep(0.2)
            slide_html = POOL.ev("window.GanttKit.buildSlideHtml()")
        finally:
            for p in (tmp_data, tmp_html):
                try:
                    p.unlink()
                except OSError:
                    pass
        if not isinstance(slide_html, str) or "class=\"slide\"" not in slide_html:
            raise RuntimeError("buildSlideHtml がスライドHTMLを返さなかった")

        backup = None
        for tgt in (html_out, pptx_out):
            if tgt.exists():
                b = _files.backup_name(tgt)
                shutil.copy2(tgt, b)
                if tgt == pptx_out:
                    backup = str(b)
        html_out.write_text(slide_html, encoding="utf-8")

        skdir = _files.resolve(SLIDEKIT)
        proc = subprocess.run(
            [_sk_py(), str(_files.resolve(HTML2PPTX)), str(html_out), str(pptx_out)],
            cwd=str(skdir), capture_output=True, text=True, timeout=600,
        )
        log = (proc.stdout + proc.stderr)
        guard_stop = sum(1 for ln in log.splitlines()
                         if "🚨" in ln and "slide-guard" in ln)
        guard_warn = sum(1 for ln in log.splitlines()
                         if "⚠" in ln and "slide-guard" in ln)
        slides = slide_html.count('class="slide"')
        return {
            "html_path": str(html_out),
            "pptx_path": str(pptx_out) if pptx_out.exists() else None,
            "bytes": pptx_out.stat().st_size if pptx_out.exists() else 0,
            "exit": proc.returncode,
            "slides": slides,
            "guard_stop": guard_stop,
            "guard_warn": guard_warn,
            "cursor": bool(cursor),
            "backup": backup,
            "log": log.strip()[-1200:],
        }



# ====================================================================
# 工程表のダッシュボード（2026-11-16）: ganttkit_status（数と文）＋ DashboardKit の gantt 型で 1 枚の HTML＋PNG
#   GanttKit の doc → gantt の events/baseline/today への変換は、DashboardKit の DK.fromGanttKit と同じ決まりを
#   Python で持つ（Chrome を 1 回余計に往復しないため）。versions は末尾の版・YYYY-MM は月初/月末・カテゴリ名→group。
# ====================================================================
import calendar as _cal
import re


def _ym_expand(s: str, which: str) -> str:
    s = str(s or "")
    if re.fullmatch(r"\d{4}-\d{2}", s):
        y, m = int(s[:4]), int(s[5:7])
        return f"{s}-01" if which == "start" else f"{s}-{_cal.monthrange(y, m)[1]:02d}"
    return s


def gantt_events_from_doc(doc: dict) -> dict:
    """GanttKit の doc → {events, baseline, today}（DK.fromGanttKit と同じ変換）。"""
    cats = {c.get("id"): c.get("name") for c in (doc.get("categories") or [])}
    events, baseline = [], {}
    bl = doc.get("baselines") or []
    latest = max(bl, key=lambda b: str(b.get("date", ""))) if bl else None
    for it in doc.get("items") or []:
        vs = it.get("versions") or []
        if not vs:
            continue
        name = it.get("name") or it.get("id")
        bl_items = (latest.get("items") or {}).get(it.get("id")) if latest else None
        for vi, v in enumerate(vs):
            # 版が複数なら GanttKit と同じく 1 版 1 本。題は「名前（ver）」で一意に
            title = name if len(vs) == 1 else f"{name}（{v.get('ver') or vi + 1}）"
            ev = {"title": title, "start": _ym_expand(v.get("start"), "start"), "end": _ym_expand(v.get("end"), "end"),
                  "group": cats.get(it.get("cat")) or ""}
            if v.get("progress") is not None:
                ev["progress"] = v["progress"]
            events.append(ev)
            b = bl_items[vi] if isinstance(bl_items, list) and vi < len(bl_items) else (bl_items if isinstance(bl_items, dict) and vi == 0 else None)
            if isinstance(b, dict) and b.get("start") and b.get("end"):
                baseline[title] = {"start": _ym_expand(b["start"], "start"), "end": _ym_expand(b["end"], "end")}
    for m in doc.get("milestones") or []:
        if m.get("date"):
            events.append({"title": m.get("label") or "マイルストーン", "start": _ym_expand(m["date"], "start"), "milestone": True})
    cfg = doc.get("config") or {}
    today = cfg.get("today")
    return {"events": events, "baseline": baseline, "today": _ym_expand(today, "start") if today else None}


def register_dashboard(mcp):
    @mcp.tool()
    def ganttkit_dashboard(data_path: str, date: str = "", title: str = "", out_path: str = "", theme: str = "") -> dict:
        """工程表を 1 枚のダッシュボード（HTML＋PNG）にする: KPI（進行中・今月終了・遅れ件数・最大遅れ日）→ 小さい工程表（DashboardKit の gantt 型・
        控えの帯と「+N日」・今日の線）→ 遅れている項目の表 → 状況の 1 段落（ganttkit_status の text）。
        内側で ganttkit_status と dashboardkit_build を呼ぶ。date は 'YYYY-MM-DD'（省略は TL_CONFIG.today）。
        返り: html_path・png_path・parts・status（text・slip_summary）・events（gantt に渡した数）。既存なら控え。"""
        abs_path = _files.resolve(data_path)
        doc = _to_doc(_eval_data(abs_path))
        st = _status_impl(data_path, date)
        g = gantt_events_from_doc(doc)
        if date:
            g["today"] = date
        cfg = doc.get("config") or {}
        ttl = title or (cfg.get("exportTitle") or cfg.get("exportName") or abs_path.stem) + " の進み"
        ss = st.get("slip_summary") or {}
        late_n = int(ss.get("late") or 0)
        kpis = [
            {"label": "進行中", "value": len(st.get("in_progress") or []), "unit": "件"},
            {"label": "今月終了", "value": len(st.get("ending_this_month") or []), "unit": "件"},
            {"label": "計画より遅れ", "value": late_n, "unit": "件", "deltaGood": "down"},
            {"label": "最大の遅れ", "value": int(ss.get("maxDays") or 0), "unit": "日", "deltaGood": "down"},
        ]
        nm = st.get("next_milestone") or {}
        if isinstance(nm, dict) and nm.get("label"):
            kpis.append({"label": "次の節目", "value": nm.get("label"), "unit": "", "delta": f"あと{nm.get('daysLeft', nm.get('days', ''))}日" if nm.get("daysLeft") is not None or nm.get("days") is not None else ""})
        late_rows = [[x.get("name") or x.get("id"), x.get("planEnd") or x.get("baselineEnd") or "", x.get("end") or x.get("curEnd") or "", f"+{x.get('slipDays')}日"]
                     for x in (st.get("slips") or []) if (x.get("slipDays") or 0) > 0]
        late_rows.sort(key=lambda r: -int(r[3].strip("+日") or 0))
        tables = [{"title": f"計画より遅れている項目（{len(late_rows)}件）", "columns": ["項目", "計画の終了", "今の終了", "遅れ"], "rows": late_rows[:12]}] if late_rows else []
        chart = {"type": "gantt", "title": "工程（控えの帯＝当初計画）", "events": g["events"], "baseline": g["baseline"], "today": g["today"], "unit": "auto"}
        if st.get("text"):
            tables.append({"title": "この時点の状況", "columns": ["状況"], "rows": [[st["text"]]]})
        from . import dashboardkit as _dk
        spec = {"title": ttl, "kpis": kpis, "charts": [chart], "tables": tables}
        if theme:
            spec["theme"] = theme
        built = _dk._build_impl(spec, out_path or f"kits-mcp/out/{abs_path.stem}_dashboard.html", theme)
        return {"html_path": built["html_path"], "png_path": built.get("png_path"), "parts": built.get("parts"),
                "status": {"date": st.get("date"), "text": st.get("text"), "slip_summary": ss},
                "events": len(g["events"]), "baseline": len(g["baseline"]), "late_rows": len(late_rows)}


_register_base_gk = register


def register(mcp):  # noqa: F811
    _register_base_gk(mcp)
    register_dashboard(mcp)
