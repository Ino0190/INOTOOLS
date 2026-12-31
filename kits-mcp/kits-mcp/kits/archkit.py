"""ArchKit の道具（インタラクティブ AWS 構成図）。ArchKit 本体は読むだけ。

正本はデータ js（gym-data.js の形）。グローバル名: ARCH_CONFIG / IM / GC / GROUPS /
POS / awsArchitecture（layers[].services[]・dataFlows[]）/ EXT_ACTORS / OUT_ACTORS /
FLOW_ENDPOINTS、任意で MONTHLY_COST（id→USD/月）。

依存する外部コマンド:
  node                         … データ js の評価（archkit-check.js と同じ間接 eval）と整合チェック
  python3                      … ArchKit/iac_to_archkit.py（IaC → データ js）
  headless Chrome（_chrome）   … 構成図を PNG に

道具:
  archkit_read(data_path)
  archkit_from_iac(iac_path, out_path?, title?)
  archkit_render(data_path, out_path?, html?)
  archkit_update_nodes(data_path, edits, out_path?)
"""
from __future__ import annotations

import base64
import json
import re
import shutil
import subprocess
import time
from pathlib import Path

from . import _files
from ._chrome import POOL, file_url

ARCHKIT = "ArchKit"            # KITS_ROOT からの相対（エンジン・チェッカー・IaC 変換がある）
_NODE = None
_PY = None

# archkit_update_nodes の優しい別名（edits のキー → データ上のフィールド名）
_FIELD_ALIAS = {"label": "name", "service": "aws", "note": "role", "cost": "monthlyCost"}


def _node() -> str:
    global _NODE
    if _NODE:
        return _NODE
    for c in (shutil.which("node"), "/opt/homebrew/bin/node", "/usr/local/bin/node"):
        if c and Path(c).exists():
            _NODE = c
            return c
    _NODE = "node"
    return _NODE


def _py() -> str:
    global _PY
    if _PY:
        return _PY
    for c in (shutil.which("python3"), "/opt/homebrew/bin/python3",
              "/usr/local/bin/python3", "/usr/bin/python3"):
        if c and Path(c).exists():
            _PY = c
            return c
    _PY = "python3"
    return _PY


def _archkit_dir() -> Path:
    return _files.resolve(ARCHKIT)


# ===== データ js を評価して構造を返す（archkit-check.js と同じ間接 eval）=====
_READ_JS = r"""
global.window = {};
const fs = require('fs');
(0, eval)(fs.readFileSync(process.argv[1], 'utf8'));
function num(v){ return (typeof v === 'number' && isFinite(v) && v >= 0) ? v : null; }
const costMap = (typeof MONTHLY_COST !== 'undefined') ? MONTHLY_COST : {};
const svc = [];
let total = 0, costCount = 0;
const eset = new Set();
(awsArchitecture.layers || []).forEach(function(L){
  (L.services || []).forEach(function(s){
    let c = (s.monthlyCost != null) ? s.monthlyCost : costMap[s.id];
    c = num(c);
    if (c != null) { total += c; costCount++; }
    svc.push({ id: s.id, name: s.name, aws: s.aws, category: s.category || null,
      group: (typeof POS !== 'undefined' && POS[s.id]) ? POS[s.id].g : null,
      role: s.role || '', monthlyCost: c });
    (s.relatedServices || []).forEach(function(r){
      eset.add([s.id, r].sort().join('\u0001'));
    });
  });
});
const edges = [...eset].map(function(k){ const a = k.split('\u0001'); return { from: a[0], to: a[1] }; });
const flows = ((awsArchitecture.dataFlows) || []).map(function(f){
  return { id: f.id, name: f.name, steps: (f.steps || []).length };
});
const groups = (typeof GROUPS !== 'undefined' ? GROUPS : []).map(function(g){
  return { id: g.id, x: g.x, y: g.y, w: g.w, h: g.h };
});
const ext = (typeof EXT_ACTORS !== 'undefined' ? EXT_ACTORS : []).length;
const out = (typeof OUT_ACTORS !== 'undefined' ? OUT_ACTORS : []).length;
process.stdout.write(JSON.stringify({
  nodes: svc, edges: edges, groups: groups, flows: flows,
  counts: { nodes: svc.length, edges: edges.length, groups: groups.length,
            flows: flows.length, ext_actors: ext, out_actors: out },
  cost_total_usd: Math.round(total), cost_nodes: costCount
}));
"""


def _eval_data(abs_path: Path) -> dict:
    proc = subprocess.run([_node(), "-e", _READ_JS, str(abs_path)],
                          capture_output=True, text=True, timeout=120)
    if proc.returncode != 0 or not proc.stdout.strip():
        raise RuntimeError("データ js を読めない（形を確かめる）: "
                           + (proc.stderr or proc.stdout).strip()[-400:])
    return json.loads(proc.stdout)


def _check_data(abs_path: Path) -> dict:
    """ArchKit/archkit-check.js を回す。{ok, errors, summary}。"""
    ad = _archkit_dir()
    proc = subprocess.run([_node(), str(ad / "archkit-check.js"), str(abs_path)],
                          cwd=str(ad), capture_output=True, text=True, timeout=120)
    out = (proc.stdout + proc.stderr).strip()
    errors = [ln[2:].strip() for ln in out.splitlines() if ln.startswith("\u274c")]  # ❌ 行
    return {"ok": proc.returncode == 0, "errors": errors, "summary": out[-600:]}


# ===== データ js のテキストを部分編集（元ファイルの形を保つ）=====
def _obj_span(text: str, node_id: str):
    """サービスオブジェクト {id:'<id>' ...} の範囲（start, end）を波括弧の対応で返す。"""
    m = re.search(r"id\s*:\s*['\"]" + re.escape(node_id) + r"['\"]", text)
    if not m:
        return None
    # 直前の開き波括弧まで戻る
    depth, start, j = 0, None, m.start()
    while j >= 0:
        ch = text[j]
        if ch == "}":
            depth += 1
        elif ch == "{":
            if depth == 0:
                start = j
                break
            depth -= 1
        j -= 1
    if start is None:
        return None
    # 対応する閉じ波括弧まで進む
    depth, end, k = 0, None, start
    while k < len(text):
        ch = text[k]
        if ch == "{":
            depth += 1
        elif ch == "}":
            depth -= 1
            if depth == 0:
                end = k + 1
                break
        k += 1
    return (start, end) if end is not None else None


def _serialize(value) -> str:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return repr(value)
    return json.dumps(value, ensure_ascii=False)  # JS でも有効な二重引用符の文字列


def _set_field(obj: str, field: str, value) -> str:
    val_js = _serialize(value)
    pat = re.compile(r"(\b" + re.escape(field) + r"\s*:\s*)"
                     r"('(?:[^'\\]|\\.)*'|\"(?:[^\"\\]|\\.)*\"|[^,}\]]+)")
    mm = pat.search(obj)
    if mm:
        return obj[:mm.start(2)] + val_js + obj[mm.end(2):]
    # 無ければ開き波括弧の直後に差し込む
    return obj[:1] + field + ":" + val_js + "," + obj[1:]


def register(mcp):
    @mcp.tool()
    def archkit_read(data_path: str) -> dict:
        """ArchKit のデータ js を読んで JSON で返す（node の間接 eval。グローバルは gym-data.js の形）。
        返り: nodes・edges（relatedServices の無向ペア）・groups・flows・各数（counts）・概算料金の合計（cost_total_usd・USD/月）。"""
        abs_path = _files.resolve(data_path)
        data = _eval_data(abs_path)
        data["path"] = str(abs_path)
        return data

    @mcp.tool()
    def archkit_from_iac(iac_path: str, out_path: str = "", title: str = "") -> dict:
        """IaC（Terraform/CDK/CloudFormation の JSON/YAML）から ArchKit のデータ js を起こす
        （ArchKit/iac_to_archkit.py を呼ぶ）。返り: 書いたデータ js のパス・ノード数・辺数・概算料金。既存なら控え。
        注: title はデータ js には無い（題は HTML 側）ので現状は使わない。"""
        ad = _archkit_dir()
        inp = _files.resolve(iac_path)
        if not inp.exists():
            raise FileNotFoundError(f"IaC ファイルが無い: {inp}")
        stem = re.sub(r"[^A-Za-z0-9_-]", "", inp.stem) or "iacgen"
        outp = out_path or f"kits-mcp/out/{stem}-data.js"
        dest = _files.resolve(outp)
        try:
            dest.resolve().relative_to(_files.kits_root())
        except ValueError as e:
            raise PermissionError(f"書き込みは KITS_ROOT の下だけ: {dest}") from e
        dest.parent.mkdir(parents=True, exist_ok=True)
        backup = None
        if dest.exists():
            backup = _files.backup_name(dest)
            shutil.copy2(dest, backup)
        proc = subprocess.run(
            [_py(), str(ad / "iac_to_archkit.py"), str(inp), str(dest)],
            cwd=str(ad), capture_output=True, text=True, timeout=180)
        if proc.returncode != 0 or not dest.exists():
            raise RuntimeError("iac_to_archkit.py が失敗: "
                               + (proc.stderr or proc.stdout).strip()[-400:])
        info = {}
        for ln in proc.stdout.splitlines():
            if "=" in ln:
                k, _, v = ln.partition("=")
                info[k.strip()] = v.strip()
        return {
            "path": str(dest),
            "backup": str(backup) if backup else None,
            "nodes": int(info.get("nodes", 0) or 0),
            "edges": int(info.get("edges", 0) or 0),
            "flows": int(info.get("flows", 0) or 0),
            "cost_total_usd": int(info.get("total_cost_usd", 0) or 0),
            "title_used": False,
        }

    @mcp.tool()
    def archkit_render(data_path: str, out_path: str = "",
                       html: str = "gym-demo.html") -> dict:
        """ArchKit を headless Chrome で開いて構成図を PNG に書き出す。
        指定のデータ js を読む一時 HTML を kits-mcp/out/ に組み（エンジンは ArchKit の実体を file:// で読む）、
        全体表示にしてキャンバスを撮る。既存の PNG は控えを取る。"""
        ad = _archkit_dir()
        data_abs = _files.resolve(data_path)
        if not data_abs.exists():
            raise FileNotFoundError(f"データ js が無い: {data_abs}")
        tmpl_path = ad / html
        if not tmpl_path.exists():
            raise FileNotFoundError(f"雛形 HTML が無い: {tmpl_path}")
        tmpl = tmpl_path.read_text(encoding="utf-8")

        def furl(p: Path) -> str:
            return "file://" + str(p)

        loader = json.dumps([
            furl(data_abs),
            furl(ad / "aws-canvas-core.js"),
            furl(ad / "aws-canvas-extensions.js"),
            furl(ad / "archkit-cost.js"),
        ], ensure_ascii=False)
        new_html, n = re.subn(r"\[[^\]]*\]\.reduce\(", loader + ".reduce(", tmpl, count=1)
        if n == 0:
            raise RuntimeError(f"雛形 HTML にローダー配列が見つからない: {html}")

        stem = re.sub(r"[^A-Za-z0-9_-]", "", data_abs.stem) or "arch"
        tmp_rel = f"kits-mcp/out/_render_{stem}.html"
        _files.backup_and_write(tmp_rel, new_html)

        ready = ("!!window.awsCanvasCore && !!window.awsCanvasCore.nodes "
                 "&& window.awsCanvasCore.nodes.length>0")
        POOL.open(file_url(tmp_rel, "t=%d" % int(time.time() * 1000)), ready, ready_timeout=90)
        POOL.ev("window.awsCanvasCore.fitView();window.awsCanvasCore.draw();true")
        time.sleep(1.6)
        shot = POOL.call("Page.captureScreenshot",
                         {"format": "png", "captureBeyondViewport": False}, timeout=120)
        b64 = (shot or {}).get("data")
        if not b64:
            raise RuntimeError("PNG が撮れない")
        png = base64.b64decode(b64)
        outp = out_path or f"kits-mcp/out/{stem}.png"
        wr = _files.backup_and_write(outp, png)
        counts = _eval_data(data_abs)["counts"]
        return {"path": wr["path"], "backup": wr.get("backup"), "bytes": wr["bytes"],
                "html": str(_files.resolve(tmp_rel)), "counts": counts}

    @mcp.tool()
    def archkit_update_nodes(data_path: str, edits: list, out_path: str = "") -> dict:
        """サービスノードを部分更新して書き戻す。edits=[{id, label?, service?, note?, cost?, <その他のフィールド>}, ...]。
        別名: label→name・service→aws・note→role・cost→monthlyCost。その他のキーは同名フィールドに入る。
        archkit-check.js を通し、NG なら書かない（控え付き・元ファイルの形を保つ）。out_path 省略は data_path へその場で書き戻す。"""
        abs_path = _files.resolve(data_path)
        text = abs_path.read_text(encoding="utf-8")
        before = _eval_data(abs_path)
        ids_present = {n["id"] for n in before["nodes"]}

        applied, unknown = [], []
        for e in edits:
            nid = e.get("id")
            if not nid or nid not in ids_present:
                unknown.append(nid)
                continue
            span = _obj_span(text, nid)
            if not span:
                unknown.append(nid)
                continue
            s, en = span
            obj = text[s:en]
            changed = []
            for k, v in e.items():
                if k == "id":
                    continue
                field = _FIELD_ALIAS.get(k, k)
                obj = _set_field(obj, field, v)
                changed.append(field)
            text = text[:s] + obj + text[en:]
            applied.append({"id": nid, "fields": changed})

        if not applied:
            return {"ok": False, "error": "更新できたノードが無い", "unknown_ids": unknown}

        # 一時ファイルに書いて archkit-check.js で確かめる（NG なら本書きしない）
        tmp_rel = "kits-mcp/out/_archkit_update_check-data.js"
        _files.backup_and_write(tmp_rel, text)
        chk = _check_data(_files.resolve(tmp_rel))
        if not chk["ok"]:
            return {"ok": False, "error": "archkit-check.js が NG（書き戻さない）",
                    "check_errors": chk["errors"], "applied_preview": applied,
                    "unknown_ids": unknown}

        outp = out_path or data_path
        wr = _files.backup_and_write(outp, text)
        return {"ok": True, "path": wr["path"], "backup": wr.get("backup"),
                "updated": applied, "unknown_ids": unknown,
                "check": "OK", "bytes": wr["bytes"]}

    # ===== 差分・点検・配置・スライド（ArchKit 2026-11-14 の追加分を道具に）=====
    def _node(script, args, timeout=120):
        skdir = _files.resolve(ARCHKIT)
        proc = subprocess.run(["node", str(skdir / script)] + [str(a) for a in args],
                              capture_output=True, text=True, timeout=timeout, cwd=str(skdir))
        return proc

    @mcp.tool()
    def archkit_diff(before_path: str, after_path: str, out_path: str = "") -> dict:
        """2つの構成図データ js（現行 As-Is と提案 To-Be）の差分。ノードの追加/削除/変更（name・aws・role・group・monthlyCost）、
        接続・グループの追加/削除、概算料金の前後と差を返す（ArchKit/archkit-diff.js）。out_path に diff.json を書くこともできる。
        画面で見るには gym-demo.html?diff=<現行 js の相対パス>。"""
        b = _files.resolve(before_path); a = _files.resolve(after_path)
        args = [str(b), str(a)]
        tmp = _files.resolve(out_path) if out_path else _files.resolve("kits-mcp/out/archkit_diff.json")
        args += ["--out", str(tmp)]
        proc = _node("archkit-diff.js", args)
        if proc.returncode not in (0, 1) or not tmp.exists():
            raise RuntimeError("archkit-diff 失敗: " + (proc.stderr or proc.stdout)[-400:])
        d = json.loads(tmp.read_text(encoding="utf-8"))
        lines = [ln for ln in proc.stdout.strip().splitlines() if "書き出し" not in ln]
        d["summary"] = lines[-1] if lines else (f"追加{len(d.get('added',[]))}・削除{len(d.get('removed',[]))}・変更{len(d.get('changed',[]))}")
        d["path"] = str(tmp)
        return d

    @mcp.tool()
    def archkit_wa(data_path: str) -> dict:
        """Well-Architected の自己点検（ArchKit/archkit-wa.js）。ノードの種別・タグ・接続から機械的に言えること
        （RDS に Multi-AZ の記述が無い、CloudFront に WAF が無い、DB があるのに Secrets Manager が無い…）を
        柱（信頼性・セキュリティ・運用・コスト・パフォーマンス）ごとに返す。「設計が悪い」ではなく「図には無い」の書き方。"""
        proc = _node("archkit-wa.js", [str(_files.resolve(data_path)), "--json"])
        if not proc.stdout.strip().startswith(("{", "[")):
            raise RuntimeError("archkit-wa 失敗: " + (proc.stderr or proc.stdout)[-400:])
        d = json.loads(proc.stdout)
        items = d if isinstance(d, list) else d.get("items", d.get("findings", []))
        by = {}
        for it in items:
            by.setdefault(it.get("pillar", "?"), []).append(it)
        return {"path": str(_files.resolve(data_path)), "count": len(items), "by_pillar": by, "items": items}

    @mcp.tool()
    def archkit_layout(data_path: str, write: bool = False) -> dict:
        """自動配置（ArchKit/archkit-layout.js）。グループを 利用者→入口→アプリ→データ→分析 の列に並べ、交差を減らす。
        write=False は結果の数（重なり・枠はみ出し・交差 手配置→自動）だけ。write=True で x,y を控え付きで書き戻す
        （IaC から起こした仮配置の図向け。手で整えた図に掛けると読みにくくなることがある）。"""
        args = [str(_files.resolve(data_path))] + (["--write"] if write else [])
        proc = _node("archkit-layout.js", args)
        if proc.returncode != 0:
            raise RuntimeError("archkit-layout 失敗: " + (proc.stderr or proc.stdout)[-400:])
        out = {"path": str(_files.resolve(data_path)), "wrote": write, "report": proc.stdout.strip().splitlines()}
        m = re.search(r"交差数\s*手配置:\s*(\d+)\s*→\s*自動:\s*(\d+)", proc.stdout)
        if m:
            out["crossings_before"], out["crossings_after"] = int(m.group(1)), int(m.group(2))
        m2 = re.search(r"重なり:\s*(\d+)", proc.stdout); m3 = re.search(r"枠はみ出し:\s*(\d+)", proc.stdout)
        if m2: out["overlaps"] = int(m2.group(1))
        if m3: out["outside"] = int(m3.group(1))
        return out

    @mcp.tool()
    def archkit_to_pptx(data_path: str, out_path: str = "") -> dict:
        """構成図を PPTX 1枚に（ArchKit/arch_to_slide.py → SlideKit/html_to_pptx.py）。左に図の PNG、右にサービス・役割・概算/月の表（上位10＋合計）。
        提案書の付録用。システム python3（python-pptx）で動かす。既存なら控え。"""
        src = _files.resolve(data_path)
        outp = _files.resolve(out_path) if out_path else _files.resolve(f"kits-mcp/out/{src.stem}_arch.pptx")
        backup = None
        if outp.exists():
            backup = _files.backup_and_write(str(outp), outp.read_bytes()).get("backup")
        py = shutil.which("python3") or "python3"
        for c in (py, "/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"):
            if c and subprocess.run([c, "-c", "import pptx"], capture_output=True).returncode == 0:
                py = c; break
        proc = subprocess.run([py, str(_files.resolve(ARCHKIT) / "arch_to_slide.py"), str(src), "--out", str(outp)],
                              capture_output=True, text=True, timeout=600, cwd=str(_files.resolve(ARCHKIT)))
        if proc.returncode != 0 or not outp.exists():
            raise RuntimeError("arch_to_slide 失敗: " + (proc.stderr or proc.stdout)[-600:])
        return {"path": str(outp), "bytes": outp.stat().st_size, "backup": backup, "log": proc.stdout.strip().splitlines()[-3:]}

