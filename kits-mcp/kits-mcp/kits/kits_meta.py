"""キット全体の道具: 一覧と検査。

kits_list()     … 12キットの名前・入口・正本の形式・検査コマンドを返す（kits.html と同じ顔ぶれ）
kits_check(kit) … そのキットの検査を回し、OK/NG の数と落ちた行を返す
"""
from __future__ import annotations

import re

import subprocess

from . import _files

# name: (入口, 正本の形式, 検査コマンド)  ※検査はキットのフォルダで実行する
KITS = {
    "BezierKit":    ("index.html", "ベクター図形 .svg/.ai/.pdf",         ["python3", "cdp-check.py"]),
    "CadKit":       ("index.html", "モデル models/*.json・線画 SVG",     ["python3", "cdp-run.py", "test"]),
    "CalcKit":      ("index.html", "表計算 .calc.json",                  ["python3", "check.py"]),
    "CaptureKit":   ("index.html", "記録 catalog-data.js",              ["python3", "check.py"]),
    "SlideKit":     ("slide-template.html", "スライド HTML（data-* 属性）", ["python3", "run_check.py"]),
    "GanttKit":     ("index.html", "工程データ js（TL_ITEMS）",          ["python3", "check.py"]),
    "DocKit":       ("index.html", "文書 md/html とリンク",             ["python3", "check.py"]),
    "ResearchKit":  ("index.html", "案件 md（scan.js で読む）",          ["python3", "check.py"]),
    "DashboardKit": ("demo.html", "ダッシュボード定義 js/json",         ["npm", "test"]),
    "ClassroomKit": ("teacher-console.html", "名簿・座席 json",          ["python3", "check.py"]),
    "PictureKit":   ("index.html", "画像ライブラリ",                    ["python3", "check.py"]),
    "ArchKit":      ("gym-demo.html", "構成図データ js（ノード・料金）",      ["node", "archkit-check.js"]),
}


def register(mcp):
    @mcp.tool()
    def kits_list() -> dict:
        """自作キット12本の名前・入口（index.html の絶対パス）・正本の形式・検査コマンドを返す。"""
        root = _files.kits_root()
        items = []
        for name, (entry, honbun, cmd) in KITS.items():
            entry_path = root / name / entry
            items.append({
                "name": name,
                "entry": str(entry_path),
                "exists": entry_path.exists(),
                "canon": honbun,
                "check": " ".join(cmd),
            })
        return {"root": str(root), "count": len(items), "kits": items}

    @mcp.tool()
    def kits_check(kit: str, timeout_sec: int = 300) -> dict:
        """そのキットの検査（check.py / cdp-check / npm test など）を回し、OK/NG の数と落ちた行を返す。"""
        if kit not in KITS:
            raise ValueError(f"知らないキット: {kit}（{', '.join(KITS)}）")
        entry, _honbun, cmd = KITS[kit]
        cwd = _files.resolve(kit)
        try:
            proc = subprocess.run(
                cmd, cwd=str(cwd), capture_output=True, text=True,
                timeout=max(30, min(1800, timeout_sec)),
            )
            out = proc.stdout or ""
            err = proc.stderr or ""
            exit_code = proc.returncode
            timed = False
        except subprocess.TimeoutExpired as e:
            out = (e.stdout or b"").decode(errors="ignore") if isinstance(e.stdout, bytes) else (e.stdout or "")
            err = (e.stderr or b"").decode(errors="ignore") if isinstance(e.stderr, bytes) else (e.stderr or "")
            exit_code = None
            timed = True
        combined = (out + "\n" + err)
        lines = [ln for ln in combined.splitlines() if ln.strip()]
        # NG は語として（「PNG」「ROUNDTRIP」等に反応しない）。OK で始まる行は落ちではない
        ng = [ln for ln in lines if not ln.lstrip().startswith("OK")
              and (re.search(r"(?<![A-Za-z])NG(?![A-Za-z])", ln) or any(t in ln for t in ("FAIL", "Error", "assert", "Traceback")))]
        ok = sum(1 for ln in lines if ln.lstrip().startswith("OK") or "_OK" in ln)
        return {
            "kit": kit,
            "cmd": " ".join(cmd),
            "exit": exit_code,
            "timed_out": timed,
            "ok_lines": ok,
            "ng_lines": len(ng),
            "ng": ng[:20],
            "tail": "\n".join(lines[-20:]),
        }
