"""板金（CadKit の板金モード）の道具。ブラウザを起動せず、CadKit/sheetmetal-core.js を node で直接動かす。

CadKit/index.html にも sheetmetal-core.js にも書かない（読むだけ）。出力は kits-mcp/out/ に控え付きで書く。

公開名（CadKit/sheetmetal-core.js の CK_SM。変わったらここだけ直す）:
  build(spec, overrides) / flatSVG(sol) / flatDXF(sol) / markdown(sol) / bendTable(sol) / holeTable(sol)
  sweep(spec, name, values) / sampleSpec()
道具:
  sheetmetal_sample()                         … v7 筐体の spec（書き方の見本）
  sheetmetal_check(spec, overrides?)          … 展開長・外寸・曲げ表・穴表・要確認 を返す（書かない）
  sheetmetal_flat(spec, name?, overrides?)    … 展開図 SVG / DXF / 曲げ表 md を kits-mcp/out/ に書く
  sheetmetal_sweep(spec, param, values)       … param を振って、どこで壊れるか・何がどう動くかを表で返す
  sheetmetal_build_3d(spec, out_step?)        … 3D（本体＋穴）を CadKit で作り、STEP に書く（ブラウザを使う）

spec は dict でも、.json のパスでもよい。長さは数か式（"W/2 - wall"）。式は spec.params の名前を使える。
"""
from __future__ import annotations

import json
import subprocess
from pathlib import Path

from . import _files

_CORE = "CadKit/sheetmetal-core.js"

# node で core を読み、{op, spec, ...} を標準入力の JSON で受けて JSON を返す小さな橋
_BRIDGE = r"""
const fs=require('fs');
const SM=require(process.argv[1]);
const req=JSON.parse(fs.readFileSync(0,'utf8'));
const out={};
try{
  const spec=req.spec||SM.sampleSpec();
  if(req.op==='sample'){out.spec=SM.sampleSpec();}
  else if(req.op==='sweep'){out.rows=SM.sweep(spec,req.param,req.values);}
  else{
    const s=SM.build(spec,req.overrides||{});
    out.summary={name:s.name,t:s.t,R:s.R,K:s.K,W:s.W,flatLength:s.flatLength,
      mouldDepth:s.mouldBox.depth,mouldHeight:s.mouldBox.height,partDepth:s.partBox.depth,partHeight:s.partBox.height,
      faces:s.spans.map((x,i)=>({face:(s.faceNames&&s.faceNames[i])||('面'+i),mould:x.mould,leg:x.leg,s0:x.s0,s1:x.s1}))};
    out.bends=SM.bendTable(s);out.holes=SM.holeTable(s);out.warnings=s.warnings;
    if(req.op==='flat'){out.svg=SM.flatSVG(s);out.dxf=SM.flatDXF(s);out.md=SM.markdown(s);}
  }
}catch(e){out.error=String(e.message||e);}
process.stdout.write(JSON.stringify(out));
"""


def _core_path() -> str:
    p = _files.resolve(_CORE)
    if not p.exists():
        raise FileNotFoundError(f"{_CORE} が無い（CadKit の板金モードが未導入）")
    return str(p)


def _load_spec(spec):
    if spec in (None, "", {}):
        return None  # sampleSpec を使う
    if isinstance(spec, str):
        t = spec.strip()
        if t.startswith("{"):
            return json.loads(t)
        return json.loads(_files.resolve(t).read_text(encoding="utf-8"))
    if isinstance(spec, dict):
        return spec
    raise TypeError("spec は dict か .json のパス")


def _run(req: dict, timeout: int = 60) -> dict:
    r = subprocess.run(["node", "-e", _BRIDGE, _core_path()], input=json.dumps(req, ensure_ascii=False),
                       capture_output=True, text=True, timeout=timeout)
    if r.returncode != 0:
        raise RuntimeError("node の実行に失敗: " + (r.stderr or "")[-400:])
    out = json.loads(r.stdout or "{}")
    if out.get("error"):
        raise ValueError(out["error"])
    return out


def register(mcp):
    @mcp.tool()
    def sheetmetal_sample() -> dict:
        """板金モードの spec の見本（HeianController v7 の筐体: A5052 t2・5回曲げ・穴30個）を返す。
        書き方: params（名前つきの数か式）/ mould（折り目の交点どうしの長さ=外寸、面の数）/ bends（angle と dir:'down'|'up'）/
        holes（face・x・y(その面の始点の角から)・dia か w×h）。長さは外寸が正。"""
        return _run({"op": "sample"})

    @mcp.tool()
    def sheetmetal_check(spec: object = None, overrides: dict | None = None) -> dict:
        """板金の寸法を検査して返す（何も書かない）。展開長・外寸・面ごとの平らな部分・曲げ表・穴表（最寄りの曲げまで/端まで）と、
        要確認（曲げから8mm未満・端から18mm未満・曲げ部分にかかる穴 など）。spec は dict か .json のパス。省略は v7 の見本。
        overrides で params の値だけ差し替えて試せる（例 {"lenFront": 60}）。"""
        out = _run({"op": "check", "spec": _load_spec(spec), "overrides": overrides or {}})
        out["ok"] = not out["warnings"]
        return out

    @mcp.tool()
    def sheetmetal_flat(spec: object = None, name: str = "", overrides: dict | None = None) -> dict:
        """展開図を書き出す。kits-mcp/out/<name>_flat.svg / _flat.dxf / _bend.md（既存なら控えを取る）。
        DXF は R12・mm・層 OUTLINE/BEND/HOLE/WINDOW/TEXT（板金屋に渡せる）。戻りに展開長・曲げ表・穴表・要確認も入る。"""
        out = _run({"op": "flat", "spec": _load_spec(spec), "overrides": overrides or {}})
        nm = (name or out["summary"]["name"] or "sheetmetal").replace("/", "_").replace(" ", "_")
        res = {"summary": out["summary"], "bends": out["bends"], "holes": out["holes"], "warnings": out["warnings"], "files": {}}
        for key, ext, text in (("svg", "_flat.svg", out["svg"]), ("dxf", "_flat.dxf", out["dxf"]), ("md", "_bend.md", out["md"])):
            wr = _files.backup_and_write(f"kits-mcp/out/{nm}{ext}", text)
            res["files"][key] = {"path": wr["path"], "backup": wr.get("backup"), "bytes": wr["bytes"]}
        return res

    @mcp.tool()
    def sheetmetal_sweep(param: str, values: list, spec: object = None) -> dict:
        """params の1つを values で振って作り直し、結果を表で返す（どこで壊れるか・展開長/外寸がどう動くか・要確認の数）。
        例 param='lenFront', values=[30,48,60]。短すぎて曲げに食い込む値は ok:false とその理由が返る。"""
        return {"param": param, "rows": _run({"op": "sweep", "spec": _load_spec(spec), "param": param, "values": values})["rows"]}

    @mcp.tool()
    def sheetmetal_build_3d(spec: object = None, out_step: str = "") -> dict:
        """板金の 3D（本体の断面を押し出し＋穴を全部 cut）を CadKit（ブラウザ）で作り、STEP に書く。
        既存の履歴・押し出しで作るので、CadKit で開けば取り消し・再生成・STEP 出力がそのまま効く。
        out_step 省略は kits-mcp/out/<spec名>.step（既存なら控え）。戻り: 外形・体積・穴の数・STEP のパス。
        ブラウザを起動するので 1〜2 分かかる（OCCT の用意と、穴 cut の繰り返し）。"""
        from ._chrome import POOL, file_url
        sp = _load_spec(spec)
        nm = ((sp or {}).get("name") or "sheetmetal").replace("/", "_").replace(" ", "_")
        # 計算と警告は node 側で先に確かめる（作れない spec はブラウザを起動せずに止める）
        chk = _run({"op": "check", "spec": sp})
        POOL.open(file_url("CadKit/index.html", "allowFileOCCT=1&music=0", "test"),
                  "typeof window.__sheetMetalBuild==='function' && !!window.__bodies", ready_timeout=360)
        res = POOL.ev("JSON.stringify(window.__sheetMetalBuild(%s))" % json.dumps(sp or None), timeout=900)
        info = json.loads(res or "null")
        if not info:
            raise RuntimeError("板金の 3D を作れなかった（CadKit が null を返した）")
        vol = POOL.ev("window.__sheetMetalVolume()", timeout=120)
        step = POOL.ev("window.__exportStepString?window.__exportStepString():null", timeout=600)
        if not step or "ISO-10303" not in step[:200]:
            raise RuntimeError("STEP を書き出せなかった（OCCT 未読込）")
        wr = _files.backup_and_write(out_step or f"kits-mcp/out/{nm}.step", step)
        return {"summary": chk["summary"], "warnings": chk["warnings"], "holes": info["holes"],
                "volume_mm3": round(float(vol), 1), "step": {"path": wr["path"], "backup": wr.get("backup"), "bytes": wr["bytes"]}}
