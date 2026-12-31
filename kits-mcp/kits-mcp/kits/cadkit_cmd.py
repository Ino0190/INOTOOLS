"""CadKit の命令の統一入口（CK_CMD）を AI から使う道具。SolidCraft の find_commands / call_command / batch と同じ形。

CadKit/index.html は読むだけ。窓口は CadKit 側の window.CK_CMD（cadkit-commands.js）:
  __ckList(filter) / __ckDescribe(id) / __ckCmd(id, params) / __ckBatch(commands, opts)
道具:
  cadkit_guide()                     … 使い方（読む順・落とし穴）。最初に1回
  cadkit_find_commands(filter?)      … 命令を探す（id・要約・読むだけか）
  cadkit_describe_command(id)        … 入力の形と例
  cadkit_call_command(id, params?)   … 1命令を実行（作りかけのモデルに積む）
  cadkit_batch(commands, dry_run?)   … まとめて実行。1つでも失敗したら全部巻き戻す
  cadkit_session(action, ...)        … new / status / save（.cadkit.json に書く）/ open（既存の見本や .cadkit.json を開く）
  cadkit_screenshot(view?, out?)     … 見た目を PNG にして kits-mcp/out/ に書く
  cadkit_export(format, out?)        … いまの体を STEP / IGES / STL / OBJ / 3MF / URDF(zip) のファイルにして kits-mcp/out/ に書く
  cadkit_import(path, plane?, dimension_mm?, measure?) … 画像・SVG・DXF・3Dファイルを拡張子で振り分け
  cadkit_trace_drawing(path, dimension_mm, measure?, plane?) … BezierKitで図面画像を中心線トレースして追加
  cadkit_drawing_files(kind, out?, ...) … 断面図・六面図・三面図を SVG と DXF のファイルにして kits-mcp/out/ に書く

状態: ページを開いたままにして、命令を重ねて積む（作りかけのモデルが残る）。
      他の cadkit_* 道具（line_art など）を呼ぶと別のページを開くので、作りかけは消える。
      残したい時は cadkit_session(action='save') で .cadkit.json に書いてから。
"""
from __future__ import annotations

import base64
import json
import math
import time
from typing import Literal

from . import _files
from ._chrome import POOL, file_url

PAGE = "CadKit/index.html"
QUERY = "allowFileOCCT=1&music=0&ckcmd=1"
READY = "typeof window.CK_CMD==='object' && typeof window.__ckBatch==='function' && !!window.__bodies"


def _ensure():
    """ページを開く（開いていれば開き直さない＝作りかけが残る）。OCCT が用意できるまで待つ。"""
    # session(open) and the viewer tools can put an existing model on a different
    # CadKit URL. Adopt that live document, including any uncommitted sketch.
    if POOL.ev_if_open(f"({READY}) && window.__ckReady!==false"):
        return
    POOL.open(file_url(PAGE, QUERY, ""), READY, ready_timeout=360)
    # 空の OCCT プロジェクトを用意（まだ作っていない時だけ）
    if not POOL.ev("window.__ckReady===true"):
        POOL.ev("window.__ckReady=false")
        r = json.loads(POOL.ev("window.__ckCmd('project.new',{kernel:'occt'})", await_promise=True, timeout=600) or "null")
        if not r or not r.get("ok"):
            raise RuntimeError("CadKit を OCCT で用意できなかった: %s" % (r,))
        POOL.ev("window.__ckReady=true")


def _call(expr: str, timeout: int = 900):
    _ensure()
    out = POOL.ev(expr, await_promise=True, timeout=timeout)
    return json.loads(out or "null")


def _import_sketch_source(source, options):
    # One evaluation holds the destination and the CDP lock through the transfer.
    # Only the installed BezierKit page is framed; input images are decoded as data.
    script = """(async (source,options)=>{
      let frame;
      try {
        if(typeof window.__ckPrepareSketchSvgImport!=='function')throw Error('CadKitを更新してください');
        const accept=window.__ckPrepareSketchSvgImport(options);
        let svg=source.svg;
        if(source.image){
          frame=document.createElement('iframe');frame.hidden=true;
          const loaded=new Promise((resolve,reject)=>{
            frame.onload=resolve;frame.onerror=()=>reject(Error('BezierKitを読み込めません'));
          });
          frame.src=source.page;document.body.appendChild(frame);await loaded;
          const bk=frame.contentWindow;
          if(typeof bk.traceDrawingSvg!=='function')throw Error('BezierKitの図面トレースを更新してください');
          const img=new bk.Image();img.src=source.image;await img.decode();
          svg=bk.traceDrawingSvg(img,source.trace);
        }
        return {ok:true,...accept(svg)};
      }catch(e){return {ok:false,error:e.message||String(e)};}
      finally{if(frame)frame.remove();}
    })"""
    with POOL.session():
        _ensure()
        r = POOL.ev(script + "(" + json.dumps(source) + "," + json.dumps(options) + ")", await_promise=True)
        if not r or not r.get("ok"):
            raise ValueError((r or {}).get("error", "図面を取り込めません"))
        POOL.ev("window.__ckReady=true")
        return r


def register(mcp):
    @mcp.tool()
    def cadkit_guide() -> dict:
        """CadKit を AI が操作する時の使い方。画像の図面・SVG/DXF・3Dモデルの使い分けを含む。"""
        _ensure()
        return {"guide": POOL.ev("window.CK_CMD.guide()")}

    @mcp.tool()
    def cadkit_find_commands(filter: str = "") -> dict:
        """CadKit の命令を探す。filter は id の一部・要約の言葉・分類名（sketch / feature / inspect / sheetmetal など）。
        省略すると全部。戻り: [{id, group, summary, readonly}]。入力の形は cadkit_describe_command で。"""
        _ensure()
        rows = json.loads(POOL.ev("window.__ckList(%s)" % json.dumps(filter or "")) or "[]")
        return {"count": len(rows), "commands": rows}

    @mcp.tool()
    def cadkit_describe_command(id: str) -> dict:
        """命令の入力の形（params の説明）と、そのまま使える例を返す。"""
        _ensure()
        r = POOL.ev("(()=>{try{return window.__ckDescribe(%s)}catch(e){return JSON.stringify({error:String(e.message)})}})()" % json.dumps(id))
        d = json.loads(r or "null")
        if not d or d.get("error"):
            raise ValueError((d or {}).get("error") or "命令が見つからない")
        return d

    @mcp.tool()
    def cadkit_call_command(id: str, params: dict | None = None) -> dict:
        """1つの命令を実行する。作りかけのモデルに積まれる（履歴・取り消し・保存がそのまま効く）。
        戻り: {ok, result, delta}。delta は増えた体（名前・外接箱・面数）と履歴の増分。ok:false の時は error に理由。
        実行したら inspect.bodies / inspect.measure / view.screenshot で結果を確かめる（成功の返事だけで済ませない）。"""
        return _call("window.__ckCmd(%s,%s)" % (json.dumps(id), json.dumps(params or {}, ensure_ascii=False)))

    @mcp.tool()
    def cadkit_batch(commands: list, dry_run: bool = False) -> dict:
        """命令をまとめて実行。commands は [{command, params}, ...]。1つでも失敗したら、全部を巻き戻して
        failed.index と error を返す（半端な状態を残さない）。dry_run=true で作って確かめて、必ず巻き戻す（試し打ち）。
        組み立ては 3〜10 命令ずつの batch にして、段ごとに inspect で確かめると、失敗の場所が分かりやすい。"""
        return _call("window.__ckBatch(%s,%s)" % (json.dumps(commands, ensure_ascii=False), json.dumps({"dryRun": bool(dry_run)})))

    @mcp.tool()
    def cadkit_session(action: str = "status", model: str = "", out_path: str = "", kernel: str = "occt") -> dict:
        """作りかけのモデルの管理。
        action='status': いまの体・履歴・スケッチの数。
        action='new': 空にして最初から（kernel: occt|manifold）。
        action='save': .cadkit.json に書く（out_path 省略は kits-mcp/out/session.cadkit.json。既存なら控え）。
        action='open': model（見本名 or .cadkit.json のパス）を開く。開いたあと命令を重ねて編集できる。"""
        a = (action or "status").lower()
        if a == "new":
            _ensure()
            r = json.loads(POOL.ev("window.__ckCmd('project.new',{kernel:%s})" % json.dumps(kernel), await_promise=True, timeout=300) or "null")
            POOL.ev("window.__ckReady=true")
            return r
        if a == "save":
            r = _call("window.__ckCmd('project.save',{})")
            if not r.get("ok"):
                raise RuntimeError(r.get("error"))
            wr = _files.backup_and_write(out_path or "kits-mcp/out/session.cadkit.json", r["result"]["project"], is_json=True)
            return {"path": wr["path"], "backup": wr.get("backup"), "bytes": wr["bytes"], "ops": len(r["result"]["project"].get("ops") or [])}
        if a == "open":
            from .cadkit import _open
            if not model:
                raise ValueError("model（見本名か .cadkit.json のパス）が要る")
            _open(model)
            POOL.ev("window.__ckReady=true")
            return {"opened": model, "note": "開いた。命令を重ねて編集できる（ページが別のものになるため、板金など作りかけは消える）"}
        s = _call("Promise.all([window.__ckCmd('inspect.bodies',{}),window.__ckCmd('inspect.history',{}),window.__ckCmd('inspect.sketches',{})]).then(a=>JSON.stringify(a.map(x=>JSON.parse(x))))")
        return {"bodies": s[0]["result"], "history": {"count": s[1]["result"]["count"], "activeCount": s[1]["result"]["activeCount"]},
                "sketches": s[2]["result"]["count"]}

    @mcp.tool()
    def cadkit_screenshot(view: str = "iso", out_path: str = "") -> dict:
        """いまのモデルの見た目を PNG にして kits-mcp/out/ に書く。view: iso | plan(真上) | south(手前) | bird。"""
        r = _call("window.__ckCmd('view.screenshot',{view:%s})" % json.dumps(view))
        if not r.get("ok"):
            raise RuntimeError(r.get("error"))
        data = base64.b64decode(r["result"]["dataUrl"].split(",", 1)[1])
        wr = _files.backup_and_write(out_path or f"kits-mcp/out/cadkit_{view}.png", data)
        return {"path": wr["path"], "bytes": wr["bytes"], "backup": wr.get("backup")}

    @mcp.tool()
    def cadkit_drawing_files(kind: str = "section", out_path: str = "", format: str = "both", params: dict | None = None) -> dict:
        """図面を SVG / DXF のファイルにして書く（DXF は R12・mm・層分け）。いまの作りかけのモデルが対象。
        kind: section（断面図。params に axis:x|y|z と at:位置mm、または origin+normal。ハッチ・全体寸法・穴径・断面積つき）
              | sixview（六面図）| threeview（三面図）。
        format: svg | dxf | both。out_path は拡張子なしの書き先（省略は kits-mcp/out/cadkit_<kind>）。
        戻り: 書いたファイルと、断面なら area_mm2（穴を引いた正味の断面積）・体ごとの内訳。"""
        cmd = {"section": "drawing.section", "sixview": "drawing.sixview", "threeview": "drawing.threeview"}.get(kind)
        if not cmd:
            raise ValueError("kind は section / sixview / threeview")
        if format not in ("svg", "dxf", "both"):
            raise ValueError("format は svg / dxf / both")
        p = dict(params or {})
        p["format"] = format
        r = _call("window.__ckCmd(%s,%s)" % (json.dumps(cmd), json.dumps(p)))
        if not r.get("ok"):
            raise RuntimeError(r.get("error"))
        res = r["result"]
        if res.get("empty"):
            return {"ok": False, "empty": True, "note": "この位置では体に当たらず、断面ができない"}
        base = out_path or f"kits-mcp/out/cadkit_{kind}"
        for ext in (".svg", ".dxf"):
            if base.lower().endswith(ext):
                base = base[: -len(ext)]
        files = []
        if res.get("svg"):
            wr = _files.backup_and_write(base + ".svg", res["svg"])
            files.append({"path": wr["path"], "bytes": wr["bytes"], "backup": wr.get("backup")})
        if res.get("dxf"):
            wr = _files.backup_and_write(base + ".dxf", res["dxf"])
            files.append({"path": wr["path"], "bytes": wr["bytes"], "backup": wr.get("backup")})
        out = {k: v for k, v in res.items() if k not in ("svg", "dxf")}
        out["files"] = files
        return out

    @mcp.tool()
    def cadkit_export(format: str = "step", out_path: str = "") -> dict:
        """いま作りかけの体を STEP / IGES（B-repだけ・mm・Z上）、STL（ASCII）、OBJ（mm・Y上・体ごとに o）、3MF（mm・Z上）、URDF（zip: .urdf と meshes/*.stl。link=成分、joint=関節）のファイルにして書く。out_path 省略は kits-mcp/out/cadkit_model.<step|igs|stl|obj|3mf|zip>。"""
        fmt = format.lower()
        if fmt not in ("step", "iges", "stl", "obj", "3mf", "urdf"):
            raise ValueError("format は step / iges / stl / obj / 3mf / urdf")
        r = _call("window.__ckCmd('file.export',{format:%s})" % json.dumps(fmt))
        if not r.get("ok"):
            raise RuntimeError(r.get("error"))
        res = r["result"]
        if fmt == "3mf":
            data, ext = base64.b64decode(res["base64"]), "3mf"
        elif fmt == "urdf":
            data, ext = base64.b64decode(res["zip"]), "zip"
        else:
            data, ext = res["text"], {"iges": "igs"}.get(fmt, fmt)
        wr = _files.backup_and_write(out_path or f"kits-mcp/out/cadkit_model.{ext}", data)
        extra = {"warnings": res.get("warnings")} if fmt == "urdf" else {}
        return {"path": wr["path"], "bytes": wr["bytes"], "backup": wr.get("backup"), "format": fmt, **extra}

    @mcp.tool()
    def cadkit_trace_drawing(path: str, dimension_mm: float,
                             measure: Literal["width", "height"] = "width",
                             plane: Literal["front", "floor", "side"] = "front",
                             resolution: Literal[360, 540, 720] = 720, threshold: float = 50,
                             tolerance: float = .75, min_length_px: float = 2) -> dict:
        """PNG/JPEGの白黒図面をBezierKitで中心線トレースし、CadKitの編集中スケッチへ追加する。
        スケッチを編集中でなければ plane に新規作成。元がSVG/DXFなら cadkit_import。
        dimension_mm は図形全体の既知の幅または高さ。0は元画像の1pxを1mmとして仮配置。
        threshold は紙と線を分けるしきい値(0〜100)、tolerance は単純化の許容誤差、
        min_length_px は短い線の除去長さ（元画像px）。戻りはスケッチID、開いた線・閉輪郭の数。"""
        p = _files.resolve(path)
        mime = {".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg"}.get(p.suffix.lower())
        if not mime:
            raise ValueError("PNG/JPEGの線図を指定してください。SVG/DXFは cadkit_import を使います")
        if not all(math.isfinite(n) and n >= 0 for n in (dimension_mm, threshold, tolerance, min_length_px)) or threshold > 100:
            raise ValueError("寸法・許容誤差・除去長は0以上の有限値、しきい値は0〜100です")
        data = p.read_bytes()
        signature = b"\x89PNG\r\n\x1a\n" if mime == "image/png" else b"\xff\xd8\xff"
        if not data.startswith(signature):
            raise ValueError("画像の内容と拡張子が一致しません")
        source = {
            "page": _files.resolve("BezierKit/index.html").as_uri(),
            "image": "data:" + mime + ";base64," + base64.b64encode(data).decode("ascii"),
            "trace": {"resolution": resolution, "threshold": threshold, "tolerance": tolerance, "minLength": min_length_px},
        }
        return _import_sketch_source(source, {"measure": measure, "dimension": dimension_mm, "plane": plane, "name": p.stem})

    @mcp.tool()
    def cadkit_import(path: str, plane: str = "front", dimension_mm: float = 0,
                      measure: Literal["width", "height"] = "width") -> dict:
        """ファイルをCadKitに取り込む。PNG/JPEGの図面はBezierKitの中心線トレースへ自動振り分け、
        SVGは直接スケッチに追加（dimension_mm と measure で幅・高さを校正。既知実寸の板SVGは保存値を優先）。
        DXFは単位に従い新規スケッチへ。plane は新規作成時の面。3MF/STL/OBJ/STEP/IGES/URDF/ZIPにも対応。"""
        p = _files.resolve(path)
        if not p.exists():
            raise FileNotFoundError(str(p))
        ext = p.suffix.lower()
        if ext in (".png", ".jpg", ".jpeg"):
            return cadkit_trace_drawing(path, dimension_mm, measure, plane)
        if ext == ".svg":
            if not math.isfinite(dimension_mm) or dimension_mm < 0:
                raise ValueError("dimension_mm は0以上の有限値です")
            return _import_sketch_source({"svg": p.read_text(encoding="utf-8-sig")},
                                         {"measure": measure, "dimension": dimension_mm, "plane": plane, "name": p.stem})
        if ext == ".3mf":
            cmd, params = "file.import_3mf", {"base64": base64.b64encode(p.read_bytes()).decode("ascii")}
        elif ext in (".stl", ".obj"):
            cmd, params = "file.import_mesh", {"base64": base64.b64encode(p.read_bytes()).decode("ascii"), "format": ext[1:], "label": p.stem}
        elif ext in (".igs", ".iges"):
            cmd, params = "file.import_iges", {"text": p.read_text(encoding="latin1"), "label": p.stem}
        elif ext in (".step", ".stp"):
            cmd, params = "file.import_step", {"data": p.read_text(encoding="utf-8", errors="ignore"), "label": p.stem}
        elif ext == ".zip":
            cmd, params = "file.import_urdf", {"zip": base64.b64encode(p.read_bytes()).decode("ascii")}
        elif ext == ".urdf":
            files, total = {}, 0
            for f in sorted(p.parent.rglob("*")):
                if f.is_file() and f.suffix.lower() in (".stl", ".obj") and len(files) < 60:
                    b = f.read_bytes(); total += len(b)
                    if total > 40_000_000:
                        raise ValueError("mesh が大きすぎる（合計40MBまで）")
                    files[str(f.relative_to(p.parent)).replace("\\", "/")] = base64.b64encode(b).decode("ascii")
            cmd, params = "file.import_urdf", {"urdf": p.read_text(encoding="utf-8"), "files": files}
        elif ext == ".dxf":
            cmd, params = "sketch.import_dxf", {"data": p.read_text(encoding="utf-8", errors="ignore"), "plane": plane, "name": p.stem}
        else:
            raise ValueError("対応する拡張子: .3mf .stl .obj .step .stp .igs .iges .urdf .zip .dxf .svg。図面画像は cadkit_trace_drawing を使います")
        r = _call("window.__ckCmd(%s,%s)" % (json.dumps(cmd), json.dumps(params)), timeout=1800)
        if not r.get("ok"):
            raise RuntimeError(r.get("error"))
        return {"command": cmd, "result": r["result"]}
