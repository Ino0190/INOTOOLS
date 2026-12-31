"""CadKit の道具（headless Chrome ＋ CDP）。CadKit/index.html は読むだけ（絶対に書かない）。

キット本体に依存する公開名（変わったらここだけ直す。CadKit/index.html を 図面SVG・buildDrawing で grep）:
  window.__buildVisibleLineSVG(opts)   … 見えている線だけの線画 SVG
  window.__buildAnimatedLineSVG(opts)  … コマ送りの線画 SVG（時間がかかる→上限つき）
  window.__threeViewDrawing({name})    … 三面図（第三角法）の線画 SVG。{svg, meta}
  window.__bodies()                    … 今あるボディの配列（ビルド完了の判定に使う）
  window.__projectData()               … 今の状態をプロジェクト JSON（.cadkit.json と同じ形）で返す（CadKit t82n）
  window.__loadProject(dataOrString)   … プロジェクト JSON を読む（Promise。カーネルを先に用意してから）（CadKit t82n）

モデルの指定は2通り:
  - 見本名（ページのハッシュ）: index.html?allowFileOCCT=1&music=0#<model>
  - .cadkit.json / .json のパス: ハッシュなしで開き、__loadProject にファイルの中身を渡す
道具:
  cadkit_line_art(model, width?, height?, out?)
  cadkit_drawing(model, out?)
  cadkit_animated(model, pose?, fps?, frames?, out?)   ← 遅い。fps/frames に上限
  cadkit_bom(model, format?, out?)   … 部品表（BOM）。window.__buildBOM / __bomCSV / __bomCalcJSON（CadKit t82m）
  cadkit_save_project(model, out?)   … 今のモデルを .cadkit.json に保存（往復で寸法編集を残す。t82n）
"""
from __future__ import annotations

import json
import time
from pathlib import Path

from . import _files
from ._chrome import POOL, file_url

PAGE = "CadKit/index.html"
QUERY = "allowFileOCCT=1&music=0"
READY = ("typeof window.__buildVisibleLineSVG==='function' "
         "&& !!window.__bodies && window.__bodies().length>0")
# プロジェクトファイルを読む時の READY: カーネル用意前でも __loadProject が居ればよい
READY_PROJ = "typeof window.__loadProject==='function'"


def _is_project(model: str) -> bool:
    """model が .json で終わるパスならプロジェクトファイル指定。"""
    return bool(model) and model.lower().endswith(".json")


def _name(model: str) -> str:
    """出力ファイル名や図面の題に使うモデル名。パスなら .cadkit.json / .json を落とした stem。"""
    if not _is_project(model):
        return model
    base = Path(model).name
    for suf in (".cadkit.json", ".json"):
        if base.lower().endswith(suf):
            return base[: -len(suf)]
    return Path(model).stem


def _load_project_text(data_text: str, timeout: int = 600):
    """__loadProject の完了を待つ。スケッチだけのプロジェクトではボディ数は0。
    _chrome.ev の awaitPromise に頼らず window 変数に結果を置いて待つ（OCCT は数十秒〜数分）。"""
    POOL.ev("window.__lpDone=undefined;window.__lpErr=undefined;"
            "window.__loadProject(%s).then(function(n){window.__lpDone=n;})"
            ".catch(function(e){window.__lpErr=String(e);});" % json.dumps(data_text))
    deadline = time.time() + timeout
    while time.time() < deadline:
        err = POOL.ev("window.__lpErr||null")
        if err:
            raise RuntimeError("プロジェクト読み込み失敗: " + str(err))
        if POOL.ev("window.__lpDone!==undefined"):
            return
        time.sleep(1.0)
    raise TimeoutError("プロジェクトの読み込みが終わらない（カーネル用意に時間切れ）")


def _open(model: str):
    """見本名ならハッシュで、.json パスなら読み込んで開く。"""
    if _is_project(model):
        data = _files.resolve(model).read_text(encoding="utf-8")
        # ハッシュなしで開く（READY は __loadProject が関数なことだけ要求）
        POOL.open(file_url(PAGE, QUERY, ""), READY_PROJ, ready_timeout=360)
        # ページの読み込み完了を待って一拍置く（重い OCCT 編集の直後に遷移→即 __loadProject で一度こけた）。だめなら1回だけやり直す
        for _ in range(30):
            if POOL.ev("document.readyState==='complete'"):
                break
            time.sleep(0.5)
        time.sleep(1.0)
        try:
            _load_project_text(data)
        except TimeoutError:
            POOL.open(file_url(PAGE, QUERY, "") + "&retry=1", READY_PROJ, ready_timeout=360)
            time.sleep(2.0)
            _load_project_text(data)
    else:
        POOL.open(file_url(PAGE, QUERY, model), READY, ready_timeout=360)


def _do_save_project(model: str, out_path: str = "") -> dict:
    """今開いているモデルの __projectData() を .cadkit.json に書く（控え付き）。"""
    if not POOL.ev("typeof window.__projectData==='function'"):
        raise RuntimeError("このCadKitに __projectData が無い（プロジェクト保存が未導入）")
    data = json.loads(POOL.ev("JSON.stringify(window.__projectData())", timeout=300) or "null")
    if not data:
        raise RuntimeError("プロジェクト JSON が空")
    out = out_path or ("kits-mcp/out/%s.cadkit.json" % _name(model))
    wr = _files.backup_and_write(out, data, is_json=True)
    bodies = POOL.ev("window.__bodies().length")
    return {"path": wr["path"], "backup": wr.get("backup"), "bodies": bodies,
            "ops": len(data.get("ops") or []), "bytes": wr["bytes"]}


def _write(model, tag, svg):
    out = f"kits-mcp/out/{model}_{tag}.svg"
    text = svg if svg.lstrip().startswith("<?xml") else '<?xml version="1.0" encoding="UTF-8"?>\n' + svg
    res = _files.backup_and_write(out, text)
    res["chars"] = len(svg)
    res["head"] = svg[:160]
    return res


# ===== 図面の寸法編集（段A・CadKit t82i/t82j の __drawingDimEdit を使う）=====
# 図面 SVG を DOMParser で読み、寸法の <text> から行を作る。
#   data-cadkit-pidx/paxis/pval … 部品寸法（axis=W/H/D・pidx=部品番号0始まり）
#   data-cadkit-bind='{...}'     … 3Dに結べる青い寸法（これが付いていれば editable）
#   data-cadkit-dim/-value       … 外形の全体寸法（editable false）
#   pidx の無い bind だけの text  … 位置寸法（axis='位置'）
_DRAWING_API = ("typeof window.__threeViewDrawing==='function' "
                "&& typeof window.__drawingDimEdit==='function'")

_LIST_JS = r"""(function(nm){
  var r=window.__threeViewDrawing(nm?{name:nm}:{});
  if(!r) return null;
  var doc=new DOMParser().parseFromString(r.svg,'image/svg+xml');
  var rows=[],id=0;
  doc.querySelectorAll('text[data-cadkit-dim]').forEach(function(t){
    rows.push({id:id++,pidx:-2,part:'(\u5916\u5f62)',axis:t.getAttribute('data-cadkit-dim'),
      value_mm:parseFloat(t.getAttribute('data-cadkit-dim-value')),
      editable:false,bind:null,count:1});
  });
  doc.querySelectorAll('text[data-cadkit-pidx]').forEach(function(t){
    var pidx=+t.getAttribute('data-cadkit-pidx');var bind=t.getAttribute('data-cadkit-bind');
    var txt=(t.textContent||'');var cm=txt.match(/[\u00d7x]\s*(\d+)/);
    rows.push({id:id++,pidx:pidx,part:((r.meta.partNames||[])[pidx]||('\u90e8\u54c1'+pidx)),
      axis:t.getAttribute('data-cadkit-paxis'),value_mm:parseFloat(t.getAttribute('data-cadkit-pval')),
      editable:!!bind,bind:bind||null,count:cm?+cm[1]:1});
  });
  doc.querySelectorAll('text[data-cadkit-bind]:not([data-cadkit-pidx])').forEach(function(t){
    var bind=t.getAttribute('data-cadkit-bind');var txt=(t.textContent||'').replace(/[^0-9.]/g,'');
    rows.push({id:id++,pidx:-1,part:'(\u4f4d\u7f6e)',axis:'\u4f4d\u7f6e',
      value_mm:parseFloat(txt),editable:true,bind:bind,count:1});
  });
  return JSON.stringify({rows:rows,scale:r.meta.scale,partsTotal:r.meta.partsTotal,
    bindable:r.meta.bind,partNames:r.meta.partNames});
})(%s)"""

_APPLY_JS = r"""(function(bind,newMm,pidx,axis,nm){
  var ok=window.__drawingDimEdit(bind,newMm);
  if(!ok) return JSON.stringify({ok:false,why:'__drawingDimEdit returned false (\u7d50\u3079\u306a\u3044)'});
  var r=window.__threeViewDrawing(nm?{name:nm}:{});
  if(!r) return JSON.stringify({ok:false,why:'no drawing after edit'});
  var after=null;
  var doc=new DOMParser().parseFromString(r.svg,'image/svg+xml');
  if(pidx>=0){
    doc.querySelectorAll('text[data-cadkit-pidx]').forEach(function(t){
      if(+t.getAttribute('data-cadkit-pidx')===pidx && t.getAttribute('data-cadkit-paxis')===axis)
        after=parseFloat(t.getAttribute('data-cadkit-pval'));
    });
  } else {
    var tb={};try{tb=JSON.parse(typeof bind==='string'?bind:JSON.stringify(bind));}catch(e){}
    doc.querySelectorAll('text[data-cadkit-bind]:not([data-cadkit-pidx])').forEach(function(t){
      if(after!==null)return;
      var b={};try{b=JSON.parse(t.getAttribute('data-cadkit-bind'));}catch(e){return;}
      if(b.op===tb.op && b.param===tb.param && b.body===tb.body)
        after=parseFloat((t.textContent||'').replace(/[^0-9.]/g,''));
    });
  }
  return JSON.stringify({ok:true,after:after,svg:r.svg});
})(%s,%s,%s,%s,%s)"""


def _ensure_drawing():
    if not POOL.ev(_DRAWING_API):
        raise RuntimeError("このCadKitに __threeViewDrawing / __drawingDimEdit が無い"
                           "（図面の寸法編集が未導入か改修中）")


def _list_rows(model: str) -> dict:
    got = POOL.ev(_LIST_JS % json.dumps(_name(model)), timeout=600)
    data = json.loads(got or "null")
    if not data:
        raise RuntimeError("図面が空（モデル名を確かめる）")
    return data


def _match(rows, part, axis):
    """part（部分一致）＋axis で1行に絞る。(row, candidates) を返す。"""
    part = (part or "").strip()
    axis = (axis or "").strip().upper()
    cand = []
    for r in rows:
        if part and part not in (r.get("part") or ""):
            continue
        if axis and (r.get("axis") or "").upper() != axis:
            continue
        cand.append(r)
    return cand


def register(mcp):
    @mcp.tool()
    def cadkit_line_art(model: str, width: int = 1600, height: int = 900,
                        out_path: str = "") -> dict:
        """CadKit のモデル（例 'tinrobot'）を開き、見えている線だけの線画 SVG を作って kits-mcp/out に書き出す。"""
        _open(model)
        svg = POOL.ev(
            "window.__buildVisibleLineSVG(%s)" % json.dumps({"width": width, "height": height}),
            timeout=600,
        )
        if not svg:
            raise RuntimeError("線画 SVG が空（モデル名を確かめる）")
        if out_path:
            res = _files.backup_and_write(
                out_path, '<?xml version="1.0" encoding="UTF-8"?>\n' + svg)
            res["chars"] = len(svg)
            res["head"] = svg[:160]
            return res
        return _write(_name(model), "line", svg)

    @mcp.tool()
    def cadkit_drawing(model: str, out_path: str = "") -> dict:
        """三面図（第三角法・正面/上面/右側面・寸法線・図枠）の線画 SVG を作る。"""
        _open(model)
        if not POOL.ev("typeof window.__threeViewDrawing==='function'"):
            raise RuntimeError("このCadKitに __threeViewDrawing が無い（図面機能が未導入か改修中）")
        got = json.loads(POOL.ev(
            "JSON.stringify(window.__threeViewDrawing({name:%s}))" % json.dumps(_name(model)),
            timeout=600,
        ) or "null")
        if not got or not got.get("svg"):
            raise RuntimeError("三面図 SVG が空")
        if out_path:
            res = _files.backup_and_write(
                out_path, '<?xml version="1.0" encoding="UTF-8"?>\n' + got["svg"])
            res["chars"] = len(got["svg"])
        else:
            res = _write(_name(model), "drawing", got["svg"])
        res["meta"] = got.get("meta")
        return res

    @mcp.tool()
    def cadkit_animated(model: str, pose: str = "片足ジャンプ", fps: int = 8,
                        frames: int = 0, out_path: str = "") -> dict:
        """コマ送りの線画 SVG。遅いので fps は最大12・frames は最大16に抑える。"""
        _open(model)
        fps = max(4, min(12, int(fps)))
        frame_arg = ""
        if frames:
            frame_arg = ",frames:%d" % max(2, min(16, int(frames)))
        svg = POOL.ev(
            "(async()=>{const i=(typeof poses!=='undefined')?"
            "poses.findIndex(p=>p.name===%s):-1;"
            "return await window.__buildAnimatedLineSVG({poseIndex:i>=0?i:0,fps:%d%s,"
            "cameraMode:'current',tracking:'world',yieldFrames:false});})()"
            % (json.dumps(pose), fps, frame_arg),
            await_promise=True, timeout=1200,
        )
        if not svg:
            raise RuntimeError("コマ送り線画 SVG が空（ポーズ名を確かめる）")
        if out_path:
            res = _files.backup_and_write(
                out_path, '<?xml version="1.0" encoding="UTF-8"?>\n' + svg)
            res["chars"] = len(svg)
            return res
        return _write(_name(model), "animated", svg)

    @mcp.tool()
    def cadkit_dimensions(model: str, part: str = "") -> dict:
        """CadKit の図面（三面図）の寸法一覧を返す。各行に部品名・軸(W/H/D or 位置)・寸法mm・
        3Dに結べるか(editable)・結び先(bind)・同値のまとめ本数(count)。part で部品名を部分一致で絞る。"""
        _open(model)
        _ensure_drawing()
        data = _list_rows(model)
        rows = data["rows"]
        if part:
            p = part.strip()
            rows = [r for r in rows if p in (r.get("part") or "")]
        for r in rows:
            r.pop("pidx", None)
        return {
            "model": _name(model),
            "count": len(rows),
            "editable": sum(1 for r in rows if r.get("editable")),
            "scale": data.get("scale"),
            "parts_total": data.get("partsTotal"),
            "bindable": data.get("bindable"),
            "rows": rows,
        }

    @mcp.tool()
    def cadkit_set_dimension(model: str, part: str, axis: str,
                             value_mm: float, out_path: str = "",
                             save_path: str = "") -> dict:
        """図面の寸法を1つ直して 3D を作り直し、新しい三面図 SVG を書き出す。part（部分一致・一意でなければ
        候補を返す）と axis(W/H/D or 位置) で寸法を特定し __drawingDimEdit で結ぶ。
        戻り: {before_mm, after_mm, ok, svg_path}。before/after が合わなければ ok:false と理由。
        save_path を指定すると編集後のモデルを .cadkit.json にも保存する（返りに project_path）。
        model が .cadkit.json のパスで save_path='same' なら同じファイルへ上書き（控え付き）。"""
        _open(model)
        _ensure_drawing()
        data = _list_rows(model)
        cand = _match(data["rows"], part, axis)
        if not cand:
            return {"ok": False, "error": "該当する寸法がない",
                    "part": part, "axis": axis,
                    "hint": "cadkit_dimensions で部品名・軸を確かめる"}
        if len(cand) > 1:
            return {"ok": False, "error": "一意に決まらない（候補を1つに絞って）",
                    "candidates": [{"part": c["part"], "axis": c["axis"],
                                    "value_mm": c["value_mm"], "editable": c["editable"]}
                                   for c in cand]}
        row = cand[0]
        if not row.get("editable") or not row.get("bind"):
            return {"ok": False, "error": "この寸法は3Dに結べない（青い寸法だけ直せる）",
                    "part": row["part"], "axis": row["axis"], "value_mm": row["value_mm"]}
        before = float(row["value_mm"])
        want = float(value_mm)
        pidx = row.get("pidx", -1)
        res = json.loads(POOL.ev(
            _APPLY_JS % (json.dumps(row["bind"]), json.dumps(want),
                         json.dumps(pidx), json.dumps(row.get("axis")),
                         json.dumps(_name(model))),
            timeout=600) or "null")
        if not res or not res.get("ok"):
            return {"ok": False, "before_mm": before,
                    "error": (res or {}).get("why", "編集に失敗")}
        after = res.get("after")
        out = out_path or ("kits-mcp/out/%s_dim.svg" % _name(model))
        text = '<?xml version="1.0" encoding="UTF-8"?>\n' + res["svg"]
        wr = _files.backup_and_write(out, text)
        ok = after is not None and abs(float(after) - want) <= 0.5
        ret = {"ok": ok, "before_mm": before,
               "after_mm": (round(float(after), 2) if after is not None else None),
               "requested_mm": want, "part": row["part"], "axis": row["axis"],
               "svg_path": wr["path"], "backup": wr.get("backup")}
        if save_path:
            sp = _do_save_project(
                model, model if (save_path == "same" and _is_project(model))
                else ("" if save_path == "same" else save_path))
            ret["project_path"] = sp["path"]
            ret["project_backup"] = sp.get("backup")
        if not ok:
            ret["error"] = "作り直した図面の寸法が要求値と合わない（結び先が倍率等の可能性）"
        return ret

    @mcp.tool()
    def cadkit_set_dimensions(model: str, edits: list, out_path: str = "",
                              save_path: str = "") -> dict:
        """複数の寸法をまとめて直す（1回の Chrome で順に適用→最後に1枚の図面を書き出す）。
        edits=[{part, axis, value_mm}, ...]。各編集の結果と、最後の SVG のパスを返す。
        save_path を指定すると全編集のあとモデルを .cadkit.json にも保存する（返りに project_path）。
        model が .cadkit.json のパスで save_path='same' なら同じファイルへ上書き（控え付き）。"""
        _open(model)
        _ensure_drawing()
        results = []
        last_svg = None
        for e in edits:
            part = e.get("part", "")
            axis = e.get("axis", "")
            want = float(e.get("value_mm"))
            data = _list_rows(model)
            cand = _match(data["rows"], part, axis)
            if not cand:
                results.append({"ok": False, "part": part, "axis": axis,
                                "error": "該当する寸法がない"})
                continue
            if len(cand) > 1:
                results.append({"ok": False, "part": part, "axis": axis,
                                "error": "一意に決まらない",
                                "candidates": [{"part": c["part"], "axis": c["axis"]}
                                               for c in cand]})
                continue
            row = cand[0]
            if not row.get("editable") or not row.get("bind"):
                results.append({"ok": False, "part": row["part"], "axis": row["axis"],
                                "error": "3Dに結べない"})
                continue
            before = float(row["value_mm"])
            res = json.loads(POOL.ev(
                _APPLY_JS % (json.dumps(row["bind"]), json.dumps(want),
                             json.dumps(row.get("pidx", -1)),
                             json.dumps(row.get("axis")), json.dumps(_name(model))),
                timeout=600) or "null")
            if not res or not res.get("ok"):
                results.append({"ok": False, "part": row["part"], "axis": row["axis"],
                                "before_mm": before,
                                "error": (res or {}).get("why", "編集に失敗")})
                continue
            after = res.get("after")
            last_svg = res["svg"]
            ok = after is not None and abs(float(after) - want) <= 0.5
            results.append({"ok": ok, "part": row["part"], "axis": row["axis"],
                            "before_mm": before,
                            "after_mm": (round(float(after), 2) if after is not None else None),
                            "requested_mm": want})
        out = None
        if last_svg is not None:
            outp = out_path or ("kits-mcp/out/%s_dim.svg" % _name(model))
            wr = _files.backup_and_write(
                outp, '<?xml version="1.0" encoding="UTF-8"?>\n' + last_svg)
            out = wr["path"]
        ret = {"model": _name(model), "applied": sum(1 for r in results if r.get("ok")),
               "total": len(edits), "results": results, "svg_path": out}
        if save_path and any(r.get("ok") for r in results):
            sp = _do_save_project(
                model, model if (save_path == "same" and _is_project(model))
                else ("" if save_path == "same" else save_path))
            ret["project_path"] = sp["path"]
            ret["project_backup"] = sp.get("backup")
        return ret

    @mcp.tool()
    def cadkit_bom(model: str, format: str = "json", out_path: str = "") -> dict:
        """部品表（BOM）: 全部品を同じもの（基本名＋外接箱±0.2mm＋体積±2%）でまとめて数量を出す。
        format: json（行の配列を返すだけ）/ csv（UTF-8 BOM 付き・Excel で開ける）/ calc（CalcKit の正本 .calc.json）。
        csv/calc は kits-mcp/out/<model>_BOM.csv|.calc.json（out_path 指定可）に書く。既存なら控えを取る。"""
        _open(model)
        if not POOL.ev("typeof window.__buildBOM==='function'"):
            raise RuntimeError("このCadKitに __buildBOM が無い（BOM 機能が未導入か改修中）")
        nm = _name(model)
        bom = json.loads(POOL.ev(
            "JSON.stringify(window.__buildBOM({name:%s}))" % json.dumps(nm), timeout=300) or "null")
        if not bom or not bom.get("rows"):
            raise RuntimeError("BOM が空")
        res = {"model": nm, "rows": bom["rows"], "total_qty": bom.get("total_qty"),
               "total_volume_cm3": bom.get("total_volume_cm3"), "date": bom.get("date")}
        fmt = (format or "json").lower()
        if fmt == "csv":
            text = POOL.ev("window.__bomCSV()", timeout=300)
            wr = _files.backup_and_write(out_path or f"kits-mcp/out/{nm}_BOM.csv", text)
            res.update({"path": wr["path"], "backup": wr.get("backup"), "lines": text.count("\n") + 1})
        elif fmt == "calc":
            doc = json.loads(POOL.ev("JSON.stringify(window.__bomCalcJSON())", timeout=300) or "null")
            doc["name"] = f"{nm} 部品表"
            wr = _files.backup_and_write(out_path or f"kits-mcp/out/{nm}_BOM.calc.json", doc, is_json=True)
            res.update({"path": wr["path"], "backup": wr.get("backup"), "sheets": [sh["name"] for sh in doc["sheets"]]})
        elif fmt != "json":
            raise ValueError("format は json / csv / calc")
        return res

    @mcp.tool()
    def cadkit_save_project(model: str, out_path: str = "") -> dict:
        """今のモデル（見本名でも .cadkit.json のパスでも）を開き、その状態を
        .cadkit.json に保存する。CadKit の「保存」と同じ形（sketches/ops/bodyColors/
        joints/poses/parameters 等）。寸法編集のあとこれを呼ぶと変更が残る。
        out_path 省略は kits-mcp/out/<model>.cadkit.json。既存なら控えを取る。
        戻り: {path, backup, bodies, ops, bytes}。"""
        _open(model)
        return _do_save_project(model, out_path)
