"""DocKit の道具（Chrome 不要。catalog-data.js と content/cN.js を読むだけ）。

DocKit は scan.js がワークスペースの .md を走査して
  DocKit/catalog-data.js … window.DOCKIT = {updated, root, chunks, items:[{path,group,title,
                           excerpt,mtime,size,refs,files,chunk,broken,brokenList,ambig,
                           ambigList,example,exampleList,external,externalList,...}]}
  DocKit/content/cN.js  … window.DOCKIT_CONTENT[path]=body;（本文の分割・遅延読込用）
を作る。index.html がビューアで `#p=<encodeURIComponent(path)>` が直リンク。

道具（すべて読むだけ・外へ出ない）:
  dockit_search(query, group?, limit?)  … 題・抜粋・本文の部分一致（空白＝AND）
  dockit_read(path)                     … その md の本文（ファイル優先）とメタ
  dockit_links(path)                    … 触れている文書・被リンク・参照切れ・曖昧
  dockit_stats()                        … 件数・グループ別・参照切れ/曖昧/例示/外部URL の総数
  dockit_rescan()                       … node DocKit/scan.js を回す（控えを取ってから）
  dockit_ledger(kind?, open_only?, group?, since?, query?, limit?) … 決定・宿題台帳（ledger-data.js）を引く
  dockit_recent(days?, group?, limit?)  … 直近に変わった文書（mtime）を群ごとに
  dockit_to_docx(path, out?)            … md を Word に（DocKit/md_to_docx.py・納品の出口）
  （dockit_rescan は台帳 ledger-scan.js も一緒に回す）
"""
from __future__ import annotations

import json
import subprocess
from urllib.parse import quote

from . import _files

CATALOG = "DocKit/catalog-data.js"
CONTENT_DIR = "DocKit/content"
INDEX = "DocKit/index.html"
SCAN = "DocKit/scan.js"

_dec = json.JSONDecoder()
# MCP サーバーは常駐するので、カタログと本文チャンクをプロセス内にためる（mtime で捨てる）
_cache: dict = {"cat": None, "cat_mt": None, "back": None, "chunks": {}}


def _load_catalog() -> dict:
    p = _files.resolve(CATALOG)
    mt = p.stat().st_mtime
    if _cache["cat"] is None or _cache["cat_mt"] != mt:
        text = p.read_text(encoding="utf-8")
        # `window.DOCKIT = {...};` の中身だけ取り出す
        body = text[text.index("window.DOCKIT"):].split("=", 1)[1].strip()
        if body.endswith(";"):
            body = body[:-1]
        _cache["cat"] = json.loads(body)
        _cache["cat_mt"] = mt
        _cache["back"] = None
        _cache["chunks"] = {}  # カタログが変わったら本文も捨てる
    return _cache["cat"]


def _load_chunk(idx) -> dict:
    """content/cN.js を {path: body} に開く（各行 window.DOCKIT_CONTENT[key]=val;）。"""
    if idx is None:
        return {}
    chunks = _cache["chunks"]
    if idx not in chunks:
        p = _files.resolve(f"{CONTENT_DIR}/c{idx}.js")
        d: dict = {}
        if p.exists():
            prefix = "window.DOCKIT_CONTENT["
            for line in p.read_text(encoding="utf-8").splitlines():
                if not line.startswith(prefix):
                    continue
                try:
                    key, j = _dec.raw_decode(line, len(prefix))
                    if line[j:j + 2] != "]=":
                        continue
                    val, _ = _dec.raw_decode(line, j + 2)
                except ValueError:
                    continue
                d[key] = val
        chunks[idx] = d
    return chunks[idx]


def _backlinks(cat) -> dict:
    """path → その文書を参照している文書の一覧。"""
    if _cache["back"] is None:
        bl: dict = {}
        for it in cat.get("items", []):
            for r in it.get("refs") or []:
                if r != it["path"]:
                    bl.setdefault(r, []).append(it["path"])
        _cache["back"] = bl
    return _cache["back"]


def _find(cat, path):
    """完全一致→末尾一致→ファイル名一致 の順で item を探す。"""
    items = cat.get("items", [])
    for it in items:
        if it["path"] == path:
            return it
    cands = [it for it in items if it["path"].endswith(path)]
    if len(cands) == 1:
        return cands[0]
    base = path.rsplit("/", 1)[-1]
    cands = [it for it in items if it["path"].rsplit("/", 1)[-1] == base]
    return cands[0] if len(cands) == 1 else (cands[0] if cands else None)


def _url(path: str) -> str:
    idx = _files.resolve(INDEX)
    return f"file://{idx}#p={quote(path, safe=chr(33) + chr(42) + chr(39) + '()')}"


def _snippet(body: str, terms, excerpt: str) -> str:
    """本文からヒット行を1本選んで抄録にする。無ければ抜粋を返す。"""
    best, best_score = None, 0
    if body:
        for raw in body.splitlines():
            line = raw.strip()
            if not line:
                continue
            low = line.lower()
            score = sum(1 for t in terms if t in low)
            if score > best_score:
                best, best_score = line, score
                if score == len(terms):
                    break
    text = best if best else (excerpt or "")
    text = " ".join(text.split())
    return text[:160] + ("…" if len(text) > 160 else "")


def register(mcp):
    @mcp.tool()
    def dockit_search(query: str, group: str = "", limit: int = 20) -> dict:
        """DocKit のカタログから文書を探す。題・抜粋・本文の部分一致（空白区切りは AND）。
        返り: path・title・group・mtime・ヒット行の抄録・被リンク数・DocKit の直リンク URL。"""
        cat = _load_catalog()
        back = _backlinks(cat)
        terms = [t for t in query.lower().split() if t]
        if not terms:
            return {"query": query, "matched": 0, "results": []}
        hits = []
        for it in cat.get("items", []):
            if group and group not in (it.get("group") or ""):
                continue
            title = it.get("title") or ""
            excerpt = it.get("excerpt") or ""
            meta = f"{it['path']} {title} {excerpt}".lower()
            body = None
            # meta に無い語だけ本文で確かめる（本文はチャンクを遅延で開く）
            need_body = any(t not in meta for t in terms)
            if need_body:
                body = _load_chunk(it.get("chunk")).get(it["path"]) or ""
            hay = meta + " " + (body or "").lower()
            if not all(t in hay for t in terms):
                continue
            score = sum(title.lower().count(t) * 3 + excerpt.lower().count(t) * 2
                        + (body or "").lower().count(t) for t in terms)
            hits.append((score, it, body, excerpt))
        hits.sort(key=lambda h: (h[0], h[1].get("mtime") or ""), reverse=True)
        results = []
        for score, it, body, excerpt in hits[:limit]:
            results.append({
                "path": it["path"],
                "title": it.get("title"),
                "group": it.get("group"),
                "mtime": it.get("mtime"),
                "backlinks": len(back.get(it["path"], [])),
                "snippet": _snippet(body or "", terms, excerpt),
                "url": _url(it["path"]),
            })
        return {"query": query, "matched": len(hits), "results": results}

    @mcp.tool()
    def dockit_read(path: str) -> dict:
        """その md の本文とメタを返す。ファイルが実在すればファイルを直接読む（本文が新しい）。
        無ければ content チャンクから。"""
        cat = _load_catalog()
        it = _find(cat, path)
        real = it["path"] if it else path
        p = _files.resolve(real)
        body, source = None, None
        if p.exists() and p.is_file():
            body, source = p.read_text(encoding="utf-8", errors="replace"), "file"
        elif it is not None:
            body = _load_chunk(it.get("chunk")).get(it["path"])
            source = "content"
        if body is None:
            raise FileNotFoundError(f"本文が見つからない: {path}")
        return {
            "path": real,
            "title": it.get("title") if it else None,
            "group": it.get("group") if it else None,
            "mtime": it.get("mtime") if it else None,
            "size": it.get("size") if it else len(body.encode("utf-8")),
            "body_source": source,
            "chars": len(body),
            "url": _url(real),
            "body": body,
        }

    @mcp.tool()
    def dockit_links(path: str) -> dict:
        """この文書が触れている文書（refs）・この文書を参照している文書（被リンク）・
        参照切れ・曖昧の一覧を返す。"""
        cat = _load_catalog()
        it = _find(cat, path)
        if it is None:
            raise FileNotFoundError(f"カタログに無い: {path}")
        back = _backlinks(cat).get(it["path"], [])
        return {
            "path": it["path"],
            "title": it.get("title"),
            "refs": it.get("refs") or [],
            "backlinks": back,
            "broken": it.get("brokenList") or [],
            "ambiguous": it.get("ambigList") or [],
            "url": _url(it["path"]),
        }

    @mcp.tool()
    def dockit_stats() -> dict:
        """件数・グループ別件数・参照切れ/曖昧/例示/外部URL の総数・走査日時を返す。"""
        cat = _load_catalog()
        items = cat.get("items", [])
        by_group: dict = {}
        tot = {"broken": 0, "ambig": 0, "example": 0, "external": 0}
        for it in items:
            g = it.get("group") or "(なし)"
            by_group[g] = by_group.get(g, 0) + 1
            for k in tot:
                tot[k] += int(it.get(k) or 0)
        groups = dict(sorted(by_group.items(), key=lambda kv: kv[1], reverse=True))
        return {
            "updated": cat.get("updated"),
            "root": cat.get("root"),
            "count": len(items),
            "groups": len(by_group),
            "chunks": cat.get("chunks"),
            "broken_total": tot["broken"],
            "ambig_total": tot["ambig"],
            "example_total": tot["example"],
            "external_total": tot["external"],
            "by_group": groups,
        }

    @mcp.tool()
    def dockit_rescan() -> dict:
        """node DocKit/scan.js を回してカタログを作り直す（数十秒）。先に catalog-data.js の控えを取る。
        返りは前後の件数。"""
        before = len(_load_catalog().get("items", []))
        cat_p = _files.resolve(CATALOG)
        backup = None
        if cat_p.exists():
            backup = _files.backup_name(cat_p)
            import shutil
            shutil.copy2(cat_p, backup)
        scan = _files.resolve(SCAN)
        r = subprocess.run(
            ["node", str(scan)], cwd=str(_files.kits_root()),
            capture_output=True, text=True, timeout=600,
        )
        if r.returncode != 0:
            raise RuntimeError(f"scan.js 失敗 exit={r.returncode}: {(r.stderr or r.stdout)[-500:]}")
        _cache["cat"] = None  # 作り直したので開き直す
        after = len(_load_catalog().get("items", []))
        # 台帳（決定・宿題）も一緒に作り直す（2026-11-15。放っておくと3か月止まっていた）
        led_before = len(_load_ledger().get("items", []))
        lp = _files.resolve(LEDGER)
        led_backup = None
        if lp.exists():
            led_backup = _files.backup_name(lp)
            import shutil
            shutil.copy2(lp, led_backup)
        r2 = subprocess.run(["node", str(_files.resolve(LEDGER_SCAN))], cwd=str(_files.kits_root()),
                            capture_output=True, text=True, timeout=600)
        _cache["ledger"] = None
        led_after = len(_load_ledger().get("items", [])) if r2.returncode == 0 else led_before
        return {
            "before": before,
            "after": after,
            "delta": after - before,
            "backup": str(backup) if backup else None,
            "log": (r.stdout or "").strip().splitlines()[-3:],
            "ledger": {"before": led_before, "after": led_after, "ok": r2.returncode == 0,
                       "backup": str(led_backup) if led_backup else None,
                       "log": ((r2.stdout or r2.stderr) or "").strip().splitlines()[-2:]},
        }


# ====================================================================
# 台帳・直近・Word（2026-11-15）
#   ledger-data.js = window.DOCKIT_LEDGER={updated, items:[{k(種別),t(文),d(日付),done,f(出典path),g(群),title}]}
#   md_to_docx.py は python-docx の入ったシステム python3 で動かす
# ====================================================================
import shutil as _shutil
from datetime import datetime as _dt, timedelta as _td

LEDGER = "DocKit/ledger-data.js"
LEDGER_SCAN = "DocKit/ledger-scan.js"
MD_TO_DOCX = "DocKit/md_to_docx.py"
_cache.setdefault("ledger", None)
_cache.setdefault("ledger_mt", None)


def _load_ledger() -> dict:
    p = _files.resolve(LEDGER)
    if not p.exists():
        return {"updated": None, "items": []}
    mt = p.stat().st_mtime
    if _cache.get("ledger") is None or _cache.get("ledger_mt") != mt:
        text = p.read_text(encoding="utf-8")
        body = text[text.index("{"):].strip()
        if body.endswith(";"):
            body = body[:-1]
        _cache["ledger"] = json.loads(body)
        _cache["ledger_mt"] = mt
    return _cache["ledger"]


def _docx_python() -> str:
    for c in (_shutil.which("python3"), "/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"):
        if c and subprocess.run([c, "-c", "import docx"], capture_output=True).returncode == 0:
            return c
    raise RuntimeError("python-docx の入った python3 が無い（pip install python-docx）")


def register_more(mcp):
    @mcp.tool()
    def dockit_ledger(kind: str = "", open_only: bool = True, group: str = "", since: str = "", query: str = "", limit: int = 50) -> dict:
        """決定・宿題台帳（DocKit/ledger-data.js・ledger-scan.js が .md から拾う）を引く。
        kind=決定/宿題/課題/リスク の部分一致（空は全部）、open_only=未完だけ、group=案件の部分一致、
        since='YYYY-MM-DD' 以降（日付が無い項目は除く）、query=文の部分一致（空白＝AND）。
        返り: updated（台帳の走査日時。古ければ dockit_rescan）・matched・items[{kind, text, date, done, source, group, title, url}]・by_kind・by_group。
        「見本A の未完の宿題を出して」「今週決まったこと」に答える土台。"""
        led = _load_ledger()
        items = led.get("items", [])
        terms = [t for t in query.lower().split() if t]
        out = []
        for it in items:
            if kind and kind not in (it.get("k") or ""):
                continue
            if open_only and it.get("done"):
                continue
            if group and group not in (it.get("g") or "") and group not in (it.get("f") or ""):
                continue
            if since and ((it.get("d") or "") < since):
                continue
            if terms and not all(t in (it.get("t") or "").lower() for t in terms):
                continue
            out.append(it)
        out.sort(key=lambda x: (x.get("d") or "0000"), reverse=True)
        from collections import Counter
        bk = Counter(x.get("k") for x in out)
        bg = Counter(x.get("g") for x in out)
        return {"updated": led.get("updated"), "total": len(items), "matched": len(out),
                "items": [{"kind": x.get("k"), "text": x.get("t"), "date": x.get("d"), "done": bool(x.get("done")),
                           "source": x.get("f"), "group": x.get("g"), "title": x.get("title"), "url": _url(x.get("f") or "")}
                          for x in out[:limit]],
                "by_kind": dict(bk.most_common()), "by_group": dict(bg.most_common(12))}

    @mcp.tool()
    def dockit_recent(days: int = 7, group: str = "", limit: int = 100) -> dict:
        """直近 days 日に変わった文書（カタログの mtime）を新しい順に。group で案件を絞る。
        返り: since・matched・by_group（群ごとの件数）・items[{path, title, group, mtime, url}]。
        複製（dupOf）と更新日不明（0000-）は除く。週報の種・「今週なにを書いたか」。"""
        cat = _load_catalog()
        since = (_dt.now() - _td(days=int(days))).strftime("%Y-%m-%d %H:%M")
        out = [it for it in cat.get("items", [])
               if (it.get("mtime") or "") >= since and not it.get("dupOf")
               and (not group or group in (it.get("group") or ""))]
        out.sort(key=lambda x: x.get("mtime") or "", reverse=True)
        from collections import Counter
        bg = Counter(x.get("group") for x in out)
        return {"since": since, "days": int(days), "matched": len(out), "catalog_updated": cat.get("updated"),
                "by_group": dict(bg.most_common()),
                "items": [{"path": x["path"], "title": x.get("title"), "group": x.get("group"), "mtime": x.get("mtime"), "url": _url(x["path"])}
                          for x in out[:limit]]}

    @mcp.tool()
    def dockit_to_docx(path: str, out_path: str = "") -> dict:
        """md を Word（.docx）にする（DocKit/md_to_docx.py。游ゴシック10.5pt・見出し紺・表はヘッダ紺地白字）。
        報告書・議事メモ・要件定義書を Word で求められたときの出口。PPTX は SlideKit、Excel は CalcKit。
        out 省略は kits-mcp/out/<stem>.docx。既存なら控え。返り: path・bytes・backup・log。"""
        src = _files.resolve(path)
        if not src.exists():
            # カタログの path（ルート相対）も受ける
            src = _files.kits_root() / path
        if not src.exists():
            raise FileNotFoundError(f"md が無い: {path}")
        outp = _files.resolve(out_path) if out_path else _files.resolve(f"kits-mcp/out/{src.stem}.docx")
        backup = None
        if outp.exists():
            backup = _files.backup_and_write(str(outp), outp.read_bytes()).get("backup")
        r = subprocess.run([_docx_python(), str(_files.resolve(MD_TO_DOCX)), str(src), str(outp)],
                           capture_output=True, text=True, timeout=300, cwd=str(_files.kits_root()))
        if r.returncode != 0 or not outp.exists():
            raise RuntimeError("md_to_docx 失敗: " + ((r.stderr or r.stdout) or "")[-500:])
        return {"path": str(outp), "bytes": outp.stat().st_size, "backup": backup,
                "log": (r.stdout or "").strip().splitlines()[-2:]}


_register_base_dk = register


def register(mcp):  # noqa: F811
    _register_base_dk(mcp)
    register_more(mcp)

