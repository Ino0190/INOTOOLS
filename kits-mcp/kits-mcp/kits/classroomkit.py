"""ClassroomKit の道具（教員コンソール）。

正本:
  ClassroomKit/classroom-config.js … 名簿・教材タブ・授業時間・座席配置を window.CLASSROOM_* で定義
  ClassroomKit/teacher-console.html … 教員コンソール。班分け/座席/投票の素の関数を window.ClassroomKit に出す
  polls-YYYYMMDD.json … 投票の保存（applyPollDoc が読める形）

キット本体に依存するもの（変わったらここだけ直す）:
  班分け・座席は teacher-console.html の window.ClassroomKit.makeGroups / assignSeats /
    seatCells を headless Chrome で呼ぶ（キット本体の決まりをそのまま使う）。本体は読むだけ。
  投票 JSON の形は buildPollDoc / applyPollDoc に合わせる:
    {kind:'classroom-poll', date, time, q, url, mode:'qr'|'hands', choices:[{label,count}]}

道具:
  classroomkit_roster()                               … config を node で評価して名簿・教材タブ・設定を JSON
  classroomkit_set_roster(students, out_path?)        … 名簿を差し替えて config を書き戻す（控え・形状検査）
  classroomkit_groups(size?, count?, seed?)           … 名簿から班分け（キットの makeGroups を Chrome で）
  classroomkit_seating(cols, rows, order?, seed?)     … 座席表（キットの assignSeats を Chrome で）
  classroomkit_polls(date?)                           … polls-YYYYMMDD.json を読む
  classroomkit_poll_new(question, options, form_url?) … 投票 JSON を書く（polls が読める形）
  classroomkit_snapshot(out_path?)                    … teacher-console.html を headless Chrome で PNG
  classroomkit_day(date?)                             … 今日の記録 class-YYYYMMDD.json を読んで要約（出席・指名・班・座席・投票・進行表・付箋）
  classroomkit_attendance_to_calc(path?, out?)        … 出席履歴 attendance-history.json → CalcKit の表（学生×日付の○×・出席率 =COUNTIF）
  classroomkit_poll_to_slide(date?, title?, out?)     … 投票 polls-YYYYMMDD.json → 棒グラフのスライド1枚（DashboardKit 経由・guard 停止0）
"""
from __future__ import annotations

import base64
import json
import math
import re
import shutil
import subprocess
import time
from datetime import datetime
from pathlib import Path

from . import _files
from ._chrome import POOL, file_url

KIT = "ClassroomKit"
CONFIG = f"{KIT}/classroom-config.js"
CONSOLE = f"{KIT}/teacher-console.html"

# teacher-console.html が window.ClassroomKit を出し終えたか
_READY = ("!!(window.ClassroomKit && window.ClassroomKit.makeGroups && "
          "window.ClassroomKit.assignSeats && window.ClassroomKit.seatCells)")

# 文字列シードから決まる疑似乱数（空なら Math.random）。makeGroups/assignSeats の rnd に渡す。
_MK_RND = (
    "function mk(s){if(!s)return Math.random;var h=1779033703^s.length;"
    "for(var i=0;i<s.length;i++){h=Math.imul(h^s.charCodeAt(i),3432918353);"
    "h=(h<<13)|(h>>>19);}var a=h>>>0;return function(){a|=0;a=(a+0x6D2B79F5)|0;"
    "var t=Math.imul(a^(a>>>15),1|a);t=(t+Math.imul(t^(t>>>7),61|t))^t;"
    "return((t^(t>>>14))>>>0)/4294967296;};}"
)

_NODE_READ = (
    "const fs=require('fs');global.window={};"
    "(0,eval)(fs.readFileSync(process.argv[1],'utf8'));"
    "const o={};for(const k of Object.keys(global.window))"
    "if(k.indexOf('CLASSROOM_')===0)o[k]=global.window[k];"
    "process.stdout.write(JSON.stringify(o));"
)


def _node() -> str:
    for c in (shutil.which("node"), "/opt/homebrew/bin/node",
              "/usr/local/bin/node", "/usr/bin/node"):
        if c and Path(c).exists():
            return c
    raise RuntimeError("node が見つからない（ClassroomKit の読みに必要）")


def _eval_config(abs_path: Path) -> dict:
    """classroom-config.js を node で評価し window.CLASSROOM_* を dict で返す（関数は落ちる）。"""
    r = subprocess.run(
        [_node(), "-e", _NODE_READ, str(abs_path)],
        capture_output=True, text=True, timeout=60,
    )
    if r.returncode != 0:
        raise RuntimeError(f"config を読めない: {r.stderr.strip()[:500]}")
    return json.loads(r.stdout or "{}")


def _roster(config_path: str = CONFIG) -> list:
    raw = _eval_config(_files.resolve(config_path))
    return raw.get("CLASSROOM_STUDENTS") or []


def _node_check(abs_path: Path) -> subprocess.CompletedProcess:
    return subprocess.run(
        [_node(), "--check", str(abs_path)], capture_output=True, text=True, timeout=30,
    )


def _date_compact(date: str = "") -> str:
    """'YYYY-MM-DD' / 'YYYYMMDD' / '' → 'YYYYMMDD'（空は今日・ローカル）。"""
    if not date:
        return datetime.now().strftime("%Y%m%d")
    return re.sub(r"[^0-9]", "", date)


def _date_iso(date: str = "") -> str:
    c = _date_compact(date)
    return f"{c[0:4]}-{c[4:6]}-{c[6:8]}" if len(c) == 8 else datetime.now().strftime("%Y-%m-%d")


def register(mcp):
    @mcp.tool()
    def classroomkit_roster() -> dict:
        """ClassroomKit の classroom-config.js を node で評価して、名簿（番号・名前など）と
        教材タブ・授業時間・座席配置を JSON で返す。関数（日付処理など）は落とす。"""
        abs_path = _files.resolve(CONFIG)
        raw = _eval_config(abs_path)
        students = raw.get("CLASSROOM_STUDENTS") or []
        return {
            "path": str(abs_path),
            "students": students,
            "count": len(students),
            "presets": raw.get("CLASSROOM_PRESETS") or [],
            "default_tabs": raw.get("CLASSROOM_DEFAULT_TABS") or [],
            "schedule": raw.get("CLASSROOM_SCHEDULE") or [],
            "schedule_label": raw.get("CLASSROOM_SCHEDULE_LABEL") or "",
            "seats": raw.get("CLASSROOM_SEATS") or {},
            "roster_key": raw.get("CLASSROOM_ROSTER_KEY") or "",
        }

    @mcp.tool()
    def classroomkit_set_roster(students: list, out_path: str = "") -> dict:
        """名簿を差し替えて classroom-config.js を書き戻す（元の形を保つ・控え付き）。
        students=[{id, name}, ...]。out_path 省略時は正本 classroom-config.js に書く。
        書いた後 node --check と再評価で形状（名簿が読める・人数一致）を確かめて返りに入れる
        （内容依存の check.py 全体=約8分は回さない）。"""
        if not isinstance(students, list) or not students:
            raise ValueError("students は [{id, name}, ...] の空でない配列で渡す")
        norm = []
        for i, s in enumerate(students):
            if not isinstance(s, dict):
                raise ValueError(f"students[{i}] が辞書でない")
            sid = s.get("id")
            name = s.get("name")
            if sid is None or sid == "":
                sid = f"auto_{i + 1:04d}"
            if not name:
                raise ValueError(f"students[{i}] に name が無い")
            norm.append({"id": str(sid), "name": str(name)})

        src = _files.read_text(CONFIG)
        lines = ["window.CLASSROOM_STUDENTS = ["]
        for s in norm:
            lines.append("  {id: %s, name: %s}," % (json.dumps(s["id"], ensure_ascii=False),
                                                    json.dumps(s["name"], ensure_ascii=False)))
        lines.append("];")
        new_block = "\n".join(lines)

        pat = re.compile(r"window\.CLASSROOM_STUDENTS\s*=\s*\[.*?\];", re.S)
        if not pat.search(src):
            raise RuntimeError("config に window.CLASSROOM_STUDENTS = [...]; が見つからない")
        new_src = pat.sub(lambda _m: new_block, src, count=1)

        target = out_path or CONFIG
        res = _files.backup_and_write(target, new_src)

        abs_out = _files.resolve(target)
        chk = _node_check(abs_out)
        shape_ok = chk.returncode == 0
        reeval_count = None
        if shape_ok:
            try:
                reeval_count = len(_eval_config(abs_out).get("CLASSROOM_STUDENTS") or [])
            except Exception as e:
                shape_ok = False
                chk_err = str(e)[:300]
            else:
                shape_ok = reeval_count == len(norm)
        res.update({
            "written": len(norm),
            "shape_check": "OK" if shape_ok else "NG",
            "reeval_count": reeval_count,
            "node_check": "OK" if chk.returncode == 0 else (chk.stderr or chk.stdout)[-300:],
            "note": "形状のみ検査（check.py 全体は未実行）",
        })
        return res

    @mcp.tool()
    def classroomkit_groups(size: int = 0, count: int = 0, seed: str = "") -> dict:
        """名簿から班分けする。size>0 なら「1班あたり size 人」、count>0 なら「count 班」。
        どちらも 0 なら 1班4人。seed を渡すと同じseedで同じ結果（空なら毎回ランダム）。
        キット本体の window.ClassroomKit.makeGroups を headless Chrome で呼ぶ。返り: 班ごとの名前。"""
        students = _roster()
        n = len(students)
        if n == 0:
            raise ValueError("名簿が空")
        if count and count > 0:
            k = max(2, min(int(count), n))
            mode = f"{k}班"
        else:
            per = int(size) if size and size > 0 else 4
            k = max(2, math.ceil(n / per))
            mode = f"1班{per}人"
        js = (
            "(function(){" + _MK_RND +
            "var st=" + json.dumps(students, ensure_ascii=False) + ";"
            "var rnd=mk(" + json.dumps(seed) + ");"
            "var gs=window.ClassroomKit.makeGroups(st," + str(k) + ",null,rnd);"
            "return gs.map(function(g){return g.map(function(m){return m.name;});});})()"
        )
        POOL.open(file_url(CONSOLE), _READY, ready_timeout=60)
        groups = POOL.ev(js)
        return {
            "mode": mode,
            "n": n,
            "num_groups": len(groups),
            "seed": seed or "(random)",
            "groups": [{"group": i + 1, "size": len(g), "members": g}
                       for i, g in enumerate(groups)],
            "engine": "Chrome（キット本体の window.ClassroomKit.makeGroups）",
        }

    @mcp.tool()
    def classroomkit_seating(cols: int, rows: int, order: str = "random",
                             seed: str = "") -> dict:
        """cols×rows の机の格子に名簿を配る座席表を作る。
        order='random'（くじ順・seedで固定可）か 'number'（名簿の番号順に読み順で）。
        キット本体の window.ClassroomKit.assignSeats を headless Chrome で呼ぶ。
        返り: 席ごとの {r, c, name} と着席数（seated）。机が足りず座れなかった人は
        unseated（[{name}]）と short_by（人数）で返す（捨てない・2026-11-15）。"""
        cols = int(cols)
        rows = int(rows)
        if cols < 1 or rows < 1:
            raise ValueError("cols・rows は 1 以上")
        order = "number" if str(order).lower() == "number" else "random"
        students = _roster()
        if not students:
            raise ValueError("名簿が空")
        js = (
            "(function(){" + _MK_RND +
            "var st=" + json.dumps(students, ensure_ascii=False) + ";"
            "var cols=" + str(cols) + ",rows=" + str(rows) + ";"
            "var cells=[];for(var r=0;r<rows;r++)for(var c=0;c<cols;c++)cells.push({r:r,c:c});"
            "var rnd=mk(" + json.dumps(seed) + ");"
            "var as;if(" + json.dumps(order) + "==='number'){"
            "as=window.ClassroomKit.assignSeats(st,cells,'group',null,[st],rnd);}"
            "else{as=window.ClassroomKit.assignSeats(st,cells,'random',null,null,rnd);}"
            # .unseated（席が足りず座れなかった人）も返す。配列だけだと JSON 化で落ちるため
            # 明示的に assign と unseated の2つで返す（2026-11-15・見直しR1の後方互換）。
            "return {assign:as,unseated:as.unseated||[]};})()"
        )
        POOL.open(file_url(CONSOLE), _READY, ready_timeout=60)
        res = POOL.ev(js)
        assign = res["assign"]
        unseated = res.get("unseated") or []
        return {
            "cols": cols,
            "rows": rows,
            "seats": cols * rows,
            "order": order,
            "seed": seed or "(random)",
            "seated": len(assign),
            "roster": len(students),
            "assign": [{"r": a["r"], "c": a["c"], "name": a["name"]} for a in assign],
            # 机が足りず座れなかった人（捨てずに返す）。足りていれば空リスト。
            "unseated": [{"name": u["name"]} for u in unseated],
            "short_by": len(unseated),
            "engine": "Chrome（キット本体の window.ClassroomKit.assignSeats）",
        }

    @mcp.tool()
    def classroomkit_polls(date: str = "") -> dict:
        """その日の投票 polls-YYYYMMDD.json を読む（無ければ空）。date='YYYY-MM-DD' か 'YYYYMMDD'、
        省略は今日。探す場所は kits-mcp/out/ → ClassroomKit/ の順。"""
        compact = _date_compact(date)
        fname = f"polls-{compact}.json"
        for folder in ("kits-mcp/out", KIT):
            p = _files.kits_root() / folder / fname
            if p.exists():
                doc = json.loads(p.read_text(encoding="utf-8"))
                return {
                    "path": str(p),
                    "found": True,
                    "poll": doc,
                    "question": doc.get("q", ""),
                    "mode": doc.get("mode", ""),
                    "choices": doc.get("choices", []),
                }
        return {"path": None, "found": False, "poll": None,
                "looked_for": fname, "choices": []}

    @mcp.tool()
    def classroomkit_poll_new(question: str, options: list,
                              form_url: str = "") -> dict:
        """投票の JSON を kits-mcp/out/polls-YYYYMMDD.json に書く（キットの「読み込む」が読める形）。
        options=選択肢の文字列配列。form_url があれば QR モード、無ければ挙手モード。控え付き。"""
        if not question:
            raise ValueError("question が空")
        if not isinstance(options, list) or len(options) < 2:
            raise ValueError("options は 2 つ以上の選択肢の配列で渡す")
        now = datetime.now()
        doc = {
            "kind": "classroom-poll",
            "date": _date_iso(),
            "time": now.strftime("%H:%M"),
            "q": str(question),
            "url": str(form_url or ""),
            "mode": "qr" if form_url else "hands",
            "choices": [{"label": str(o), "count": 0} for o in options],
        }
        out_path = f"kits-mcp/out/polls-{_date_compact()}.json"
        res = _files.backup_and_write(out_path, doc, is_json=True)
        res.update({
            "mode": doc["mode"],
            "choices": len(doc["choices"]),
            "question": doc["q"],
        })
        return res

    @mcp.tool()
    def classroomkit_snapshot(out_path: str = "") -> dict:
        """teacher-console.html を headless Chrome で開いて PNG に書き出す（授業前の確認用）。
        out_path 省略時は kits-mcp/out/classroom_console.png。既存なら控えを取る。"""
        if not out_path:
            out_path = "kits-mcp/out/classroom_console.png"
        out_abs = _files.resolve(out_path)
        out_abs.parent.mkdir(parents=True, exist_ok=True)
        POOL.open(file_url(CONSOLE), _READY, ready_timeout=60)
        time.sleep(0.5)
        r = POOL.call("Page.captureScreenshot", {"format": "png"})
        data = r.get("data")
        if not data:
            raise RuntimeError("スクリーンショットを取得できなかった")
        png = base64.b64decode(data)
        backup = None
        if out_abs.exists():
            backup = _files.backup_name(out_abs)
            shutil.copy2(out_abs, backup)
        out_abs.write_bytes(png)
        return {
            "path": str(out_abs),
            "bytes": out_abs.stat().st_size,
            "backup": str(backup) if backup else None,
        }


# ====================================================================
# 授業後に残るもの（2026-11-15）: 今日の記録・出席履歴→CalcKit・投票→スライド
#   ・class-YYYYMMDD.json は teacher-console.html の「💾 今日の記録」（buildDayDoc）が落とす
#   ・attendance-history.json は kuji.html の「📥 JSON」（buildAttendanceHistoryDoc）が落とす
#   ・探す場所は polls と同じ kits-mcp/out/ → ClassroomKit/ の順
#   ・CalcKit の .calc.json はセルの値を文字列で持つ（数値も String）
# ====================================================================
from . import dashboardkit as _dk
import subprocess as _sp2


def _find_in(fname: str):
    for folder in ("kits-mcp/out", KIT):
        p = _files.kits_root() / folder / fname
        if p.exists():
            return p
    return None


def _col_letter(i: int) -> str:
    s = ""
    i += 1
    while i:
        i, r = divmod(i - 1, 26)
        s = chr(65 + r) + s
    return s


def register_after_class(mcp):
    @mcp.tool()
    def classroomkit_day(date: str = "") -> dict:
        """今日の記録 class-YYYYMMDD.json（コンソールの「💾 今日の記録」）を読んで要約する。
        返り: found・path・date・attendance{present, absent[]}・kuji{round, picked[]}・groups（班数と各班の人数）・seats（着席人数）・
        poll{q, choices}・plan（区切りごとの計画開始/実際の開始/遅れ分）・notes（付箋の文）・text（1段落の日本語）。
        AI が「今日の授業のまとめを書いて」に答える土台。date 省略は今日。"""
        compact = _date_compact(date)
        p = _find_in(f"class-{compact}.json")
        if not p:
            return {"found": False, "looked_for": f"class-{compact}.json", "hint": "コンソールの「💾 今日の記録」で落とし、kits-mcp/out か ClassroomKit に置く"}
        d = json.loads(p.read_text(encoding="utf-8"))
        att = d.get("attendance") or {}
        groups = d.get("groups") or {}
        glist = groups.get("groups") or []
        seats = d.get("seats") or {}
        poll = d.get("poll") or None
        plan_rows = []
        for i, b in enumerate(d.get("plan") or []):
            row = dict(b)
            if b.get("actual_start") and d.get("schedule"):
                # 計画の開始 = コマの開始 + 累計分。コマは schedule の中で actual_start を含むもの
                hh, mm = map(int, b["actual_start"].split(":"))
                amin = hh * 60 + mm
                for seg in d["schedule"]:
                    smin = seg["start"][0] * 60 + seg["start"][1]; emin = seg["end"][0] * 60 + seg["end"][1]
                    if smin <= amin < emin and "休憩" not in seg.get("name", ""):
                        row["delay_min"] = amin - (smin + int(b.get("planned_start_min") or 0))
                        break
            plan_rows.append(row)
        delays = [r["delay_min"] for r in plan_rows if "delay_min" in r]
        parts = [f"{d.get('date')} の授業。出席 {att.get('present')}人（欠席 {len(att.get('absent') or [])}人）。"]
        kj = d.get("kuji") or {}
        if kj.get("picked"):
            parts.append(f"指名 {len(kj['picked'])}人（{kj.get('round', 1)}巡目）。")
        if glist:
            parts.append(f"班分け {len(glist)}班（" + "・".join(str(len(g.get('members', g) if isinstance(g, dict) else g)) + "人" for g in glist) + "）。")
        if seats.get("assign"):
            parts.append(f"座席 {len(seats['assign'])}人着席。")
        if poll and poll.get("q"):
            ch = poll.get("choices") or []
            top = max(ch, key=lambda c: c.get("count", 0)) if ch else None
            parts.append(f"投票「{poll['q']}」は {len(ch)}択" + (f"・最多は「{top['label']}」{top.get('count', 0)}票" if top and poll.get("mode") == "hands" else "") + "。")
        if delays:
            worst = max(delays, key=abs)
            parts.append(f"進行は計画に対して最大 {'＋' if worst > 0 else '−'}{abs(worst)}分{'の遅れ' if worst > 0 else 'の先行'}。")
        if d.get("notes"):
            parts.append(f"付箋 {len(d['notes'])}枚。")
        return {"found": True, "path": str(p), "date": d.get("date"), "saved": d.get("saved"),
                "attendance": att, "kuji": kj,
                "groups": {"count": len(glist), "sizes": [len(g.get("members", g) if isinstance(g, dict) else g) for g in glist]},
                "seats": {"count": len(seats.get("assign") or []), "method": seats.get("method")},
                "poll": poll, "plan": plan_rows, "notes": [n.get("text") for n in (d.get("notes") or [])],
                "text": "".join(parts)}

    @mcp.tool()
    def classroomkit_attendance_to_calc(path: str = "", out_path: str = "") -> dict:
        """出席履歴 attendance-history.json（kuji.html の「📥 JSON」）を CalcKit の正本 .calc.json にする。
        1行目に見出し（学籍番号・名前・日付…・出席数・出席率）、学生ごとに ○/×、出席数は =COUNTIF(...,"○")、
        出席率は =出席数/日数（pct 書式）、最下行に日ごとの出席人数 =COUNTIF。path 省略は kits-mcp/out → ClassroomKit の順で探す。
        返り: path・students・dates・backup。calckit_values でそのまま値が読める。"""
        src = _files.resolve(path) if path else _find_in("attendance-history.json")
        if not src or not Path(src).exists():
            raise FileNotFoundError("attendance-history.json が無い（kuji.html の出席確認で「📥 JSON」）")
        d = json.loads(Path(src).read_text(encoding="utf-8"))
        students = d.get("students") or []
        hist = d.get("history") or {}
        dates = sorted(hist.keys())
        if not students or not dates:
            raise ValueError("学生か日付が空")
        cells = {}
        def put(r, c, v, **kw):
            cells[f"{_col_letter(c)}{r}"] = dict({"v": str(v)}, **kw)
        put(1, 0, "学籍番号", bold=1); put(1, 1, "名前", bold=1)
        for j, dt in enumerate(dates):
            put(1, 2 + j, dt, bold=1, align="c")
        cS, cR = 2 + len(dates), 3 + len(dates)
        put(1, cS, "出席数", bold=1); put(1, cR, "出席率", bold=1)
        first, last = _col_letter(2), _col_letter(1 + len(dates))
        for i, st in enumerate(students):
            r = 2 + i
            put(r, 0, st.get("id", "")); put(r, 1, st.get("name", ""))
            for j, dt in enumerate(dates):
                put(r, 2 + j, "×" if st.get("id") in (hist.get(dt) or []) else "○", align="c")
            put(r, cS, f'=COUNTIF({first}{r}:{last}{r},"○")', align="r")
            put(r, cR, f"={_col_letter(cS)}{r}/{len(dates)}", fmt="pct", align="r")
        rT = 2 + len(students)
        put(rT, 1, "出席人数", bold=1)
        for j in range(len(dates)):
            col = _col_letter(2 + j)
            put(rT, 2 + j, f'=COUNTIF({col}2:{col}{rT-1},"○")', bold=1, align="c")
        colW = {0: 110, 1: 130}
        for j in range(len(dates)):
            colW[2 + j] = 96
        colW[cS] = 70; colW[cR] = 70
        doc = {"name": "出席（" + dates[0] + "〜" + dates[-1] + "）", "active": 0,
               "sheets": [{"name": "出席", "rows": max(30, rT + 5), "cols": cR + 3, "colW": colW, "rowH": {}, "cells": cells}]}
        out = out_path or "kits-mcp/out/attendance.calc.json"
        res = _files.backup_and_write(out, doc, is_json=True)
        return {"path": res["path"], "backup": res.get("backup"), "students": len(students), "dates": dates,
                "formulas": len(students) * 2 + len(dates)}

    @mcp.tool()
    def classroomkit_poll_to_slide(date: str = "", title: str = "", note: str = "", out_path: str = "") -> dict:
        """投票 polls-YYYYMMDD.json（挙手カウンターの票数）を DashboardKit の棒グラフで SlideKit の型 [D09] のスライド1枚に（PPTX）。
        題は title か投票の問い、注は note か「日付 時刻・挙手 N人」。QR モード（票数なし）の投票は選択肢だけの表にはせず、エラーで知らせる。
        返り: path・bytes・slides・html_path・guard:{stop,warn}。dashboardkit_to_pptx と同じ基準（guard 停止0）。"""
        compact = _date_compact(date)
        p = _find_in(f"polls-{compact}.json")
        if not p:
            raise FileNotFoundError(f"polls-{compact}.json が無い（コンソールの投票で「💾 結果を保存」）")
        poll = json.loads(p.read_text(encoding="utf-8"))
        ch = poll.get("choices") or []
        if poll.get("mode") != "hands" or not ch:
            raise ValueError("票数のある挙手モードの投票だけスライドにできる（QR モードは回答がフォーム側）")
        total = sum(int(c.get("count") or 0) for c in ch)
        spec = {"type": "bar", "title": title or poll.get("q") or "投票", "labels": [c.get("label", "") for c in ch],
                "series": [{"name": "票", "values": [int(c.get("count") or 0) for c in ch]}], "unit": "人"}
        nt = note or f"{_date_iso(compact)} {poll.get('time', '')}・挙手 {total}人"
        stem = f"poll-{compact}"
        outp = _files.resolve(out_path) if out_path else _files.resolve(f"kits-mcp/out/{stem}.pptx")
        html_path = str(outp.with_suffix(".slides.html"))
        r = _dk._render_chart(spec, f"kits-mcp/out/_poll_{compact}.svg", "svg")
        svg = _files.resolve(r["path"]).read_text(encoding="utf-8").split("?>", 1)[-1].strip()
        legend = _dk.POOL.ev("window.__dkLegend||[]") or []
        html = _dk._PPTX_HEAD % {"title": _dk._esc(spec["title"])} + _dk._chart_slide(svg, spec["title"], nt, legend, 0) + "</body>\n</html>\n"
        _files.backup_and_write(html_path, html)
        backup = None
        if outp.exists():
            backup = _files.backup_and_write(str(outp), outp.read_bytes()).get("backup")
        proc = _sp2.run([_dk._pptx_python(), str(_files.resolve("SlideKit/html_to_pptx.py")), html_path, "-o", str(outp)],
                        capture_output=True, text=True, timeout=600, cwd=str(_files.resolve("SlideKit")))
        log = proc.stdout + proc.stderr
        if proc.returncode != 0 or not outp.exists():
            raise RuntimeError("html_to_pptx 失敗: " + log[-600:])
        stop = sum(1 for ln in log.splitlines() if "🚨" in ln and "slide-guard" in ln)
        warn = sum(1 for ln in log.splitlines() if "⚠" in ln and "slide-guard" in ln)
        return {"path": str(outp), "bytes": outp.stat().st_size, "backup": backup, "slides": 1, "html_path": html_path,
                "question": spec["title"], "total": total, "guard": {"stop": stop, "warn": warn}}


_register_base_ck = register


def register(mcp):  # noqa: F811
    _register_base_ck(mcp)
    register_after_class(mcp)



# ====================================================================
# 授業の予定を DashboardKit に（2026-11-16）
#   CLASSROOM_SCHEDULE（コマの時刻）＋ CLASSROOM_PLAN（コマ内の区切り）＋ 授業日（dates か weekday）→
#   schedule（月の予定カレンダー）と week（週の時間表）を描いた 1 枚の HTML＋PNG
# ====================================================================
import calendar as _cal2
from datetime import date as _date, timedelta as _td2


def _class_dates(month: str, dates: list | None, weekday: str) -> list:
    """授業日。dates があればそれ（YYYY-MM-DD）。無ければ weekday（mon..sun か 月..日）でその月の全部。"""
    if dates:
        return [d for d in dates if re.fullmatch(r"\d{4}-\d{2}-\d{2}", str(d))]
    y, m = int(month[:4]), int(month[5:7])
    wmap = {"mon": 0, "tue": 1, "wed": 2, "thu": 3, "fri": 4, "sat": 5, "sun": 6, "月": 0, "火": 1, "水": 2, "木": 3, "金": 4, "土": 5, "日": 6}
    wd = wmap.get((weekday or "").lower().strip(), None)
    if wd is None:
        return []
    out = []
    for d in range(1, _cal2.monthrange(y, m)[1] + 1):
        if _date(y, m, d).weekday() == wd:
            out.append(f"{y:04d}-{m:02d}-{d:02d}")
    return out


def register_timetable(mcp):
    @mcp.tool()
    def classroomkit_timetable(month: str = "", dates: list | None = None, weekday: str = "", title: str = "",
                               deadlines: list | None = None, detail: bool = False, out_path: str = "") -> dict:
        """授業の予定を DashboardKit で 1 枚に: 上に月の予定カレンダー（schedule・授業日にコマ名と時刻・締切）、下に週の時間表
        （week・最初の授業日の週。既定はコマ単位の箱。detail=True で CLASSROOM_PLAN の区切り＝導入/説明/演習…を刻む）。
        month='YYYY-MM'（省略は今月）。授業日は dates=['YYYY-MM-DD',...] か weekday='wed'/'水'。
        deadlines=[{title, date}] は締切として赤系の種別で足す。返り: html_path・png_path・dates（使った授業日）・events（件数）。"""
        from . import dashboardkit as _dk
        cfg = _eval_config(_files.resolve(CONFIG))
        sched = [s for s in (cfg.get("CLASSROOM_SCHEDULE") or []) if "休憩" not in str(s.get("name", ""))]
        plan = cfg.get("CLASSROOM_PLAN") or []
        mo = month or datetime.now().strftime("%Y-%m")
        days = _class_dates(mo, dates, weekday)
        if not days:
            raise ValueError("授業日が決まらない: dates か weekday（例 'wed'・'水'）を渡す")
        def hm(t): return f"{int(t[0]):02d}:{int(t[1]):02d}"
        ev_month = []
        for d in days:
            for s in sched:
                ev_month.append({"title": f"{s['name']}", "start": f"{d}T{hm(s['start'])}", "end": f"{d}T{hm(s['end'])}", "kind": "class"})
        for dl in (deadlines or []):
            if dl.get("date"):
                ev_month.append({"title": dl.get("title") or "締切", "start": dl["date"], "kind": "due"})
        kinds = {"class": {"label": "授業"}, "due": {"label": "締切"}}
        # 週の時間表: 最初の授業日の週（月曜起点）。コマの中を PLAN の区切りで刻む
        d0 = _date.fromisoformat(days[0]); monday = d0 - _td2(days=d0.weekday())
        ev_week = []
        for d in days:
            dd = _date.fromisoformat(d)
            if not (monday <= dd < monday + _td2(days=7)):
                continue
            for s in sched:
                t0 = int(s["start"][0]) * 60 + int(s["start"][1]); t1 = int(s["end"][0]) * 60 + int(s["end"][1])
                if plan and detail:
                    cur = t0
                    for b in plan:
                        seg = min(int(b.get("min") or 0), t1 - cur)
                        if seg <= 0: break
                        ev_week.append({"title": b.get("t") or "", "start": f"{d}T{cur//60:02d}:{cur%60:02d}", "end": f"{d}T{(cur+seg)//60:02d}:{(cur+seg)%60:02d}", "kind": "plan"})
                        cur += seg
                    if cur < t1:
                        ev_week.append({"title": s["name"] + "（残り）", "start": f"{d}T{cur//60:02d}:{cur%60:02d}", "end": f"{d}T{t1//60:02d}:{t1%60:02d}", "kind": "class"})
                else:
                    ev_week.append({"title": s["name"], "start": f"{d}T{hm(s['start'])}", "end": f"{d}T{hm(s['end'])}", "kind": "class"})
        hours_lo = min(int(s["start"][0]) for s in sched) - 1 if sched else 8
        hours_hi = max(int(s["end"][0]) + (1 if int(s["end"][1]) else 0) for s in sched) + 1 if sched else 20
        ttl = title or f"授業の予定（{mo}）"
        spec = {"title": ttl, "charts": [
            {"type": "schedule", "title": f"{mo} の授業日と締切", "months": mo, "events": ev_month, "kinds": kinds, "maxPerDay": 3},
            {"type": "week", "title": f"{monday.isoformat()} の週" + ("・コマの中の進行（CLASSROOM_PLAN）" if detail else "・コマ"), "start": monday.isoformat(), "days": 7,
             "hours": [max(0, hours_lo), min(24, hours_hi)], "events": ev_week, "kinds": {"plan": {"label": "区切り"}, "class": {"label": "コマ"}}}]}
        built = _dk._build_impl(spec, out_path or f"kits-mcp/out/classroom_timetable_{mo}.html", "")
        return {"html_path": built["html_path"], "png_path": built.get("png_path"), "parts": built.get("parts"),
                "month": mo, "dates": days, "events": {"month": len(ev_month), "week": len(ev_week)},
                "schedule_label": cfg.get("CLASSROOM_SCHEDULE_LABEL") or ""}


_register_base_ck2 = register


def register(mcp):  # noqa: F811
    _register_base_ck2(mcp)
    register_timetable(mcp)
