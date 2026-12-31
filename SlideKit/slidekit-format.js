// slidekit-format.js — SlideKit v2 フォーマット描画エンジン
// スライドのパレット・見出しの変更と、背景の明暗判定を行う。
// ビルドなし・file:// でも動く素のスクリプト。defs 未ロードでも読み込み自体は失敗しない。
(function(){
  'use strict';

  // ---- defs 参照ヘルパ ----
  function defs(){ return window.SLIDEKIT_DEFS || null; }

  // 輝度しきい値: defs.darkThreshold を参照（defs 欠落時は v1 と同じ 0.5 にフォールバック）
  function darkThreshold(){
    var d = defs();
    return (d && typeof d.darkThreshold === 'number') ? d.darkThreshold : 0.5;
  }

  // ---- 暗色スライド判定 ----
  // v1 slide-present.js 版（最も広い実装: rgb()/rgba() ・computedStyle フォールバック対応）を採用し、
  // slide-edit.js 版が持っていた 3/8桁 hex の展開もマージ（設計書 関数1 の契約どおり）。
  // 事後条件: data-bg-gradient あり → true / 背景色の輝度 < darkThreshold → true / それ以外 false。
  // slideEl への副作用なし。
  function isDarkSlide(slideEl){
    if (!slideEl || !slideEl.getAttribute) return false;
    if (slideEl.getAttribute('data-bg-gradient')) return true;
    var bg = slideEl.getAttribute('data-bg');
    if (!bg && typeof getComputedStyle === 'function') {
      try { bg = getComputedStyle(slideEl).backgroundColor; } catch(_){ bg = null; }
    }
    if (!bg) return false;
    var lum = null;
    // (1) data-bg 形式の hex（3/6/8桁のみ厳密照合。4/5/7桁等の不正値は不一致 → false 側へ）。
    //     3桁は #abc → #aabbcc に展開、8桁は先頭6桁（RGB）を使う
    var mExact = bg.match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/);
    if (mExact) {
      var hx = mExact[1];
      var h = (hx.length === 3) ? (hx[0]+hx[0]+hx[1]+hx[1]+hx[2]+hx[2]) : hx.slice(0, 6);
      var r = parseInt(h.slice(0,2),16), g = parseInt(h.slice(2,4),16), b = parseInt(h.slice(4,6),16);
      lum = (0.299*r + 0.587*g + 0.114*b) / 255;
    }
    // (2) 6桁 hex を含む文字列（v1 slide-present.js と同じ緩い照合。computedStyle 経由等）
    if (lum === null) {
      var m6 = bg.match(/#([0-9a-fA-F]{6})/);
      if (m6) {
        var r6 = parseInt(m6[1].slice(0,2),16), g6 = parseInt(m6[1].slice(2,4),16), b6 = parseInt(m6[1].slice(4,6),16);
        lum = (0.299*r6 + 0.587*g6 + 0.114*b6) / 255;
      }
    }
    // (3) rgb() / rgba() 表記（computedStyle の返り値はこの形式）
    if (lum === null) {
      var mRgb = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (mRgb) {
        lum = (0.299*(+mRgb[1]) + 0.587*(+mRgb[2]) + 0.114*(+mRgb[3])) / 255;
      }
    }
    if (lum === null) return false; // パース不能 → 明色扱い（v1 と同じ）
    return lum < darkThreshold();
  }

  // ---- パレット一括置換 ----
  // v1 slide-edit.js の applyPaletteSwap / revertPaletteSwap を移設 (Task 3.4)。
  // 置換ロジック (data-color / data-fill / style 内 hex・rgb() / 表セル th,td) は v1 と同一。
  // v1 との責務分担の違い (設計書どおり):
  //   - undo 統合 (pushAttr) と dirty フラグは呼び出し側 (slide-edit.js) の責務のまま
  //     → 呼び出し側は戻り値 snapshot.records の el を使って pushAttr できる
  //   - 「置換対象なし」の通知 (v1 は alert) も呼び出し側の責務 → 対象なしは null を返す

  // hex → 'rgb(r, g, b)' 文字列 (v1 hexToRgbStr と同一。#abc は #aabbcc に展開)。
  // パース不能 (# 無し・16進でない) は null。
  function hexToRgbStr(hex){
    if (!hex || hex[0] !== '#') return null;
    var h = hex.length === 4 ? (hex[1]+hex[1]+hex[2]+hex[2]+hex[3]+hex[3]) : hex.slice(1, 7);
    var r = parseInt(h.slice(0,2),16), g = parseInt(h.slice(2,4),16), b = parseInt(h.slice(4,6),16);
    if (isNaN(r) || isNaN(g) || isNaN(b)) return null;
    return 'rgb(' + r + ', ' + g + ', ' + b + ')';
  }

  // 正規表現メタ文字のエスケープ (v1 のインライン式を関数化。挙動同一)
  function escRe(s){ return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

  // 事前条件: map は { 旧hex: 新hex } (大文字小文字は吸収)。
  // 事後条件: document 内の該当要素の data-color / data-fill / style (hex・rgb() 両表記) を書換。
  //   戻り値は復元用スナップショット { records: [{el, color, fill, style}] }。対象なしは null。
  function applyPalette(map){
    // 色マップは大文字/小文字を吸収
    var norm = {};
    for (var k in map) { norm[k.toLowerCase()] = String(map[k]).toLowerCase(); }
    // 影響を受けるすべての要素を収集 (data-color / data-fill / style を持つもの)
    var affected = new Set();
    document.querySelectorAll('[data-color],[data-fill],[style]').forEach(function(el){
      var dc = (el.getAttribute('data-color') || '').toLowerCase();
      var df = (el.getAttribute('data-fill') || '').toLowerCase();
      var st = (el.getAttribute('style') || '').toLowerCase();
      if (dc in norm) affected.add(el);
      if (df in norm) affected.add(el);
      for (var key in norm) {
        if (st.indexOf(key) >= 0) { affected.add(el); break; }
        // rgb 表記もチェック
        var rgb = hexToRgbStr(key);
        if (rgb && st.indexOf(rgb) >= 0) { affected.add(el); break; }
      }
    });
    // 表セル(th/td)も個別対象 (親tableは対象、子セルは style で書き換えが必要)
    document.querySelectorAll('table th,table td').forEach(function(c){
      var st = (c.getAttribute('style') || '').toLowerCase();
      for (var key in norm) {
        if (st.indexOf(key) >= 0) { affected.add(c); break; }
        var rgb = hexToRgbStr(key);
        if (rgb && st.indexOf(rgb) >= 0) { affected.add(c); break; }
      }
    });
    if (!affected.size) return null; // v1 は alert('置換対象なし')。通知は呼び出し側の責務
    var affArr = Array.from(affected);
    // 「なし」に戻した時の復元用に、変換前の色属性を保存 (v1 paletteSnapshot と同形式)
    var snapshot = { records: affArr.map(function(el){ return {
      el: el,
      color: el.getAttribute('data-color'),
      fill: el.getAttribute('data-fill'),
      style: el.getAttribute('style')
    }; }) };
    // 書き換え (v1 と同一ロジック)
    affected.forEach(function(el){
      // data-color
      var dc = (el.getAttribute('data-color') || '').toLowerCase();
      if (dc in norm) el.setAttribute('data-color', norm[dc]);
      // data-fill
      var df = (el.getAttribute('data-fill') || '').toLowerCase();
      if (df in norm) el.setAttribute('data-fill', norm[df]);
      // style
      var st = el.getAttribute('style');
      if (st) {
        for (var key in norm) {
          var v = norm[key];
          // hex 表記
          st = st.replace(new RegExp(escRe(key), 'gi'), v);
          // rgb() 表記 (v1 準拠: エスケープ後に空白を \s* 化してスペース揺れを吸収)
          var rgbOld = hexToRgbStr(key), rgbNew = hexToRgbStr(v);
          if (rgbOld && rgbNew) {
            st = st.replace(new RegExp(escRe(rgbOld).replace(/\s/g, '\\s*'), 'gi'), rgbNew);
          }
        }
        el.setAttribute('style', st);
      }
    });
    return snapshot;
  }

  // パレット変換を巻き戻す (「なし」に戻す時)。
  // 事前条件: snapshot は applyPalette の戻り値。
  // 事後条件: 各 record の el が接続中なら変換前の属性値に復元 (null は removeAttribute)。
  //   undo 統合 (v1 は復元前に pushAttr(els)) は呼び出し側の責務。
  function revertPalette(snapshot){
    if (!snapshot || !snapshot.records) return;
    snapshot.records.forEach(function(r){
      if (!r.el || !r.el.isConnected) return;
      // 変換前の値に戻す (null は removeAttribute)
      if (r.color != null) r.el.setAttribute('data-color', r.color); else r.el.removeAttribute('data-color');
      if (r.fill != null) r.el.setAttribute('data-fill', r.fill); else r.el.removeAttribute('data-fill');
      if (r.style != null) r.el.setAttribute('style', r.style); else r.el.removeAttribute('style');
    });
  }

  // ---- 公開 API ----
  // バッジを使わない体裁を型として持つ（2026-09-08）。バッジの丸ピルを消し、タイトルを上げ、
  // タイトル直下に線を引き、リード文を線の下へ送る。data属性とinline styleは常に同値にする。
  // 冪等: すでに線がある（badge無し）スライドは何もしない。表紙（data-bg-gradient）は対象外。
  // 事後条件: 変換したスライド数を返す。呼び出し側でundoスナップショットを取ること。
  function applyHeaderStyle(slideEl, rule){
    if (!slideEl || !rule) return 0;
    if (slideEl.getAttribute('data-bg-gradient')) return 0;      // 表紙・扉は触らない
    var LINE_MARK = 'data-sk-headline';
    if (slideEl.querySelector('[' + LINE_MARK + ']')) return 0;  // 変換済み
    var set = function(el, k, v){ el.setAttribute('data-' + k, v); el.style[k === 'y' ? 'top' : (k === 'x' ? 'left' : (k === 'w' ? 'width' : 'height'))] = v + 'px'; };
    // タイトル = 最上部にある .tb（data-y が最小・幅が広いもの）
    var tbs = Array.prototype.slice.call(slideEl.querySelectorAll(':scope > .tb[data-x][data-y]'));
    if (!tbs.length) return 0;
    tbs.sort(function(a, b){ return (+a.getAttribute('data-y')) - (+b.getAttribute('data-y')); });
    var title = null, lead = null;
    for (var i = 0; i < tbs.length; i++) {
      var w = +tbs[i].getAttribute('data-w') || 0;
      if (w >= 800) { title = tbs[i]; break; }
    }
    if (!title) return 0;
    // バッジ（丸ピル）を消す: タイトルより上にある小さめの .rect（中に .tb を持つ）
    var ty = +title.getAttribute('data-y');
    Array.prototype.slice.call(slideEl.querySelectorAll(':scope > .rect[data-x][data-y]')).forEach(function(r){
      var ry = +r.getAttribute('data-y'), rw = +r.getAttribute('data-w') || 0, rh = +r.getAttribute('data-h') || 0;
      if (ry < ty && rw <= 320 && rh <= 48 && r.querySelector('.tb')) r.remove();
    });
    // タイトルを上へ・字送りを整える
    set(title, 'y', rule.titleY);
    if (rule.titleH) set(title, 'h', rule.titleH);
    if (rule.titleFs) { title.setAttribute('data-font-size', rule.titleFs); title.style.fontSize = rule.titleFs + 'px'; }
    // リード文（タイトルの次にある .tb で、線より下へ送るもの）
    var after = tbs.filter(function(el){ return el !== title && (+el.getAttribute('data-y')) > ty; });
    if (after.length) {
      var cand = after[0];
      if ((+cand.getAttribute('data-y')) < 210) lead = cand;   // 見出し直下の説明文だけ動かす
    }
    if (lead && rule.leadY) set(lead, 'y', rule.leadY);
    // 線を引く（タイトル直下）
    var y = rule.lineY, x = +title.getAttribute('data-x') || 64, w = +title.getAttribute('data-w') || 1152, h = rule.lineH || 2;
    var line = document.createElement('div');
    line.className = 'rect';
    line.setAttribute(LINE_MARK, '1');
    line.setAttribute('data-x', x); line.setAttribute('data-y', y);
    line.setAttribute('data-w', w); line.setAttribute('data-h', h);
    line.setAttribute('data-fill', rule.lineColor); line.setAttribute('data-shape', 'line');
    line.style.cssText = 'left:' + x + 'px;top:' + y + 'px;width:' + w + 'px;height:' + h + 'px;background:' + rule.lineColor;
    title.insertAdjacentElement('afterend', line);
    return 1;
  }
  window.SlideKitFormat = {
    isDarkSlide: isDarkSlide,
    applyHeaderStyle: applyHeaderStyle,
    applyPalette: applyPalette,
    revertPalette: revertPalette
  };
})();
