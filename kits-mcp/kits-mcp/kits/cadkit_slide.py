"""cadkit_to_slide: CadKit のモデルを色つきSVG（ck3d v1）にして、SlideKit のデッキの指定ページへ .ck3d として置く。

CadKit の命令 export.svg_color / export.layout（担当X）を呼ぶ。CadKit にまだ無い時や、SVG を
自分で用意した時は svg_path / items[].svg_path で渡せる（PROTOCOL の形のSVGならよい）。
置き方は SlideKit/slide-edit.js の ck3d と同じ計算（枠に余白4%で収め中央・行/格子は同じ高さ・等間隔・名前は .tb）。
デッキを書き換える前に控えを取る（_files.backup_and_write）。PPTX は作り直さない。
"""
from __future__ import annotations

import html
import json
import re
import time

from . import _files

BODY = {"x": 80, "y": 120, "w": 1120, "h": 520}
MARGIN = 0.04


def svg_aspect(svg: str):
    m = re.search(r'viewBox\s*=\s*"\s*([-\d.]+)[ ,]+([-\d.]+)[ ,]+([\d.]+)[ ,]+([\d.]+)', svg)
    if m:
        return float(m.group(3)), float(m.group(4))
    w = re.search(r'<svg[^>]*\swidth="([\d.]+)', svg)
    h = re.search(r'<svg[^>]*\sheight="([\d.]+)', svg)
    return (float(w.group(1)) if w else 4.0), (float(h.group(1)) if h else 3.0)


def fit(a, box, margin=MARGIN):
    iw, ih = box["w"] * (1 - 2 * margin), box["h"] * (1 - 2 * margin)
    sc = min(iw / a[0], ih / a[1])
    w, h = max(20, round(a[0] * sc)), max(20, round(a[1] * sc))
    return {"x": round(box["x"] + (box["w"] - w) / 2), "y": round(box["y"] + (box["h"] - h) / 2), "w": w, "h": h}


_BAD = re.compile(r'<(script|foreignObject|iframe|object|embed)\b[\s\S]*?</\1\s*>|<(script|foreignObject|iframe|object|embed)\b[^>]*/>', re.I)


def sanitize(svg: str, name: str = "") -> str:
    s = re.sub(r'<\?xml[^>]*\?>|<!DOCTYPE[^>]*>', '', svg).strip()
    s = _BAD.sub('', s)
    s = re.sub(r'\son[a-zA-Z]+\s*=\s*("[^"]*"|\'[^\']*\')', '', s)
    s = re.sub(r'\s(?:xlink:)?href\s*=\s*("(?!#|data:image/(?:png|jpe?g|gif|webp);)[^"]*"|\'(?!#)[^\']*\')', '', s)
    s = re.sub(r'url\(\s*["\']?(?!#)[^)]*\)', 'none', s)
    # 幅・高さは枠いっぱい（viewBox で縦横比を保つ）
    head = re.match(r'<svg\b[^>]*>', s)
    if not head:
        raise ValueError("SVG として読めない")
    h = re.sub(r'\s(?:width|height|style|class)\s*=\s*("[^"]*"|\'[^\']*\')', '', head.group(0))
    h = h[:-1] + ' width="100%" height="100%" style="display:block">'
    if name and 'aria-label' not in h:
        h = h[:-1] + f' role="img" aria-label="{html.escape(name, quote=True)}">'
    return h + s[head.end():]


GLB_MAX = 6 * 1024 * 1024  # GLB（base64 前）がこれを超えたら回せる3Dにしない（SVG だけ）
_B64 = re.compile(r'^[A-Za-z0-9+/]+={0,2}$')


def glb_ok(b64) -> bool:
    """回せる3Dの GLB（base64）が使えるか: base64 の文字だけ・4の倍数・GLB で 6MB 以下・先頭が glTF。"""
    s = re.sub(r"\s+", "", str(b64 or ""))
    if not s or len(s) % 4 or len(s) > GLB_MAX * 4 // 3 + 4 or not _B64.match(s):
        return False
    return s.startswith("Z2xURg")  # b"glTF" の base64


def _ck_div(r, svg, cid, name="", glb=None, spin=0):
    nm = f' data-ck3d-name="{html.escape(name, quote=True)}"' if name else ''
    st = f'position:absolute;left:{r["x"]}px;top:{r["y"]}px;width:{r["w"]}px;height:{r["h"]}px'
    live = glb_ok(glb)
    cls = "ck3d ck3d-live" if live else "ck3d"
    extra = f' data-ck3d-live="1" data-spin="{int(spin or 0)}"' if live else ''
    tpl = ''
    if live:
        g = re.sub(r"\s+", "", glb)
        tpl = f'<template class="ck3d-glb" data-bytes="{len(g) * 3 // 4 - g[-2:].count("=")}">{g}</template>'
    return (f'<div class="{cls}" data-ck3d-id="{cid}"{nm}{extra} data-inserted="1" data-x="{r["x"]}" data-y="{r["y"]}" '
            f'data-w="{r["w"]}" data-h="{r["h"]}" style="{st}">{sanitize(svg, name)}{tpl}</div>\n')


def _label(x, y, w, text, cid):
    t = html.escape(text)
    return (f'<div class="tb" data-ck3d-label-for="{cid}" data-inserted="1" data-x="{x}" data-y="{y}" data-w="{w}" data-h="32" '
            f'data-font-size="22" data-color="#121212" data-align="center" style="position:absolute;left:{x}px;top:{y}px;'
            f'width:{w}px;height:32px;font-size:22px;color:#121212;line-height:1.4;text-align:center">{t}</div>\n')


def build_single(svg, box=None, name="", cid=None, glb=None, spin=0):
    cid = cid or "ck" + format(int(time.time() * 1000), "x")
    r = fit(svg_aspect(svg), box or BODY)
    out = _ck_div(r, svg, cid, name, glb, spin)
    return out, [{"id": cid, **r}]


def build_layout(items, layout="row", box=None, gap=24, cols=None, labels=True):
    """items: [{svg, name}] → (html, placed)。同じ高さ・等間隔（slide-edit.js の ckArrange と同じ式）。"""
    box = box or BODY
    LH = 36 if labels else 0
    n = len(items)
    c = n if layout != "grid" else max(1, cols or int(-(-n ** 0.5 // 1)))
    rows = -(-n // c)
    asp = [(lambda a: a[0] / a[1])(svg_aspect(i["svg"])) for i in items]
    h = (box["h"] * (1 - 2 * MARGIN) - gap * (rows - 1)) / rows - LH
    for r in range(rows):
        sl = asp[r * c:r * c + c]
        h = min(h, (box["w"] * (1 - 2 * MARGIN) - gap * (len(sl) - 1)) / sum(sl))
    h = max(20, int(h))
    totalH = rows * (h + LH) + gap * (rows - 1)
    y0 = box["y"] + (box["h"] - totalH) / 2
    out, placed = "", []
    stamp = format(int(time.time() * 1000), "x")
    for r in range(rows):
        idx = list(range(r * c, min(n, r * c + c)))
        ws = [round(asp[i] * h) for i in idx]
        x = round(box["x"] + (box["w"] - (sum(ws) + gap * (len(idx) - 1))) / 2)
        y = round(y0 + r * (h + LH + gap))
        for k, i in enumerate(idx):
            cid = f"ck{stamp}{i}"
            rect = {"x": x, "y": y, "w": ws[k], "h": h}
            out += _ck_div(rect, items[i]["svg"], cid, items[i].get("name", ""))
            nm = items[i].get("name")
            if labels and nm:
                lw = max(ws[k], 160)
                out += _label(round(x + (ws[k] - lw) / 2), y + h + 4, lw, nm, cid)
            placed.append({"id": cid, "name": nm, **rect})
            x += ws[k] + gap
    return out, placed


def _is_dark(tag: str) -> bool:
    if "data-bg-gradient" in tag:
        return True
    m = re.search(r'data-bg="#([0-9a-fA-F]{6})', tag)
    if not m:
        return False
    h = m.group(1)
    r, g, b = int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16)
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5


def insert_into_page(deck_html: str, page: int, fragment: str):
    """page(1始まり。0以下や大きすぎは末尾)の .slide の閉じる直前に fragment を入れる。"""
    starts = [m.start() for m in re.finditer(r'<div\b[^>]*\bclass="[^"]*\bslide\b[^"]*"', deck_html)]
    if not starts:
        raise ValueError("デッキに .slide が無い")
    p = (page - 1) if page and 1 <= page <= len(starts) else len(starts) - 1
    if _is_dark(deck_html[starts[p]:deck_html.index(">", starts[p]) + 1]):
        # 暗いスライドでは名前の文字枠を白に（SlideKit の isDarkSlide と同じ判定: グラデ or 背景の明るさ < 0.5）
        fragment = re.sub(r'(<div class="tb" data-ck3d-label-for[^>]*?)data-color="#121212"([^>]*?)color:#121212',
                          r'\1data-color="#fafafa"\2color:#fafafa', fragment)
    pos, depth = starts[p], 0
    for m in re.finditer(r'<div\b|</div\s*>', deck_html[pos:]):
        depth += 1 if m.group(0).startswith('<div') else -1
        if depth == 0:
            at = pos + m.start()
            return deck_html[:at] + fragment + deck_html[at:], p + 1
    raise ValueError("スライドの閉じタグが見つからない")


def register(mcp):
    @mcp.tool()
    def cadkit_to_slide(slide_path: str, model: str = "", project_path: str = "", svg_path: str = "",
                        page: int = 0, box: dict = None, view: str = "iso", style: str = "cel",
                        layout: str = "single", items: list = None, labels: bool = True,
                        name: str = "", gap: int = 24, cols: int = 0, live: bool = True, spin: int = 0) -> dict:
        """CadKit のモデルを色つきSVGにして、SlideKit のデッキ(slide_path)の page ページへ絵（.ck3d）として置く。
        単体: model（見本名）か project_path（.cadkit.json）か svg_path（用意済みSVG）。
        複数: layout='row'|'grid' と items=[{model|project_path|svg_path, name?}]。labels=true で名前の文字枠(.tb)を下に添える。
        live=true（既定）: CadKit のモデルは export.glb_color で GLB も作り、スライドショーで回せる3D（.ck3d-live）にする。
        spin=秒あたりの回転度数（0=回さない）。svg_path・並べた絵（export.layout）は回せる3Dにしない。
        box={x,y,w,h} が無ければ本文の領域(80,120,1120x520)に余白4%で収めて中央。デッキは書く前に控えを取る。PPTXは作らない。"""
        specs = items if (layout in ("row", "grid") and items) else [{"model": model, "project_path": project_path,
                                                                    "svg_path": svg_path, "name": name}]
        if layout in ("row", "grid") and items and not any(i.get("svg_path") for i in items):
            res = _export_layout(items, layout, view, style, (1600, 700 if layout == "row" else 900), labels,
                                 None if not gap or gap == 24 else gap, cols or None)
            frag, placed = place_layout(res, box)
            deck = _files.resolve(slide_path)
            new, pg = insert_into_page(deck.read_text(encoding="utf-8"), page, frag)
            wr = _files.backup_and_write(slide_path, new)
            svgsave = _files.backup_and_write("kits-mcp/out/cadkit_layout_last.svg", res["svg"])
            return {"path": wr["path"], "backup": wr["backup"], "page": pg, "placed": placed, "sources": ["export.layout"],
                    "seconds": res["_sec"], "shapes": res.get("shapes"), "svg_saved": svgsave["path"],
                    "note": "ロボの生成は1体約65秒。同じ絵を使い回すなら svg_saved を svg_path に渡す", "pptx": "作り直していない"}
        got = []
        for it in specs:
            sp = it.get("svg_path")
            if sp:
                svg = _files.resolve(sp).read_text(encoding="utf-8")
                src = "svg_path"
            else:
                svg = _export_svg(it.get("model", ""), it.get("project_path", ""), view, style)
                src = "cadkit"
            glb, why = (None, None)
            if live and src == "cadkit" and not (layout in ("row", "grid") and len(specs) > 1):
                glb, why = _export_glb(view)
            got.append({"svg": svg, "name": it.get("name", ""), "src": src, "glb": glb, "why": why})
        if not got or not got[0]["svg"]:
            raise ValueError("model / project_path / svg_path のどれかが要る")
        deck = _files.resolve(slide_path)
        text = deck.read_text(encoding="utf-8")
        if layout in ("row", "grid") and len(got) > 1:
            frag, placed = build_layout(got, layout, box, gap, cols or None, labels)
        else:
            frag, placed = build_single(got[0]["svg"], box, got[0]["name"], glb=got[0].get("glb"), spin=spin)
            if labels and got[0]["name"]:
                r = placed[0]
                lw = max(r["w"], 160)
                frag += _label(round(r["x"] + (r["w"] - lw) / 2), r["y"] + r["h"] + 4, lw, got[0]["name"], r["id"])
        new, pg = insert_into_page(text, page, frag)
        wr = _files.backup_and_write(slide_path, new)
        return {"path": wr["path"], "backup": wr["backup"], "page": pg, "placed": placed,
                "sources": [g["src"] for g in got], "pptx": "作り直していない（必要なら slidekit_to_pptx を別に）",
                "live": bool(got[0].get("glb")), "live_skipped": got[0].get("why"),
                "glb_bytes": (len(got[0]["glb"]) * 3 // 4) if got[0].get("glb") else 0}


def _ck(cmd, params, timeout=900):
    """CadKit の命令を呼び、result を返す（失敗は分かる文で止める）。"""
    from ._chrome import POOL
    out = POOL.ev("window.__ckCmd(%s,%s)" % (json.dumps(cmd), json.dumps(params, ensure_ascii=False)),
                  await_promise=True, timeout=timeout)
    res = json.loads(out or "null")
    if not res or res.get("ok") is False:
        raise RuntimeError("%s が使えない（CadKit側が未導入か失敗）: %s" % (cmd, str(res)[:300]))
    return res.get("result", res)


def _page_ready():
    from . import cadkit_cmd
    cadkit_cmd._ensure()


def _export_svg(model, project_path, view, style):
    """CadKit で export.svg_color を呼ぶ。返りは SVG 文字列（PNG に逃げた時は data URL を img にした SVG）。"""
    from . import cadkit
    target = project_path or model
    if not target:
        return ""
    cadkit._open(target)
    r = _ck("export.svg_color", {"view": view, "style": style})
    if r.get("fallback") == "png":
        w, h = r["w"], r["h"]
        return ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 %s %s"><image href="%s" width="%s" height="%s"/></svg>'
                % (w, h, r["png"], w, h))
    return r["svg"]


def _export_glb(view):
    """開いているモデルを export.glb_color で GLB（base64）にする。大きすぎ・失敗は None（理由も返す）。"""
    try:
        g = _ck("export.glb_color", {"view": view}, timeout=900)
    except Exception as e:  # noqa: BLE001
        return None, "export.glb_color が使えない: " + str(e)[:160]
    if not glb_ok(g.get("glb")):
        return None, "GLB が大きすぎるか形が正しくない（%s バイト）" % g.get("bytes")
    return g["glb"], None


def _export_layout(specs, layout, view, style, box_wh, labels, gap, cols):
    """export.layout を1回呼ぶ。specs: [{model|project_path, name, options?}] → 1枚のSVGと、各モデルの位置。"""
    _page_ready()
    items = []
    for it in specs:
        d = {"name": it.get("name", "")}
        if it.get("project_path"):
            d["project"] = _files.resolve(it["project_path"]).read_text(encoding="utf-8")
        else:
            d["model"] = it.get("model") or "tinrobot"
            if it.get("options"):
                d["options"] = it["options"]
        items.append(d)
    p = {"items": items, "layout": layout, "view": view, "style": style, "labels": bool(labels),
         "box": {"w": box_wh[0], "h": box_wh[1]}}
    if gap is not None:
        p["gap"] = gap
    if cols:
        p["cols"] = cols
    t0 = time.time()
    r = _ck("export.layout", p, timeout=1500)
    r["_sec"] = round(time.time() - t0, 1)
    return r


def place_layout(res, box=None):
    """export.layout の結果を、スライドの枠に収めて .ck3d 1つ＋名前の .tb にする。"""
    cid = "ck" + format(int(time.time() * 1000), "x")
    r = fit((res["w"], res["h"]), box or BODY)
    sc = r["w"] / res["w"]
    out = _ck_div(r, res["svg"], cid, "")
    placed = []
    for it in res.get("items", []):
        lab = it.get("label")
        if lab and it.get("name"):
            lw = round(lab["w"] * sc)
            lx, ly = r["x"] + round(lab["x"] * sc), r["y"] + round(lab["y"] * sc)
            out += _label(lx, ly, lw, it["name"], cid)
        placed.append({"name": it.get("name"), "x": r["x"] + round(it["x"] * sc), "y": r["y"] + round(it["y"] * sc),
                       "w": round(it["w"] * sc), "h": round(it["h"] * sc)})
    return out, [{"id": cid, **r}] + placed


# ===== 素材ライブラリ（第12波）: SlideKit/ck3d-library/ に <id>.svg と index.json =====
LIB_DIR = "SlideKit/ck3d-library"
# 視点は担当Xの robots-export.md の確定どおり（鉄の童・鞠の童は front＝iso だと背中側が写る、土蜘蛛は bird）
DEFAULT_LIBRARY = [
    {"id": "tin", "name": "鉄の童", "group": "ロボット", "model": "tin", "view": "front", "style": "cel", "tags": ["ロボ", "ブリキ"]},
    {"id": "maru-a", "name": "鞠の童（宇宙服）", "group": "ロボット", "model": "maru-a", "view": "front", "style": "cel", "tags": ["ロボ", "白", "オレンジ"]},
    {"id": "maru-b", "name": "鞠の童（ミント）", "group": "ロボット", "model": "maru-b", "view": "front", "style": "cel", "tags": ["ロボ", "ミント", "サンゴ"]},
    {"id": "maru-c", "name": "鞠の童（夜空）", "group": "ロボット", "model": "maru-c", "view": "front", "style": "cel", "tags": ["ロボ", "紺", "黄"]},
    {"id": "spider", "name": "土蜘蛛", "group": "ロボット", "model": "spider", "view": "bird", "style": "cel", "tags": ["ロボ", "六脚", "蜘蛛"],
     "glbMax": 4.5 * 1024 * 1024},  # 脚・車輪・関節が細かく 3.8MB（14万三角形）ある。三角形を減らすと部品が落ちるので上限を上げる
    {"id": "momo-bear", "name": "くま（もも）", "group": "動物", "project_path": "CadKit/models/momo-bear.json", "tags": ["くま", "ぬいぐるみ"]},
    {"id": "miharu-bear", "name": "くま（みはる）", "group": "動物", "project_path": "CadKit/models/miharu-bear.json", "tags": ["くま", "ぬいぐるみ"]},
    {"id": "forklift-driver", "name": "作業員（ヘルメット）", "group": "人", "project_path": "CadKit/models/forklift-driver.json", "tags": ["倉庫", "運転手", "人"]},
    {"id": "forklift", "name": "フォークリフト", "group": "乗り物", "project_path": "CadKit/models/forklift-with-driver.json", "tags": ["倉庫", "車両"]},
]

_MAKE_JS = r"""(async(m)=>{const P=window.CK_PAINT;
 if(m==='tin')P.makeRobot({style:'v1'});
 else if(/^maru-[abc]$/.test(m))P.makeRobot({style:'v4',palette:m.slice(5)});
 else if(m==='spider')P.makeSpider({lite:true});
 else throw new Error('登録名「'+m+'」は tin|maru-a|maru-b|maru-c|spider');
 return window.__bodies?window.__bodies().length:0;})(%s)"""


def strip_project(svg: str) -> str:
    """素材の SVG から作り直し用の project を外す（素材は登録名・ファイル名で CadKit に作り直してもらう。SVG を軽くする）。"""
    def rep(m):
        try:
            o = json.loads(html.unescape(m.group(2)))
        except Exception:  # noqa: BLE001
            return m.group(0)
        o["project"] = None
        return m.group(1) + html.escape(json.dumps(o, ensure_ascii=False), quote=False) + m.group(3)
    return re.sub(r'(<metadata id="cadkit3d">)([\s\S]*?)(</metadata>)', rep, svg, count=1)


def _make_model(it):
    """1項目のモデルを、開いている CadKit に作る。返り: 体の数。"""
    from ._chrome import POOL
    if it.get("project_path"):
        data = _files.resolve(it["project_path"]).read_text(encoding="utf-8")
        POOL.ev("window.__lpOk=undefined;window.__lpErr=undefined;Promise.resolve(window.__loadProject(%s))"
                ".then(function(){window.__lpOk=1}).catch(function(e){window.__lpErr=String(e)})" % json.dumps(data))
        t0 = time.time()
        while time.time() - t0 < 600:
            err = POOL.ev("window.__lpErr||null")
            if err:
                raise RuntimeError("読み込み失敗: " + err)
            if POOL.ev("window.__lpOk===1&&!!window.__bodies&&window.__bodies().length>0"):
                break
            time.sleep(0.5)
        else:
            raise TimeoutError("プロジェクトの読み込みが終わらない")
        return POOL.ev("window.__bodies().length")
    return POOL.ev(_MAKE_JS % json.dumps(it.get("model", "")), await_promise=True, timeout=900)


LIB_GLB_MAX = 3 * 1024 * 1024  # 素材ごとの GLB の上限の既定（ライブラリ全体が大きくなりすぎないように）。素材の glbMax で上書きできる


def glb_cap(it) -> int:
    """素材ごとの GLB の上限（バイト）。items の glbMax があればそれ（既定 3MB）。"""
    try:
        v = int(float(it.get("glbMax") or 0))
    except (TypeError, ValueError):
        v = 0
    return v if v > 0 else LIB_GLB_MAX


def glb_skip_reason(nbytes, cap, triangles=None) -> str:
    """上限を超えた GLB を付けない理由（三角形は減らさない: 減らすと小さい部品が落ちる）。"""
    return ("GLB が %d バイトで上限 %d を超える（三角形 %s。減らすと小さい部品が落ちるので付けない＝SVG だけ。"
            "素材の glbMax で上限を上げられる）" % (nbytes, cap, triangles))


def build_library(items=None, out_dir: str = "", view: str = "iso", style: str = "cel", log=None, live: bool = True) -> dict:
    """素材を色つきSVGにして登録し、file:// で読むためのスクリプトも書く。失敗は failed に入れる。"""
    _page_ready()
    items = items or DEFAULT_LIBRARY
    out = out_dir or LIB_DIR
    index_dir = out.rstrip("/")
    idx_path = index_dir + "/index.json"
    script_path = index_dir + "/index.js"
    p = _files.resolve(idx_path)
    index = {"v": 1, "items": []}
    if p.exists():
        try:
            index = json.loads(p.read_text(encoding="utf-8"))
        except Exception:  # noqa: BLE001 壊れていたら作り直す（控えは backup_and_write が取る）
            index = {"v": 1, "items": []}
    done, failed, wrote_idx = [], [], False
    for it in items:
        t0 = time.time()
        try:
            if not it.get("id") or not (it.get("model") or it.get("project_path")):
                raise ValueError("id と model か project_path が要る")
            _ck("project.new", {"kernel": "occt"})
            nb = _make_model(it)
            v, st = it.get("view") or view, it.get("style") or style
            r = _ck("export.svg_color", {"view": v, "style": st, "noProject": True}, timeout=900)
            if r.get("fallback") == "png" or not r.get("svg"):
                raise RuntimeError("図形が多すぎて PNG に逃げた（ライブラリは SVG だけ）")
            svg = strip_project(r["svg"])
            wr = _files.backup_and_write(f"{index_dir}/{it['id']}.svg", svg)
            _files.backup_and_write(f"{index_dir}/{it['id']}.svg.js",
                                    "window.CK3D_LIB_SVG=window.CK3D_LIB_SVG||{};window.CK3D_LIB_SVG[%s]=%s;\n"
                                    % (json.dumps(it["id"]), json.dumps(svg, ensure_ascii=False)))
            glbBytes, glbWhy, tris = 0, None, None
            if live:  # 回せる3D: <id>.glb.js（window.CK3D_GLB['id']='BASE64'）。素材ごとに 3MB まで
                try:
                    gp = {"view": v}
                    if it.get("maxTriangles"):
                        gp["maxTriangles"] = int(it["maxTriangles"])
                    g = _ck("export.glb_color", gp, timeout=900)
                    b = re.sub(r"\s+", "", g.get("glb") or "")
                    nbytes = len(b) * 3 // 4
                    # 上限を超えても三角形は減らさない: CadKit の maxTriangles は小さい体から落とす（土蜘蛛で車輪・関節が消えた）ので見た目が変わる
                    tris = g.get("triangles")
                    cap = glb_cap(it)
                    if glb_ok(b) and nbytes <= cap:
                        _files.backup_and_write(f"{out.rstrip('/')}/{it['id']}.glb.js",
                                                "window.CK3D_GLB=window.CK3D_GLB||{};window.CK3D_GLB[%s]='%s';\n" % (json.dumps(it["id"]), b))
                        glbBytes = nbytes
                    else:
                        glbWhy = glb_skip_reason(nbytes, cap, g.get("triangles"))
                except Exception as e:  # noqa: BLE001
                    glbWhy = "export.glb_color: " + str(e)[:160]
            src = {"model": it["model"]} if it.get("model") else {"file": "models/" + it["project_path"].split("/")[-1]}
            ent = {"id": it["id"], "name": it.get("name") or it["id"], "group": it.get("group") or "その他",
                   "svg": it["id"] + ".svg", "view": r.get("view", v), "style": r.get("style", st),
                   "size_mm": r.get("size_mm"), "shapes": r.get("shapes"), "source": src, "tags": it.get("tags") or []}
            if glbBytes:
                ent["glb"] = True
                ent["glbBytes"] = glbBytes
            index["items"] = [e for e in index["items"] if e.get("id") != it["id"]] + [ent]
            done.append({"id": it["id"], "bodies": nb, "shapes": r.get("shapes"), "bytes": wr["bytes"], "glbBytes": glbBytes, "glbSkipped": glbWhy, "triangles": tris if live else None,
                         "sec": round(time.time() - t0, 1), "backup": wr.get("backup")})
            # 1項目ごとに index.json を書く（途中で止まっても、できた分は使える）
            script = "window.CK3D_LIB_INDEX=" + json.dumps(index, ensure_ascii=False) + ";\n"
            if not wrote_idx:
                _files.backup_and_write(idx_path, index, is_json=True)
                _files.backup_and_write(script_path, script)
                wrote_idx = True
            else:
                p.write_text(json.dumps(index, ensure_ascii=False, indent=1), encoding="utf-8")
                _files.resolve(script_path).write_text(script, encoding="utf-8")
        except Exception as e:  # noqa: BLE001
            failed.append({"id": it.get("id"), "error": str(e)[:300], "sec": round(time.time() - t0, 1)})
        if log:
            log((done + failed)[-1])
    return {"index": str(p), "dir": str(_files.resolve(out)), "done": done, "failed": failed,
            "count": len(index["items"])}


_register_lib_base = register


def register(mcp):  # noqa: F811  既存の register に1道具を足す
    _register_lib_base(mcp)

    @mcp.tool()
    def cadkit_build_library(items: list = None, out_dir: str = "", view: str = "iso", style: str = "cel", live: bool = True) -> dict:
        """3D素材ライブラリを作る。items=[{id,name,group,model|project_path,view?,style?,tags?}]（省略で既定の9つ:
        鉄の童・鞠の童a/b/c・土蜘蛛・くま2つ・作業員・フォークリフト）を CadKit の export.svg_color で色つきSVGにし、
        out_dir（既定 SlideKit/ck3d-library）に <id>.svg と index.json を書く。file:// 用の <id>.svg.js と index.js も作る。index.json は既存とマージ。
        ロボは1体約65秒。失敗した項目は飛ばして failed に並べる。
        live=true（既定）: export.glb_color で GLB も作り <id>.glb.js に書く（素材ごとに 3MB まで。index に glb:true・glbBytes）。"""
        return build_library(items, out_dir, view, style, live=live)
