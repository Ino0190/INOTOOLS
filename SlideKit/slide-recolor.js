/* SlideKit の「絵の色」（2026-12-19）。slide-edit.js が編集画面で読み込む。
 * 絵（座標つき div の中のインラインSVG。BezierKit・CadKit の絵など）を1つ選ぶと、左下に「絵の色」が出る。
 *   - この絵で使っている色の一覧: 新しい色を決めてから、変えたい色をクリックすると、その色を絵の中で全部変える
 *   - 「クリックした所だけ」: 絵の中をクリックすると、その図形の色だけを変える。BezierKit のピクトグラムの人なら1人分（白いすき間は残す）
 * 色を変えると、BezierKit の作業データ（<metadata id="bezierkit">）の同じ色・同じ図形も直す。「BezierKitで編集」で開いても色はそのまま。
 * ⌘Z で戻せる（slide-edit.js の Undo に積む）。PPTX にした時も変えた色で出る。
 */
(function () {
  if (window.__skRecolor) return; window.__skRecolor = true;
  var API = function () { return window.SlideEditAPI; };
  var COLOR_ATTRS = ['fill', 'stroke', 'stop-color', 'flood-color'];
  // スライドの色表（slide-contract-detail.md・カタログ）にある色。ここに無い色も選べるが、色表に無いと知らせる
  var SLIDE_COLORS = ['#162a42', '#21537f', '#9fc0dd', '#eef3f8', '#d4dde7', '#c62828', '#e8821a', '#5e5e5e', '#121212', '#ffffff'];
  var newColor = '#21537f', pick = false, panel = null, cur = null;

  function hex(c) {
    if (!c) return null; c = String(c).trim().toLowerCase();
    if (/^#[0-9a-f]{6}$/.test(c)) return c;
    if (/^#[0-9a-f]{3}$/.test(c)) return '#' + c[1] + c[1] + c[2] + c[2] + c[3] + c[3];
    var m = /^rgba?\(\s*(\d+)[ ,]+(\d+)[ ,]+(\d+)/.exec(c);
    if (m) return '#' + [m[1], m[2], m[3]].map(function (v) { return ('0' + (+v).toString(16)).slice(-2); }).join('');
    if (c === 'white') return '#ffffff'; if (c === 'black') return '#000000';
    return null;
  }
  function artOf(el) { return el && el.querySelector && el.querySelector(':scope > svg') ? el : null; }
  function svgOf(div) { return div.querySelector(':scope > svg'); }
  function metaOf(svg) { var m = svg.querySelector('metadata#bezierkit'); if (!m) return null; try { return { el: m, data: JSON.parse(m.textContent) }; } catch (_) { return null; } }
  function drawn(svg) { return Array.prototype.filter.call(svg.querySelectorAll('*'), function (n) { return !n.closest('metadata'); }); }
  // 要素の色（属性と style の両方）を読む・書き換える
  function eachColor(n, fn) {
    COLOR_ATTRS.forEach(function (a) { var v = n.getAttribute(a); var h = hex(v); if (h) fn(h, function (to) { n.setAttribute(a, to); }); });
    var st = n.getAttribute('style');
    if (st) COLOR_ATTRS.forEach(function (a) {
      var re = new RegExp('(^|;)\\s*' + a + '\\s*:\\s*([^;]+)', 'i'), m = re.exec(st); if (!m) return; var h = hex(m[2]); if (!h) return;
      fn(h, function (to) { n.setAttribute('style', n.getAttribute('style').replace(re, function (all, p1) { return p1 + a + ':' + to; })); });
    });
  }
  function colorsIn(svg) {
    var cnt = {}; drawn(svg).forEach(function (n) { eachColor(n, function (h) { cnt[h] = (cnt[h] || 0) + 1; }); });
    return Object.keys(cnt).sort(function (a, b) { return cnt[b] - cnt[a]; }).map(function (h) { return { hex: h, n: cnt[h] }; });
  }
  // 作業データの中の色の文字を、深くたどって置き換える（色の欄だけに出てくる #rrggbb の形）
  function deepReplace(o, from, to) {
    var n = 0;
    (function walk(v, set) {
      if (typeof v === 'string') { if (hex(v) === from) { set(to); n++; } return; }
      if (Array.isArray(v)) { v.forEach(function (x, i) { walk(x, function (y) { v[i] = y; }); }); return; }
      if (v && typeof v === 'object') Object.keys(v).forEach(function (k) { walk(v[k], function (y) { v[k] = y; }); });
    })(o, function () {});
    return n;
  }
  function saveMeta(meta) { if (meta) meta.el.textContent = JSON.stringify(meta.data); }
  function record(div) { var a = API(); if (a && a.pushAttr) a.pushAttr([div]); }

  // 色を全部変える
  function replaceAll(div, from, to) {
    from = hex(from); to = hex(to); if (!from || !to || from === to) return 0;
    var svg = svgOf(div); record(div); var n = 0;
    drawn(svg).forEach(function (el) { eachColor(el, function (h, set) { if (h === from) { set(to); n++; } }); });
    var meta = metaOf(svg); if (meta) { deepReplace(meta.data.paths || meta.data, from, to); saveMeta(meta); }
    return n;
  }
  // クリックした所だけ変える。BezierKit の図形の番号（data-bk-pid）があれば、ピクトグラムの人は1人分（同じ色の部品だけ）
  function replacePart(div, target, to) {
    to = hex(to); var svg = svgOf(div); if (!to || !svg) return 0;
    var hit = target.closest ? target.closest('[data-bk-pid]') : null;
    var els = [], from = null, meta = metaOf(svg), pids = null;
    var first = hit || target;
    // 押した図形の色: 塗りがあれば塗り、無ければ線（グループなら中の最初の図形）
    var probe = [first].concat(Array.prototype.slice.call(first.querySelectorAll('*')));
    for (var i = 0; i < probe.length && !from; i++) { var f0 = hex(probe[i].getAttribute('fill')), s0 = hex(probe[i].getAttribute('stroke')); from = f0 || s0 || null; }
    if (!from || from === to) return 0;
    if (hit && meta) {
      var pid = +hit.getAttribute('data-bk-pid'), paths = meta.data.paths || [];
      var p = paths.filter(function (q) { return q.id === pid; })[0];
      pids = {}; if (p && p.pictFig) paths.forEach(function (q) { if (q.pictFig === p.pictFig) pids[q.id] = 1; }); else pids[pid] = 1;
      els = Array.prototype.filter.call(svg.querySelectorAll('[data-bk-pid]'), function (n) { return pids[+n.getAttribute('data-bk-pid')]; });
    } else els = [first];
    record(div); var n = 0;
    els.forEach(function (e) {
      [e].concat(Array.prototype.slice.call(e.querySelectorAll('*'))).forEach(function (x) {
        eachColor(x, function (h, set) { if (h === from) { set(to); n++; } });
        // 線の矢じり（marker）も同じ色なら変える
        ['marker-start', 'marker-end', 'marker-mid'].forEach(function (a) {
          var m = /url\(\s*#([^)\s]+)\s*\)/.exec(x.getAttribute(a) || ''); if (!m) return;
          var mk = svg.querySelector('#' + (window.CSS && CSS.escape ? CSS.escape(m[1]) : m[1])); if (!mk) return;
          Array.prototype.forEach.call(mk.querySelectorAll('*'), function (y) { eachColor(y, function (h, set) { if (h === from) set(to); }); });
        });
      });
    });
    if (meta && pids) { (meta.data.paths || []).forEach(function (q) { if (pids[q.id]) deepReplace(q, from, to); }); saveMeta(meta); }
    return n;
  }

  // ---- 画面 ----
  function build() {
    if (panel) return panel;
    panel = document.createElement('div'); panel.id = 'skRecolor'; panel.className = 'seui';
    panel.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483000;background:#fff;color:#121212;border:1px solid #c9d3de;border-radius:8px;padding:8px 10px;font:12px/1.5 "Meiryo UI","Yu Gothic",sans-serif;box-shadow:0 4px 16px rgba(0,0,0,.18);display:none;max-width:440px';
    panel.innerHTML = '<div style="font-weight:700;margin-bottom:4px">絵の色</div>'
      + '<div style="color:#555">新しい色 <input id="skRcNew" type="color" value="' + newColor + '" style="width:34px;height:22px;vertical-align:middle;border:none;padding:0">'
      + ' <span id="skRcChips"></span></div><div id="skRcNote" style="color:#a05a00;font-size:11px;display:none">スライドの色表に無い色です（PPTX にはこの色のまま出ます）</div>'
      + '<div style="color:#555;margin-top:6px">変える色をクリック（絵の中のその色を全部変える）</div><div id="skRcUsed" style="display:flex;flex-wrap:wrap;gap:4px;margin-top:2px"></div>'
      + '<label style="display:block;margin-top:6px;cursor:pointer"><input id="skRcPick" type="checkbox"> 絵の中をクリックして、その所だけ変える（ピクトグラムの人は1人分）</label>';
    document.body.appendChild(panel);
    var chips = panel.querySelector('#skRcChips');
    SLIDE_COLORS.forEach(function (c) {
      var b = document.createElement('button'); b.type = 'button'; b.title = c; b.setAttribute('data-rc-chip', c);
      b.style.cssText = 'width:18px;height:18px;border:1px solid #aab;border-radius:3px;margin:0 2px;vertical-align:middle;cursor:pointer;background:' + c;
      b.onclick = function () { setNew(c); }; chips.appendChild(b);
    });
    panel.querySelector('#skRcNew').addEventListener('input', function () { setNew(this.value); });
    panel.querySelector('#skRcPick').addEventListener('change', function () { pick = this.checked; });
    return panel;
  }
  function setNew(c) { newColor = hex(c) || newColor; var i = panel.querySelector('#skRcNew'); if (i) i.value = newColor;
    var nt = panel.querySelector('#skRcNote'); if (nt) nt.style.display = SLIDE_COLORS.indexOf(newColor) < 0 ? 'block' : 'none';
    Array.prototype.forEach.call(panel.querySelectorAll('[data-rc-chip]'), function (b) { b.style.outline = b.getAttribute('data-rc-chip') === newColor ? '2px solid #e8821a' : ''; }); }
  function renderUsed() {
    var box = panel.querySelector('#skRcUsed'); box.innerHTML = ''; if (!cur) return;
    colorsIn(svgOf(cur)).slice(0, 16).forEach(function (c) {
      var b = document.createElement('button'); b.type = 'button'; b.setAttribute('data-rc-used', c.hex);
      b.title = c.hex + '（' + c.n + 'か所）→ 新しい色にする';
      b.style.cssText = 'display:inline-flex;align-items:center;gap:4px;border:1px solid #c9d3de;border-radius:4px;background:#fff;padding:1px 5px;cursor:pointer;font:11px sans-serif;color:#333';
      b.innerHTML = '<span style="width:14px;height:14px;border:1px solid #889;border-radius:2px;background:' + c.hex + '"></span>' + c.hex;
      b.onclick = function () { var n = replaceAll(cur, c.hex, newColor); flash(n ? c.hex + ' を ' + newColor + ' にした（' + n + 'か所・⌘Zで戻せる）' : 'もうその色'); renderUsed(); };
      box.appendChild(b);
    });
  }
  function flash(t) { var a = API(); if (a && a.flash) a.flash(t); }
  function refresh() {
    var a = API(); build();
    var s = a && a.editing() ? a.sels() : [];
    cur = s.length === 1 ? artOf(s[0]) : null;
    panel.style.display = cur ? 'block' : 'none';
    if (cur) renderUsed(); else { pick = false; var c = panel.querySelector('#skRcPick'); if (c) c.checked = false; }
  }
  // 選び直しは slide-edit.js が知らせない＝押した後・キーの後に見直す
  ['pointerup', 'keyup'].forEach(function (t) { document.addEventListener(t, function (e) { if (panel && panel.contains(e.target)) return; setTimeout(refresh, 0); }, true); });
  // 「その所だけ」: 選んだ絵の中を押した時は、slide-edit.js のつかむ・選ぶ動きより先に受けて止める
  function onDown(e) {
    if (!pick || !cur || !cur.contains(e.target) || e.target === cur) return;
    e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
    if (e.type !== 'pointerdown') return;
    var n = replacePart(cur, e.target, newColor);
    flash(n ? 'クリックした所の色を ' + newColor + ' にした（⌘Zで戻せる）' : 'その所はもう ' + newColor);
    renderUsed();
  }
  ['pointerdown', 'mousedown', 'click'].forEach(function (t) { window.addEventListener(t, onDown, true); });
  window.SKRecolor = { colorsIn: colorsIn, replaceAll: replaceAll, replacePart: replacePart, refresh: refresh, setNew: setNew, setPick: function (v) { pick = !!v; } };
})();
