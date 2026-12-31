"""BezierKit の命令の統一入口（BK_CMD）を AI から使う道具。CadKit の cadkit_cmd.py と同じ流儀。

BezierKit/bk-commands.js は読むだけ。窓口は BezierKit 側の window.BK_CMD:
  __bkList(filter) / __bkDescribe(id) / __bkCmd(id, params) / __bkBatch(commands, opts)
道具:
  bezierkit_guide()                       … 使い方（BK_CMD.guide() ＋ 道具の使う順）。最初に1回
  bezierkit_find_commands(filter?)        … 命令を探す
  bezierkit_describe_command(id)          … 入力の形と例
  bezierkit_call_command(id, params?)     … 1命令を実行（作りかけの絵に積む）
  bezierkit_batch(commands, dry_run?)     … まとめて実行。失敗したら全部巻き戻す。結果に いまの絵の小さな PNG と図形の要約を付ける
  bezierkit_session(action, path?, name?, w?, h?) … new / open / save / status
  bezierkit_render(scale?, out?, background?)      … いまの絵を PNG にして書く
  bezierkit_export_current(format, out?)  … pptx / pdf / eps / ai8 / svg をファイルにして書く

状態: ページを開いたままにする（作りかけが残る）。ほかの bezierkit_*（export・tidy など）や
      cadkit_* を呼ぶと別のページになり、作りかけは消える。残したい時は session(save) で SVG に書く。
"""
from __future__ import annotations

import base64
import json
import os
import tempfile
from pathlib import Path
from uuid import uuid4

from . import _files
from ._chrome import POOL, file_url

PAGE = "BezierKit/index.html"
QUERY = "bkcmd=1"   # bezierkit.py（クエリ無し）と URL を分けて、他の道具が作りかけの絵を巻き込まないようにする
READY = "window.BK_CMD_READY===true && typeof window.__bkBatch==='function' && typeof openDocument==='function'"
OUT_DIR = "kits-mcp/out"

TOOL_ORDER = (
    "【道具を使う順】\n"
    "1. bezierkit_session(action='new', w, h) で紙を決める（既存の絵は action='open'）。\n"
    "2. bezierkit_batch で 3〜10 命令ずつ描く。返事に付く preview_png（いまの絵）と summary（図形の数・名前）を見て直す。\n"
    "   失敗したら全部巻き戻り、failedAt と error が返る。dry_run=true は試し打ち。\n"
    "3. 気になる所は bezierkit_call_command('doc.describe') や bezierkit_render(scale=2) で確かめる。\n"
    "4. 残す: bezierkit_session(action='save')（作業データ入り SVG。BezierKit でそのまま開いて直せる）、\n"
    "   渡す: bezierkit_export_current(format='pptx'|'pdf'|'eps'|'ai8'|'svg')。PPTX は『出ないもの』の数も返る。\n"
    "注意: 他の bezierkit_* や cadkit_* を呼ぶと別のページが開き、作りかけは消える。先に save する。"
)


def _ensure():
    POOL.open(file_url(PAGE, QUERY, ""), READY, ready_timeout=120)


def _js(expr: str, timeout: int = 300):
    """ページで式（Promise 可）を評価して JSON を返す。"""
    _ensure()
    out = POOL.ev("(async()=>JSON.stringify(await (%s)))()" % expr, await_promise=True, timeout=timeout)
    return json.loads(out) if out else None


def _cmd(cid: str, params: dict | None = None):
    return _js("window.__bkCmd(%s,%s)" % (json.dumps(cid), json.dumps(params or {}, ensure_ascii=False)))


def _out_file(out: str, default_name: str) -> str:
    return out or f"{OUT_DIR}/{default_name}"


def _write_new(path: str, text: str) -> dict:
    """Publish a complete review file only if the requested name is still free."""
    dest = _files.resolve(path)
    if not _files._under_root(dest):
        raise PermissionError(f"書き込みは KITS_ROOT の下だけ: {dest}")
    dest.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=dest.parent, mode="w", encoding="utf-8") as tmp:
        tmp.write(text)
        tmp.flush()
        try:
            os.link(tmp.name, dest)
        except FileExistsError as exc:
            raise ValueError(f"同名ファイルがあります。新しい保存名を指定してください: {dest.name}") from exc
    return {"path": str(dest), "bytes": dest.stat().st_size}


def _write_overwrite(path: str, data: bytes) -> dict:
    """プレビュー用: 控えを増やさず上書きする（毎回の batch で控えが溜まらないように）。"""
    p = _files.resolve(path)
    if not _files._under_root(p):
        raise PermissionError(f"書き込みは KITS_ROOT の下だけ: {p}")
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data)
    return {"path": str(p), "bytes": p.stat().st_size}


def _png(scale: float, background: str) -> tuple[bytes, dict]:
    r = _cmd("doc.png", {"scale": scale, "bg": background})
    if not r.get("ok"):
        raise RuntimeError(r.get("error"))
    return base64.b64decode(r["dataUrl"].split(",", 1)[1]), r


def _summary() -> dict:
    r = _cmd("doc.describe")
    if not r.get("ok"):
        return {"error": r.get("error")}
    shapes = r.get("shapes") or []
    return {
        "artboard": r.get("artboard"),
        "layers": r.get("layers"),
        "count": r.get("count", len(shapes)),
        "names": [s.get("name") for s in shapes if s.get("name")],
        "unnamed": sum(1 for s in shapes if not s.get("name")),
        "shapes": [{k: s.get(k) for k in ("id", "name", "kind", "role", "layerId", "locked", "bbox") if k in s} for s in shapes[:60]],
    }


def _preview(extra_scale: float = 0.5) -> dict:
    """いまの絵の小さな PNG（out に書く）と図形の要約。"""
    try:
        data, r = _png(extra_scale, "white")
        wr = _write_overwrite(f"{OUT_DIR}/bezierkit_preview.png", data)
        return {"preview_png": wr["path"], "preview_size": [r.get("w"), r.get("h")], "summary": _summary()}
    except Exception as e:  # noqa: BLE001
        return {"preview_error": str(e)}


def register(mcp):
    @mcp.tool()
    def bezierkit_guide() -> dict:
        """BezierKit を AI が命令で描く時の使い方（命令側の手引き＋道具を使う順）。最初に1回読む。"""
        _ensure()
        return {"guide": POOL.ev("window.BK_CMD.guide()"), "tools": TOOL_ORDER}

    @mcp.tool()
    def bezierkit_find_commands(filter: str = "") -> dict:
        """BezierKit の命令を探す。filter は id の一部・要約の言葉・分類名（shape / path / text / style / edit / combine / export など）。
        省略すると全部。戻り: [{id, group, summary, readonly}]。入力の形は bezierkit_describe_command で。"""
        rows = _js("window.__bkList(%s)" % json.dumps(filter or "")) or []
        return {"count": len(rows), "commands": rows}

    @mcp.tool()
    def bezierkit_describe_command(id: str) -> dict:
        """命令の入力の形（params の説明）と、そのまま使える例を返す。"""
        _ensure()
        out = POOL.ev("(()=>{try{return JSON.stringify(window.__bkDescribe(%s))}catch(e){return JSON.stringify({error:String(e.message)})}})()"
                      % json.dumps(id))
        d = json.loads(out or "null")
        if not d or d.get("error"):
            raise ValueError((d or {}).get("error") or "命令が見つからない")
        return d

    @mcp.tool()
    def bezierkit_call_command(id: str, params: dict | None = None) -> dict:
        """1つの命令を実行する。作りかけの絵に積まれる（取り消しも効く）。戻り: {ok, ...結果} か {ok:false, error}。
        描いたら doc.describe（図形の一覧）や bezierkit_render で結果を確かめる（成功の返事だけで済ませない）。"""
        return _cmd(id, params)

    @mcp.tool()
    def bezierkit_batch(commands: list, dry_run: bool = False) -> dict:
        """命令をまとめて実行。commands は [{id, params}, ...]（"$名前" や "$0" で図形を指せる）。
        1つでも失敗したら全部を巻き戻し、failedAt と error を返す。dry_run=true は試して必ず巻き戻す。
        戻りに、いまの絵の小さな PNG（preview_png のパス）と図形の要約（summary: 数・名前の一覧）が付く。
        PNG を見て、おかしい所を次の batch で直す。3〜10 命令ずつ送ると失敗の場所が分かりやすい。"""
        r = _js("window.__bkBatch(%s,%s)" % (json.dumps(commands, ensure_ascii=False),
                                              json.dumps({"dryRun": bool(dry_run)})), timeout=600)
        r = dict(r or {})
        r.update(_preview())
        return r

    @mcp.tool()
    def bezierkit_session(action: str = "status", path: str = "", name: str = "", w: int = 1200, h: int = 800,
                          scope: str = "document", layer: str | int | None = None, protect: list | None = None) -> dict:
        """作りかけの絵の管理。
        action='new': 白紙にする（w, h は px）。
        action='open': path の SVG / AI / PDF / EPS を開く。BezierKit で人が直した作業データ入り SVG なら編集をそのまま再開できる。
        action='save': 作業データ入り SVG を書く（path 省略は kits-mcp/out/<name or bezierkit_session>.svg。既存なら控えを取る）。BezierKit でそのまま開いて直せる。
        .bk.json は図形・画像・AI編集範囲を含む編集JSON。open / save に対応。
        JSON保存時は scope='selection' または 'layer'（layer は名前かID）、protect は変更禁止の図形ID・$名前の配列。
        人が「選択をAIに渡す」で保存したファイルは、open 後 selection.describe で編集可能なIDを確認できる。
        action='propose': 受け渡した図形の修正案を新しい .bk.review.json に保存する。元の原稿で開いて比較・採用する。
        action='status': いまの絵の図形の一覧（doc.describe）。"""
        a = (action or "status").lower()
        if a == "new":
            return _js("BK_CMD.newDocument(%s)" % json.dumps({"w": w, "h": h}))
        if a == "open":
            if not path:
                raise ValueError("path（開くファイル）が要る")
            p = _files.resolve(path)
            suf = p.suffix.lower()
            _ensure()
            if suf == ".json":
                data = p.read_text(encoding="utf-8")
                result = _js("BK_CMD.openEditFile(%s)" % json.dumps(data))
                return {"opened": str(p), "scope": result.get("scope"), "summary": _summary()}
            elif suf == ".svg":
                POOL.ev("(async()=>{await openDocument(new File([%s],%s,{type:'image/svg+xml'}));return true;})()"
                        % (json.dumps(p.read_text(encoding="utf-8")), json.dumps(p.name)), await_promise=True, timeout=300)
            elif suf in (".ai", ".pdf", ".eps"):
                mime = "application/pdf" if suf in (".pdf", ".ai") else "application/postscript"
                b64 = base64.b64encode(p.read_bytes()).decode()
                POOL.ev("(async()=>{const b=Uint8Array.from(atob(%s),c=>c.charCodeAt(0));"
                        "await openDocument(new File([b],%s,{type:%s}));return true;})()"
                        % (json.dumps(b64), json.dumps(p.name), json.dumps(mime)), await_promise=True, timeout=300)
            else:
                raise ValueError("開けるのは .bk.json / .svg / .ai / .pdf / .eps")
            return {"opened": str(p), "summary": _summary()}
        if a == "propose":
            dest = path or _out_file("", f"{name or 'bezierkit'}-{uuid4().hex[:8]}.bk.review.json")
            if not dest.lower().endswith(".bk.review.json"):
                raise ValueError("修正案の保存先は .bk.review.json")
            proposal = _js("BK_REVIEW.proposal()")
            wr = _write_new(dest, json.dumps(proposal, ensure_ascii=False, indent=2) + "\n")
            return {**wr, "changed_ids": [c["id"] for c in proposal["changes"]]}
        if a == "save":
            dest = path or _out_file("", f"{name or 'bezierkit_session'}.svg")
            is_json = Path(dest).suffix.lower() == ".json"
            if not is_json and (scope != "document" or protect is not None or layer is not None):
                raise ValueError("編集範囲を指定するには .bk.json を保存先にしてください")
            options = {"scope": scope}
            if layer is not None:
                options["layer"] = layer
            if protect is not None:
                options["protect"] = protect
            if is_json and (scope != "document" or protect is not None):
                data = _js("BK_CMD.createHandoff(%s)" % json.dumps(options))
                wr = _write_new(dest, json.dumps(data, ensure_ascii=False, indent=2) + "\n")
                return {**wr, "shapes": len(data["paths"])}
            r = _cmd("doc.json", options) if is_json else _cmd("doc.svg", {"meta": True})
            if not r.get("ok"):
                raise RuntimeError(r.get("error"))
            scoped = (_cmd("selection.describe").get("scope") or {}).get("reviewId")
            writer = _write_new if scoped else _files.backup_and_write
            wr = writer(dest, r["json" if is_json else "svg"])
            return {"path": wr["path"], "backup": wr.get("backup"), "bytes": wr["bytes"], "shapes": _summary().get("count")}
        return _cmd("doc.describe")

    @mcp.tool()
    def bezierkit_render(scale: float = 1, out: str = "", background: str = "white") -> dict:
        """いまの絵を PNG にして書く。background: white | transparent。out 省略は kits-mcp/out/bezierkit_render.png（既存なら控え）。"""
        data, r = _png(scale, background)
        wr = _files.backup_and_write(_out_file(out, "bezierkit_render.png"), data)
        return {"path": wr["path"], "backup": wr.get("backup"), "bytes": wr["bytes"], "size": [r.get("w"), r.get("h")]}

    @mcp.tool()
    def bezierkit_export_current(format: str, out: str = "") -> dict:
        """いまの絵を pptx / pdf / eps / ai8 / svg のファイルにして書く。out 省略は kits-mcp/out/bezierkit_current.<拡張子>。
        pptx は書く前に doc.pptxCheck で『PPTX に出ないもの』を数えて pptx_check に入れる（図形のまま／焼き込み／出ない）。"""
        f = (format or "").lower()
        if f not in ("pptx", "pdf", "eps", "ai8", "svg"):
            raise ValueError("format は pptx / pdf / eps / ai8 / svg")
        extra: dict = {}
        if f == "pptx":
            chk = _cmd("doc.pptxCheck")
            extra["pptx_check"] = chk
        if f == "svg":
            r = _cmd("doc.svg", {"meta": False})
            if not r.get("ok"):
                raise RuntimeError(r.get("error"))
            data: bytes | str = r["svg"]
        elif f == "eps":
            r = _cmd("export.eps")
            if not r.get("ok"):
                raise RuntimeError(r.get("error"))
            data = r["text"]
            extra["lost"] = r.get("lost")
        else:
            r = _cmd("export." + f)
            if not r.get("ok"):
                raise RuntimeError(r.get("error"))
            data = base64.b64decode(r["base64"])
            for k in ("slides", "pages"):
                if k in r:
                    extra[k] = r[k]
        ext = {"ai8": "ai"}.get(f, f)
        wr = _files.backup_and_write(_out_file(out, f"bezierkit_current.{ext}"), data)
        return {"path": wr["path"], "backup": wr.get("backup"), "bytes": wr["bytes"], **extra}
