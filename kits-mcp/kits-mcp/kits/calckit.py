"""CalcKit の道具。

キット本体に依存する公開名（変わったらここだけ直す。CalcKit/calc.js の window.CalcKit）:
  window.CalcKit.doc                     … 現在の表（{name, sheets:[...], active}）
  window.CalcKit.importXlsx(buf, name)   … ArrayBuffer を取り込む
  window.CalcKit.loadDocument(raw)       … .calc.json の中身を読み込む
正本の形式: `.calc.json` = {name, sheets:[{name,rows,cols,colW,rowH,cells:{addr:{...}}}], active}

道具:
  calckit_read(path)                     … .calc.json を読む（Chrome 不要）
  calckit_write(path, doc)               … 控えを取ってから書く（Chrome 不要）
  calckit_import_xlsx(xlsx_path, out?)   … .xlsx を .calc.json にする（Chrome）
  calckit_values(path, sheet?, range?)   … 計算済みの値を返す（Chrome・readonly 埋め込み）
  calckit_goal_seek(path, target, goal?, change?) … 目標の値からの逆算（2027-01-02。Chrome・書き込まない）
  calckit_compare(path, plans, targets?)  … 案ごとの結果を並べる（2027-01-02。Chrome・書き込まない）
  calckit_compare(path, plans, targets?)  … 案ごとの結果を並べる（2027-01-02。Chrome・書き込まない）
  calckit_to_xlsx(path, out?)            … 式ごと .xlsx に（CalcKit/calc_to_xlsx.py）
  calckit_to_pptx(path, sheet?, range?, title?, out?) … SlideKit 形式の PPTX に（buildSlideHtml→html_to_pptx.py）
"""
from __future__ import annotations

import base64
import json
import shutil
import subprocess

from . import _files
from ._chrome import POOL, file_url

PAGE = "CalcKit/index.html"
READY = "!!window.CalcKit && document.querySelectorAll('#grid-t td').length>100"
# 読取専用の埋め込み（localStorage を汚さない）。文書は loadDocument で渡す
PAGE_VIEW = "CalcKit/index.html"
VIEW_QUERY = "readonly=1&embed=1"
READY_VIEW = "!!window.CalcKit"


def _summary(doc: dict) -> list:
    out = []
    for s in doc.get("sheets", []):
        out.append({"name": s.get("name"), "cells": len(s.get("cells", {}))})
    return out


def register(mcp):
    @mcp.tool()
    def calckit_read(path: str) -> dict:
        """CalcKit の正本 .calc.json を読む。表の名前・シート一覧（各セル数）と中身を返す。"""
        doc = _files.read_json(path)
        return {
            "path": str(_files.resolve(path)),
            "name": doc.get("name"),
            "sheets": _summary(doc),
            "doc": doc,
        }

    @mcp.tool()
    def calckit_write(path: str, doc: dict) -> dict:
        """CalcKit の正本 .calc.json を書く。書く前に同じフォルダへ控え（_before_時刻）を残す。
        doc は {name, sheets, active} の形。壊すと起動時にエラーになるので、書いたあと calckit_read で確かめること。"""
        if "sheets" not in doc:
            raise ValueError("doc に sheets が無い（{name, sheets, active} の形で渡す）")
        res = _files.backup_and_write(path, doc, is_json=True)
        res["name"] = doc.get("name")
        res["sheets"] = _summary(doc)
        return res

    @mcp.tool()
    def calckit_import_xlsx(xlsx_path: str, out_path: str = "") -> dict:
        """.xlsx を CalcKit に読み込んで .calc.json に書き出す（SheetJS を CalcKit 内で呼ぶ）。
        out_path を省くと .xlsx と同じ場所に同名の .calc.json を作る。既存なら控えを取る。"""
        src = _files.resolve(xlsx_path)
        if not out_path:
            out_path = str(src.with_suffix(".calc.json"))
        b64 = base64.b64encode(_files.read_bytes(xlsx_path)).decode()
        name = src.name
        POOL.open(file_url(PAGE), READY)
        POOL.ev(
            "(()=>{const b=Uint8Array.from(atob(%s),c=>c.charCodeAt(0));"
            "window.CalcKit.importXlsx(b.buffer,%s);return true;})()"
            % (json.dumps(b64), json.dumps(name)),
            timeout=300,
        )
        doc = json.loads(
            POOL.ev(
                "JSON.stringify({name:window.CalcKit.doc.name,"
                "sheets:window.CalcKit.doc.sheets,active:window.CalcKit.activeSheet})"
            )
        )
        res = _files.backup_and_write(out_path, doc, is_json=True)
        res["name"] = doc.get("name")
        res["sheets"] = _summary(doc)
        return res

    @mcp.tool()
    def calckit_values(path: str, sheet: str = "", range: str = "") -> dict:
        """.calc.json を headless Chrome の CalcKit で開いて計算済みの値を返す（式の結果が入る）。
        calckit_read は JSON をそのまま返すだけで式の値が無いが、これは loadDocument→recalc 済みの値を読む。
        range 省略は使用範囲全体、'A1:D10' で絞れる。sheet 省略は active。
        返り: {name, sheet, rows, cols, cells:[{addr, formula?, value, display}], errors:[{addr, error}]}。
        formula はセルが式（= 始まり）のときだけ。#DIV/0! などは errors にまとめる。"""
        return _read_values(_files.read_json(path), sheet, range)

    @mcp.tool()
    def calckit_goal_seek(path: str, target: str, goal: float | None = None, change: str = "",
                          sheet: str = "", integer: bool = False) -> dict:
        """目標の値にするには、もとの数字をいくつにすればよいかを求める（ファイルは書き換えない）。
        target=式のセル（'N21'）、goal=めざす値、change=動かすセルか範囲（'B4:M4'。範囲は全部を同じ倍率で動かす）。
        goal か change を省くと、目標を左右する数字の一覧を効きめ順に返す（effectOf10pct＝10%増やした時の目標の変化）。まずこれで候補を見る。
        integer=True は整数に丸め、目標に届く側を選ぶ。sheet 省略は active。
        返り: {inputs:[{label,range,values,effectOf10pct}]} または {ok,exact,before,result,range,from,to,ratio}／届かない時は {ok:false,reason}。"""
        doc = _files.read_json(path)
        body = _GOAL_BODY.replace("__A__", json.dumps([target, goal, change, {"integer": integer}], ensure_ascii=False))
        return _call_view(doc, sheet, "", body)

    @mcp.tool()
    def calckit_compare(path: str, plans: list[dict], targets: list[str] | None = None, sheet: str = "") -> dict:
        """いくつかの案で数字を変えた時の結果を並べる（ファイルは書き換えない）。
        plans=[{"name":"値上げ案","set":{"B4":1200}},{"name":"客数増","set":{"B4:M4":"x1.1"}}]。値は数字・"5%"・今の何倍かを表す "x1.1"。式のセルは変えられない。
        targets=見るセル（['N21','N22']）。省くと、表に登録された「見る数字」。別シートは 'シート名!B4'。
        返り: {targets:[{target,label,results:[{plan,value,display,diff}]}]}。先頭はいつも「元の案」、diff は元の案との差。"""
        doc = _files.read_json(path)
        body = _COMPARE_BODY.replace("__A__", json.dumps([plans, targets or []], ensure_ascii=False))
        return _call_view(doc, sheet, "", body)

    @mcp.tool()
    def calckit_compare(path: str, plans: list[dict], targets: list[str] | None = None, sheet: str = "") -> dict:
        """いくつかの案で数字を変えた時の結果を並べる（ファイルは書き換えない）。
        plans=[{"name":"値上げ案","set":{"B4":1200}},{"name":"客数増","set":{"B4:M4":"x1.1"}}]。値は数字・"5%"・今の何倍かを表す "x1.1"。式のセルは変えられない。
        targets=見るセル（['N21','N22']）。省くと、表に登録された「見る数字」。別シートは 'シート名!B4'。
        返り: {targets:[{target,label,results:[{plan,value,display,diff}]}]}。先頭はいつも「元の案」、diff は元の案との差。"""
        doc = _files.read_json(path)
        body = _COMPARE_BODY.replace("__A__", json.dumps([plans, targets or []], ensure_ascii=False))
        return _call_view(doc, sheet, "", body)

    @mcp.tool()
    def calckit_to_xlsx(path: str, out_path: str = "") -> dict:
        """.calc.json を式ごと .xlsx にする（CalcKit/calc_to_xlsx.py を openpyxl 入りの python3 で呼ぶ）。
        式（SUM/IF/VLOOKUP・シート間参照）は生きた式のまま、¥/%/日付書式・太字・揃え・プルダウン・列幅も入る。
        out 省略は kits-mcp/out/<stem>.xlsx。既存なら控え。返り: path・bytes・sheets（シート名）・formulas（式の数）。"""
        return _to_xlsx(path, out_path)

    @mcp.tool()
    def calckit_to_pptx(path: str, sheet: str = "", range: str = "",
                        title: str = "", out_path: str = "") -> dict:
        """.calc.json の範囲を SlideKit 形式の PPTX 1枚にする（CalcKit.buildSlideHtml → SlideKit/html_to_pptx.py）。
        range 省略は使用範囲全体、'A1:D10' で絞れる。sheet 省略は active。title 省略は表の名前。
        文字は PPTX で編集できる（CalcKit が SlideKit 用に作った HTML をそのまま使う）。
        返り: path・bytes・slides・html_path・guard:{stop,warn}。slide-guard の停止は0のはず。"""
        return _to_pptx(path, sheet, range, title, out_path)


# ====================================================================
# 計算済みの値 / .xlsx / PPTX 書き出し（2026-11-14）
#   ・CalcKit 本体は読むだけ。readonly=1&embed=1 で開き localStorage を汚さない。
#   ・文書は window.CalcKit.loadDocument(doc) で渡して recalc 済みの値を読む。
#   ・新しい関数はこの末尾ブロックに固め、register() へは呼び出しの追加だけ。
# ====================================================================

SLIDEKIT = "SlideKit"
CALCKIT = "CalcKit"


def _stringify_cells(doc: dict) -> dict:
    """CalcKit.loadDocument はセルの v を文字列前提で扱う（raw.trim() を呼ぶ）。
    見本が v を数値で持っていると読み込みで止まるので、v を str に直した浅いコピーを返す。
    （正本ファイルは触らない。CalcKit は数字の文字列をちゃんと数値として計算する。）"""
    out = {k: v for k, v in (doc or {}).items() if k != "sheets"}
    sheets = []
    for sh in (doc.get("sheets") or []):
        nsh = {k: v for k, v in sh.items() if k != "cells"}
        cells = {}
        for addr, cell in (sh.get("cells") or {}).items():
            if isinstance(cell, dict) and "v" in cell and not isinstance(cell["v"], str) and cell["v"] is not None:
                cell = {**cell, "v": _num_str(cell["v"])}
            cells[addr] = cell
        nsh["cells"] = cells
        sheets.append(nsh)
    out["sheets"] = sheets
    return out


def _num_str(v) -> str:
    """数値を素直な文字列に（12.0 → '12'、120 → '120'）。真偽値もそのまま文字へ。"""
    if isinstance(v, bool):
        return "TRUE" if v else "FALSE"
    if isinstance(v, float) and v.is_integer():
        return str(int(v))
    return str(v)

# ブラウザ側で計算済みの値を集める本体（doc/want/rangeStr は呼び出し側が前に定義する）。
# % は使わない（Python の % 整形に乗せない）ので modulo はそのまま書ける。
_VALUES_BODY = r"""
try{ window.CalcKit.loadDocument(doc); }catch(e){ return JSON.stringify({__err:'load:'+String(e&&e.message||e)}); }
var names=window.CalcKit.sheetNames();
if(want){ var si=names.indexOf(want); if(si<0) return JSON.stringify({__err:'no-sheet',names:names}); window.CalcKit.switchSheet(si); }
function colName(c){ var s=''; c=c+1; while(c>0){ var r=(c-1)%26; s=String.fromCharCode(65+r)+s; c=((c-r-1)/26)|0; } return s; }
function addrOf(r,c){ return colName(c)+(r+1); }
var rg;
if(rangeStr){ var p=rangeStr.split(':'); window.CalcKit.select(p[0],p[1]||p[0]); rg=window.CalcKit.getSel(); }
else { rg=window.CalcKit.usedRange(); }
var cells=[], errors=[];
for(var r=rg.r1;r<=rg.r2;r++){
  for(var c=rg.c1;c<=rg.c2;c++){
    var a=addrOf(r,c);
    var raw=window.CalcKit.getRaw(a);
    var val=window.CalcKit.val(a);
    var disp=window.CalcKit.display(a);
    var empty=(raw==null||raw==='')&&(val==null||val==='')&&(disp==null||disp==='');
    if(empty) continue;
    var cell={addr:a, value:(val===undefined?null:val), display:(disp==null?'':String(disp))};
    if(typeof raw==='string' && raw.charAt(0)==='=') cell.formula=raw;
    var errStr=null;
    if(typeof val==='string' && /^#.*[!?]$/.test(val)) errStr=val;
    else if(typeof disp==='string' && /^#.*[!?]$/.test(disp)) errStr=disp;
    if(errStr) errors.push({addr:a, error:errStr});
    cells.push(cell);
  }
}
return JSON.stringify({name:window.CalcKit.doc.name, sheet:names[window.CalcKit.activeSheet],
  rows:(rg.r2-rg.r1+1), cols:(rg.c2-rg.c1+1), cells:cells, errors:errors});
"""

# 逆算。readonly でも動く（数字を一時的に差し替えて計算し、元へ戻すだけ）
_GOAL_BODY = r"""
try{ window.CalcKit.loadDocument(doc); }catch(e){ return JSON.stringify({__err:'load:'+String(e&&e.message||e)}); }
var names=window.CalcKit.sheetNames();
if(want){ var si=names.indexOf(want); if(si<0) return JSON.stringify({__err:'no-sheet',names:names}); window.CalcKit.switchSheet(si); }
var A=__A__;
if(A[1]===null||!A[2]) return JSON.stringify({target:A[0],value:window.CalcKit.val(A[0]),inputs:window.CalcKit.inputsOf(A[0])});
return JSON.stringify(window.CalcKit.goalSeek(A[0],A[1],A[2],A[3]));
"""

# 案の比較。数字を一時的に差し替えて計算し、元へ戻すだけ
_COMPARE_BODY = r"""
try{ window.CalcKit.loadDocument(doc); }catch(e){ return JSON.stringify({__err:'load:'+String(e&&e.message||e)}); }
var names=window.CalcKit.sheetNames();
if(want){ var si=names.indexOf(want); if(si<0) return JSON.stringify({__err:'no-sheet',names:names}); window.CalcKit.switchSheet(si); }
var A=__A__;
try{ return JSON.stringify({targets:window.CalcKit.compare(A[0],A[1])}); }catch(e){ return JSON.stringify({__err:String(e&&e.message||e)}); }
"""

# 案の比較。数字を一時的に差し替えて計算し、元へ戻すだけ
_COMPARE_BODY = r"""
try{ window.CalcKit.loadDocument(doc); }catch(e){ return JSON.stringify({__err:'load:'+String(e&&e.message||e)}); }
var names=window.CalcKit.sheetNames();
if(want){ var si=names.indexOf(want); if(si<0) return JSON.stringify({__err:'no-sheet',names:names}); window.CalcKit.switchSheet(si); }
var A=__A__;
try{ return JSON.stringify({targets:window.CalcKit.compare(A[0],A[1])}); }catch(e){ return JSON.stringify({__err:String(e&&e.message||e)}); }
"""

# ブラウザ側で選択範囲の SlideKit HTML を作る本体。
_SLIDE_BODY = r"""
try{ window.CalcKit.loadDocument(doc); }catch(e){ return JSON.stringify({__err:'load:'+String(e&&e.message||e)}); }
var names=window.CalcKit.sheetNames();
if(want){ var si=names.indexOf(want); if(si<0) return JSON.stringify({__err:'no-sheet',names:names}); window.CalcKit.switchSheet(si); }
if(rangeStr){ var p=rangeStr.split(':'); window.CalcKit.select(p[0],p[1]||p[0]); }
var html;
try{ html=window.CalcKit.buildSlideHtml(); }catch(e){ return JSON.stringify({__err:'slide:'+String(e&&e.message||e)}); }
return JSON.stringify({html:html, name:window.CalcKit.doc.name, sheet:names[window.CalcKit.activeSheet]});
"""


def _call_view(doc: dict, sheet: str, range_str: str, body: str):
    """readonly 埋め込みを開き、doc/want/rangeStr を前置して本体 JS を実行、JSON を返す。"""
    doc = _stringify_cells(doc)
    POOL.open(file_url(PAGE_VIEW, VIEW_QUERY), READY_VIEW, ready_timeout=120)
    js = ("(function(){var doc=" + json.dumps(doc, ensure_ascii=False)
          + ",want=" + json.dumps(sheet or "")
          + ",rangeStr=" + json.dumps(range_str or "") + ";" + body + "})()")
    got = json.loads(POOL.ev(js, timeout=300) or "null")
    if not got:
        raise RuntimeError("CalcKit から値が返らない")
    if got.get("__err"):
        raise RuntimeError("CalcKit: " + str(got.get("__err"))
                           + (" / シート: " + ", ".join(got.get("names", [])) if got.get("names") else ""))
    return got


def _read_values(doc: dict, sheet: str, range_str: str) -> dict:
    return _call_view(doc, sheet, range_str, _VALUES_BODY)


def _py_with(mod: str) -> str:
    """指定モジュールを import できる python3（kits-mcp の .venv には openpyxl/pptx が無い）。"""
    for c in (shutil.which("python3"), "/opt/homebrew/bin/python3",
              "/usr/local/bin/python3", "/usr/bin/python3"):
        if c and subprocess.run([c, "-c", "import " + mod], capture_output=True).returncode == 0:
            return c
    raise RuntimeError(mod + " の入った python3 が見つからない")


def _to_xlsx(path: str, out_path: str) -> dict:
    src = _files.resolve(path)
    outp = _files.resolve(out_path) if out_path else _files.resolve("kits-mcp/out/" + src.stem + ".xlsx")
    backup = None
    if outp.exists():
        backup = _files.backup_and_write(str(outp), outp.read_bytes()).get("backup")
    outp.parent.mkdir(parents=True, exist_ok=True)
    py = _py_with("openpyxl")
    proc = subprocess.run(
        [py, str(_files.resolve(CALCKIT) / "calc_to_xlsx.py"), str(src), str(outp)],
        capture_output=True, text=True, timeout=600, cwd=str(_files.resolve(CALCKIT)))
    if proc.returncode != 0 or not outp.exists():
        raise RuntimeError("calc_to_xlsx 失敗: " + (proc.stderr or proc.stdout)[-600:])
    # 読み戻してシート名と式の数を数える（openpyxl 入りの python で）
    snip = ("import openpyxl,sys,json;wb=openpyxl.load_workbook(sys.argv[1]);"
            "print(json.dumps({'sheets':wb.sheetnames,'formulas':sum(1 for ws in wb.worksheets "
            "for row in ws.iter_rows() for cl in row if isinstance(cl.value,str) and cl.value.startswith('='))}))")
    chk = subprocess.run([py, "-c", snip, str(outp)], capture_output=True, text=True, timeout=120)
    meta = {}
    try:
        meta = json.loads(chk.stdout.strip())
    except Exception:
        pass
    return {"path": str(outp), "bytes": outp.stat().st_size, "backup": backup,
            "sheets": meta.get("sheets", []), "formulas": meta.get("formulas")}


def _to_pptx(path: str, sheet: str, range_str: str, title: str, out_path: str) -> dict:
    doc = _files.read_json(path)
    if title:
        doc = dict(doc)
        doc["name"] = title
    got = _call_view(doc, sheet, range_str, _SLIDE_BODY)
    html = got.get("html") or ""
    if "class=\"slide\"" not in html:
        raise RuntimeError("buildSlideHtml が slide を返さない")
    src = _files.resolve(path)
    outp = _files.resolve(out_path) if out_path else _files.resolve("kits-mcp/out/" + src.stem + ".pptx")
    html_path = str(outp.with_suffix(".slides.html"))
    _files.backup_and_write(html_path, html)
    backup = None
    if outp.exists():
        backup = _files.backup_and_write(str(outp), outp.read_bytes()).get("backup")
    py = _py_with("pptx")
    proc = subprocess.run(
        [py, str(_files.resolve(SLIDEKIT) / "html_to_pptx.py"), html_path, "-o", str(outp)],
        capture_output=True, text=True, timeout=600, cwd=str(_files.resolve(SLIDEKIT)))
    log = proc.stdout + proc.stderr
    if proc.returncode != 0 or not outp.exists():
        raise RuntimeError("html_to_pptx 失敗: " + log[-600:])
    stop = sum(1 for ln in log.splitlines() if "🚨" in ln and "slide-guard" in ln)
    warn = sum(1 for ln in log.splitlines() if "⚠" in ln and "slide-guard" in ln)
    return {"path": str(outp), "bytes": outp.stat().st_size, "backup": backup,
            "slides": html.count("class=\"slide\""), "html_path": html_path,
            "guard": {"stop": stop, "warn": warn}}
