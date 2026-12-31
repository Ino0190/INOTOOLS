"""BezierKit の道具（headless Chrome ＋ CDP で本体の関数を呼ぶ）。

キット本体に依存する公開名（変わったらここだけ直す。BezierKit/index.html を grep で確かめた）:
  openDocument(File)            … .svg/.ai/.pdf を開く（Promise）
  buildExportSvg(selectionOnly) … 書き出し用 SVG テキスト
  buildPdf({...}).text          … ベクターPDF（latin1 文字列）/ pdfBytes(text) でバイト列
  buildPptxBlob({...}).blob     … PPTX の Blob
  window.__bkNyuko={makeCutline, fillDlg, params, checks, build}  … 入稿（カットライン・.ai）
  tidyApplyToPath(path, opts)   … 整える（吸着・対称化）
  applyPaletteToRecolor(colors) / applyRecolor() / RECOLOR_PALSETS … 配色の差し替え

道具:
  bezierkit_export(svg_path, format, out?, options?)  format: svg|pdf|png|pptx|nyuko_ai
  bezierkit_cutline(svg_path, margin_mm, round_mm, out?)
  bezierkit_tidy(svg_path, out?, snap_hv, symmetric, strength)
  bezierkit_recolor(svg_path, palette, out?)   palette: 色の配列 か RECOLOR_PALSETS の id
  bezierkit_icons(query?, color?, out_dir?, write?)   … アイコンカタログ（icons-data.js）を名前/タグで引き SVG を書く
  bezierkit_illust_check(svg_path)                   … Kiro が描いた SVG の PPTX 適性（cdp-check.py illust）
"""
from __future__ import annotations

import base64
import json

from . import _files
from ._chrome import POOL, file_url

PAGE = "BezierKit/index.html"
READY = ("typeof openDocument==='function' && typeof buildExportSvg==='function' "
         "&& typeof buildPdf==='function'")


def _page_url():
    return file_url(PAGE)


RASTER_MIME = {
    ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
    ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp",
}


def _open(path: str):
    p = _files.resolve(path)
    POOL.open(_page_url(), READY)
    suf = p.suffix.lower()
    if suf == ".svg":
        txt = p.read_text(encoding="utf-8")
        POOL.ev(
            "(async()=>{await openDocument(new File([%s],%s,{type:'image/svg+xml'}));return true;})()"
            % (json.dumps(txt), json.dumps(p.name)),
            await_promise=True, timeout=300,
        )
    elif suf in RASTER_MIME:
        # ラスター画像は「絵として置く」(placeImageFile)。openDocument はベクターしか開けない。
        b64 = base64.b64encode(p.read_bytes()).decode()
        placed = POOL.ev(
            "(async()=>{const b=Uint8Array.from(atob(%s),c=>c.charCodeAt(0));"
            "const f=new File([b],%s,{type:%s});const n0=state.paths.length;"
            "placeImageFile(f);"
            "for(let i=0;i<600;i++){if(state.paths.length>n0&&state.paths.some(x=>x.type==='image'))break;"
            "await new Promise(r=>setTimeout(r,25));}"
            "return state.paths.filter(x=>x.type==='image').length;})()"
            % (json.dumps(b64), json.dumps(p.name), json.dumps(RASTER_MIME[suf])),
            await_promise=True, timeout=300,
        )
        if not placed:
            raise RuntimeError(f"画像を配置できなかった: {p.name}")
    else:
        b64 = base64.b64encode(p.read_bytes()).decode()
        mime = "application/pdf" if suf in (".pdf", ".ai") else "application/octet-stream"
        POOL.ev(
            "(async()=>{const b=Uint8Array.from(atob(%s),c=>c.charCodeAt(0));"
            "await openDocument(new File([b],%s,{type:%s}));return true;})()"
            % (json.dumps(b64), json.dumps(p.name), json.dumps(mime)),
            await_promise=True, timeout=300,
        )
    return p


def _default_out(p, tag, ext):
    return str(p.with_name(f"{p.stem}_{tag}{ext}"))


def _latin1_bytes(text: str) -> bytes:
    return bytes(ord(c) & 255 for c in text)


def register(mcp):
    @mcp.tool()
    def bezierkit_export(svg_path: str, format: str = "pdf", out_path: str = "",
                         options: dict | None = None) -> dict:
        """BezierKit で図形ファイルを開いて書き出す。
        format: svg / pdf / png / pptx / nyuko_ai（入稿用の .ai。プリセット・塗り足し・検査結果つき）。
        入力は .svg（.ai/.pdf も可）。out_path 省略時は入力の隣に作る。既存なら控えを取る。"""
        fmt = format.lower()
        p = _open(svg_path)
        options = options or {}
        if fmt == "svg":
            svg = POOL.ev("buildExportSvg(true)", timeout=300)
            out = out_path or _default_out(p, "export", ".svg")
            data = '<?xml version="1.0" encoding="UTF-8"?>\n' + svg
            res = _files.backup_and_write(out, data)
        elif fmt == "pdf":
            text = POOL.ev("buildPdf({textBox:false,selectionOnly:false}).text", timeout=300)
            out = out_path or _default_out(p, "export", ".pdf")
            res = _files.backup_and_write(out, _latin1_bytes(text))
        elif fmt == "png":
            dataurl = POOL.ev(
                "(async()=>{const svg=buildExportSvg(false);"
                "const u=URL.createObjectURL(new Blob([svg],{type:'image/svg+xml'}));"
                "const img=new Image();await new Promise((r,j)=>{img.onload=r;img.onerror=j;img.src=u;});"
                "const cv=document.createElement('canvas');cv.width=ART.w;cv.height=ART.h;"
                "cv.getContext('2d').drawImage(img,0,0);URL.revokeObjectURL(u);"
                "return cv.toDataURL('image/png');})()",
                await_promise=True, timeout=300,
            )
            out = out_path or _default_out(p, "export", ".png")
            res = _files.backup_and_write(out, base64.b64decode(dataurl.split(",", 1)[1]))
        elif fmt == "pptx":
            b64 = POOL.ev(
                "(async()=>{const r=buildPptxBlob({textBox:true,selectionOnly:false});"
                "const buf=new Uint8Array(await r.blob.arrayBuffer());let s='';"
                "for(let i=0;i<buf.length;i+=32768)s+=String.fromCharCode.apply(null,buf.subarray(i,i+32768));"
                "return btoa(s);})()",
                await_promise=True, timeout=300,
            )
            out = out_path or _default_out(p, "export", ".pptx")
            res = _files.backup_and_write(out, base64.b64decode(b64))
        elif fmt == "nyuko_ai":
            got = json.loads(POOL.ev(
                "(async()=>{window.__bkNyuko.fillDlg();"
                "const q=window.__bkNyuko.params();const checks=window.__bkNyuko.checks(q);"
                "const r=await window.__bkNyuko.build(q);"
                "return JSON.stringify({text:r.text,cut:r.cut,checks:checks});})()",
                await_promise=True, timeout=300,
            ))
            out = out_path or _default_out(p, "nyuko", ".ai")
            res = _files.backup_and_write(out, _latin1_bytes(got["text"]))
            res["cutlines"] = got.get("cut")
            res["checks"] = got.get("checks")
        else:
            raise ValueError(f"format は svg/pdf/png/pptx/nyuko_ai のどれか: {format}")
        res["format"] = fmt
        return res

    @mcp.tool()
    def bezierkit_cutline(svg_path: str, margin_mm: float = 2.0, round_mm: float = 1.5,
                          out_path: str = "", thresh_pct: int = 50) -> dict:
        """選んだ画像・図形からカットライン（白フチ＋角丸め→M100 の切り線）を作り、SVG に書き出す。"""
        p = _open(svg_path)
        got = POOL.ev(
            "(async()=>{$('cutMargin').value=%s;$('cutRound').value=%s;$('cutTol').value='0.1';"
            "$('cutThresh').value=%s;"
            "setSelection(state.paths.filter(p=>!p.clipMask).map(p=>p.id));"
            "const r=await window.__bkNyuko.makeCutline();"
            "return r&&r.ids?r.ids.length:0;})()"
            % (json.dumps(margin_mm), json.dumps(round_mm), json.dumps(thresh_pct)),
            await_promise=True, timeout=300,
        )
        svg = POOL.ev("buildExportSvg(true)", timeout=300)
        out = out_path or _default_out(p, "cutline", ".svg")
        res = _files.backup_and_write(out, '<?xml version="1.0" encoding="UTF-8"?>\n' + svg)
        res["cutlines"] = got
        return res

    @mcp.tool()
    def bezierkit_tidy(svg_path: str, out_path: str = "", snap_hv: bool = True,
                       symmetric: bool = False, strength: int = 100) -> dict:
        """ラフな線を整える（snap_hv=水平/垂直に吸着、symmetric=左右対称化）。SVG に書き出す。"""
        p = _open(svg_path)
        opts = json.dumps({"snapHV": snap_hv, "sym": symmetric, "strength": strength})
        n = POOL.ev(
            "(()=>{let n=0;for(const p of state.paths){tidyApplyToPath(p,%s);n++;}render();return n;})()" % opts,
            timeout=300,
        )
        svg = POOL.ev("buildExportSvg(true)", timeout=300)
        out = out_path or _default_out(p, "tidy", ".svg")
        res = _files.backup_and_write(out, '<?xml version="1.0" encoding="UTF-8"?>\n' + svg)
        res["paths"] = n
        return res

    @mcp.tool()
    def bezierkit_recolor(svg_path: str, palette, out_path: str = "") -> dict:
        """配色を差し替える。palette は色の配列（例 ["#21537f","#c62828"]）か RECOLOR_PALSETS の id。SVG に書き出す。"""
        p = _open(svg_path)
        if isinstance(palette, str):
            colors_js = ("(RECOLOR_PALSETS.find(x=>x.id===%s)||{}).colors" % json.dumps(palette))
        else:
            colors_js = json.dumps(list(palette))
        rows = POOL.ev(
            "(()=>{const colors=%s;if(!colors||!colors.length)throw new Error('palette が空／id が無い');"
            "state.selectedPaths=[];state.selectedPath=null;recolorScope=null;"
            "const g=id=>document.getElementById(id);g('recolorList').replaceChildren();"
            "const n=applyPaletteToRecolor(colors);applyRecolor();return n;})()" % colors_js,
            timeout=300,
        )
        svg = POOL.ev("buildExportSvg(true)", timeout=300)
        out = out_path or _default_out(p, "recolor", ".svg")
        res = _files.backup_and_write(out, '<?xml version="1.0" encoding="UTF-8"?>\n' + svg)
        res["rows"] = rows
        return res


# ====================================================================
# アイコンカタログ・イラスト検査（2026-11-14）
#   bezierkit_icons: BezierKit/icons-data.js（window.ICONS・正本）を node で評価して検索。SVG の組み方は
#                    icons.html の svgText と同じ（既定線幅8・currentColor・viewBox 0 0 96 96）
#   bezierkit_illust_check: BezierKit/cdp-check.py illust <svg> を回し、JSON 行・注意・NG・ILLUST_OK/NG を拾う
# ====================================================================
import re as _re
import shutil as _shutil
import subprocess as _sp

ICONS_JS = "BezierKit/icons-data.js"
CDP_CHECK = "BezierKit/cdp-check.py"


def _load_icons() -> list:
    js = _files.resolve(ICONS_JS)
    node = _shutil.which("node") or "/opt/homebrew/bin/node"
    code = ("const fs=require('fs');const window={};"
            "new Function('window',fs.readFileSync(process.argv[1],'utf8'))(window);"
            "process.stdout.write(JSON.stringify(window.ICONS||[]));")
    proc = _sp.run([node, "-e", code, str(js)], capture_output=True, text=True, timeout=30)
    if proc.returncode != 0:
        raise RuntimeError("icons-data.js を読めない: " + proc.stderr[-300:])
    return json.loads(proc.stdout)


def _icon_svg(ic: dict, color: str = "") -> str:
    """icons.html の svgText と同じ組み方。color を渡すと currentColor をその色に置く（SlideKit に貼る用）。"""
    parts = []
    for p in ic.get("paths", []):
        fill = p.get("fill") or "none"
        stroke = p["stroke"] if "stroke" in p else ("currentColor" if fill == "none" else "none")
        sw = p["width"] if p.get("width") is not None else 8
        a = f'<path d="{p["d"]}" fill="{fill}" stroke="{stroke}"'
        if stroke != "none":
            a += f' stroke-width="{sw}" stroke-linecap="round" stroke-linejoin="round"'
        if p.get("fr"):
            a += f' fill-rule="{p["fr"]}"'
        if p.get("opacity"):
            a += f' opacity="{p["opacity"]}"'
        parts.append(a + "/>")
    svg = ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="96" height="96" role="img" '
           f'aria-label="{ic.get("name", ic.get("id", ""))}">' + "".join(parts) + "</svg>")
    if color:
        svg = svg.replace("currentColor", color)
    return svg


def register_icons(mcp):
    @mcp.tool()
    def bezierkit_icons(query: str = "", color: str = "", out_dir: str = "", write: bool = False, limit: int = 20,
                        kind: str = "", group: str = "") -> dict:
        """BezierKit のアイコンカタログ（icons-data.js・178個）を引く。query は id・名前・タグ・群の部分一致（空白区切りは OR・空なら全部）。
        kind='資料' で資料用（52個・2026-11-19）だけ、'道具' で BezierKit/CadKit の操作ボタン用だけ。
        group は資料用の群（共通・人と役割・体とコンディション・物流・製造・データと機器・授業とリサーチ）の部分一致。
        返り: icons:[{num,id,name,tags,paths(本数),svg}]・count。write=true で kits-mcp/out/icons/<id>.svg（out_dir 指定可）に書き path を付ける。
        color（例 '#21537f'）で線・塗りの currentColor をその色に置く＝SlideKit/DashboardKit に貼る色で出す。
        SVG は icons.html の「⇩ SVG」と同じ組み方（viewBox 0 0 96 96・既定線幅8）。"""
        icons = _load_icons()
        words = [w.lower() for w in str(query or "").split() if w.strip()]
        def hit(ic):
            if not words:
                return True
            hay = " ".join([str(ic.get("id", "")), str(ic.get("name", "")), str(ic.get("group", ""))]
                           + [str(t) for t in ic.get("tags", [])]).lower()
            return any(w in hay for w in words)
        def kind_ok(ic):
            k = ic.get("kind") or "道具"
            return (not kind or k == kind) and (not group or group in str(ic.get("group") or ""))
        found = [ic for ic in icons if kind_ok(ic) and hit(ic)][:max(1, int(limit))]
        outd = _files.resolve(out_dir) if out_dir else _files.resolve("kits-mcp/out/icons")
        rows = []
        for ic in found:
            svg = _icon_svg(ic, color)
            row = {"num": ic.get("num"), "id": ic.get("id"), "name": ic.get("name"), "tags": ic.get("tags", []),
                   "kind": ic.get("kind") or "道具", "group": ic.get("group") or "",
                   "paths": len(ic.get("paths", [])), "svg": svg}
            if write:
                outd.mkdir(parents=True, exist_ok=True)
                wr = _files.backup_and_write(str(outd / f"{ic.get('id')}.svg"), svg)
                row["path"] = wr["path"]
            rows.append(row)
        return {"count": len(rows), "total": len(icons), "icons": rows}

    @mcp.tool()
    def bezierkit_illust_check(svg_path: str) -> dict:
        """Kiro が描いた SVG が PPTX（SlideKit）に図形のまま渡るかを検査する（BezierKit/cdp-check.py illust）。
        ①使わない要素（filter/mask/clipPath/text…）②色の推奨セット外（注意）③BezierKit で開くと落ちる図形
        ④PPTX 確認の「出ないもの」を数え、⑤見比べ画像（BezierKit/_check/<名前>/compare.png）を作る。
        返り: ok(①③④が0)・shapes・imported・layers・artboard・pptx{kept,baked,text,lost,notes}・warnings・errors・compare_png。"""
        src = _files.resolve(svg_path)
        if not src.exists():
            raise FileNotFoundError(str(src))
        py = _shutil.which("python3") or "/opt/homebrew/bin/python3"
        proc = _sp.run([py, str(_files.resolve(CDP_CHECK)), "illust", str(src)], capture_output=True, text=True,
                       timeout=300, cwd=str(_files.resolve("BezierKit")))
        out = proc.stdout + "\n" + proc.stderr
        info, warns, errs, cmp = {}, [], [], ""
        for ln in out.splitlines():
            t = ln.strip()
            if t.startswith("{") and not info:
                try:
                    info = json.loads(t)
                except Exception:
                    pass
            elif t.startswith("注意:"):
                warns.append(t[3:].strip())
            elif t.startswith("NG:"):
                errs.append(t[3:].strip())
            elif t.startswith("VERIFY_OK"):
                cmp = t.split(None, 1)[1] if " " in t else ""
        ok = "ILLUST_OK" in out
        if not info and not ok and "ILLUST_NG" not in out:
            raise RuntimeError("illust 検査が走らなかった: " + out[-500:])
        return {"ok": ok, **{k: info.get(k) for k in ("shapes", "imported", "layers", "artboard", "pptx")},
                "warnings": warns, "errors": errs, "compare_png": cmp}


_register_base_bk = register


def register(mcp):  # noqa: F811
    _register_base_bk(mcp)
    register_icons(mcp)

