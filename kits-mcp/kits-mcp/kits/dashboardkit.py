"""DashboardKit の道具（headless Chrome）。DashboardKit 本体は読むだけ（絶対に書かない）。

DashboardKit には「正本ファイル」が無い（JS で組む型）。そこでこの層の道具は
「AI が表データを渡す → ダッシュボード(HTML)とグラフ(SVG/PNG)を返す」形にする。
作る HTML は dashboard-kit.js を **相対パス**で読むだけ（CDN なし・外へ出ない・file:// で開ける）。

キット本体に依存する公開名（変わったらここだけ直す。DashboardKit/dashboard-kit.js・GUIDE を見る）:
  window.DK.ready            … 初期化完了フラグ（true で全部品が使える・GUIDE 1.2）
  window.DK.version          … 版
  window.DK.applyTheme(id)   … テーマ適用（同梱6種・GUIDE 3）
  window.DK.themes()         … 登録テーマ [{id,label}]
  window.DK.chart(el, opts)  … グラフ（自前SVG・GUIDE 2.4）type: line/smooth/bar/combo/hbar/pie/donut/stackbar/funnel/sankey/radar/scatter/bubble/matrix/gauge
  window.DK.heatmap(el, opts)… ヒートマップ（DOM・GUIDE 2.x）
  window.DK.header/kpi/card/table(el, opts) … 部品（GUIDE 2）

spec の形（道具の入口）:
  chart: {type, title?, labels:[...], series:[{name, values:[...]}], unit?, theme?}
         （pie/donut/stackbar は 1系列＋labels で各ラベルを扇に割る。sankey は nodes/links）
  build: {title, kpis:[{label,value,unit?,delta?,deltaUnit?,deltaLabel?,deltaGood?}], charts:[上の spec], tables:[{title,columns,rows}]}

道具:
  dashboardkit_chart(spec, out_path?, format?)                 … 1枚のグラフを SVG/PNG で
  dashboardkit_build(spec, out_path?, theme?)                  … 1枚のダッシュボード HTML＋PNG
  dashboardkit_from_calc(calc_path, sheet?, x_col?, y_cols?, type?, out_path?) … CalcKit から chart
  dashboardkit_themes()                                        … テーマ名の一覧
  dashboardkit_to_pptx(charts, out_path?, title?)              … グラフを SlideKit 経由で PPTX（1枚/グラフ・[D09]）
  dashboardkit_suggest(question, items?, label_len?, negative?, time?, hierarchy?, flow?) … 問いとデータの形から型を勧める（2026-11-15）

グラフの向いている用途（2026-11-15）: 正本は dashboard-kit.js の CHART_GUIDE。node で require して読む（Chrome 不要）。
  dashboardkit_chart の説明の「型の選び方」の表もここから作る。返りの advice は DK の chartAdvice（型に合わない使い方の注意）。
"""
from __future__ import annotations

import base64
import json
import os
import re
import time

from . import _files
from ._chrome import POOL, file_url

DK_JS = "DashboardKit/dashboard-kit.js"
# 同梱テーマ（dashboard-kit.js の BUILTIN_THEMES の登録順）。applyTheme の既定一覧
_BUILTIN = ["seiryoku", "pastel", "corporate", "dark", "newspaper", "awspurple"]

_PIE_LIKE = ("pie", "donut", "stackbar")


def _dk_node(expr: str, arg=None):
    """dashboard-kit.js を node で require して式を評価し JSON で受け取る（純関数の CHART_GUIDE・chartAdvice・suggestChart 用）。
    expr の中では k が dashboard-kit.js の module.exports、a が arg。node が無い・失敗した時は None。"""
    import subprocess
    js = str(_files.resolve(DK_JS))
    code = ("const k=require(process.argv[1]);let a=null;try{a=JSON.parse(require('fs').readFileSync(0,'utf8')||'null')}catch(e){}"
            "process.stdout.write(JSON.stringify((function(){return %s})()))" % expr)
    try:
        r = subprocess.run(["node", "-e", code, js], input=json.dumps(arg, ensure_ascii=False),
                           capture_output=True, text=True, timeout=30)
        return json.loads(r.stdout) if r.returncode == 0 and r.stdout else None
    except Exception:
        return None


def _chart_advice(spec: dict):
    """DK.chart に渡す形の spec の注意（[] なら合っている）。node が使えない時は None。"""
    return _dk_node("k.chartAdvice(a)", spec)


def _chart_source(spec: dict):
    """spec.source を DK の normalizeChartSource でそろえた [{label,url,note,date}]（無ければ []）。"""
    if not spec.get("source"):
        return []
    return _dk_node("k.normalizeChartSource(a)", spec.get("source")) or []


def _chart_tool_description(base: str) -> str:
    """dashboardkit_chart の説明に「型の選び方」の表（CHART_GUIDE から）を足す。読めない時は base のまま。"""
    guide = _dk_node("k.CHART_GUIDE")
    if not guide:
        return base
    lines = ["", "型の選び方（DashboardKit の CHART_GUIDE より。迷ったら dashboardkit_suggest）:"]
    for g in guide:
        lines.append("  %s（%s）: %s。向かない: %s → %s" % (g["type"], g["label"], g["ask"], g["avoid"], g["instead"]))
    lines.append("返りの advice に型に合わない使い方の注意（[{code,message,instead}]）が入る。空なら合っている。"
                 "注意があれば instead の型で描き直すかを考える。")
    return base + "\n".join(lines)
_nav = 0  # ページのキャッシュ避け（同じ out 名でも開き直す）


def _dk_js_rel(html_abspath: str) -> str:
    """生成 HTML の置き場所から dashboard-kit.js への相対パス。"""
    js_abs = str(_files.resolve(DK_JS))
    # 版の印（mtime）を付けて、使い回しの Chrome が古い dashboard-kit.js をキャッシュしないようにする
    # （2026-11-14: 当日の改修が反映されず、古い軸・古いサンキーで出た）
    try:
        v = int(os.stat(js_abs).st_mtime)
    except OSError:
        v = 0
    return os.path.relpath(js_abs, os.path.dirname(html_abspath)) + "?v=%d" % v


def _open_fresh(html_abspath: str, ready_expr: str, timeout: int = 180):
    """生成 HTML を毎回開き直す（query でキャッシュ避け）。"""
    global _nav
    _nav += 1
    POOL.open(file_url(html_abspath, "n=%d" % _nav), ready_expr, ready_timeout=timeout)


def _capture_png(selector: str, scale: int = 2) -> bytes:
    """selector の要素を PNG で撮る（CDP Page.captureScreenshot）。"""
    rect = json.loads(POOL.ev(
        "(function(){var e=document.querySelector(%s);if(!e)return 'null';"
        "var r=e.getBoundingClientRect();return JSON.stringify({x:r.left+window.scrollX,"
        "y:r.top+window.scrollY,w:Math.ceil(r.width),h:Math.ceil(r.height)});})()"
        % json.dumps(selector)) or "null")
    if not rect or rect.get("w", 0) < 1 or rect.get("h", 0) < 1:
        raise RuntimeError("PNG を撮る対象の大きさが取れない")
    res = POOL.call("Page.captureScreenshot", {
        "format": "png", "captureBeyondViewport": True,
        "clip": {"x": rect["x"], "y": rect["y"], "width": rect["w"],
                 "height": rect["h"], "scale": scale}}, timeout=120)
    data = res.get("data")
    if not data:
        raise RuntimeError("PNG が空（captureScreenshot）")
    return base64.b64decode(data)


def _norm_chart_spec(spec: dict) -> dict:
    """道具入口の spec を DK.chart が受ける形へ寄せる。
    pie/donut/stackbar は series:[{name,values}] を labels で {name,value} に割り直す。"""
    s = dict(spec or {})
    t = (s.get("type") or "line").lower()
    s["type"] = t
    # レーダーの軸は axes（DK.chart は labels を見ない）。道具の入口の labels を axes に移す（2026-11-15 見つけた）
    if t == "radar" and not s.get("axes") and s.get("labels"):
        s["axes"] = list(s["labels"])
    if t in _PIE_LIKE:
        series = s.get("series") or []
        labels = s.get("labels") or []
        # 既に {name,value} ならそのまま。1系列＋labels なら各ラベルを扇に割る
        if series and all(("value" in it and "values" not in it) for it in series):
            pass
        elif len(series) == 1 and labels:
            vals = series[0].get("values") or []
            s["series"] = [{"name": str(labels[i]),
                            "value": (vals[i] if i < len(vals) else None)}
                           for i in range(len(labels))]
        else:
            # 複数系列 → 各系列の合計を1扇に
            conv = []
            for it in series:
                vals = [v for v in (it.get("values") or []) if isinstance(v, (int, float))]
                conv.append({"name": it.get("name"), "value": sum(vals) if vals else 0})
            s["series"] = conv
    return s


# ---- 生成する HTML（グラフ1枚）----
_CHART_HTML = """<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>DashboardKit chart</title>
<script src="%(js)s"></script>
<style>body{margin:0;background:var(--dk-bg-card,#fff);}
#host{width:%(w)dpx;padding:12px;box-sizing:border-box;}</style>
</head><body><div id="host"></div>
<script>
(function(){
  var spec=%(spec)s, host=document.getElementById('host');
  window.__dkDone=false; window.__dkErr=null; window.__dkSVG=''; window.__dkStarted=false;
  window.__dkSeries=(spec.series||[]).length; window.__dkHeat=(spec.type==='heatmap');
  var deadline=Date.now()+8000;
  function grab(){
    try{
      if(!window.__dkStarted){
        window.__dkStarted=true;
        if(spec.theme){ try{ DK.applyTheme(spec.theme); }catch(e){} }
        if(spec.type==='heatmap'){ DK.heatmap(host, spec); }
        else { DK.chart(host, spec); }
      }
      if(spec.type==='heatmap'){ window.__dkDone=true; return; }
      var svg=host.querySelector('svg');
      if(svg){
        window.__dkSVG=svg.outerHTML;
        window.__dkLegend=Array.prototype.map.call(host.querySelectorAll('.dk-chart-legend-item'),function(b){
          return {name:(b.textContent||'').trim(), color:getComputedStyle(b).borderColor}; });
        window.__dkDone=true; return; }
    }catch(e){ window.__dkErr=String(e&&e.stack||e); window.__dkDone=true; return; }
    if(Date.now()>deadline){ window.__dkDone=true; return; }
    setTimeout(grab,50);
  }
  if(window.DK && DK.ready){ grab(); } else { setTimeout(grab,50); }
})();
</script></body></html>
"""


def _render_chart(spec: dict, out_path: str, fmt: str) -> dict:
    """spec を1枚のグラフにして SVG か PNG を書く。chart と from_calc の共通部。"""
    spec = _norm_chart_spec(spec)
    fmt = (fmt or "svg").lower()
    is_heat = spec.get("type") == "heatmap"
    title = spec.get("title") or spec.get("type") or "chart"
    base = re.sub(r"[^\w\-]+", "_", str(title))[:40] or "chart"
    ext = "png" if (fmt == "png" or is_heat) else "svg"
    html_out = out_path if out_path.endswith(".html") else ""
    # 中間 HTML（足場）。out_path が .svg/.png ならそこへ、HTML は out/ に作る
    html_path = str(_files.resolve(
        html_out or ("kits-mcp/out/_dk_chart_%s.html" % base)))
    width = 900
    html = _CHART_HTML % {"js": _dk_js_rel(html_path), "spec": json.dumps(spec, ensure_ascii=False),
                          "w": width}
    _files.backup_and_write(html_path, html)
    _open_fresh(html_path, "window.__dkDone===true", timeout=120)
    err = POOL.ev("window.__dkErr||null")
    if err:
        raise RuntimeError("グラフの描画に失敗: " + str(err)[:300])
    series_n = POOL.ev("window.__dkSeries||0")
    out = out_path or ("kits-mcp/out/%s.%s" % (base, ext))
    if not out.endswith("." + ext):
        out = out.rsplit(".", 1)[0] + "." + ext if "." in os.path.basename(out) else out + "." + ext
    if ext == "svg":
        svg = POOL.ev("window.__dkSVG||''")
        if not svg or "<svg" not in svg:
            raise RuntimeError("SVG が空（グラフ種別・データを確かめる）")
        if "xmlns" not in svg.split(">", 1)[0]:
            svg = svg.replace("<svg", '<svg xmlns="http://www.w3.org/2000/svg"', 1)
        text = '<?xml version="1.0" encoding="UTF-8"?>\n' + svg
        wr = _files.backup_and_write(out, text)
        return {"path": wr["path"], "backup": wr.get("backup"), "format": "svg",
                "bytes": wr["bytes"], "series": series_n,
                "paths": svg.count("<path") + svg.count("<polyline"), "advice": _chart_advice(spec),
                "source": _chart_source(spec)}
    # PNG（png 指定・または heatmap）
    png = _capture_png("#host")
    wr = _files.backup_and_write(out, png)
    return {"path": wr["path"], "backup": wr.get("backup"), "format": "png",
            "bytes": wr["bytes"], "series": series_n, "advice": _chart_advice(spec), "source": _chart_source(spec)}


# ---- CalcKit .calc.json から列を拾う ----
def _col_index(letter: str) -> int:
    letter = (letter or "A").strip().upper()
    n = 0
    for ch in letter:
        if "A" <= ch <= "Z":
            n = n * 26 + (ord(ch) - 64)
    return max(0, n - 1)


def _col_letter(idx: int) -> str:
    idx += 1
    s = ""
    while idx > 0:
        idx, r = divmod(idx - 1, 26)
        s = chr(65 + r) + s
    return s


def _pick_sheet(doc: dict, sheet: str) -> dict:
    sheets = doc.get("sheets") or []
    if not sheets:
        raise ValueError(".calc.json にシートが無い")
    if sheet:
        for sh in sheets:
            if sh.get("name") == sheet:
                return sh
        raise ValueError("シート『%s』が無い（%s）" % (
            sheet, ", ".join(s.get("name", "?") for s in sheets)))
    act = doc.get("active") or 0
    return sheets[act] if isinstance(act, int) and 0 <= act < len(sheets) else sheets[0]


def _cell(sheet: dict, col_letter: str, row: int):
    c = (sheet.get("cells") or {}).get("%s%d" % (col_letter.upper(), row))
    return c.get("v") if isinstance(c, dict) else None


def _max_row(sheet: dict) -> int:
    mx = 1
    for addr in (sheet.get("cells") or {}):
        m = re.match(r"^[A-Z]+(\d+)$", addr)
        if m:
            mx = max(mx, int(m.group(1)))
    return mx


def _calc_values_map(doc: dict, sheet_name: str):
    """CalcKit で計算した値 {addr: value}。Chrome が使えないなどで読めなければ None（生の値で続ける）。"""
    try:
        from . import calckit as _ck
        res = _ck._read_values(doc, sheet_name, "")
        return {c["addr"]: c.get("value") for c in (res.get("cells") or [])}
    except Exception:
        return None


def _calc_val(vals_map, sheet: dict, col_letter: str, row: int):
    addr = "%s%d" % (col_letter.upper(), row)
    if vals_map is not None and addr in vals_map:
        return vals_map[addr]
    v = _cell(sheet, col_letter, row)
    if isinstance(v, str) and v.startswith("="):
        return None   # 式の答えは CalcKit でないと出ない
    return v


def _as_number(v):
    """数ならそのまま、"1,200" "12.5" "80%" のような数字の文字列は数に。それ以外は None。"""
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return v
    if isinstance(v, str):
        s = v.strip().replace(",", "").replace("¥", "").replace("￥", "")
        pct = s.endswith("%")
        if pct:
            s = s[:-1]
        try:
            n = float(s)
        except ValueError:
            return None
        n = n / 100 if pct else n
        return int(n) if n.is_integer() and not pct else n
    return None


_CHART_DOC = """AI が表データ(spec)を渡すと DashboardKit がグラフを描き SVG(既定)か PNG を kits-mcp/out に返す。
        spec = {type:'line'|'smooth'|'bar'|'combo'|'hbar'|'pie'|'donut'|'stackbar'|'funnel'|'sankey'|'radar'
                |'scatter'|'bubble'|'matrix'|'gauge'|'heatmap'
                |'calendar'|'timeline'|'treemap'|'tree'|'dendrogram'|'gantt'|'schedule'|'week',
                title?, labels:[...], series:[{name, values:[...]}], unit?, theme?}。
        pie/donut/stackbar は 1系列＋labels で各ラベルを扇に割る。sankey は nodes/links を直下に。
        combo は series[].kind:'bar'|'line'＋axis:'left'|'right' で棒と折れ線の二軸。funnel は stages[{label,value}]＋unit?。
        scatter/bubble/matrix は points[{x,y,label?}]（bubble は r か size・matrix は xAxis/yAxis/quadrants?）＋xLabel/yLabel（scatter は trend:true で回帰直線）。
        gauge は value＋max?/min?/unit?/label?/zones?[{to,tone}]。
        line/smooth/bar は band:{min,max}|{rolling:true,pct:8,window:7}|{sigma:2} で正常範囲の帯（rolling は日ごとに動く）と範囲外の点（赤い輪・「範囲外 N点」）。
        line/smooth は gaps:true で欠測（null）を切って実測点に丸。calendar は values[{date,value,text}]+levels、
        timeline は rows[{label,segments[{start,end,state}]}]+states+marks、treemap/tree は root{label,value,children} を直下に。
        gantt は events[{title,start,end,group?,progress?,milestone?}]+baseline?+today?（GanttKit の doc は DK.fromGanttKit で変換）、
        schedule は months+events[{title,start,end?,kind?}]+kinds?、week は start+hours+events[{title,start(日時),end(日時),kind?}]。
        tree の節に edge（枝の文字・場合分け）・role（役職・組織図）・img（顔写真）。radar は labels を軸に使う。
        dendrogram は items[{label,values}]（DK がまとめる・scale:true で列をそろえる・cut で群に色）か root{height,children}。
        source='URL' か {label,url,note,date}（配列も可）で元データへのリンク（グラフの下に「出典:」・PPTX には URL を文字で）。
        pointLink='rows.html?d={label}&s={series}'（{index}{n}{value}も）か series[].links・各データの url で点ごとのリンク（build の HTML で押せる）。
        SlideKit に貼る用途。返り: path・format・bytes・series(系列数)・paths(SVGの線・多角形の数)・advice(型に合わない使い方の注意)。"""


def _build_impl(spec: dict, out_path: str = "", theme: str = "") -> dict:

    spec = dict(spec or {})
    title = spec.get("title") or "ダッシュボード"
    kpis = spec.get("kpis") or []
    charts = [_norm_chart_spec(c) for c in (spec.get("charts") or [])]
    tables = spec.get("tables") or []
    th = theme or spec.get("theme") or ""
    base = re.sub(r"[^\w\-]+", "_", str(title))[:40] or "dashboard"
    out = out_path or ("kits-mcp/out/%s.html" % base)
    if not out.endswith(".html"):
        out += ".html"
    html_path = str(_files.resolve(out))
    js_rel = _dk_js_rel(html_path)

    data = {"title": title, "theme": th, "kpis": kpis, "charts": charts, "tables": tables}
    html = """<!doctype html><html lang="ja"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>%(title)s</title>
<script src="%(js)s"></script>
<style>
body{margin:0;font-family:'Yu Gothic','Noto Sans JP',sans-serif;
  background:var(--dk-bg-page);color:var(--dk-text-body);}
main{max-width:1180px;margin:0 auto;padding:24px;}
.row-kpi{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:16px;margin-bottom:28px;}
.block{margin-bottom:28px;}
</style></head><body>
<div id="header"></div>
<main>
  <div class="row-kpi" id="kpis"></div>
  <div id="charts"></div>
  <div id="tables"></div>
</main>
<script>
(function(){
  var D=%(data)s;
  window.__dkBuilt=false; window.__dkErr=null; window.__dkParts=0;
  function build(){
try{
  if(D.theme){ try{ DK.applyTheme(D.theme); }catch(e){} }
  DK.header(document.getElementById('header'), {title:D.title});
  var n=0, kp=document.getElementById('kpis');
  (D.kpis||[]).forEach(function(k){ var d=document.createElement('div');
    kp.appendChild(d); DK.kpi(d,k); n++; });
  var cc=document.getElementById('charts');
  (D.charts||[]).forEach(function(c){ var wrap=document.createElement('div');
    wrap.className='block'; cc.appendChild(wrap);
    var card=DK.card(wrap,{title:c.title||''}); var h=document.createElement('div');
    card.body.appendChild(h); DK.chart(h,c); n++; });
  var tt=document.getElementById('tables');
  (D.tables||[]).forEach(function(t){ var wrap=document.createElement('div');
    wrap.className='block'; tt.appendChild(wrap);
    var card=DK.card(wrap,{title:t.title||''}); var h=document.createElement('div');
    card.body.appendChild(h); DK.table(h,{columns:t.columns||[],rows:t.rows||[]}); n++; });
  window.__dkParts=n; window.__dkBuilt=true;
}catch(e){ window.__dkErr=String(e&&e.stack||e); window.__dkBuilt=true; }
  }
  if(window.DK && DK.ready){ build(); } else { setTimeout(build,60); }
})();
</script></body></html>
""" % {"title": title, "js": js_rel, "data": json.dumps(data, ensure_ascii=False)}
    wr = _files.backup_and_write(out, html)
    _open_fresh(wr["path"], "window.__dkBuilt===true", timeout=120)
    err = POOL.ev("window.__dkErr||null")
    if err:
        raise RuntimeError("ダッシュボードの組み立てに失敗: " + str(err)[:300])
    time.sleep(0.4)  # 最後のグラフ SVG が載りきるのを一拍待つ
    parts = POOL.ev("window.__dkParts||0")
    # 全文の高さで撮る
    dims = json.loads(POOL.ev(
        "JSON.stringify({w:Math.max(document.documentElement.scrollWidth,1180),"
        "h:document.documentElement.scrollHeight})") or "null") or {"w": 1180, "h": 800}
    res = POOL.call("Page.captureScreenshot", {
        "format": "png", "captureBeyondViewport": True,
        "clip": {"x": 0, "y": 0, "width": dims["w"], "height": dims["h"], "scale": 2}},
        timeout=120)
    png = base64.b64decode(res.get("data") or "")
    png_out = wr["path"][:-5] + ".png"
    pw = _files.backup_and_write(png_out, png)
    return {"html_path": wr["path"], "html_backup": wr.get("backup"),
            "png_path": pw["path"], "png_bytes": pw["bytes"],
            "parts": parts, "kpis": len(kpis), "charts": len(charts),
            "tables": len(tables), "theme": th or "(既定)"}


def register(mcp):
    @mcp.tool(description=_chart_tool_description(_CHART_DOC.strip()))
    def dashboardkit_chart(spec: dict, out_path: str = "", format: str = "svg") -> dict:
        """AI が表データ(spec)を渡すと DashboardKit がグラフを描き SVG(既定)か PNG を kits-mcp/out に返す。
        spec = {type:'line'|'smooth'|'bar'|'hbar'|'pie'|'donut'|'stackbar'|'sankey'|'radar'|'heatmap'
                |'calendar'|'timeline'|'treemap'|'tree'|'dendrogram'|'gantt'|'schedule'|'week',
                title?, labels:[...], series:[{name, values:[...]}], unit?, theme?}。
        pie/donut/stackbar は 1系列＋labels で各ラベルを扇に割る。sankey は nodes/links を直下に。
        line/smooth/bar は band:{min,max}|{rolling:true,pct:8,window:7}|{sigma:2} で正常範囲の帯（rolling は日ごとに動く）と範囲外の点（赤い輪・「範囲外 N点」）。
        line/smooth は gaps:true で欠測（null）を切って実測点に丸。calendar は values[{date,value,text}]+levels、
        timeline は rows[{label,segments[{start,end,state}]}]+states+marks、treemap/tree は root{label,value,children} を直下に。
        tree の節に edge（枝の文字・場合分け）・role（役職・組織図）・img（顔写真）。radar は labels を軸に使う。
        dendrogram は items[{label,values}]（DK がまとめる・scale:true で列をそろえる・cut で群に色）か root{height,children}。
        source='URL' か {label,url,note,date}（配列も可）で元データへのリンク（グラフの下に「出典:」・PPTX には URL を文字で）。
        pointLink='rows.html?d={label}&s={series}'（{index}{n}{value}も）か series[].links・各データの url で点ごとのリンク（build の HTML で押せる）。
        SlideKit に貼る用途。返り: path・format・bytes・series(系列数)・paths(SVGの線・多角形の数)・advice(型に合わない使い方の注意)。"""
        return _render_chart(spec, out_path, format)

    @mcp.tool()
    def dashboardkit_build(spec: dict, out_path: str = "", theme: str = "") -> dict:
        """spec から1枚のダッシュボード HTML（dashboard-kit.js を相対参照・CDN なし・file:// で開ける）を
        kits-mcp/out に書き、headless Chrome で開いて PNG も撮る。
        spec = {title, kpis:[{label,value,unit?,delta?,deltaUnit?,deltaLabel?,deltaGood?}], charts:[chart と同じ spec], tables:[{title,columns,rows}]}。
        KPI の delta は前との差（数なら ▲▼± の印＋絶対値、文字ならそのまま）。deltaUnit は差の単位（既定 '%'・'' や '件' も可）、
        deltaLabel は頭の言葉（例 '前月比'）、deltaGood は良い向き（'up' 既定 /'down'/'none'・良い色/悪い色/中立を決める）。
        返り: html_path・png_path・parts(KPI/グラフ/表の数)。"""
        return _build_impl(spec, out_path, theme)

    @mcp.tool()
    def dashboardkit_from_calc(calc_path: str, sheet: str = "", x_col: str = "A",
                               y_cols: str = "B", type: str = "line",
                               out_path: str = "") -> dict:
        """CalcKit の .calc.json から列を拾ってグラフ(SVG)にする（キット同士のつながり）。
        x_col=ラベルの列（例 'A'）、y_cols=値の列をカンマ区切り（例 'B,C'）。1行目は見出し(系列名)。
        type は line/smooth/bar/hbar/pie/... 。返りは dashboardkit_chart と同じ。"""
        doc = _files.read_json(calc_path)
        sh = _pick_sheet(doc, sheet)
        mx = _max_row(sh)
        # 2026-11-19: CalcKit は数も文字列（"100"）で保存し、式（=C2/B2）は保存ファイルに答えが無い。
        #   生の v だけ読むと実際の CalcKit の表ではほぼ必ず「数値データが無い」になっていた。
        #   CalcKit で計算した値（calckit_values と同じ）を先に読み、だめなら数字の文字列だけ数にする。
        vals_map = _calc_values_map(doc, sh.get("name") or "")
        xl = _col_letter(_col_index(x_col))
        labels = []
        for r in range(2, mx + 1):
            v = _calc_val(vals_map, sh, xl, r)
            labels.append("" if v is None else str(v))
        series = []
        for yc in [c.strip() for c in (y_cols or "B").split(",") if c.strip()]:
            yl = _col_letter(_col_index(yc))
            name = _calc_val(vals_map, sh, yl, 1)
            vals = []
            for r in range(2, mx + 1):
                vals.append(_as_number(_calc_val(vals_map, sh, yl, r)))
            series.append({"name": (str(name) if name is not None else yl), "values": vals})
        # 下の空行（ラベルも値も無い行）は落とす
        while labels and labels[-1] == "" and all(s["values"][len(labels) - 1] is None for s in series):
            labels.pop()
            for s in series:
                s["values"].pop()
        if not series or all(all(v is None for v in s["values"]) for s in series):
            raise ValueError("指定した列に数値データが無い（x_col/y_cols を確かめる）")
        spec = {"type": (type or "line"), "title": doc.get("name") or "CalcKit",
                "labels": labels, "series": series}
        res = _render_chart(spec, out_path, "svg")
        res["source"] = str(_files.resolve(calc_path))
        res["sheet"] = sh.get("name")
        res["rows"] = len(labels)
        res["values_from"] = "calckit" if vals_map is not None else "raw"
        return res

    @mcp.tool()
    def dashboardkit_suggest(question: str = "", items: int = 0, label_len: int = 0, negative: bool = False,
                             time: bool = False, hierarchy: bool = False, flow: bool = False) -> dict:
        """問いとデータの形から、DashboardKit のどのグラフの型が向いているかを3つまで勧める（2026-11-15・Chrome 不要）。
        question=何を見せたいか（例 '月ごとの売上の推移'・'店舗別の前年差'・'チャネル別の構成比'）、items=項目や点の数、
        label_len=いちばん長い項目名の字数、negative=負の値があるか、time=項目が時刻・日付か、hierarchy=階層か、flow=どこからどこへの流れか。
        返り: suggest[{type,label,score,why}]（向いている順）・guide（勧めた型の表の行: ask/shape/avoid/instead）。
        勧めの type をそのまま dashboardkit_chart の spec.type に使える。"""
        q = {"question": question}
        if items:
            q["items"] = items
        if label_len:
            q["labelLen"] = label_len
        for k, v in (("negative", negative), ("time", time), ("hierarchy", hierarchy), ("flow", flow)):
            if v:
                q[k] = True
        got = _dk_node("{s:k.suggestChart(a),g:k.CHART_GUIDE}", q)
        if not got:
            raise RuntimeError("dashboard-kit.js を node で読めない（node が入っているか・DashboardKit の場所を確かめる）")
        types = [r["type"] for r in got["s"]]
        guide = [{k: g[k] for k in ("type", "label", "ask", "shape", "avoid", "instead")} for g in got["g"] if g["type"] in types]
        guide.sort(key=lambda g: types.index(g["type"]))
        return {"suggest": got["s"], "guide": guide}

    @mcp.tool()
    def dashboardkit_themes() -> dict:
        """DashboardKit の同梱テーマ名の一覧（id と表示名）を返す。dashboard-kit.js から読む。"""
        html_path = str(_files.resolve("kits-mcp/out/_dk_themes.html"))
        html = ('<!doctype html><meta charset="utf-8"><script src="%s"></script>'
                '<script>window.__t=(window.DK&&DK.themes)?JSON.stringify(DK.themes()):"null";'
                '</script>' % _dk_js_rel(html_path))
        _files.backup_and_write(html_path, html)
        _open_fresh(html_path, "!!window.DK && DK.ready===true && !!window.__t", timeout=60)
        got = json.loads(POOL.ev("window.__t||'null'") or "null")
        if not got:
            # 読めない時は既定の登録順を返す
            return {"count": len(_BUILTIN), "themes": [{"id": i} for i in _BUILTIN],
                    "source": "fallback"}
        return {"count": len(got), "themes": got,
                "version": POOL.ev("window.DK.version||null")}


# ====================================================================
# PPTX 書き出し（2026-11-14）: dashboardkit_chart の SVG を SlideKit の型 [D09] に貼り、
# SlideKit/html_to_pptx.py で PPTX にする。GanttKit/ArchKit の *_to_pptx と同じ基準（slide-guard 停止0）。
#   ・題・注・凡例は .tb（PPTX で編集できる文字）。凡例の色はカタログ65色へ最近傍（slide-guard の停止を避ける）
#   ・SVG 内の色はそのまま（カタログ外は guard が警告にとどめる）
# ====================================================================
import importlib.util as _ilu
import shutil as _shutil
import subprocess as _sp

SLIDEKIT = "SlideKit"
_ALLOWED: list | None = None


def _allowed_hexes() -> list:
    """slide-guard.py の allowed_hexes()（65色）。読めなければ最小の既定。"""
    global _ALLOWED
    if _ALLOWED is None:
        try:
            gp = _files.resolve(SLIDEKIT) / "slide-guard.py"
            sp = _ilu.spec_from_file_location("slide_guard", str(gp)); g = _ilu.module_from_spec(sp); sp.loader.exec_module(g)
            _ALLOWED = sorted({h.lower() for h in g.allowed_hexes()})
        except Exception:
            _ALLOWED = ["#121212", "#183251", "#21537f", "#718096", "#fafafa", "#ffffff"]
    return _ALLOWED


def _to_hex(c: str) -> str:
    """'rgb(a, b, c)' か '#abc' / '#aabbcc' を '#aabbcc' に。読めなければ ''。"""
    c = (c or "").strip().lower()
    m = re.match(r"rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)", c)
    if m:
        return "#%02x%02x%02x" % tuple(int(m.group(i)) for i in (1, 2, 3))
    if re.fullmatch(r"#[0-9a-f]{3}", c):
        return "#" + "".join(ch * 2 for ch in c[1:])
    if re.fullmatch(r"#[0-9a-f]{6}", c):
        return c
    return ""


def _slide_color(c: str, fallback: str = "#183251") -> str:
    """カタログ65色の最近傍（GanttKit の slideColor と同じ考え）。"""
    h = _to_hex(c)
    if not h:
        return fallback
    r, g, b = int(h[1:3], 16), int(h[3:5], 16), int(h[5:7], 16)
    best, bd = fallback, 1e9
    for a in _allowed_hexes():
        d = (r - int(a[1:3], 16)) ** 2 + (g - int(a[3:5], 16)) ** 2 + (b - int(a[5:7], 16)) ** 2
        if d < bd:
            best, bd = a, d
    return best


def _esc(s) -> str:
    return str(s or "").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def _tb(x, y, w, h, fs, text, color="#121212", bold=False) -> str:
    st = f"left:{x}px;top:{y}px;width:{w}px;height:{h}px;font-size:{fs}px;{'font-weight:700;' if bold else ''}color:{color}"
    return (f'  <div class="tb" data-x="{x}" data-y="{y}" data-w="{w}" data-h="{h}" data-font-size="{fs}" '
            f'{"data-bold=\"1\" " if bold else ""}data-color="{color}" style="{st}">{text}</div>\n')


_PPTX_HEAD = """<!DOCTYPE html>
<html lang="ja" data-palette="custom" data-structure="off">
<head><meta charset="utf-8"><title>%(title)s</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:'Meiryo UI','Yu Gothic','Noto Sans JP',sans-serif;background:#3a4756;display:flex;flex-direction:column;align-items:center;padding:20px 0 60px}
.slide{width:1280px;height:720px;position:relative;overflow:hidden;margin:12px 0;background:#fafafa}
.tb{position:absolute;overflow:hidden;line-height:1.5}
</style></head>
<body>
"""


def _chart_slide(svg: str, title: str, note: str, legend: list, idx: int, source: list | None = None) -> str:
    """グラフ1枚を [D09] のスライド1枚に。dk_chart_to_slide.py の build_slide と同じ配置。"""
    m = re.search(r'viewBox="\s*([\d.\-]+)\s+([\d.\-]+)\s+([\d.]+)\s+([\d.]+)', svg)
    vw, vh = (float(m.group(3)), float(m.group(4))) if m else (800.0, 400.0)
    FW, FH = 1152, 420
    sc = min(FW / vw, FH / vh)
    w, h = round(vw * sc), round(vh * sc)
    x, y = 64 + (FW - w) // 2, 200
    svg = re.sub(r'\s(width|height)="[^"]*"', "", svg.split(">", 1)[0], count=2) + ">" + svg.split(">", 1)[1]
    svg = svg.replace("<svg", '<svg width="100%" height="100%"', 1)
    body = _tb(64, 48, 1152, 44, 28, _esc(title), "#183251", True)
    if note:
        body += _tb(64, 100, 1152, 30, 19, _esc(note), "#21537f")
    lx = 64
    for it in legend[:8]:
        name = str(it.get("name") or "")
        if not name:
            continue
        wpx = min(300, len(name) * 17 + 40)
        body += _tb(lx, 150, wpx, 26, 16, "● " + _esc(name), _slide_color(it.get("color")), True)
        lx += wpx + 10
    body += (f'  <div data-x="{x}" data-y="{y}" data-w="{w}" data-h="{h}" '
             f'style="position:absolute;left:{x}px;top:{y}px;width:{w}px;height:{h}px">{svg}</div>\n')
    # 元データへのリンク（2026-11-15）: 「出典: 名前（URL）」を編集できる文字で。PPTX の文字にはリンクを付けられないので URL を書く
    if source:
        parts = []
        for it in source:
            t = it.get("label") or ""
            extra = [x for x in (it.get("note"), (it.get("date") + " 時点") if it.get("date") else None) if x]
            if extra:
                t += "（" + "・".join(extra) + "）"
            if it.get("url"):
                t += " " + it["url"]
            parts.append(t)
        body += _tb(64, 630, 1152, 24, 15, _esc("出典: " + " ／ ".join(parts)), "#4a5568")
    body += _tb(64, 660, 1152, 24, 15, "※ グラフは DashboardKit の実データ。軸の目盛りは画像側・題と凡例は文字として編集できる", "#718096")
    return (f"<!-- SLIDE: {_esc(title)} [D09] -->\n"
            f'<div class="slide" data-bg="#fafafa" style="background:#fafafa">\n{body}</div>\n<!-- /SLIDE -->\n\n')


# ====================================================================
# KPI と表のスライド（2026-11-14/D7・2026-11-15）: dashboardkit_to_pptx に kpis・tables も渡せるようにした。
#   ・KPI は編集できる文字（.tb）。表は SlideKit の <table>（html_to_pptx.py の add_table が読む形）。
#   ・表の揃えは DashboardKit 本体（D5）と同じ考え: 明示 align 優先、無ければ数の列は右寄せ。
# ====================================================================

def _py_table_num(v):
    """表のセルを数として読む（カンマ可）。数でなければ None。本体 D5 の tableNumericValue と同じ考え（2026-11-15）。"""
    if isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return v
    if isinstance(v, str):
        s = v.replace(",", "").strip()
        if s == "" or not re.fullmatch(r"[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?", s):
            return None
        try:
            return float(s)
        except ValueError:
            return None
    return None


def _norm_table_cols(columns):
    """列定義を [{label, key, align}] にそろえる。align は 'left'|'right'|'center' か None。"""
    out = []
    for c in (columns or []):
        if isinstance(c, dict):
            al = c.get("align")
            lab = c.get("label")
            out.append({"label": lab if lab not in (None, "") else c.get("key"),
                        "key": c.get("key"),
                        "align": al if al in ("left", "right", "center") else None})
        else:
            out.append({"label": c, "key": c, "align": None})
    return out


def _table_cell(row, col, ci):
    if isinstance(row, list):
        return row[ci] if ci < len(row) else None
    if isinstance(row, dict):
        return row.get(col["key"])
    return row


def _kpi_num(v):
    """KPI の値の見せ方（3桁カンマ）。数でなければそのまま。"""
    if isinstance(v, bool):
        return str(v)
    if isinstance(v, (int, float)):
        return f"{int(v):,}" if float(v).is_integer() else f"{v:,.2f}"
    return str(v or "")


def _kpi_delta(k):
    """KPI の差（delta）の文字と色。数は ▲▼±＋単位、良い向き（deltaGood）で色を分ける。返り: (text, color)。"""
    d = k.get("delta")
    if d in (None, ""):
        return "", "#4a5568"
    label = k.get("deltaLabel") or ""
    unit = k.get("deltaUnit", "%")
    unit = "%" if unit is None else str(unit)
    dn = _py_table_num(d)
    if dn is None:
        return (label + " " + str(d)).strip(), "#4a5568"
    arrow = "▲" if dn > 0 else ("▼" if dn < 0 else "±")
    txt = (f"{label} {arrow}{abs(dn):g}{unit}").strip()
    good = (k.get("deltaGood") or "up")
    if good == "none" or dn == 0:
        return txt, "#4a5568"
    is_good = (dn > 0) == (good != "down")   # 既定 up=増える方が良い。down なら減る方が良い
    return txt, (_slide_color("#15803d") if is_good else _slide_color("#b91c1c"))


def _kpi_slide(kpis, title):
    """KPI を編集できる文字（.tb）でスライド1枚に。[D09]。1行4つまで並べる。"""
    body = _tb(64, 48, 1152, 44, 28, _esc(title or "KPI"), "#183251", True)
    n = len(kpis)
    cols = min(4, n) or 1
    cell_w = 1152 // cols
    box_w = cell_w - 16
    top0, cell_h = 160, 156
    for i, k in enumerate(kpis):
        bx = 64 + (i % cols) * cell_w
        by = top0 + (i // cols) * cell_h
        body += _tb(bx, by, box_w, 28, 18, _esc(k.get("label") or ""), "#21537f")
        vtxt = _kpi_num(k.get("value"))
        if k.get("unit") not in (None, ""):
            vtxt += " " + str(k.get("unit"))
        body += _tb(bx, by + 32, box_w, 56, 40, _esc(vtxt), "#183251", True)
        dtxt, dcolor = _kpi_delta(k)
        if dtxt:
            body += _tb(bx, by + 94, box_w, 26, 16, _esc(dtxt), dcolor)
    body += _tb(64, 662, 1152, 24, 15, "※ KPI は PPTX で編集できる文字。DashboardKit の実データ", "#718096")
    return (f"<!-- SLIDE: {_esc(title or 'KPI')} [D09] -->\n"
            f'<div class="slide" data-bg="#fafafa" style="background:#fafafa">\n{body}</div>\n<!-- /SLIDE -->\n\n')


def _table_slide(table, idx):
    """表1つを SlideKit の <table>（html_to_pptx の add_table が読む形）でスライド1枚に。[D09]。
    揃えは D5 と同じ: 明示 align 優先、無ければ数の列は右寄せ。文字は PPTX で編集できる。"""
    cols = _norm_table_cols(table.get("columns"))
    rows = table.get("rows") or []
    title = table.get("title") or f"表 {idx + 1}"
    ncol = len(cols)
    # 列ごとに「空でない値がすべて数か」→ 揃えの自動決定（D5 と同じ）
    numeric = []
    for ci in range(ncol):
        all_num, saw = True, False
        for row in rows:
            v = _table_cell(row, cols[ci], ci)
            if v in (None, ""):
                continue
            saw = True
            if _py_table_num(v) is None:
                all_num = False
                break
        numeric.append(saw and all_num)

    def align_of(ci):
        return cols[ci]["align"] or ("right" if numeric[ci] else "left")

    fs = 16
    pad = "padding:6px 10px"
    th_base = f"background:#eef3f8;color:#121212;font-weight:700;{pad};border-bottom:2px solid #21537f"
    td_base = f"color:#121212;{pad};border-bottom:1px solid #d4dde7"
    trs = ["<tr>" + "".join(
        f'<th style="{th_base};text-align:{align_of(ci)}">{_esc(cols[ci]["label"])}</th>'
        for ci in range(ncol)) + "</tr>"]
    for row in rows:
        cells = []
        for ci in range(ncol):
            v = _table_cell(row, cols[ci], ci)
            cells.append(f'<td style="{td_base};text-align:{align_of(ci)}">'
                         f'{"" if v in (None, "") else _esc(v)}</td>')
        trs.append("<tr>" + "".join(cells) + "</tr>")
    x, y, w = 64, 150, 1152
    row_h = max(34, int(fs * 1.5 + 12))   # 1行の高さの見積もり（guard の F1 と同じ）
    data_h = (len(rows) + 1) * row_h
    tbl = (f'<table data-x="{x}" data-y="{y}" data-w="{w}" data-h="{data_h}" '
           f'style="position:absolute;left:{x}px;top:{y}px;width:{w}px;'
           f'border-collapse:collapse;font-size:{fs}px;color:#121212">' + "".join(trs) + "</table>")
    body = _tb(64, 48, 1152, 44, 28, _esc(title), "#183251", True)
    body += tbl + "\n"
    body += _tb(64, 662, 1152, 24, 15, "※ 表は DashboardKit の実データ。数の列は右寄せ・文字は PPTX で編集できる", "#718096")
    return (f"<!-- SLIDE: {_esc(title)} [D09] -->\n"
            f'<div class="slide" data-bg="#fafafa" style="background:#fafafa;color:#121212">\n{body}</div>\n<!-- /SLIDE -->\n\n')


def _pptx_python() -> str:
    """python-pptx の入っている python3（kits-mcp の .venv には無い）。"""
    for c in (_shutil.which("python3"), "/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"):
        if c and _sp.run([c, "-c", "import pptx"], capture_output=True).returncode == 0:
            return c
    raise RuntimeError("python-pptx の入った python3 が見つからない（pip install python-pptx）")


def register_pptx(mcp):
    @mcp.tool()
    def dashboardkit_to_pptx(charts: list = None, out_path: str = "", title: str = "",
                             kpis: list = None, tables: list = None) -> dict:
        """dashboardkit_chart と同じ spec の配列を、SlideKit の型 [D09] で 1枚/グラフ の PPTX にする
        （SlideKit/html_to_pptx.py 経由・slide-guard 停止0 の基準）。GanttKit/ArchKit の *_to_pptx と同じ並び。
        charts=[{type, title, labels, series, unit?, note?, theme?, source?}, ...]（note はスライドの副題・source は下に「出典:」）。
        kpis=[{label, value, unit?, delta?, deltaUnit?, deltaLabel?, deltaGood?}, ...] を渡すと先頭に KPI 1枚（編集できる文字）。
        tables=[{title, columns, rows}, ...] を渡すと末尾に 表 1枚/表（SlideKit の表。数の列は右寄せ・列定義に align も可）。
        既存の charts だけの呼び方は変わらない。並びは KPI → グラフ → 表。
        題・注・凡例・KPI・表の文字は PPTX で編集でき、グラフは SVG のまま貼る（目盛りは画像側）。
        返り: path・bytes・slides・html_path（元のスライド HTML）・guard(停止/警告の数)。既存なら控え。"""
        if isinstance(charts, dict):
            charts = [charts]
        charts = charts or []
        kpis = kpis or []
        tables = tables or []
        if not charts and not kpis and not tables:
            raise ValueError("charts も kpis も tables も空")
        seed = title or (charts[0].get("title") if charts else "") or (tables[0].get("title") if tables else "") or "dashboard"
        base = re.sub(r"[^\w\-]+", "_", str(seed))[:40] or "dashboard"
        outp = _files.resolve(out_path) if out_path else _files.resolve(f"kits-mcp/out/{base}.pptx")
        html_path = str(outp.with_suffix(".slides.html"))
        slides, legends = [], 0
        if kpis:
            slides.append(_kpi_slide(kpis, title or "KPI"))
        for i, spec in enumerate(charts):
            spec = dict(spec or {})
            note = spec.pop("note", "")
            r = _render_chart(spec, f"kits-mcp/out/_dkpptx_{i}.svg", "svg")
            svg = _files.resolve(r["path"]).read_text(encoding="utf-8").split("?>", 1)[-1].strip()
            legend = POOL.ev("window.__dkLegend||[]") or []
            legends += len(legend)
            slides.append(_chart_slide(svg, spec.get("title") or spec.get("type") or f"グラフ {i+1}", note, legend, i,
                                       r.get("source")))
        for ti, t in enumerate(tables):
            slides.append(_table_slide(dict(t or {}), ti))
        html = _PPTX_HEAD % {"title": _esc(title or base)} + "".join(slides) + "</body>\n</html>\n"
        _files.backup_and_write(html_path, html)
        backup = None
        if outp.exists():
            backup = _files.backup_and_write(str(outp), outp.read_bytes()).get("backup")
        py = _pptx_python()
        proc = _sp.run([py, str(_files.resolve(SLIDEKIT) / "html_to_pptx.py"), html_path, "-o", str(outp)],
                       capture_output=True, text=True, timeout=600, cwd=str(_files.resolve(SLIDEKIT)))
        log = (proc.stdout + proc.stderr)
        if proc.returncode != 0 or not outp.exists():
            raise RuntimeError("html_to_pptx 失敗: " + log[-600:])
        stop = sum(1 for ln in log.splitlines() if "🚨" in ln and "slide-guard" in ln)
        warn = sum(1 for ln in log.splitlines() if "⚠" in ln and "slide-guard" in ln)
        return {"path": str(outp), "bytes": outp.stat().st_size, "backup": backup, "slides": len(slides),
                "html_path": html_path, "legend_items": legends, "guard": {"stop": stop, "warn": warn}}

    @mcp.tool()
    def dashboardkit_slide_block(spec: dict, x: int = 64, y: int = 190, w: int = 1152, h: int = 450,
                                 legend: bool = True, legend_font: int = 20, out_path: str = "") -> dict:
        """dashboardkit_chart と同じ spec のグラフを、作っている SlideKit のスライドへそのまま貼れる HTML の部品にする（2026-11-19）。
        返りの html を <div class="slide"> の中に貼るだけでよい。中身は ①凡例（.tb＝PPTX で編集できる文字・色はカタログ色）
        ②SVG を data-x/y/w/h 付きの div で包んだもの（PPTX で図形と文字のまま）。x,y,w,h はスライド上の枠（px・1280×720）。
        グラフは縦横比を保って枠に収め、横は中央。凡例は枠の上端に1行（legend=False で出さない・その分グラフが広がる）。
        題・リード・出典は入れない（スライドの .tb で書く）。dashboardkit_to_pptx（1グラフ1枚の別デッキ）と違い、手元のデッキに混ぜる用。
        返り: html・box{x,y,w,h}（グラフの実際の位置）・legend[{name,color}]・svg_path・advice（型の注意）・html_path（部品だけの見本）。"""
        spec = dict(spec or {})
        r = _render_chart(spec, out_path.rsplit(".", 1)[0] + ".svg" if out_path else "", "svg")
        svg = _files.resolve(r["path"]).read_text(encoding="utf-8").split("?>", 1)[-1].strip()
        items = [it for it in (POOL.ev("window.__dkLegend||[]") or []) if str(it.get("name") or "").strip()]
        parts = []
        lg_h = 0
        if legend and items:
            lg_h = round(legend_font * 1.6)
            lx = x
            for it in items[:8]:
                name = str(it.get("name")).strip()
                wpx = min(360, round(len(name) * legend_font * 1.05 + legend_font * 2.2))
                parts.append(_tb(lx, y, wpx, lg_h, legend_font, "● " + _esc(name), _slide_color(it.get("color")), True))
                lx += wpx + 16
            lg_h += 8
        m = re.search(r'viewBox="\s*([\d.\-]+)\s+([\d.\-]+)\s+([\d.]+)\s+([\d.]+)', svg)
        vw, vh = (float(m.group(3)), float(m.group(4))) if m else (900.0, 300.0)
        fh = max(40, h - lg_h)
        sc = min(w / vw, fh / vh)
        cw, ch = round(vw * sc), round(vh * sc)
        cx, cy = x + (w - cw) // 2, y + lg_h
        head, rest = svg.split(">", 1)
        head = re.sub(r'\s(width|height)="[^"]*"', "", head)
        if "aria-label" not in head:
            head += ' aria-label="%s"' % _esc(spec.get("title") or spec.get("type") or "グラフ").replace('"', "")
        svg = head.replace("<svg", '<svg width="100%" height="100%"', 1) + ">" + rest
        parts.append(f'  <div data-x="{cx}" data-y="{cy}" data-w="{cw}" data-h="{ch}" '
                     f'style="position:absolute;left:{cx}px;top:{cy}px;width:{cw}px;height:{ch}px">{svg}</div>\n')
        html = "".join(parts)
        prev = (_PPTX_HEAD % {"title": "slide block"}) + \
            '<div class="slide" data-bg="#fafafa" style="background:#fafafa">\n' + html + "</div>\n</body>\n</html>\n"
        hp = out_path if (out_path and out_path.endswith(".html")) else r["path"].rsplit(".", 1)[0] + ".block.html"
        wr = _files.backup_and_write(hp, prev)
        adv = list(r.get("advice") or [])
        return {"html": html, "box": {"x": cx, "y": cy, "w": cw, "h": ch}, "legend": items,
                "svg_path": r["path"], "advice": adv, "html_path": wr["path"]}


_register_base = register


def register(mcp):  # noqa: F811  既存の register に to_pptx を足す（呼び出し側は変えない）
    _register_base(mcp)
    register_pptx(mcp)

