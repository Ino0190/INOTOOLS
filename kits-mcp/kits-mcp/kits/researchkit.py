"""ResearchKit の道具（Chrome 不要。research-data.js を node で評価して読む）。

ResearchKit は scan.js が cases/*.md を走査して
  ResearchKit/research-data.js … window.RESEARCH_DATA={generatedAt, quickTemplate,
     caseTemplate, cases:[{path,title,meta{目的,依頼者・利用者,調査方式,現在版,状態,
     最終活動日,最終資料}, type, conclusions, versions, claims(採否台帳・確度 高/中/低/未評価),
     counts, confidenceCounts, urls, artifacts, activityDate, modified}]}
を作る。正本は cases/<案件>.md（表見出しは固定・TEMPLATE.md が形）。

道具（すべて読むだけ。new_case と rescan だけが書く・書く時は控え）:
  researchkit_list()                               … 案件一覧（版・状態・最終活動日・主張数・確度内訳）
  researchkit_read(case)                           … 案件の詳細（meta・版の歴・結論・採否台帳・URL・本文）
  researchkit_claims(query='', confidence='')      … 全案件の主張を横断検索（部分一致・確度で絞り）
  researchkit_new_case(name, purpose, requester, method)
                                                   … TEMPLATE.md を複製して案件を起こす
  researchkit_rescan()                             … node ResearchKit/scan.js（控えを取ってから）
"""
from __future__ import annotations

import json
import shutil
import subprocess
from pathlib import Path

from . import _files

KIT = "ResearchKit"
DATA = f"{KIT}/research-data.js"
SCAN = f"{KIT}/scan.js"
TEMPLATE = f"{KIT}/TEMPLATE.md"
CASES_DIR = f"{KIT}/cases"
MATERIALS_DIR = f"{KIT}/materials"

# window.RESEARCH_DATA を node で評価して JSON に落とす（正規表現で切らない）。
_NODE_READ = (
    "const fs=require('fs');global.window={};"
    "(0,eval)(fs.readFileSync(process.argv[1],'utf8'));"
    "process.stdout.write(JSON.stringify(global.window.RESEARCH_DATA||{}));"
)

# カタログは常駐プロセスにためる（mtime で捨てる）
_cache: dict = {"data": None, "mt": None}


def _node() -> str:
    for c in (shutil.which("node"), "/opt/homebrew/bin/node",
              "/usr/local/bin/node", "/usr/bin/node"):
        if c and Path(c).exists():
            return c
    raise RuntimeError("node が見つからない（ResearchKit の読み取りに必要）")


def _load() -> dict:
    p = _files.resolve(DATA)
    mt = p.stat().st_mtime
    if _cache["data"] is None or _cache["mt"] != mt:
        r = subprocess.run(
            [_node(), "-e", _NODE_READ, str(p)],
            capture_output=True, text=True, timeout=60,
        )
        if r.returncode != 0:
            raise RuntimeError(f"research-data.js を読めない: {r.stderr.strip()[:500]}")
        _cache["data"] = json.loads(r.stdout or "{}")
        _cache["mt"] = mt
    return _cache["data"]


def _find(data: dict, case: str) -> dict | None:
    """path か title の部分一致で case を探す。完全一致→部分一致の順。"""
    cases = data.get("cases", [])
    key = (case or "").strip()
    if not key:
        return None
    low = key.lower()
    for c in cases:                                   # path 完全一致
        if c.get("path") == key:
            return c
    for c in cases:                                   # path 末尾一致（ファイル名）
        if (c.get("path") or "").lower().endswith(low):
            return c
    hits = [c for c in cases if low in (c.get("path") or "").lower()
            or low in (c.get("title") or "").lower()]
    return hits[0] if len(hits) >= 1 else None


def _read_body(case_path: str) -> str | None:
    """cases/<案件>.md の本文をそのまま返す（無ければ None）。"""
    p = _files.resolve(f"{KIT}/{case_path}") if not case_path.startswith(KIT) \
        else _files.resolve(case_path)
    if p.exists() and p.is_file():
        return p.read_text(encoding="utf-8", errors="replace")
    return None


def register(mcp):
    @mcp.tool()
    def researchkit_list() -> dict:
        """調査案件の一覧。各案件の path・title・種別・現在版・状態・最終活動日・
        主張数・確度の内訳（高/中/低/未評価）を返す。最終活動日の新しい順。"""
        data = _load()
        rows = []
        for c in data.get("cases", []):
            meta = c.get("meta") or {}
            rows.append({
                "path": c.get("path"),
                "title": c.get("title"),
                "type": c.get("type"),
                "現在版": meta.get("現在版"),
                "状態": meta.get("状態"),
                "最終活動日": c.get("activityDate") or meta.get("最終活動日"),
                "主張数": len(c.get("claims") or []),
                "確度": c.get("confidenceCounts") or {},
            })
        return {"generatedAt": data.get("generatedAt"), "count": len(rows), "cases": rows}

    @mcp.tool()
    def researchkit_read(case: str) -> dict:
        """案件（path か title の部分一致）の詳細: meta・版の歴・結論・主張の採否台帳
        （確度付き）・出典 URL・本文（cases/*.md をそのまま）。"""
        data = _load()
        c = _find(data, case)
        if c is None:
            # 走査前の新規案件も読めるように、ファイルを直接当たる
            stem = (case or "").strip()
            cand = _files.resolve(f"{CASES_DIR}/{stem}.md") if stem else None
            if cand is None or not cand.exists():
                # cases ディレクトリ内の部分一致でも探す
                cdir = _files.resolve(CASES_DIR)
                hits = [f for f in cdir.glob("*.md") if stem and stem in f.stem] if cdir.exists() else []
                cand = hits[0] if len(hits) == 1 else None
            if cand is None or not cand.exists():
                raise FileNotFoundError(f"案件が見つからない: {case}")
            body = cand.read_text(encoding="utf-8", errors="replace")
            return {
                "path": f"{CASES_DIR.split('/',1)[1]}/{cand.name}",
                "title": None, "scanned": False,
                "note": "research-data.js 未走査（rescan すると台帳が読める）",
                "chars": len(body), "body": body,
            }
        return {
            "path": c.get("path"),
            "title": c.get("title"),
            "scanned": True,
            "type": c.get("type"),
            "meta": c.get("meta") or {},
            "最終活動日": c.get("activityDate"),
            "conclusions": c.get("conclusions") or [],
            "versions": c.get("versions") or [],
            "claims": c.get("claims") or [],
            "counts": c.get("counts") or {},
            "confidenceCounts": c.get("confidenceCounts") or {},
            "urls": c.get("urls") or [],
            "artifacts": c.get("artifacts") or [],
            "body": _read_body(c.get("path") or ""),
        }

    @mcp.tool()
    def researchkit_claims(query: str = "", confidence: str = "") -> dict:
        """全案件の主張を横断検索。query は主張・理由・出典・ID の部分一致（空白区切り AND）、
        confidence は確度（高/中/低/未評価）で絞る。以前の調査で何が言えていたかを引く用。"""
        data = _load()
        terms = [t for t in (query or "").lower().split() if t]
        conf = (confidence or "").strip()
        out = []
        for c in data.get("cases", []):
            for cl in c.get("claims") or []:
                if conf and (cl.get("confidence") or "") != conf:
                    continue
                hay = " ".join(str(cl.get(k) or "") for k in
                               ("id", "claim", "reason", "source", "use", "status")).lower()
                if terms and not all(t in hay for t in terms):
                    continue
                out.append({
                    "case": c.get("path"),
                    "caseTitle": c.get("title"),
                    "id": cl.get("id"),
                    "claim": cl.get("claim"),
                    "first": cl.get("first"),
                    "status": cl.get("status"),
                    "confidence": cl.get("confidence"),
                    "reason": cl.get("reason"),
                    "source": cl.get("source"),
                })
        return {"query": query, "confidence": confidence, "matched": len(out), "claims": out}

    @mcp.tool()
    def researchkit_new_case(name: str, purpose: str = "", requester: str = "",
                             method: str = "") -> dict:
        """TEMPLATE.md を複製して cases/<name>.md を作り、基本情報の表を埋め、
        materials/<name>/ を作る。既存名ならエラー。最終活動日は今日。"""
        from datetime import datetime
        nm = (name or "").strip()
        if not nm:
            raise ValueError("案件名が空")
        if "/" in nm or nm.startswith("."):
            raise ValueError(f"案件名に使えない文字: {name}")
        case_rel = f"{CASES_DIR}/{nm}.md"
        case_p = _files.resolve(case_rel)
        if case_p.exists():
            raise FileExistsError(f"既に同じ名前の案件がある: {case_rel}")
        tmpl = _files.resolve(TEMPLATE).read_text(encoding="utf-8")
        today = datetime.now().strftime("%Y-%m-%d")
        fields = {
            "目的": purpose or "（記入）",
            "依頼者・利用者": requester or "（記入）",
            "調査方式": method or "Quick",
            "現在版": "V1",
            "状態": "調査中",
            "最終活動日": today,
        }
        out_lines = []
        for line in tmpl.splitlines():
            if line.startswith("# 調査案件名"):
                out_lines.append(f"# {nm}")
                continue
            s = line.strip()
            if s.startswith("|") and s.endswith("|"):
                cells = [x.strip() for x in s.strip("|").split("|")]
                if len(cells) == 2 and cells[0] in fields:
                    out_lines.append(f"| {cells[0]} | {fields[cells[0]]} |")
                    continue
            out_lines.append(line)
        text = "\n".join(out_lines)
        if not text.endswith("\n"):
            text += "\n"
        wr = _files.backup_and_write(case_rel, text)
        mat_p = _files.resolve(f"{MATERIALS_DIR}/{nm}")
        mat_p.mkdir(parents=True, exist_ok=True)
        return {
            "path": wr["path"],
            "materials": str(mat_p),
            "title": nm,
            "最終活動日": today,
            "bytes": wr["bytes"],
            "note": "cases に作成。research-data.js に出すには researchkit_rescan を回す",
        }

    @mcp.tool()
    def researchkit_rescan() -> dict:
        """node ResearchKit/scan.js を回して research-data.js を作り直す。
        先に research-data.js の控えを取る。返りは前後の案件数。"""
        before = len(_load().get("cases", []))
        data_p = _files.resolve(DATA)
        backup = None
        if data_p.exists():
            backup = _files.backup_name(data_p)
            shutil.copy2(data_p, backup)
        scan = _files.resolve(SCAN)
        r = subprocess.run(
            [_node(), str(scan)], cwd=str(_files.kits_root()),
            capture_output=True, text=True, timeout=600,
        )
        if r.returncode != 0:
            raise RuntimeError(
                f"scan.js 失敗 exit={r.returncode}: {(r.stderr or r.stdout)[-500:]}")
        _cache["data"] = None  # 作り直したので開き直す
        after = len(_load().get("cases", []))
        return {
            "before": before,
            "after": after,
            "delta": after - before,
            "backup": str(backup) if backup else None,
            "log": (r.stdout or "").strip().splitlines()[-3:],
        }


# ====================================================================
# 「Kiro が回す」4道具（2026-11-15）
#   利用者の手順が 9 手順（ブラウザのファイルダイアログ 5 回）で止まっていたので、
#   Quick に貼る文・docx の取り込み・レビュー材料・レビューの反映を kits-mcp 側で回す。
#   Quick 本体には触れない（社内 Web アプリ）。出口の docx（または Kiro の md）が接点。
#   案件 md の表は scan.js が読む形（見出し固定）を崩さない。書く時は控え。
# ====================================================================
import re as _re
from datetime import datetime as _dt

QUICK_TMPL = f"{KIT}/QUICK_REQUEST_TEMPLATE.md"


# ---- 案件 md の読み書き（表は行単位） ----
def _case_file(case: str) -> tuple[Path, dict]:
    data = _load()
    c = _find(data, case)
    if not c:
        raise FileNotFoundError(f"案件が見つからない: {case}（researchkit_list で確かめる）")
    p = _files.resolve(f"{KIT}/{c['path']}") if not c["path"].startswith(KIT) else _files.resolve(c["path"])
    return p, c


def _case_slug(case_path: Path) -> str:
    return case_path.stem


def _section_range(lines: list, heading: str) -> tuple[int, int]:
    """'## heading' の次の行から次の '## ' の手前まで（start, end）。無ければ (-1,-1)。"""
    s = next((i for i, l in enumerate(lines) if l.startswith(f"## {heading}")), -1)
    if s < 0:
        return -1, -1
    e = next((i for i in range(s + 1, len(lines)) if lines[i].startswith("## ")), len(lines))
    return s + 1, e


def _table_rows(lines: list, s: int, e: int) -> list:
    return [i for i in range(s, e) if lines[i].lstrip().startswith("|")]


def _cells(line: str) -> list:
    return [x.strip() for x in line.strip().strip("|").split("|")]


def _row(cells: list) -> str:
    return "| " + " | ".join(str(c).replace("|", "｜").replace("\n", " ") for c in cells) + " |"


def _append_table_row(lines: list, heading: str, cells: list) -> None:
    s, e = _section_range(lines, heading)
    if s < 0:
        raise ValueError(f"案件 md に『## {heading}』が無い")
    rows = _table_rows(lines, s, e)
    if len(rows) < 2:
        raise ValueError(f"『## {heading}』の表に見出し行が無い")
    head = _cells(lines[rows[0]])
    cells = (list(cells) + [""] * len(head))[: len(head)]
    lines.insert(rows[-1] + 1, _row(cells))


def _set_meta(lines: list, key: str, value: str) -> bool:
    s, e = _section_range(lines, "基本情報")
    for i in _table_rows(lines, s, e):
        c = _cells(lines[i])
        if len(c) >= 2 and c[0] == key:
            lines[i] = _row([key, value])
            return True
    return False


def _is_placeholder(line: str) -> bool:
    """TEMPLATE.md の見本行（<案件名> を含む・主張が空の C-xx）か。"""
    c = _cells(line)
    if any("<案件名>" in x for x in c):
        return True
    return bool(c) and _re.match(r"C-\d+$", c[0] or "") is not None and len(c) > 1 and not c[1]


def _drop_placeholders(lines: list) -> int:
    n = 0
    for heading in ("バージョン履歴", "主張の採否台帳"):
        s, e = _section_range(lines, heading)
        if s < 0:
            continue
        rows = _table_rows(lines, s, e)
        for i in reversed(rows[2:]):
            if _is_placeholder(lines[i]):
                del lines[i]; n += 1
    return n


def _version_rows(lines: list) -> list:
    """バージョン履歴の各行 → [(行番号, dict)]。テンプレの見本行は除く。"""
    s, e = _section_range(lines, "バージョン履歴")
    rows = _table_rows(lines, s, e)
    if len(rows) < 2:
        return []
    head = _cells(lines[rows[0]])
    out = []
    for i in rows[2:]:
        if _is_placeholder(lines[i]):
            continue
        c = _cells(lines[i])
        out.append((i, dict(zip(head, c + [""] * len(head)))))
    return out


def _current_ver(lines: list) -> int:
    s, e = _section_range(lines, "基本情報")
    for i in _table_rows(lines, s, e):
        c = _cells(lines[i])
        if len(c) >= 2 and c[0] == "現在版":
            m = _re.match(r"V(\d+)", c[1])
            if m:
                return int(m.group(1))
    vs = [int(m.group(1)) for _, r in _version_rows(lines) for m in [_re.match(r"V(\d+)", r.get("版", ""))] if m]
    return max(vs) if vs else 1


def _next_ver(lines: list) -> int:
    vs = [int(m.group(1)) for _, r in _version_rows(lines) for m in [_re.match(r"V(\d+)", r.get("版", ""))] if m]
    return (max(vs) + 1) if vs else 1


def _claims_from_md(lines: list) -> list:
    s, e = _section_range(lines, "主張の採否台帳")
    rows = _table_rows(lines, s, e)
    if len(rows) < 2:
        return []
    head = _cells(lines[rows[0]])
    return [dict(zip(head, _cells(lines[i]) + [""] * len(head))) for i in rows[2:] if not _is_placeholder(lines[i])]


def _today() -> str:
    return _dt.now().strftime("%Y-%m-%d")


def _write_case(p: Path, lines: list) -> dict:
    """案件 md を書く。控えは cases/ の中に置かない（scan.js が cases/*.md を全部案件として読むので）→ _local/case-backups/。"""
    text = "\n".join(lines)
    if not text.endswith("\n"):
        text += "\n"
    bdir = _files.resolve(f"{KIT}/_local/case-backups")
    bdir.mkdir(parents=True, exist_ok=True)
    backup = None
    if p.exists():
        backup = bdir / f"{p.stem}_before_{_dt.now().strftime('%Y%m%d-%H%M%S')}.md"
        shutil.copy2(p, backup)
    p.write_text(text, encoding="utf-8")
    return {"path": str(p), "backup": str(backup) if backup else None, "bytes": len(text.encode("utf-8"))}


# ---- docx → md ----
def _docx_to_md(path: Path) -> tuple[str, dict]:
    """python-docx で見出し・段落・表を md に。返り (md, info{title, headings, tables:[{head, rows}], urls})。"""
    import docx  # システム python3 側に無い環境もあるので遅延 import
    d = docx.Document(str(path))
    out, headings, title = [], [], ""
    from docx.oxml.ns import qn
    body = d.element.body
    tables = iter(d.tables)
    tinfo = []
    for child in body.iterchildren():
        if child.tag == qn("w:p"):
            para = docx.text.paragraph.Paragraph(child, d)
            t = para.text.strip()
            if not t:
                continue
            st = para.style.name if para.style is not None else ""
            if st.startswith("Title") or (st.startswith("Heading 1") and not title):
                title = title or t
                out.append(f"# {t}")
            elif st.startswith("Heading"):
                lvl = int(_re.sub(r"\D", "", st) or 2)
                headings.append(t)
                out.append("#" * min(lvl + 1, 4) + " " + t)
            elif st.startswith("List") or para._p.pPr is not None and para._p.pPr.numPr is not None:
                out.append(f"- {t}")
            else:
                out.append(t)
            out.append("")
        elif child.tag == qn("w:tbl"):
            tb = next(tables, None)
            if tb is None:
                continue
            rows = [[c.text.strip().replace("\n", " ") for c in r.cells] for r in tb.rows]
            if not rows:
                continue
            head = rows[0]
            out.append(_row(head)); out.append("|" + "---|" * len(head))
            for r in rows[1:]:
                out.append(_row(r))
            out.append("")
            tinfo.append({"head": head, "rows": rows[1:]})
    md = "\n".join(out)
    # ハイパーリンクの URL（本文 text には出ないので rels から）
    urls = []
    for rel in d.part.rels.values():
        if "hyperlink" in rel.reltype and rel.is_external:
            urls.append(rel.target_ref)
    urls += _re.findall(r"https?://[^\s<>()\[\]「」、。｜|]+", md)
    seen, uniq = set(), []
    for u in urls:
        u = u.rstrip(".,)）】]")
        if u not in seen:
            seen.add(u); uniq.append(u)
    return md, {"title": title, "headings": headings, "tables": tinfo, "urls": uniq}


def _md_info(md: str) -> dict:
    """Kiro が書いた md を取り込む時用: 題・見出し・表・URL。"""
    lines = md.splitlines()
    title = next((l[2:].strip() for l in lines if l.startswith("# ")), "")
    heads = [l.lstrip("#").strip() for l in lines if _re.match(r"^#{2,4} ", l)]
    tables, cur = [], []
    for l in lines + [""]:
        if l.lstrip().startswith("|"):
            cur.append(_cells(l))
        else:
            if len(cur) >= 3:
                tables.append({"head": cur[0], "rows": [r for r in cur[2:] if any(r)]})
            cur = []
    urls = list(dict.fromkeys(u.rstrip(".,)）】]") for u in _re.findall(r"https?://[^\s<>()\[\]「」、。｜|]+", md)))
    return {"title": title, "headings": heads, "tables": tables, "urls": urls}


def _summary_points(md: str, n: int = 3) -> list:
    """「結論」「エグゼクティブサマリー」「要約」の節の箇条書き（無ければ最初の段落）を n 点。"""
    lines = md.splitlines()
    for key in ("結論", "エグゼクティブサマリー", "調査内容の要約", "要約", "Summary", "Conclusion"):
        s = next((i for i, l in enumerate(lines) if _re.match(r"^#{1,4} ", l) and key in l), -1)
        if s < 0:
            continue
        e = next((i for i in range(s + 1, len(lines)) if _re.match(r"^#{1,4} ", lines[i])), len(lines))
        pts = [l.lstrip("-・* ").strip() for l in lines[s + 1:e] if l.strip().startswith(("-", "・", "*"))]
        if not pts:
            pts = [l.strip() for l in lines[s + 1:e] if l.strip() and not l.lstrip().startswith("|")]
        pts = [x for x in pts if len(x) >= 15 and not _re.search(r"(以下に示す|以下の通り|以下のとおり|次の通り)[。.]?$", x) and not x.endswith(("：", ":"))]
        if pts:
            return pts[:n]
    paras = [l.strip() for l in lines if l.strip() and not l.startswith("#") and not l.lstrip().startswith("|")]
    return paras[:n]


def _hypothesis_table(tables: list) -> list:
    """仮説検証の表（見出しに 仮説 と 判定）→ [{claim, verdict, support, counter}]。"""
    for t in tables:
        head = t["head"]
        hi = next((i for i, h in enumerate(head) if "仮説" in h or "主張" in h), -1)
        vi = next((i for i, h in enumerate(head) if "判定" in h or "状態" in h or "評価" in h), -1)
        if hi < 0 or vi < 0:
            continue
        out = []
        for r in t["rows"]:
            r = r + [""] * len(head)
            out.append({"claim": r[hi], "verdict": r[vi], "support": r[hi + 1] if hi + 1 < len(head) and hi + 1 != vi else "",
                        "counter": r[-1] if len(head) >= 4 else ""})
        return out
    return []


def _trunc(s: str, n: int) -> str:
    s = _re.sub(r"\s+", " ", str(s or "")).strip()
    return s if len(s) <= n else s[: n - 1] + "…"


def register_loop(mcp):
    @mcp.tool()
    def researchkit_request(case: str, decision: str, scope: str = "", hypotheses: list | None = None,
                            focus: list | None = None, out_of_scope: str = "", current: str = "") -> dict:
        """Quick に貼る初回/追加依頼の文を作り、materials/<案件>/request-vNN.md に保存し、案件 md のバージョン履歴に
        VNN の「起点の質問・依頼」を書く（受領は空）。decision=調査後に判断したいこと（1文）、scope=利用場面・対象読者、
        hypotheses=仮説（最大3）、focus=重点論点、out_of_scope=対象外、current=現在地。
        返り: text（そのまま Quick に貼る）・request_path・ver・case_path。版は既存の最大+1。"""
        p, c = _case_file(case)
        lines = p.read_text(encoding="utf-8").splitlines()
        _drop_placeholders(lines)
        ver = _next_ver(lines)
        slug = _case_slug(p)
        tm = _files.resolve(QUICK_TMPL).read_text(encoding="utf-8")
        hyps = [h for h in (hypotheses or []) if h][:3]
        title = c.get("title") or slug
        text = "\n".join(l for l in tm.splitlines() if not l.startswith("# Amazon Quick") and not l.startswith("以下を複製し")).lstrip("\n")
        dec_noun = _re.sub(r"(する|かを判断する|を判断する|か判断する|を決める|か決める)$", "", decision.strip().rstrip("。"))  # 「〜するのための」を避ける
        text = text.replace("［調査テーマ］", title).replace("［最終的に判断したいこと］", dec_noun)
        text = text.replace("［経営提案／顧客提案／書籍／企画検証など］", scope or "（記入）")
        text = text.replace("［誰が読むか、誰が決めるか］", (c.get("meta") or {}).get("依頼者・利用者") or "（記入）")
        text = text.replace("［すでに分かっていること、既存資料］", current or "（記入）")
        text = text.replace("［調査後に行う判断］", decision)
        text = text.replace("［今回は調べなくてよいこと］", out_of_scope or "（なし）")
        for i in range(3):
            text = text.replace("・仮説%d：［今の見立て］" % (i + 1), ("・仮説%d：%s" % (i + 1, hyps[i])) if i < len(hyps) else "", 1)
        text = _re.sub(r"\n{3,}", "\n\n", text)
        if focus:
            text += "\n## 重点論点\n\n" + "\n".join(f"・{f}" for f in focus) + "\n"
        if ver > 1:
            text = f"# V{ver} 追加依頼（前版 V{ver-1} の続き）\n\n" + text
        req_rel = f"{MATERIALS_DIR}/{slug}/request-v{ver:02d}.md"
        _files.resolve(f"{MATERIALS_DIR}/{slug}").mkdir(parents=True, exist_ok=True)
        wr = _files.backup_and_write(req_rel, text)
        _append_table_row(lines, "バージョン履歴", [f"V{ver}", _trunc(decision, 120), "", "", "", "", f"`{req_rel}`"])
        _set_meta(lines, "現在版", f"V{ver}")
        _set_meta(lines, "最終活動日", _today())
        _set_meta(lines, "状態", "調査中")
        cw = _write_case(p, lines)
        _cache["data"] = None
        return {"ver": ver, "request_path": wr["path"], "case_path": cw["path"], "case_backup": cw.get("backup"),
                "text": text, "note": "text を Quick Research に貼る。結果の docx を researchkit_ingest に渡す"}

    @mcp.tool()
    def researchkit_ingest(case: str, file: str, ver: int = 0, comment: str = "", next_questions: list | None = None,
                           source: str = "Quick", add_claims: bool = False) -> dict:
        """Quick から落とした docx（または Kiro が書いた調査 md）を案件に取り込む。
        ①materials/<案件>/response-vNN.docx|.md に改名コピー（版は省略なら「起点だけの行」か最大+1）
        ②docx を md に起こして response-vNN.body.md（本文・表・URL）③受領索引 response-vNN.md（人間のコメント・次版の質問）
        ④案件 md の VNN 行に受領結果（結論の先頭3点）・受領原本・出力を書く ⑤仮説検証表の行を候補として返す。
        add_claims=True なら候補を採否台帳に「要検証」で足す（初出 VNN・理由に判定）。既定 False＝候補を返すだけ（台帳は人と Kiro の判断）。
        返り: ver・paths・summary・candidates[{claim, verdict}]・urls・headings。"""
        p, c = _case_file(case)
        src = _files.resolve(file)
        if not src.exists():
            raise FileNotFoundError(f"ファイルが無い: {file}")
        lines = p.read_text(encoding="utf-8").splitlines()
        _drop_placeholders(lines)
        slug = _case_slug(p)
        vrows = _version_rows(lines)
        if not ver:
            pend = [r for _, r in vrows if r.get("起点の質問・依頼") and not r.get("受領結果") and not r.get("受領原本")]
            m = _re.match(r"V(\d+)", pend[-1]["版"]) if pend else None
            ver = int(m.group(1)) if m else _next_ver(lines)
        ext = src.suffix.lower()
        if ext not in (".docx", ".md", ".pdf"):
            raise ValueError("docx / md / pdf だけ受ける")
        mat = _files.resolve(f"{MATERIALS_DIR}/{slug}")
        mat.mkdir(parents=True, exist_ok=True)
        dest_rel = f"{MATERIALS_DIR}/{slug}/response-v{ver:02d}{ext}"
        dest = _files.resolve(dest_rel)
        backup = None
        if dest.exists():
            backup = _files.backup_name(dest); shutil.copy2(dest, backup)
        shutil.copy2(src, dest)
        # 本文 md
        if ext == ".docx":
            md, info = _docx_to_md(dest)
        elif ext == ".md":
            md = dest.read_text(encoding="utf-8", errors="replace"); info = _md_info(md)
        else:
            try:
                import fitz
                md = "\n\n".join(pg.get_text() for pg in fitz.open(str(dest)))
            except Exception:
                md = ""
            info = _md_info(md)
        body_rel = f"{MATERIALS_DIR}/{slug}/response-v{ver:02d}.body.md"
        _files.backup_and_write(body_rel, f"<!-- {dest_rel} から機械で起こした本文。正本は原本 -->\n\n" + md)
        summary = _summary_points(md, 3)
        cands = _hypothesis_table(info["tables"])
        # 受領索引
        nq = next_questions or []
        idx = [f"# 受領記録 — {c.get('title') or slug} V{ver}", "", "## 受領情報", "",
               f"・案件：{c.get('title') or slug}", f"・案件正本：`{KIT}/{c['path']}`" if not c['path'].startswith(KIT) else f"・案件正本：`{c['path']}`",
               f"・受領版：V{ver}", f"・受領日：{_today()}", f"・取り込み元：{source}（元ファイル名 `{src.name}`）",
               f"・保存名：`response-v{ver:02d}{ext}`", f"・サイズ：{dest.stat().st_size:,} bytes",
               f"・受領原本：`{dest_rel}`", f"・本文（機械起こし）：`{body_rel}`", "", "## 調査内容の要約（原本の結論から）", ""]
        idx += [f"・{s}" for s in summary] or ["・（結論の節が見つからない。本文を読む）"]
        idx += ["", "## 人間のコメント・違和感", "", *( [f"・{x}" for x in comment.splitlines() if x.strip()] or ["・（記入）"]),
                "", "## 次版で確認すること", "", *([f"・{x}" for x in nq] or ["・（記入）"]),
                "", "## 仮説検証の候補（原本の表から）", ""]
        idx += [f"・{_trunc(x['claim'], 80)} — 判定: {x['verdict']}" for x in cands] or ["・（表なし）"]
        idx += ["", "## 正本", "", "本文、表、グラフ、画像、レイアウトは原本が正本。このMarkdownは受領索引で、本文の転記ではない。", ""]
        idx_rel = f"{MATERIALS_DIR}/{slug}/response-v{ver:02d}.md"
        _files.backup_and_write(idx_rel, "\n".join(idx))
        # 案件 md の V 行
        recv = "。".join(_trunc(s, 60) for s in summary[:3]) if summary else "（結論の節なし・原本を読む）"
        outs = f"`{idx_rel}`"
        target = next((i for i, r in vrows if r.get("版") == f"V{ver}"), None)
        if target is None:
            _append_table_row(lines, "バージョン履歴", [f"V{ver}", f"（{source} V{ver}）", recv, f"`{dest_rel}`", _trunc(comment, 80), "", outs])
        else:
            head = _cells(lines[[i for i in _table_rows(lines, *_section_range(lines, "バージョン履歴"))][0]])
            cur = dict(zip(head, _cells(lines[target]) + [""] * len(head)))
            cur["受領結果"] = recv; cur["受領原本"] = f"`{dest_rel}`"
            if comment: cur["人間のコメント・違和感"] = _trunc(comment, 80)
            if nq: cur["次版で変えたこと"] = _trunc("；".join(nq), 80)
            cur["出力"] = (cur.get("出力", "") + "、" if cur.get("出力") else "") + outs
            lines[target] = _row([cur.get(h, "") for h in head])
        added = []
        if add_claims and cands:
            s, e = _section_range(lines, "主張の採否台帳")
            ids = [_cells(lines[i])[0] for i in _table_rows(lines, s, e)[2:]]
            n = max([int(m.group(1)) for x in ids for m in [_re.match(r"C-(\d+)", x)] if m] or [0])
            for x in cands:
                n += 1
                cid = f"C-{n:02d}"
                _append_table_row(lines, "主張の採否台帳", [cid, _trunc(x["claim"], 100), f"V{ver}", "要検証",
                                                       f"{source} V{ver} の判定「{_trunc(x['verdict'], 20)}」。Kiro のレビューで採否を決める",
                                                       f"{source} V{ver}", ""])
                added.append(cid)
        _set_meta(lines, "現在版", f"V{ver}")
        _set_meta(lines, "最終活動日", _today())
        _set_meta(lines, "状態", "整理中")
        cw = _write_case(p, lines)
        _cache["data"] = None
        return {"ver": ver, "original": str(dest), "original_backup": str(backup) if backup else None,
                "body_md": str(_files.resolve(body_rel)), "index_md": str(_files.resolve(idx_rel)),
                "case_path": cw["path"], "case_backup": cw.get("backup"),
                "title": info.get("title"), "headings": info.get("headings", [])[:20], "summary": summary,
                "candidates": cands, "claims_added": added, "urls": info.get("urls", [])[:40],
                "note": "次は researchkit_review_brief(case, ver) で材料を取り、review を書いて researchkit_add_review"}

    @mcp.tool()
    def researchkit_review_brief(case: str, ver: int = 0, related_query: str = "", related_limit: int = 8) -> dict:
        """Kiro がレビュー（review-vNN.md）を書くための材料を1回で返す。
        request（依頼文）・response_body（機械起こしの本文 md）・index（受領索引）・prev_review（前版のレビュー）・
        claims（採否台帳）・candidates（原本の仮説検証表）・related（DocKit で引いた関連文書。related_query 省略は案件名の語）・
        checklist（レビューで必ず見る点）。ver 省略は現在版。"""
        p, c = _case_file(case)
        lines = p.read_text(encoding="utf-8").splitlines()
        slug = _case_slug(p)
        if not ver:
            ver = _current_ver(lines)   # research-data.js は rescan 前で古いことがあるので md から読む
        mat = _files.resolve(f"{MATERIALS_DIR}/{slug}")
        def rd(name):
            q = mat / name
            return q.read_text(encoding="utf-8", errors="replace") if q.exists() else None
        body = rd(f"response-v{ver:02d}.body.md")
        if body is None:
            for ext in (".docx", ".md"):
                o = mat / f"response-v{ver:02d}{ext}"
                if o.exists():
                    body = (_docx_to_md(o)[0] if ext == ".docx" else o.read_text(encoding="utf-8", errors="replace"))
                    break
        cands = _hypothesis_table(_md_info(body)["tables"]) if body else []
        # 関連文書（DocKit）
        related = []
        try:
            from . import dockit as _dk
            q = related_query or _re.sub(r"[（(].*?[)）]", "", c.get("title") or slug).split("・")[0].split(" ")[0]
            cat = _dk._load_catalog()
            terms = [t for t in q.lower().split() if t]
            for it in cat.get("items", []):
                if it.get("dupOf") or (it.get("path") or "").startswith("ResearchKit/"):
                    continue
                hay = f"{it.get('path','')} {it.get('title','')} {it.get('excerpt','')}".lower()
                if terms and all(t in hay for t in terms):
                    related.append({"path": it["path"], "title": it.get("title"), "group": it.get("group"), "mtime": it.get("mtime")})
            related.sort(key=lambda x: x.get("mtime") or "", reverse=True)
            related = related[:related_limit]
        except Exception as e:  # DocKit が無くても動く
            related = [{"error": str(e)[:120]}]
        return {"case": c.get("title"), "case_path": str(p), "ver": ver,
                "request": rd(f"request-v{ver:02d}.md"), "response_body": body, "index": rd(f"response-v{ver:02d}.md"),
                "prev_review": rd(f"review-v{ver-1:02d}.md") if ver > 1 else None,
                "claims": _claims_from_md(lines), "candidates": cands, "related": related,
                "checklist": ["結論の追認ではなく、意思決定に足りない証拠を挙げる", "前提の食い違い（社内資料・ヒアリングと）", "反証・撤退例が探されているか",
                              "数字に対象・期間・母集団が付いているか", "出典は一次か孫引きか（URL が本文に到達するか）", "次版で潰す論点を 3〜5 点",
                              "主張ごとの採否（採用／一部採用／不採用／保留／要検証）と確度（高/中/低）"],
                "save_with": "researchkit_add_review(case, ver, review_md, claim_updates=[{id, status, reason, confidence?}], next_changes=[...])"}

    @mcp.tool()
    def researchkit_add_review(case: str, ver: int, review_md: str, claim_updates: list | None = None,
                               new_claims: list | None = None, next_changes: list | None = None,
                               human_comment: str = "", state: str = "") -> dict:
        """レビューを案件に反映する。①materials/<案件>/review-vNN.md を保存 ②案件 md の VNN 行の「人間のコメント・違和感」「次版で変えたこと」「出力」を埋める
        ③claim_updates=[{id:'C-03', status:'採用|一部採用|不採用|保留|要検証', reason, confidence?:'高|中|低'}] で採否台帳を更新
        ④new_claims=[{claim, status, reason, source?, confidence?}] を台帳に追加 ⑤現在版・最終活動日・状態（省略は「整理中」）を更新 ⑥rescan。
        返り: review_path・updated_claims・added_claims・case_path。"""
        VALID = {"採用", "一部採用", "不採用", "保留", "要検証"}
        p, c = _case_file(case)
        lines = p.read_text(encoding="utf-8").splitlines()
        _drop_placeholders(lines)
        slug = _case_slug(p)
        rev_rel = f"{MATERIALS_DIR}/{slug}/review-v{ver:02d}.md"
        _files.resolve(f"{MATERIALS_DIR}/{slug}").mkdir(parents=True, exist_ok=True)
        head_note = f"# Kiro 照合レビュー — {c.get('title') or slug} V{ver}\n\n・作成日：{_today()}\n・対象：`{MATERIALS_DIR}/{slug}/response-v{ver:02d}`\n\n"
        wr = _files.backup_and_write(rev_rel, (head_note if not review_md.lstrip().startswith("#") else "") + review_md.rstrip() + "\n")
        # V 行
        vrows = _version_rows(lines)
        target = next((i for i, r in vrows if r.get("版") == f"V{ver}"), None)
        if target is None:
            _append_table_row(lines, "バージョン履歴", [f"V{ver}", "", "", "", _trunc(human_comment, 80), _trunc("；".join(next_changes or []), 80), f"`{rev_rel}`"])
        else:
            head = _cells(lines[_table_rows(lines, *_section_range(lines, "バージョン履歴"))[0]])
            cur = dict(zip(head, _cells(lines[target]) + [""] * len(head)))
            if human_comment: cur["人間のコメント・違和感"] = _trunc(human_comment, 80)
            if next_changes: cur["次版で変えたこと"] = _trunc("；".join(next_changes), 80)
            cur["出力"] = (cur.get("出力", "") + "、" if cur.get("出力") else "") + f"`{rev_rel}`"
            lines[target] = _row([cur.get(h, "") for h in head])
        # 台帳の更新
        s, e = _section_range(lines, "主張の採否台帳")
        rows = _table_rows(lines, s, e)
        head = _cells(lines[rows[0]])
        updated = []
        for u in (claim_updates or []):
            st = u.get("status", "")
            if st and st not in VALID:
                raise ValueError(f"status は {sorted(VALID)} のどれか: {st}")
            for i in rows[2:]:
                cells = _cells(lines[i]) + [""] * len(head)
                if cells[0] == u.get("id"):
                    cur = dict(zip(head, cells))
                    if st: cur["状態"] = st
                    if u.get("reason"): cur["理由"] = _trunc(u["reason"], 160)
                    if u.get("confidence") in ("高", "中", "低"):
                        if "確度" in head: cur["確度"] = u["confidence"]
                        else: cur["理由"] = _re.sub(r"\s*\[確度[:：]\s*[高中低]\s*\]", "", cur["理由"]) + f" [確度:{u['confidence']}]"
                    if u.get("place"): cur["最終資料での場所"] = _trunc(u["place"], 60)
                    lines[i] = _row([cur.get(h, "") for h in head]); updated.append(cells[0])
                    break
        added = []
        if new_claims:
            ids = [_cells(lines[i])[0] for i in _table_rows(lines, *_section_range(lines, "主張の採否台帳"))[2:]]
            n = max([int(m.group(1)) for x in ids for m in [_re.match(r"C-(\d+)", x)] if m] or [0])
            for x in new_claims:
                st = x.get("status", "要検証")
                if st not in VALID: raise ValueError(f"status は {sorted(VALID)} のどれか: {st}")
                n += 1; cid = f"C-{n:02d}"
                reason = _trunc(x.get("reason", ""), 160) + (f" [確度:{x['confidence']}]" if x.get("confidence") in ("高", "中", "低") and "確度" not in head else "")
                _append_table_row(lines, "主張の採否台帳", [cid, _trunc(x.get("claim", ""), 100), f"V{ver}", st, reason, x.get("source", f"Kiro レビュー V{ver}"), x.get("place", "")])
                added.append(cid)
        _set_meta(lines, "現在版", f"V{ver}")
        _set_meta(lines, "最終活動日", _today())
        _set_meta(lines, "状態", state or "整理中")
        cw = _write_case(p, lines)
        _cache["data"] = None
        # rescan（失敗しても反映自体は済んでいる）
        r = subprocess.run([_node(), str(_files.resolve(SCAN))], cwd=str(_files.kits_root()), capture_output=True, text=True, timeout=300)
        return {"review_path": wr["path"], "case_path": cw["path"], "case_backup": cw.get("backup"),
                "updated_claims": updated, "added_claims": added, "rescan_ok": r.returncode == 0,
                "rescan_log": ((r.stdout or r.stderr) or "").strip().splitlines()[-2:]}


_register_base_rk = register


def register(mcp):  # noqa: F811
    _register_base_rk(mcp)
    register_loop(mcp)
