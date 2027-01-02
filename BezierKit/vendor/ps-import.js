/* ps-import.js -- Illustrator 3〜8 (PostScript形式) / EPS の読み込み部品
 * 依存なし。ブラウザでは window.BKPostScript、Node では module.exports。
 *   BKPostScript.sniff(arrayBufferOrString) -> 'ai-ps'|'eps'|'eps-binary'|'pdf'|null
 *   BKPostScript.parse(arrayBufferOrString) -> {kind,width,height,origin,shapes,texts,layers,warnings}
 *                                            または {kind:'pdf-inside', pdfBytes:Uint8Array, warnings}
 * 座標は左上原点・y下向き・1pt=1px。BoundingBox（HiRes優先）の左上が (0,0)。
 */
(function (root) {
  'use strict';

  // ===================================================================== 共通
  function toU8(x) {
    if (typeof x === 'string') return null;
    if (x instanceof ArrayBuffer) return new Uint8Array(x);
    if (x && ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength);
    throw new Error('ArrayBuffer か文字列を渡してください');
  }
  function latin1(u8, a, b) {
    a = a || 0; b = b == null ? u8.length : b;
    var out = [], CH = 8192;
    for (var i = a; i < b; i += CH) out.push(String.fromCharCode.apply(null, u8.subarray(i, Math.min(b, i + CH))));
    return out.join('');
  }
  function rd32(u8, o) { return (u8[o] | (u8[o + 1] << 8) | (u8[o + 2] << 16) | (u8[o + 3] << 24)) >>> 0; }
  function hex2(v) { v = Math.round(v); v = v < 0 ? 0 : v > 255 ? 255 : v; return (v < 16 ? '0' : '') + v.toString(16); }
  function rgbHex(r, g, b) { return '#' + hex2(r * 255) + hex2(g * 255) + hex2(b * 255); }
  function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }
  // BezierKit の cmykToHex と同じ式（0-100）
  function cmykToHex(v) {
    var c = Math.max(0, Math.min(100, v[0])) / 100, m = Math.max(0, Math.min(100, v[1])) / 100,
      y = Math.max(0, Math.min(100, v[2])) / 100, k = Math.max(0, Math.min(100, v[3])) / 100;
    return '#' + hex2(255 * (1 - c) * (1 - k)) + hex2(255 * (1 - m) * (1 - k)) + hex2(255 * (1 - y) * (1 - k));
  }
  function r4(v) { return Math.round(v * 10000) / 10000; }
  function solidCmyk(c, m, y, k) { // 0-1
    var v = [r4(c * 100), r4(m * 100), r4(y * 100), r4(k * 100)];
    return { type: 'solid', hex: cmykToHex(v), cmyk: v };
  }
  function solidRgb(r, g, b) { return { type: 'solid', hex: rgbHex(r, g, b) }; }
  function solidGray(g) { // g: 明るさ 0=黒 1=白
    g = clamp01(g);
    return { type: 'solid', hex: rgbHex(g, g, g), cmyk: [0, 0, 0, r4((1 - g) * 100)] };
  }
  function solidSpot(c, m, y, k, name, tint) { // tint 0-1 (1=100%)
    tint = clamp01(tint);
    var v = [r4(c * tint * 100), r4(m * tint * 100), r4(y * tint * 100), r4(k * tint * 100)];
    return { type: 'solid', hex: cmykToHex(v), cmyk: v, spot: name };
  }
  function decodeText(raw) {
    var hi = false, i;
    for (i = 0; i < raw.length; i++) if (raw.charCodeAt(i) > 127) { hi = true; break; }
    if (!hi) return raw;
    try {
      if (typeof TextDecoder !== 'undefined') {
        var u = new Uint8Array(raw.length);
        for (i = 0; i < raw.length; i++) u[i] = raw.charCodeAt(i) & 255;
        var s = new TextDecoder('shift_jis').decode(u);
        if (s.indexOf('\ufffd') < 0) return s;
      }
    } catch (e) { /* 次へ */ }
    return raw;
  }

  // ===================================================================== 字句解析
  function Scanner(s, i) { this.s = s; this.i = i || 0; }
  var NUM_RE = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/, RADIX_RE = /^(\d+)#([0-9a-zA-Z]+)$/;
  function isDelim(c) { // 空白・区切り文字
    return c <= 32 || c === 40 || c === 41 || c === 60 || c === 62 || c === 91 || c === 93 || c === 123 || c === 125 || c === 47 || c === 37;
  }
  function a85(s) {
    var out = [], tuple = [], i, c, n = 0;
    s = s.replace(/\s+/g, '');
    function flush(cnt) {
      var v = 0, k;
      for (k = 0; k < 5; k++) v = v * 85 + (k < cnt ? tuple[k] : 84);
      var b = [(v >>> 24) & 255, (v >>> 16) & 255, (v >>> 8) & 255, v & 255];
      for (k = 0; k < cnt - 1; k++) out.push(String.fromCharCode(b[k]));
    }
    for (i = 0; i < s.length; i++) {
      c = s.charCodeAt(i);
      if (c === 122 && n === 0) { out.push('\0\0\0\0'); continue; }
      if (c < 33 || c > 117) continue;
      tuple[n++] = c - 33;
      if (n === 5) { flush(5); n = 0; }
    }
    if (n > 1) flush(n);
    return out.join('');
  }
  Scanner.prototype.next = function () {
    var s = this.s, n = s.length, i = this.i, c;
    for (;;) {
      while (i < n && s.charCodeAt(i) <= 32) i++;
      if (i >= n) { this.i = i; return null; }
      if (s.charCodeAt(i) === 37) { while (i < n && s.charCodeAt(i) !== 10) i++; continue; }
      break;
    }
    c = s.charAt(i);
    if (c === '(') {
      var depth = 1, buf = [], j = i + 1, ch;
      while (j < n && depth > 0) {
        ch = s.charAt(j);
        if (ch === '\\') {
          var e = s.charAt(j + 1);
          if (e >= '0' && e <= '7') {
            var o = e, q = j + 2;
            while (o.length < 3 && s.charAt(q) >= '0' && s.charAt(q) <= '7') { o += s.charAt(q); q++; }
            buf.push(String.fromCharCode(parseInt(o, 8) & 255)); j = q; continue;
          }
          var map = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f' };
          if (e === '\n') { j += 2; continue; }
          buf.push(map[e] !== undefined ? map[e] : e); j += 2; continue;
        }
        if (ch === '(') depth++;
        else if (ch === ')') { depth--; if (depth === 0) { j++; break; } }
        buf.push(ch); j++;
      }
      this.i = j; return { k: 'str', v: buf.join('') };
    }
    if (c === '<') {
      var c2 = s.charAt(i + 1);
      if (c2 === '<') { this.i = i + 2; return { k: 'mark', v: '<<' }; }
      if (c2 === '~') {
        var end = s.indexOf('~>', i + 2); if (end < 0) end = n;
        this.i = Math.min(n, end + 2); return { k: 'str', v: a85(s.slice(i + 2, end)) };
      }
      var e2 = s.indexOf('>', i + 1); if (e2 < 0) e2 = n;
      var h = s.slice(i + 1, e2).replace(/\s+/g, ''); if (h.length & 1) h += '0';
      var o2 = [], k;
      for (k = 0; k < h.length; k += 2) o2.push(String.fromCharCode(parseInt(h.substr(k, 2), 16) || 0));
      this.i = e2 + 1; return { k: 'str', v: o2.join('') };
    }
    if (c === '>') {
      if (s.charAt(i + 1) === '>') { this.i = i + 2; return { k: 'mark', v: '>>' }; }
      this.i = i + 1; return this.next();
    }
    if (c === '[' || c === ']' || c === '{' || c === '}') { this.i = i + 1; return { k: 'mark', v: c }; }
    if (c === ')') { this.i = i + 1; return this.next(); }
    var lit = false, imm = false, j2 = i;
    if (c === '/') {
      lit = true; j2 = i + 1;
      if (s.charAt(j2) === '/') { imm = true; j2++; }
    }
    var st = j2;
    while (j2 < n && !isDelim(s.charCodeAt(j2))) j2++;
    var tok = s.slice(st, j2);
    this.i = j2;
    if (imm) return { k: 'imm', v: tok };
    if (lit) return { k: 'lit', v: tok };
    if (NUM_RE.test(tok)) return { k: 'num', v: parseFloat(tok) };
    var m = RADIX_RE.exec(tok);
    if (m) { var rv = parseInt(m[2], parseInt(m[1], 10)); if (!isNaN(rv)) return { k: 'num', v: rv }; }
    if (tok === '') { this.i = j2 + 1; return this.next(); }
    return { k: 'name', v: tok };
  };

  // ===================================================================== パス部品
  function mkPt(x, y) { return { x: x, y: y, inX: x, inY: y, outX: x, outY: y }; }
  function pMove(path, x, y) { path.push({ pts: [mkPt(x, y)], closed: false }); }
  function pLine(path, x, y) {
    if (!path.length) { pMove(path, x, y); return; }
    path[path.length - 1].pts.push(mkPt(x, y));
  }
  function pCurve(path, x1, y1, x2, y2, x3, y3) {
    if (!path.length) pMove(path, x1, y1);
    var p = path[path.length - 1], q = p.pts[p.pts.length - 1];
    q.outX = x1; q.outY = y1;
    p.pts.push({ x: x3, y: y3, inX: x2, inY: y2, outX: x3, outY: y3 });
  }
  function near(a, b) { return Math.abs(a.x - b.x) < 1e-4 && Math.abs(a.y - b.y) < 1e-4; }
  function pClose(part) {
    part.closed = true;
    var p = part.pts;
    if (p.length > 1 && near(p[0], p[p.length - 1])) {
      p[0].inX = p[p.length - 1].inX; p[0].inY = p[p.length - 1].inY;
      p.pop();
    }
  }
  function clonePath(path) {
    return path.map(function (pt) {
      return { closed: pt.closed, pts: pt.pts.map(function (n) { return { x: n.x, y: n.y, inX: n.inX, inY: n.inY, outX: n.outX, outY: n.outY }; }) };
    });
  }
  function samePath(a, b) {
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i].pts.length !== b[i].pts.length || !!a[i].closed !== !!b[i].closed) return false;
      for (var j = 0; j < a[i].pts.length; j++) {
        var p = a[i].pts[j], q = b[i].pts[j];
        if (Math.abs(p.x - q.x) > 1e-4 || Math.abs(p.y - q.y) > 1e-4 || Math.abs(p.inX - q.inX) > 1e-4 || Math.abs(p.inY - q.inY) > 1e-4 ||
          Math.abs(p.outX - q.outX) > 1e-4 || Math.abs(p.outY - q.outY) > 1e-4) return false;
      }
    }
    return true;
  }
  function pathBox(parts) {
    var l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    parts.forEach(function (pt) {
      pt.pts.forEach(function (n) {
        [[n.x, n.y], [n.inX, n.inY], [n.outX, n.outY]].forEach(function (q) {
          if (q[0] < l) l = q[0]; if (q[0] > r) r = q[0]; if (q[1] < t) t = q[1]; if (q[1] > b) b = q[1];
        });
      });
    });
    return { l: l, t: t, r: r, b: b };
  }

  // ===================================================================== 出力ビルダー
  function Builder() {
    this.shapes = []; this.texts = []; this.layers = []; this.warns = {}; this.warnOrder = [];
    this.gid = 0; this.mergeFillStroke = false;
  }
  Builder.prototype.warn = function (msg) {
    if (this.warns[msg] === undefined) { this.warns[msg] = 0; this.warnOrder.push(msg); }
    this.warns[msg]++;
  };
  Builder.prototype.warnings = function () {
    var self = this;
    return this.warnOrder.map(function (m) { return self.warns[m] > 1 ? m + ' (' + self.warns[m] + '回)' : m; });
  };
  Builder.prototype.addShape = function (s) {
    if (this.mergeFillStroke && s.stroke && !s.fill && this.shapes.length) {
      var p = this.shapes[this.shapes.length - 1];
      if (p.fill && !p.stroke && !p.isClipMask && p.clip === s.clip && p.layer === s.layer && samePath(p.parts, s.parts)) {
        p.stroke = s.stroke; if (s.overprintStroke) p.overprintStroke = true;
        return p;
      }
    }
    this.shapes.push(s); return s;
  };
  Builder.prototype.finish = function (kind, bb, extra) {
    var shapes = this.shapes, texts = this.texts, i;
    if (!bb) {
      var l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
      shapes.forEach(function (s) { var x = pathBox(s.parts); if (x.l < l) l = x.l; if (x.r > r) r = x.r; if (x.t < t) t = x.t; if (x.b > b) b = x.b; });
      if (!isFinite(l)) { l = 0; t = 0; r = 100; b = 100; }
      bb = [l, t, r, b];
      this.warn('BoundingBox が無いので図形の外接枠から決めた');
    }
    var llx = bb[0], lly = bb[1], urx = bb[2], ury = bb[3];
    function fx(x) { return r4(x - llx); }
    function fy(y) { return r4(ury - y); }
    shapes.forEach(function (s) {
      s.parts.forEach(function (pt) {
        pt.pts.forEach(function (n) {
          n.x = fx(n.x); n.y = fy(n.y); n.inX = fx(n.inX); n.inY = fy(n.inY); n.outX = fx(n.outX); n.outY = fy(n.outY);
        });
      });
      var f = s.fill;
      if (f && (f.type === 'linear' || f.type === 'radial')) {
        if (f.type === 'linear') { var a = [f.x1, f.y1, f.x2, f.y2]; f.x1 = fx(a[0]); f.y1 = fy(a[1]); f.x2 = fx(a[2]); f.y2 = fy(a[3]); }
        else { f.cx = fx(f.cx); f.cy = fy(f.cy); f.r = r4(f.r); }
      }
    });
    texts.forEach(function (t) { t.x = fx(t.x); t.y = fy(t.y); });
    var out = {
      kind: kind, width: r4(urx - llx), height: r4(ury - lly), origin: [llx, lly],
      shapes: shapes, texts: texts, layers: this.layers.slice(), warnings: this.warnings()
    };
    if (extra) for (var k in extra) out[k] = extra[k];
    return out;
  };

  // ===================================================================== ヘッダ解析
  function headerInfo(text) {
    var info = { bb: null, hires: null };
    var endC = text.indexOf('%%EndComments');
    var head = text.slice(0, endC > 0 ? Math.min(endC, 60000) : 20000);
    function rect(re, src) {
      var m = re.exec(src);
      if (!m) return null;
      var v = [parseFloat(m[1]), parseFloat(m[2]), parseFloat(m[3]), parseFloat(m[4])];
      return v.every(isFinite) ? v : null;
    }
    var R = '[ \\t]*(-?[\\d.]+)[ \\t]+(-?[\\d.]+)[ \\t]+(-?[\\d.]+)[ \\t]+(-?[\\d.]+)';
    info.hires = rect(new RegExp('^%%HiResBoundingBox:' + R, 'm'), head);
    info.bb = rect(new RegExp('^%%BoundingBox:' + R, 'm'), head);
    if (!info.hires && !info.bb) { // (atend)
      var tail = text.slice(Math.max(0, text.length - 20000));
      info.hires = rect(new RegExp('^%%HiResBoundingBox:' + R, 'm'), tail);
      info.bb = rect(new RegExp('^%%BoundingBox:' + R, 'm'), tail);
    }
    info.head = head;
    return info;
  }

  // ===================================================================== AI ネイティブ形式
  function parseGradients(setup) {
    var grads = {}, re = /%AI5_BeginGradient:\s*\(((?:[^\n]*))\)\n([\s\S]*?)%AI5_EndGradient/g, m;
    while ((m = re.exec(setup))) {
      var name = m[1], body = m[2];
      var hm = /\(([^\n]*)\)\s+(\d+)\s+(\d+)\s+Bd/.exec(body);
      var stops = [];
      var lines = body.split('\n'), i;
      for (i = 0; i < lines.length; i++) {
        var li = lines[i], q = li.indexOf('%_BS');
        if (q < 0 || /^%/.test(li)) continue;
        var sc = new Scanner(li.slice(0, q), 0), nums = [], str = null, t;
        while ((t = sc.next())) { if (t.k === 'num') nums.push(t.v); else if (t.k === 'str') str = t.v; }
        stops.push({ nums: nums, str: str });
      }
      grads[name] = { radial: hm ? hm[2] === '1' : false, stops: stops };
    }
    return grads;
  }
  // RGB文書の特色: c m y k r g b ... tint。CMYKは濃度が反映済み、RGBは100%の色
  function spotRgb(v, name, tint) {
    tint = clamp01(tint);
    var m = function (x) { return 1 - (1 - x) * tint; };
    return { type: 'solid', hex: rgbHex(m(v[4]), m(v[5]), m(v[6])), cmyk: [r4(v[0] * 100), r4(v[1] * 100), r4(v[2] * 100), r4(v[3] * 100)], spot: decodeText(name) };
  }
  function stopColor(st) {
    var n = st.nums, k = n.length;
    if (k < 4) return { color: solidGray(1), pos: 0 };
    var ramp = n[k - 1], rest = n.slice(0, k - 3), c;
    if (st.str !== null && rest.length >= 8) c = spotRgb(rest, st.str, 1 - rest[7]);
    else if (st.str !== null) c = solidSpot(rest[0], rest[1], rest[2], rest[3], st.str, 1 - (rest[4] || 0));
    else if (rest.length >= 7) c = solidRgb(rest[4], rest[5], rest[6]); // RGB文書: c m y k r g b（元のRGBを使う）
    else if (rest.length >= 4) c = solidCmyk(rest[0], rest[1], rest[2], rest[3]);
    else if (rest.length === 3) c = solidRgb(rest[0], rest[1], rest[2]);
    else if (rest.length === 1) c = solidGray(rest[0]);
    else c = solidGray(1);
    return { color: c, pos: ramp / 100 };
  }

  function parseAINative(text, hdr, B, kind) {
    var bodyStart = text.indexOf('%%EndSetup');
    if (bodyStart < 0) { bodyStart = text.indexOf('%%EndProlog'); }
    var setup = text.slice(0, Math.max(bodyStart, 0));
    bodyStart = bodyStart < 0 ? 0 : text.indexOf('\n', bodyStart) + 1;
    var bodyEnd = text.indexOf('\n%%PageTrailer', bodyStart);
    if (bodyEnd < 0) bodyEnd = text.indexOf('\n%%Trailer', bodyStart);
    if (bodyEnd < 0) bodyEnd = text.length;
    var grads = parseGradients(setup);

    // 画像・非印刷ブロックを行単位で外す
    var lines = text.slice(bodyStart, bodyEnd).split('\n'), keep = [], skip = null, i;
    for (i = 0; i < lines.length; i++) {
      var ln = lines[i];
      if (skip) { if (ln.indexOf(skip) === 0) skip = null; continue; }
      if (ln.indexOf('%AI5_BeginRaster') === 0) { skip = '%AI5_EndRaster'; B.warn('配置画像を読み飛ばした'); continue; }
      if (ln.indexOf('%AI5_Begin_NonPrinting') === 0) { skip = '%AI5_End_NonPrinting'; continue; }
      if (ln.indexOf('%AI9_BeginPatternLayer') === 0 || ln.indexOf('%AI3_BeginPattern') === 0) { skip = ln.indexOf('%AI3_BeginPattern') === 0 ? '%AI3_EndPattern' : '%AI9_EndPatternLayer'; continue; }
      keep.push(ln);
    }
    var body = keep.join('\n');
    var sc = new Scanner(body, 0), t, st = [], MARK = { mark: 1 };

    var S = {
      fill: solidGray(0), stroke: solidGray(0), lw: 1, cap: 'butt', join: 'miter', dash: null, miter: 10,
      opF: false, opS: false, rule: 'nonzero', gradPending: null
    };
    var path = [], clipPending = false, groups = [], layerName, layerHidden = false, compound = null;
    var tx = null; // 文字
    var unsup = {};
    var layerSeen = {};

    function ctxClip() { for (var k = groups.length - 1; k >= 0; k--) if (groups[k].clip) return groups[k].id; return undefined; }
    function ctxGroup() { return groups.length ? groups[groups.length - 1].id : undefined; }
    function mkStroke() {
      var s = {}; var c = S.stroke;
      s.hex = c.hex; if (c.cmyk) s.cmyk = c.cmyk.slice(); if (c.spot) s.spot = c.spot;
      s.width = S.lw; s.cap = S.cap; s.join = S.join; s.dash = S.dash && S.dash.length ? S.dash.slice() : null;
      if (S.join === 'miter') s.miterLimit = S.miter;
      return s;
    }
    function currentFill() {
      if (S.gradPending) return S.gradPending;
      var f = S.fill; var o = { type: 'solid', hex: f.hex }; if (f.cmyk) o.cmyk = f.cmyk.slice(); if (f.spot) o.spot = f.spot; return o;
    }
    function deco(sh) {
      if (layerName !== undefined) sh.layer = layerName;
      var g = ctxGroup(); if (g !== undefined) sh.group = g;
      var c = ctxClip(); if (c !== undefined) sh.clip = c;
      if (layerHidden) sh.hidden = true;
      return sh;
    }
    function emitPath(parts, fill, stroke, extra) {
      var sh = { parts: parts, fill: fill, stroke: stroke, fillRule: S.rule };
      if (fill && S.opF) sh.overprintFill = true;
      if (stroke && S.opS) sh.overprintStroke = true;
      if (extra) for (var k in extra) sh[k] = extra[k];
      B.addShape(deco(sh));
    }
    function paint(closeIt, doFill, doStroke) {
      if (!path.length) return;
      if (closeIt) path.forEach(function (p) { pClose(p); });
      if (compound) {
        compound.parts = compound.parts.concat(path);
        if (!compound.decided) {
          compound.decided = true;
          compound.fill = doFill ? currentFill() : null; compound.stroke = doStroke ? mkStroke() : null;
          compound.opF = S.opF; compound.opS = S.opS; compound.rule = S.rule;
        }
        path = []; return;
      }
      emitPath(path, doFill ? currentFill() : null, doStroke ? mkStroke() : null);
      path = [];
    }
    function num(k) { return st[st.length - 1 - k]; }
    function gradFrom(args) {
      // flag (name) ox oy angle length a b c d tx ty Bg
      var name = null, nums = [];
      args.forEach(function (a) { if (typeof a === 'string' || (a && a.str !== undefined)) name = a.str !== undefined ? a.str : a; else if (typeof a === 'number') nums.push(a); });
      var gd = grads[name];
      if (!gd || !gd.stops.length) { B.warn('グラデーション「' + name + '」の定義が読めない'); return null; }
      // 3つ目に CMYK（あれば）を添える＝読み込む側で画面の色を Japan Color で出し直せる
      var stops = gd.stops.map(stopColor).sort(function (a, b) { return a.pos - b.pos; }).map(function (s) { return s.color.cmyk ? [r4(s.pos), s.color.hex, s.color.cmyk] : [r4(s.pos), s.color.hex]; });
      var o = nums.slice(1); // flag を除く
      var ox = o[0], oy = o[1], ang = o[2] * Math.PI / 180, len = o[3];
      var mat = o.slice(4, 10);
      if (gd.radial) return { type: 'radial', stops: stops, cx: ox, cy: oy, r: len, _m: mat };
      return { type: 'linear', stops: stops, x1: ox, y1: oy, x2: ox + Math.cos(ang) * len, y2: oy + Math.sin(ang) * len, _m: mat };
    }

    var cmykOps = { k: 1, K: 1 };
    while ((t = sc.next())) {
      var op, v = t.v;
      if (t.k === 'num') { st.push(v); continue; }
      if (t.k === 'str') { st.push({ str: v }); continue; }
      if (t.k === 'lit') { st.push({ lit: v }); continue; }
      if (t.k === 'mark') {
        if (v === '[') st.push(MARK);
        else if (v === ']') {
          var arr = [];
          while (st.length && st[st.length - 1] !== MARK) arr.unshift(st.pop());
          st.pop(); st.push(arr);
        }
        continue;
      }
      if (t.k !== 'name') continue;
      op = v;
      var n = st.length, a = st;
      switch (op) {
        case 'm': path.push({ pts: [mkPt(a[n - 2], a[n - 1])], closed: false }); break;
        case 'l': case 'L': pLine(path, a[n - 2], a[n - 1]); break;
        case 'c': case 'C': pCurve(path, a[n - 6], a[n - 5], a[n - 4], a[n - 3], a[n - 2], a[n - 1]); break;
        case 'v': case 'V': {
          var pp = path[path.length - 1], q0 = pp.pts[pp.pts.length - 1];
          pCurve(path, q0.x, q0.y, a[n - 4], a[n - 3], a[n - 2], a[n - 1]); break;
        }
        case 'y': case 'Y': pCurve(path, a[n - 4], a[n - 3], a[n - 2], a[n - 1], a[n - 2], a[n - 1]); break;
        case 'h': case 'H': if (path.length) pClose(path[path.length - 1]); break;
        case 'f': paint(true, true, false); break;
        case 'F': paint(false, true, false); break;
        case 's': paint(true, false, true); break;
        case 'S': paint(false, false, true); break;
        case 'b': paint(true, true, true); break;
        case 'B': paint(false, true, true); break;
        case 'n': case 'N': {
          if (clipPending) {
            if (path.length) {
              path.forEach(function (p) { if (op === 'n') pClose(p); });
              var gtop = groups.length ? groups[groups.length - 1] : null;
              var mk = { parts: path, fill: null, stroke: null, fillRule: S.rule, isClipMask: true };
              deco(mk); if (gtop && gtop.clip) { mk.clip = gtop.id; mk.group = gtop.id; }
              B.addShape(mk);
            }
            clipPending = false; path = [];
          } else if (compound) {
            compound.parts = compound.parts.concat(path); path = [];
          } else path = [];
          break;
        }
        case 'W': clipPending = true; break;
        case '*u': compound = { parts: [], decided: false }; break;
        case '*U':
          if (compound) {
            if (compound.parts.length) {
              var cs = { parts: compound.parts, fill: compound.fill, stroke: compound.stroke, fillRule: compound.rule || 'nonzero' };
              if (compound.fill && compound.opF) cs.overprintFill = true;
              if (compound.stroke && compound.opS) cs.overprintStroke = true;
              B.addShape(deco(cs));
            }
            compound = null;
          } break;
        case 'u': groups.push({ id: ++B.gid, clip: false }); break;
        case 'q': groups.push({ id: ++B.gid, clip: true }); break;
        case 'U': case 'Q': groups.pop(); break;
        case 'k': S.fill = solidCmyk(a[n - 4], a[n - 3], a[n - 2], a[n - 1]); S.gradPending = null; break;
        case 'K': S.stroke = solidCmyk(a[n - 4], a[n - 3], a[n - 2], a[n - 1]); break;
        case 'g': S.fill = solidGray(a[n - 1]); S.gradPending = null; break;
        case 'G': S.stroke = solidGray(a[n - 1]); break;
        case 'x': case 'X': {
          // c m y k (name) tint x   （tint: 0=100%）
          var nm = a[n - 2] && a[n - 2].str !== undefined ? a[n - 2].str : '';
          var col = solidSpot(a[n - 6], a[n - 5], a[n - 4], a[n - 3], decodeText(nm), 1 - (a[n - 1] || 0));
          if (op === 'x') { S.fill = col; S.gradPending = null; } else S.stroke = col;
          break;
        }
        case 'Xa': S.fill = solidRgb(a[n - 3], a[n - 2], a[n - 1]); S.gradPending = null; break;
        case 'XA': S.stroke = solidRgb(a[n - 3], a[n - 2], a[n - 1]); break;
        case 'Xx': case 'XX': {
          // c m y k r g b (name) tint type
          var nm2 = a[n - 3] && a[n - 3].str !== undefined ? a[n - 3].str : '';
          var col2 = spotRgb([a[n - 10], a[n - 9], a[n - 8], a[n - 7], a[n - 6], a[n - 5], a[n - 4]], nm2, 1 - (a[n - 2] || 0));
          if (op === 'Xx') { S.fill = col2; S.gradPending = null; } else S.stroke = col2;
          break;
        }
        case 'p': case 'P': B.warn('パターン塗り・線は未対応（直前の色のまま）'); break;
        case 'w': S.lw = a[n - 1]; break;
        case 'j': S.join = ['miter', 'round', 'bevel'][a[n - 1]] || 'miter'; break;
        case 'J': S.cap = ['butt', 'round', 'square'][a[n - 1]] || 'butt'; break;
        case 'M': S.miter = a[n - 1]; break;
        case 'd': { var da = a[n - 2]; S.dash = Array.isArray(da) && da.length ? da.slice() : null; break; }
        case 'O': S.opF = !!a[n - 1]; break;
        case 'R': S.opS = !!a[n - 1]; break;
        case 'XR': S.rule = a[n - 1] ? 'evenodd' : 'nonzero'; break;
        case 'Lb': {
          var vis = a[n - 13] !== undefined ? a[n - 13] : a[0];
          layerHidden = vis === 0; layerName = undefined; break;
        }
        case 'Ln': {
          var ln2 = decodeText(a[n - 1] && a[n - 1].str !== undefined ? a[n - 1].str : '');
          layerName = ln2; if (!layerSeen[ln2]) { layerSeen[ln2] = 1; B.layers.push(ln2); }
          break;
        }
        case 'LB': layerName = undefined; layerHidden = false; groups.length = 0; break;
        case 'Bb': break;
        case 'Bg': S.gradPending = gradFrom(a.slice()); if (S.gradPending) { /* 行列は _m に保持 */ } break;
        case 'BB': S.gradPending = null; break;
        case 'Bm': case 'Bc': case 'Bh': case 'Xm': case 'Xs': case 'Xu': case 'Bs': case 'Br': break;
        // ---- 文字
        case 'To': tx = { x: 0, y: 0, size: S.tfSize || 12, font: S.tfFont || '', hex: S.fill.hex, lines: [], leading: 0, cur: '' }; break;
        case 'Tp': break;
        case 'TP': break;
        case 'Tm': if (tx) { tx.x = a[n - 2]; tx.y = a[n - 1]; } break;
        case 'Tf': {
          if (tx) {
            var fi = n - 1, nums = [];
            while (fi >= 0 && typeof a[fi] === 'number') { nums.unshift(a[fi]); fi--; }
            if (a[fi] && a[fi].lit !== undefined) { tx.font = a[fi].lit.replace(/^_/, ''); S.tfFont = tx.font; }
            if (nums.length) { tx.size = nums[0]; S.tfSize = nums[0]; }
          } break;
        }
        case 'Tl': if (tx && typeof a[n - 1] === 'number') tx.leading = a[n - 1]; break;
        case 'T*': if (tx) { tx.lines.push(tx.cur); tx.cur = ''; } break;
        case 'Tx': case 'TX': case 'Tj': case 'TJ': {
          if (tx && a[n - 1] && a[n - 1].str !== undefined) { tx.cur += a[n - 1].str; tx.hex = S.fill.hex; }
          break;
        }
        case 'TO': {
          if (tx) {
            tx.lines.push(tx.cur);
            var content = decodeText(tx.lines.join('\n'));
            if (content.length) {
              var tobj = { text: content, x: tx.x, y: tx.y, size: tx.size, hex: tx.hex, font: tx.font };
              if (layerName !== undefined) tobj.layer = layerName;
              B.texts.push(tobj);
            }
            tx = null;
          } break;
        }
        // ---- 無視してよいもの
        case 'A': case 'i': case 'Z': case 'XL': case 'Tr': case 'Tz': case 'Tt': case 'Tc': case 'Tw': case 'Ts': case 'Tk': case 'TV': case 'Tv':
        case 'Ta': case 'Tq': case 'TA': case 'Tu': case 'Td': case 'TL': case 'Ti': case 'Ty': case 'Tg': case 'TQ': case 'TF': case 'TM':
        case 'Ln_': case 'Xb': case 'XW': case 'XT': case 'Np': case 'Ap': case 'Ar': case 'Xo': case 'XO': case 'XG': case 'Xt': case 'Xf': case 'XF':
        case 'D': case 'I': case 'Bn': case 'XQ': case 'XP': case 'Lm': case 'Ts_': case 'AX': case 'XD': case 'XH': case 'XC':
          break;
        case 'XI': case 'XH_': case 'Xh': B.warn('配置画像を読み飛ばした'); break;
        default:
          unsup[op] = (unsup[op] || 0) + 1;
      }
      st.length = 0;
    }
    Object.keys(unsup).forEach(function (k) { B.warn('未対応の演算子: ' + k); });
    return kind;
  }

  // ===================================================================== PostScript 解釈器
  function PStr(s) { this.s = s; }
  function PName(n, lit) { this.n = n; this.lit = !!lit; }
  function PArr(a, exec) { this.a = a; this.exec = !!exec; }
  function PDict() { this.m = new Map(); }
  var MARK = { mark: 1 };
  function ExitEx() { } function StopEx() { }
  function PSErr(msg) { this.message = msg; }
  function PSLimit() { }
  function dkey(k) {
    if (k instanceof PName) return '/' + k.n;
    if (k instanceof PStr) return '/' + k.s;
    return k;
  }
  var ID = [1, 0, 0, 1, 0, 0];
  function mmul(m, n) { // m を先に適用して n
    return [m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3], m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
      m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5]];
  }
  function minv(m) {
    var det = m[0] * m[3] - m[1] * m[2];
    if (Math.abs(det) < 1e-12) return ID.slice();
    var a = m[3] / det, b = -m[1] / det, c = -m[2] / det, d = m[0] / det;
    return [a, b, c, d, -(m[4] * a + m[5] * c), -(m[4] * b + m[5] * d)];
  }
  function tpt(m, x, y) { return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]; }
  function mscale(m) { return Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])); }

  function newGS() {
    return {
      ctm: ID.slice(), color: { hex: '#000000' }, cs: { fam: 'DeviceGray' }, lw: 1, cap: 'butt', join: 'miter', miter: 10, dash: null, dashPhase: 0,
      op: false, path: [], cur: null, clip: [], font: null
    };
  }
  function copyGS(g) {
    var o = {}; for (var k in g) o[k] = g[k];
    o.ctm = g.ctm.slice(); o.path = clonePath(g.path); o.cur = g.cur ? g.cur.slice() : null; o.clip = g.clip.slice();
    return o;
  }

  function Interp(B, bb, dialect) {
    this.B = B; this.bb = bb; this.dialect = dialect;
    this.os = []; this.steps = 0;
    this.sys = new PDict(); this.user = new PDict(); this.ds = [this.sys, this.user];
    this.gs = newGS(); this.gstack = [];
    this.res = { CSA: {}, CSD: {}, Gradient: {} };
    this.layerName = undefined;
    this.defOps();
  }
  Interp.prototype.push = function (v) { this.os.push(v); };
  Interp.prototype.pop = function () {
    if (!this.os.length) throw new PSErr('スタックが空');
    return this.os.pop();
  };
  Interp.prototype.num = function () { var v = this.pop(); if (typeof v !== 'number') throw new PSErr('数値が必要'); return v; };
  Interp.prototype.lookup = function (n) {
    var key = '/' + n;
    for (var i = this.ds.length - 1; i >= 0; i--) { var m = this.ds[i].m; if (m.has(key)) return m.get(key); }
    return undefined;
  };
  Interp.prototype.execName = function (o) {
    var v = this.lookup(o.n);
    if (v === undefined) {
      if (this.dialect === 'agm' && /[+*]/.test(o.n)) { this.push(new PName(o.n, true)); return; }
      this.B.warn('未対応の演算子: ' + o.n); return;
    }
    if (typeof v === 'function') { v.call(this); return; }
    if (v instanceof PArr && v.exec) { this.run(v); return; }
    if (v instanceof PName && !v.lit) { this.execName(v); return; }
    this.push(v);
  };
  Interp.prototype.run = function (proc) {
    var a = proc.a;
    for (var i = 0; i < a.length; i++) {
      if (++this.steps > 40000000) throw new PSLimit();
      var o = a[i];
      if (o instanceof PName && !o.lit) this.execName(o);
      else this.push(o);
    }
  };
  Interp.prototype.execObj = function (o) {
    if (++this.steps > 40000000) throw new PSLimit();
    if (o instanceof PArr && o.exec) this.run(o);
    else if (o instanceof PName && !o.lit) this.execName(o);
    else this.push(o);
  };
  Interp.prototype.parseProc = function (sc) {
    var items = [], t;
    while ((t = sc.next())) {
      if (t.k === 'mark') {
        if (t.v === '{') items.push(this.parseProc(sc));
        else if (t.v === '}') break;
        else items.push(new PName(t.v, false));
      } else if (t.k === 'num') items.push(t.v);
      else if (t.k === 'str') items.push(new PStr(t.v));
      else if (t.k === 'lit') items.push(new PName(t.v, true));
      else if (t.k === 'imm') { var lv = this.lookup(t.v); items.push(lv !== undefined ? lv : new PName(t.v, false)); }
      else items.push(new PName(t.v, false));
    }
    return new PArr(items, true);
  };
  Interp.prototype.runSource = function (s, start, end) {
    var sc = new Scanner(end != null ? s.slice(0, end) : s, start || 0), t, saveDepth;
    while ((t = sc.next())) {
      try {
        switch (t.k) {
          case 'num': this.push(t.v); break;
          case 'str': this.push(new PStr(t.v)); break;
          case 'lit': this.push(new PName(t.v, true)); break;
          case 'imm': { var lv = this.lookup(t.v); this.push(lv !== undefined ? lv : new PName(t.v, true)); break; }
          case 'mark':
            if (t.v === '{') this.push(this.parseProc(sc));
            else if (t.v !== '}') this.execName(new PName(t.v, false));
            break;
          default: this.execName(new PName(t.v, false));
        }
      } catch (e) {
        if (e instanceof ExitEx || e instanceof StopEx) continue;
        if (e instanceof PSErr) { this.B.warn('PostScript の実行エラー: ' + e.message); this.os.length = 0; continue; }
        if (e instanceof PSLimit) { this.B.warn('演算が多すぎるので途中で打ち切った（無限ループの疑い）'); return; }
        if (e instanceof RangeError) { this.B.warn('PostScript の実行が深すぎて止まった'); return; }
        throw e;
      }
    }
  };

  // --- 色 / 描画
  Interp.prototype.curColor = function () { var c = this.gs.color, o = { type: 'solid', hex: c.hex }; if (c.cmyk) o.cmyk = c.cmyk.slice(); if (c.spot) o.spot = c.spot; return o; };
  Interp.prototype.setColorObj = function (c) { this.gs.color = c; };
  Interp.prototype.ensureMask = function (clip) {
    if (clip.id) return clip.id;
    var B = this.B, parentId = null;
    if (clip.parent) parentId = this.ensureMask(clip.parent);
    var id = ++B.gid; clip.id = id;
    var sh = { parts: clonePath(clip.parts), fill: null, stroke: null, fillRule: clip.rule, isClipMask: true, clip: id, group: id };
    if (this.layerName !== undefined) sh.layer = this.layerName;
    B.shapes.push(sh);
    return id;
  };
  Interp.prototype.decorate = function (sh) {
    var gs = this.gs;
    if (gs.clip.length) {
      var c = gs.clip[gs.clip.length - 1];
      var id = this.ensureMask(c); sh.clip = id; sh.group = id;
    }
    if (this.layerName !== undefined) sh.layer = this.layerName;
    return sh;
  };
  Interp.prototype.paint = function (doFill, doStroke, rule, parts) {
    var gs = this.gs; parts = parts || gs.path;
    parts = parts.filter(function (p) { return p.pts.length > 1; });
    if (!parts.length) return;
    var fill = doFill ? this.curColor() : null, stroke = null;
    if (doStroke) {
      var c = gs.color, sc = mscale(gs.ctm);
      stroke = { hex: c.hex };
      if (c.cmyk) stroke.cmyk = c.cmyk.slice(); if (c.spot) stroke.spot = c.spot;
      stroke.width = r4(gs.lw * sc); stroke.cap = gs.cap; stroke.join = gs.join;
      stroke.dash = gs.dash && gs.dash.length ? gs.dash.map(function (d) { return r4(d * sc); }) : null;
      if (gs.join === 'miter') stroke.miterLimit = gs.miter;
    }
    var sh = { parts: clonePath(parts), fill: fill, stroke: stroke, fillRule: rule || 'nonzero' };
    if (gs.op) { if (fill) sh.overprintFill = true; if (stroke) sh.overprintStroke = true; }
    this.B.addShape(this.decorate(sh));
  };
  function dev(gs, x, y) { return tpt(gs.ctm, x, y); }
  Interp.prototype.moveto = function (x, y) {
    var gs = this.gs, p = dev(gs, x, y); pMove(gs.path, p[0], p[1]); gs.cur = p;
  };
  Interp.prototype.lineto = function (x, y) {
    var gs = this.gs, p = dev(gs, x, y);
    if (!gs.path.length || (gs.path[gs.path.length - 1].closed)) {
      if (!gs.cur) throw new PSErr('現在点が無い');
      pMove(gs.path, gs.cur[0], gs.cur[1]);
    }
    pLine(gs.path, p[0], p[1]); gs.cur = p;
  };
  Interp.prototype.curveto = function (x1, y1, x2, y2, x3, y3) {
    var gs = this.gs, a = dev(gs, x1, y1), b = dev(gs, x2, y2), c = dev(gs, x3, y3);
    if (!gs.path.length || (gs.path[gs.path.length - 1].closed)) {
      if (!gs.cur) throw new PSErr('現在点が無い');
      pMove(gs.path, gs.cur[0], gs.cur[1]);
    }
    pCurve(gs.path, a[0], a[1], b[0], b[1], c[0], c[1]); gs.cur = c;
  };
  Interp.prototype.closepath = function () {
    var gs = this.gs; if (!gs.path.length) return;
    var p = gs.path[gs.path.length - 1]; if (p.closed) return;
    var start = [p.pts[0].x, p.pts[0].y];
    pClose(p); gs.cur = start;
  };
  Interp.prototype.userCur = function () {
    var gs = this.gs; if (!gs.cur) throw new PSErr('現在点が無い');
    return tpt(minv(gs.ctm), gs.cur[0], gs.cur[1]);
  };
  Interp.prototype.arc = function (cx, cy, r, a1, a2, ccw) {
    var gs = this.gs, TWO = Math.PI * 2;
    var s = a1 * Math.PI / 180, e = a2 * Math.PI / 180;
    if (ccw) { while (e < s) e += TWO; } else { while (e > s) e -= TWO; }
    var sx = cx + r * Math.cos(s), sy = cy + r * Math.sin(s);
    if (gs.cur && gs.path.length && !gs.path[gs.path.length - 1].closed) this.lineto(sx, sy); else this.moveto(sx, sy);
    var total = e - s, nseg = Math.max(1, Math.ceil(Math.abs(total) / (Math.PI / 2) - 1e-9)), d = total / nseg;
    var k = 4 / 3 * Math.tan(d / 4), i, a = s;
    for (i = 0; i < nseg; i++) {
      var ca = Math.cos(a), sa = Math.sin(a), cb = Math.cos(a + d), sb = Math.sin(a + d);
      this.curveto(cx + r * (ca - k * sa), cy + r * (sa + k * ca), cx + r * (cb + k * sb), cy + r * (sb - k * cb), cx + r * cb, cy + r * sb);
      a += d;
    }
  };
  Interp.prototype.setClip = function (rule) {
    var gs = this.gs;
    if (!gs.path.length) return;
    var parts = clonePath(gs.path);
    // ページ全体の矩形は無視
    var b = pathBox(parts);
    if (this.bb && b.l <= this.bb[0] + 1 && b.t <= this.bb[1] + 1 && b.r >= this.bb[2] - 1 && b.b >= this.bb[3] - 1 && parts.length === 1) return;
    var parent = gs.clip.length ? gs.clip[gs.clip.length - 1] : null;
    gs.clip = gs.clip.concat([{ parts: parts, rule: rule, id: 0, parent: parent }]);
  };
  Interp.prototype.rectPath = function (x, y, w, h) {
    var gs = this.gs, saved = gs.path, savedCur = gs.cur;
    gs.path = [];
    this.moveto(x, y); this.lineto(x + w, y); this.lineto(x + w, y + h); this.lineto(x, y + h); this.closepath();
    var p = gs.path; gs.path = saved; gs.cur = savedCur; return p;
  };

  // 色空間
  Interp.prototype.sepAlt = function (cs, tint) {
    // 特色 → CMYK(0-1)。tint 変換手続きを実行して求める
    var saved = this.os; this.os = [tint];
    var out = null;
    try {
      if (cs.fn) this.execObj(cs.fn);
      var n = this.os.length;
      if (cs.alt === 'DeviceCMYK' && n >= 4) out = this.os.slice(n - 4);
      else if (cs.alt === 'DeviceRGB' && n >= 3) out = { rgb: this.os.slice(n - 3) };
      else if (cs.alt === 'DeviceGray' && n >= 1) out = { gray: this.os[n - 1] };
    } catch (e) { out = null; }
    this.os = saved; return out;
  };
  Interp.prototype.setcolorN = function (comps) {
    var gs = this.gs, cs = gs.cs, c;
    if (cs.fam === 'DeviceRGB') c = solidRgb(comps[0], comps[1], comps[2]);
    else if (cs.fam === 'DeviceCMYK') c = solidCmyk(comps[0], comps[1], comps[2], comps[3]);
    else if (cs.fam === 'DeviceGray') c = solidGray(comps[0]);
    else if (cs.fam === 'Separation') {
      var t = comps[0], alt = null;
      if (cs.comp) alt = cs.comp.map(function (v) { return v * t; });
      else { var r = this.sepAlt(cs, t); if (Array.isArray(r)) alt = r; else if (r && r.rgb) { c = { type: 'solid', hex: rgbHex(r.rgb[0], r.rgb[1], r.rgb[2]), spot: cs.name }; } else if (r && r.gray !== undefined) c = { type: 'solid', hex: solidGray(r.gray).hex, spot: cs.name }; }
      if (!c) { if (alt) { c = solidCmyk(alt[0], alt[1], alt[2], alt[3]); c.spot = cs.name; } else { c = solidGray(1 - t); c.spot = cs.name; } }
      if (cs.name === 'All') delete c.spot;
    } else c = solidGray(comps[0] !== undefined ? comps[0] : 0);
    gs.color = c;
  };
  Interp.prototype.parseCS = function (o) {
    if (o instanceof PName) {
      var n = o.n;
      if (n === 'DeviceRGB' || n === 'DeviceCMYK' || n === 'DeviceGray') return { fam: n };
      if (n === 'Pattern') { this.B.warn('パターン色空間は未対応'); return { fam: 'DeviceGray' }; }
      var r = this.res.CSA[n]; if (r) return this.parseCS(r);
      return { fam: 'DeviceGray' };
    }
    if (o instanceof PArr) {
      var h = o.a[0], hn = h instanceof PName ? h.n : '';
      if (hn === 'Separation') {
        var nm = o.a[1] instanceof PName ? o.a[1].n : (o.a[1] instanceof PStr ? o.a[1].s : '');
        var alt = o.a[2] instanceof PName ? o.a[2].n : 'DeviceCMYK';
        return { fam: 'Separation', name: nm, alt: alt, fn: o.a[3] };
      }
      if (hn === 'DeviceN') { this.B.warn('DeviceN 色空間は未対応（最初の成分で代用）'); return { fam: 'DeviceGray' }; }
      if (hn === 'CalRGB' || hn === 'ICCBased' || hn === 'Lab' || hn === 'CalGray') {
        if (hn === 'CalRGB') return { fam: 'DeviceRGB' };
        if (hn === 'CalGray') return { fam: 'DeviceGray' };
        return { fam: 'DeviceRGB' };
      }
      if (hn === 'DeviceRGB' || hn === 'DeviceCMYK' || hn === 'DeviceGray') return { fam: hn };
      if (hn === 'Indexed' || hn === 'Pattern') { this.B.warn(hn + ' 色空間は未対応'); }
    }
    return { fam: 'DeviceGray' };
  };

  // シェーディング
  function evalFn(it, f, comps) { // -> stops [[pos, comps]]
    if (!(f instanceof PDict)) return null;
    var type = f.m.get('/FunctionType');
    var arr = function (k, d) { var v = f.m.get('/' + k); return v instanceof PArr ? v.a : d; };
    if (type === 2) {
      var c0 = arr('C0', [0]), c1 = arr('C1', [1]);
      return [[0, c0], [1, c1]];
    }
    if (type === 3) {
      var fns = arr('Functions', []), bounds = arr('Bounds', []), dom = arr('Domain', [0, 1]);
      var enc = arr('Encode', null);
      var edges = [dom[0]].concat(bounds).concat([dom[1]]), out = [], i;
      for (i = 0; i < fns.length; i++) {
        var sub = evalFn(it, fns[i], comps); if (!sub) return null;
        var rev = enc && enc[2 * i] > enc[2 * i + 1];
        if (rev) sub = sub.map(function (s) { return [1 - s[0], s[1]]; }).reverse();
        var a = edges[i], b = edges[i + 1];
        sub.forEach(function (s) { out.push([a + (b - a) * s[0], s[1]]); });
      }
      return out;
    }
    if (type === 0) {
      var data = f.m.get('/DataSource'), size = arr('Size', [2])[0], bps = f.m.get('/BitsPerSample') || 8;
      var rng = arr('Range', null), nOut = rng ? rng.length / 2 : comps, dec = arr('Decode', rng);
      if (!(data instanceof PStr) || bps !== 8) return null;
      var s = data.s, outs = [], step = 1, j, k;
      for (j = 0; j < size; j += step) {
        var cc = [];
        for (k = 0; k < nOut; k++) { var byte = s.charCodeAt(j * nOut + k); if (isNaN(byte)) byte = 0; var d0 = dec ? dec[2 * k] : 0, d1 = dec ? dec[2 * k + 1] : 1; cc.push(d0 + (d1 - d0) * byte / 255); }
        outs.push([size > 1 ? j / (size - 1) : 0, cc]);
      }
      var lastj = size - 1;
      if (lastj > 0 && (outs[outs.length - 1][0] < 1)) {
        var cc2 = []; for (k = 0; k < nOut; k++) { var by = s.charCodeAt(lastj * nOut + k) || 0; var e0 = dec ? dec[2 * k] : 0, e1 = dec ? dec[2 * k + 1] : 1; cc2.push(e0 + (e1 - e0) * by / 255); }
        outs.push([1, cc2]);
      }
      return outs;
    }
    return null;
  }
  function hexToRgb(h) { return [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)]; }
  // サンプル列で書かれたグラデを、折れ点だけ残して減らす（色の誤差 3/255 以内）
  function simplifyStops(st) {
    if (st.length <= 3) return st;
    var keep = new Array(st.length); keep[0] = keep[st.length - 1] = true;
    var rgb = st.map(function (s) { return hexToRgb(s[1]); });
    (function rdp(a, b) {
      var worst = -1, wi = -1, i;
      for (i = a + 1; i < b; i++) {
        var t = (st[b][0] - st[a][0]) ? (st[i][0] - st[a][0]) / (st[b][0] - st[a][0]) : 0, d = 0;
        for (var c = 0; c < 3; c++) d = Math.max(d, Math.abs(rgb[i][c] - (rgb[a][c] + (rgb[b][c] - rgb[a][c]) * t)));
        if (d > worst) { worst = d; wi = i; }
      }
      if (wi >= 0 && worst > 3) { keep[wi] = true; rdp(a, wi); rdp(wi, b); }
    })(0, st.length - 1);
    return st.filter(function (_, i) { return keep[i]; });
  }
  Interp.prototype.shfill = function (d) {
    var self = this, gs = this.gs, B = this.B;
    if (!(d instanceof PDict)) throw new PSErr('shfill の引数が辞書でない');
    var type = d.m.get('/ShadingType'), co = d.m.get('/Coords');
    var cs = d.m.get('/ColorSpace'), csd = this.parseCS(cs);
    if (!(co instanceof PArr) || (type !== 2 && type !== 3)) { B.warn('ShadingType ' + type + ' は未対応'); return; }
    var nc = csd.fam === 'DeviceCMYK' ? 4 : csd.fam === 'DeviceRGB' ? 3 : 1;
    if (csd.fam === 'Separation') nc = 1;
    var stops = evalFn(this, d.m.get('/Function'), nc);
    if (!stops || stops.length < 2) { B.warn('グラデーションの関数が読めない'); return; }
    var hexStops = stops.map(function (s) {
      var c = s[1], h;
      if (csd.fam === 'DeviceCMYK') h = cmykToHex([c[0] * 100, c[1] * 100, c[2] * 100, c[3] * 100]);
      else if (csd.fam === 'DeviceRGB') h = rgbHex(c[0], c[1], c[2]);
      else if (csd.fam === 'Separation') { var r = self.sepAlt(csd, c[0]); h = Array.isArray(r) ? cmykToHex(r.map(function (v) { return v * 100; })) : solidGray(1 - c[0]).hex; }
      else h = solidGray(c[0]).hex;
      return [r4(clamp01(s[0])), h];
    });
    hexStops = simplifyStops(hexStops);
    var cv = co.a, g, m = gs.ctm;
    if (type === 2) {
      var p0 = tpt(m, cv[0], cv[1]), p1 = tpt(m, cv[2], cv[3]);
      g = { type: 'linear', stops: hexStops, x1: p0[0], y1: p0[1], x2: p1[0], y2: p1[1] };
    } else {
      var pc = tpt(m, cv[3], cv[4]);
      g = { type: 'radial', stops: hexStops, cx: pc[0], cy: pc[1], r: cv[5] * mscale(m) };
    }
    var region = gs.clip.length ? gs.clip[gs.clip.length - 1] : null;
    var parts;
    if (region) parts = clonePath(region.parts);
    else if (gs.path.length) parts = clonePath(gs.path);
    else if (this.bb) { var bb = this.bb; parts = this.rectPath0(bb[0], bb[1], bb[2] - bb[0], bb[3] - bb[1]); B.warn('クリップ無しの shfill を全面の四角として読んだ'); }
    else return;
    var sh = { parts: parts, fill: g, stroke: null, fillRule: region ? region.rule : 'nonzero' };
    if (gs.op) sh.overprintFill = true;
    // クリップを親に持つ場合は、ひとつ外側のクリップを親とする
    var saveClip = gs.clip; gs.clip = region ? gs.clip.slice(0, -1) : gs.clip;
    B.addShape(this.decorate(sh));
    gs.clip = saveClip;
  };
  Interp.prototype.rectPath0 = function (x, y, w, h) {
    var p = []; pMove(p, x, y); pLine(p, x + w, y); pLine(p, x + w, y + h); pLine(p, x, y + h); pClose(p[0]); return p;
  };

  // 文字
  Interp.prototype.showText = function (s) {
    var gs = this.gs, f = gs.font || { name: '', size: 12 };
    if (!gs.cur) return;
    var size = f.size * mscale(gs.ctm);
    var raw = decodeText(s);
    var tobj = { text: raw, x: gs.cur[0], y: gs.cur[1], size: r4(size), hex: gs.color.hex, font: f.name };
    if (this.layerName !== undefined) tobj.layer = this.layerName;
    if (raw.replace(/\s/g, '').length) this.B.texts.push(tobj);
    var adv = raw.length * f.size * 0.5, ang = tpt([gs.ctm[0], gs.ctm[1], gs.ctm[2], gs.ctm[3], 0, 0], adv, 0);
    gs.cur = [gs.cur[0] + ang[0], gs.cur[1] + ang[1]];
  };

  Interp.prototype.defOps = function () {
    var self = this, sys = this.sys, B = this.B;
    function def(name, fn) { sys.m.set('/' + name, fn); }
    function alias(a, b) { sys.m.set('/' + a, sys.m.get('/' + b)); }
    var P = function () { return self.pop(); }, N = function () { return self.num(); }, U = function (v) { self.push(v); };

    // スタック
    def('pop', function () { P(); });
    def('exch', function () { var b = P(), a = P(); U(b); U(a); });
    def('dup', function () { var a = P(); U(a); U(a); });
    def('clear', function () { self.os.length = 0; });
    def('count', function () { U(self.os.length); });
    def('copy', function () {
      var t = P();
      if (typeof t === 'number') { var os = self.os; if (t > os.length) throw new PSErr('copy'); var s = os.slice(os.length - t); for (var i = 0; i < s.length; i++) os.push(s[i]); }
      else if (t instanceof PArr) { var src = P(); for (var j = 0; j < src.a.length; j++) t.a[j] = src.a[j]; U(t); }
      else if (t instanceof PDict) { var sd = P(); sd.m.forEach(function (v, k) { t.m.set(k, v); }); U(t); }
      else throw new PSErr('copy');
    });
    def('index', function () { var n = N(), os = self.os; if (n < 0 || n >= os.length) throw new PSErr('index'); U(os[os.length - 1 - n]); });
    def('roll', function () {
      var j = N(), n = N(), os = self.os;
      if (n <= 0) return; if (n > os.length) throw new PSErr('roll');
      var seg = os.splice(os.length - n, n); j = ((j % n) + n) % n;
      var out = seg.slice(n - j).concat(seg.slice(0, n - j));
      for (var i = 0; i < out.length; i++) os.push(out[i]);
    });
    def('mark', function () { U(MARK); });
    def('[', function () { U(MARK); });
    def('<<', function () { U(MARK); });
    def(']', function () {
      var arr = [], os = self.os;
      while (os.length && os[os.length - 1] !== MARK) arr.unshift(os.pop());
      if (!os.length) throw new PSErr('mark が無い'); os.pop(); U(new PArr(arr, false));
    });
    def('>>', function () {
      var items = [], os = self.os;
      while (os.length && os[os.length - 1] !== MARK) items.unshift(os.pop());
      if (!os.length) throw new PSErr('mark が無い'); os.pop();
      var d = new PDict();
      for (var i = 0; i + 1 < items.length; i += 2) d.m.set(dkey(items[i]), items[i + 1]);
      U(d);
    });
    def('cleartomark', function () { var os = self.os; while (os.length && os[os.length - 1] !== MARK) os.pop(); os.pop(); });
    def('counttomark', function () { var os = self.os, i = os.length - 1, n = 0; while (i >= 0 && os[i] !== MARK) { i--; n++; } if (i < 0) throw new PSErr('mark が無い'); U(n); });
    // 算術
    def('add', function () { var b = N(), a = N(); U(a + b); });
    def('sub', function () { var b = N(), a = N(); U(a - b); });
    def('mul', function () { var b = N(), a = N(); U(a * b); });
    def('div', function () { var b = N(), a = N(); U(a / b); });
    def('idiv', function () { var b = N(), a = N(); U(Math.trunc(a / b)); });
    def('mod', function () { var b = N(), a = N(); U(a % b); });
    def('neg', function () { U(-N()); });
    def('abs', function () { U(Math.abs(N())); });
    def('ceiling', function () { U(Math.ceil(N())); });
    def('floor', function () { U(Math.floor(N())); });
    def('round', function () { var v = N(); U(Math.floor(v + 0.5)); });
    def('truncate', function () { U(Math.trunc(N())); });
    def('sqrt', function () { U(Math.sqrt(N())); });
    def('sin', function () { U(Math.sin(N() * Math.PI / 180)); });
    def('cos', function () { U(Math.cos(N() * Math.PI / 180)); });
    def('atan', function () { var d = N(), n = N(); var a = Math.atan2(n, d) * 180 / Math.PI; if (a < 0) a += 360; U(a); });
    def('exp', function () { var e = N(), b = N(); U(Math.pow(b, e)); });
    def('ln', function () { U(Math.log(N())); });
    def('log', function () { U(Math.log(N()) / Math.LN10); });
    def('rand', function () { U(Math.floor(Math.random() * 2147483647)); });
    def('srand', function () { P(); });
    def('cvi', function () { var v = P(); U(typeof v === 'number' ? Math.trunc(v) : Math.trunc(parseFloat(v.s) || 0)); });
    def('cvr', function () { var v = P(); U(typeof v === 'number' ? v : parseFloat(v.s) || 0); });
    def('bitshift', function () { var s = N(), v = N(); U(s >= 0 ? (v << s) : (v >> -s)); });
    // 比較・論理
    function eq(a, b) {
      if (typeof a === 'number' && typeof b === 'number') return a === b;
      var sa = a instanceof PName ? a.n : a instanceof PStr ? a.s : undefined, sb = b instanceof PName ? b.n : b instanceof PStr ? b.s : undefined;
      if (sa !== undefined && sb !== undefined) return sa === sb;
      return a === b;
    }
    def('eq', function () { var b = P(), a = P(); U(eq(a, b)); });
    def('ne', function () { var b = P(), a = P(); U(!eq(a, b)); });
    function cmp(f) { return function () { var b = P(), a = P(); if (a instanceof PStr) { a = a.s; b = b.s; } U(f(a, b)); }; }
    def('gt', cmp(function (a, b) { return a > b; })); def('ge', cmp(function (a, b) { return a >= b; }));
    def('lt', cmp(function (a, b) { return a < b; })); def('le', cmp(function (a, b) { return a <= b; }));
    def('and', function () { var b = P(), a = P(); U(typeof a === 'boolean' ? (a && b) : (a & b)); });
    def('or', function () { var b = P(), a = P(); U(typeof a === 'boolean' ? (a || b) : (a | b)); });
    def('xor', function () { var b = P(), a = P(); U(typeof a === 'boolean' ? (a !== b) : (a ^ b)); });
    def('not', function () { var a = P(); U(typeof a === 'boolean' ? !a : ~a); });
    def('true', function () { U(true); }); def('false', function () { U(false); }); def('null', function () { U(null); });
    // 制御
    def('if', function () { var p = P(), c = P(); if (c) self.execObj(p); });
    def('ifelse', function () { var p2 = P(), p1 = P(), c = P(); self.execObj(c ? p1 : p2); });
    def('exec', function () { self.execObj(P()); });
    def('repeat', function () {
      var p = P(), n = N();
      try { for (var i = 0; i < n; i++) self.execObj(p); } catch (e) { if (!(e instanceof ExitEx)) throw e; }
    });
    def('loop', function () {
      var p = P();
      try { for (;;) self.execObj(p); } catch (e) { if (!(e instanceof ExitEx)) throw e; }
    });
    def('for', function () {
      var p = P(), lim = N(), inc = N(), ini = N();
      try {
        if (inc > 0) for (var i = ini; i <= lim + 1e-9; i += inc) { U(i); self.execObj(p); }
        else if (inc < 0) for (var j = ini; j >= lim - 1e-9; j += inc) { U(j); self.execObj(p); }
      } catch (e) { if (!(e instanceof ExitEx)) throw e; }
    });
    def('forall', function () {
      var p = P(), o = P();
      try {
        if (o instanceof PArr) o.a.slice().forEach(function (x) { U(x); self.execObj(p); });
        else if (o instanceof PDict) Array.from(o.m.entries()).forEach(function (e) { var k = e[0]; U(typeof k === 'string' && k.charAt(0) === '/' ? new PName(k.slice(1), true) : k); U(e[1]); self.execObj(p); });
        else if (o instanceof PStr) for (var i = 0; i < o.s.length; i++) { U(o.s.charCodeAt(i)); self.execObj(p); }
      } catch (e) { if (!(e instanceof ExitEx)) throw e; }
    });
    def('exit', function () { throw new ExitEx(); });
    def('stop', function () { throw new StopEx(); });
    def('stopped', function () {
      var p = P(); var depth = self.ds.length, gd = self.gstack.length;
      try { self.execObj(p); U(false); } catch (e) { if (e instanceof StopEx || e instanceof PSErr) { self.ds.length = depth; U(true); } else throw e; }
    });
    def('quit', function () { throw new StopEx(); });
    def('bind', function () { });
    ['readonly', 'executeonly', 'noaccess', 'cvlit_'].forEach(function (n) { def(n, function () { }); });
    def('cvx', function () { var o = P(); if (o instanceof PArr) U(new PArr(o.a, true)); else if (o instanceof PName) U(new PName(o.n, false)); else U(o); });
    def('cvlit', function () { var o = P(); if (o instanceof PArr) U(new PArr(o.a, false)); else if (o instanceof PName) U(new PName(o.n, true)); else U(o); });
    def('xcheck', function () { var o = P(); U((o instanceof PArr && o.exec) || (o instanceof PName && !o.lit)); });
    def('type', function () {
      var o = P(), n = typeof o === 'number' ? (o % 1 === 0 ? 'integertype' : 'realtype') : typeof o === 'boolean' ? 'booleantype' : o instanceof PName ? 'nametype' :
        o instanceof PStr ? 'stringtype' : o instanceof PArr ? 'arraytype' : o instanceof PDict ? 'dicttype' : o === MARK ? 'marktype' : o === null ? 'nulltype' : 'operatortype';
      U(new PName(n, false));
    });
    def('cvn', function () { var s = P(); U(new PName(s.s, true)); });
    def('cvs', function () { var s = P(), v = P(); var t = v instanceof PName ? v.n : v instanceof PStr ? v.s : String(v); U(new PStr(t)); });
    def('save', function () { U({ saveGS: copyGS(self.gs), gl: self.gstack.length }); });
    def('restore', function () { var o = P(); if (o && o.saveGS) { self.gs = o.saveGS; self.gstack.length = o.gl; } });
    // 辞書・配列・文字列
    def('dict', function () { P(); U(new PDict()); });
    def('begin', function () { var d = P(); if (!(d instanceof PDict)) throw new PSErr('begin'); self.ds.push(d); });
    def('end', function () { if (self.ds.length > 2) self.ds.pop(); });
    def('def', function () { var v = P(), k = P(); self.ds[self.ds.length - 1].m.set(dkey(k), v); });
    def('store', function () {
      var v = P(), k = P(), key = dkey(k);
      for (var i = self.ds.length - 1; i >= 0; i--) if (self.ds[i].m.has(key)) { self.ds[i].m.set(key, v); return; }
      self.ds[self.ds.length - 1].m.set(key, v);
    });
    def('load', function () { var k = P(), v = self.lookup(k instanceof PName ? k.n : k.s); if (v === undefined) throw new PSErr('load: ' + (k.n || '')); U(v); });
    def('known', function () { var k = P(), d = P(); U(d instanceof PDict && d.m.has(dkey(k))); });
    def('where', function () {
      var k = P(), key = dkey(k);
      for (var i = self.ds.length - 1; i >= 0; i--) if (self.ds[i].m.has(key)) { U(self.ds[i]); U(true); return; }
      U(false);
    });
    def('undef', function () { var k = P(), d = P(); d.m.delete(dkey(k)); });
    def('currentdict', function () { U(self.ds[self.ds.length - 1]); });
    def('systemdict', function () { U(self.sys); }); def('userdict', function () { U(self.user); }); def('globaldict', function () { U(self.user); });
    def('statusdict', function () { U(new PDict()); }); def('errordict', function () { U(new PDict()); }); def('$error', function () { U(new PDict()); });
    def('countdictstack', function () { U(self.ds.length); });
    def('currentpagedevice', function () { U(new PDict()); });
    def('maxlength', function () { var d = P(); U(d instanceof PDict ? d.m.size + 10 : 0); });
    def('length', function () { var o = P(); U(o instanceof PArr ? o.a.length : o instanceof PStr ? o.s.length : o instanceof PDict ? o.m.size : o instanceof PName ? o.n.length : 0); });
    def('array', function () { var n = N(), a = []; for (var i = 0; i < n; i++) a.push(null); U(new PArr(a, false)); });
    def('string', function () { var n = N(); U(new PStr(new Array(n + 1).join('\0'))); });
    def('aload', function () { var a = P(); a.a.forEach(U); U(a); });
    def('astore', function () { var a = P(); for (var i = a.a.length - 1; i >= 0; i--) a.a[i] = P(); U(a); });
    def('get', function () {
      var k = P(), o = P();
      if (o instanceof PArr) U(o.a[k]); else if (o instanceof PStr) U(o.s.charCodeAt(k));
      else if (o instanceof PDict) { var v = o.m.get(dkey(k)); if (v === undefined) throw new PSErr('get: キーが無い'); U(v); } else throw new PSErr('get');
    });
    def('put', function () {
      var v = P(), k = P(), o = P();
      if (o instanceof PArr) o.a[k] = v; else if (o instanceof PDict) o.m.set(dkey(k), v);
      else if (o instanceof PStr) o.s = o.s.slice(0, k) + String.fromCharCode(v) + o.s.slice(k + 1);
    });
    def('getinterval', function () {
      var n = N(), i = N(), o = P();
      if (o instanceof PArr) U(new PArr(o.a.slice(i, i + n), false)); else U(new PStr(o.s.substr(i, n)));
    });
    def('putinterval', function () { var src = P(), i = N(), d = P(); if (d instanceof PArr) for (var j = 0; j < src.a.length; j++) d.a[i + j] = src.a[j]; });
    def('anchorsearch', function () {
      var seek = P(), s = P();
      if (s.s.indexOf(seek.s) === 0) { U(new PStr(s.s.slice(seek.s.length))); U(new PStr(seek.s)); U(true); } else { U(s); U(false); }
    });
    def('search', function () {
      var seek = P(), s = P(), i = s.s.indexOf(seek.s);
      if (i >= 0) { U(new PStr(s.s.slice(i + seek.s.length))); U(new PStr(seek.s)); U(new PStr(s.s.slice(0, i))); U(true); } else { U(s); U(false); }
    });
    def('languagelevel', function () { U(3); });
    def('version', function () { U(new PStr('3010')); }); def('product', function () { U(new PStr('BKPostScript')); });
    def('revision', function () { U(1); }); def('usertime', function () { U(0); }); def('realtime', function () { U(0); });
    def('setglobal', function () { P(); }); def('currentglobal', function () { U(false); });
    // no-op 群
    ['setflat', 'setstrokeadjust', 'settransfer', 'setblackgeneration', 'setundercolorremoval', 'sethalftone', 'setsmoothness', 'setpagedevice',
      'setuserparams', 'setpacking', 'setoverprintmode', 'setcolorrendering', 'setstackdepth', 'setcachedevice_', 'setfilter_', 'setobjectformat', 'setdefaultmatrix_'].forEach(function (n) { def(n, function () { P(); }); });
    ['initclip', 'showpage', 'erasepage', 'copypage', 'flush', 'ucache', 'pstack', 'stack', 'prompt'].forEach(function (n) { def(n, function () { if (n === 'initclip') self.gs.clip = []; }); });
    def('setscreen', function () { P(); P(); P(); });
    def('setcolortransfer', function () { P(); P(); P(); P(); });
    def('setpacking', function () { P(); });
    def('currentpacking', function () { U(false); });
    def('currentflat', function () { U(1); });
    def('currentoverprint', function () { U(self.gs.op); });
    def('initgraphics', function () { self.gs = newGS(); });
    def('currentfile', function () { U(null); });
    def('closefile', function () { P(); });
    def('definefont', function () { var f = P(); P(); U(f); });
    def('findencoding', function () { P(); U(new PArr([], false)); });
    def('pdfmark', function () { while (self.os.length && self.os[self.os.length - 1] !== MARK) self.os.pop(); self.os.pop(); });
    def('cleardictstack', function () { self.ds.length = 2; });

    // グラフィックス状態
    def('gsave', function () { self.gstack.push(copyGS(self.gs)); });
    def('grestore', function () { if (self.gstack.length) self.gs = self.gstack.pop(); });
    def('grestoreall', function () { while (self.gstack.length) self.gs = self.gstack.pop(); });
    def('translate', function () { var y = N(), x = N(); self.gs.ctm = mmul([1, 0, 0, 1, x, y], self.gs.ctm); });
    def('scale', function () { var y = N(), x = N(); self.gs.ctm = mmul([x, 0, 0, y, 0, 0], self.gs.ctm); });
    def('rotate', function () { var a = N() * Math.PI / 180; self.gs.ctm = mmul([Math.cos(a), Math.sin(a), -Math.sin(a), Math.cos(a), 0, 0], self.gs.ctm); });
    def('concat', function () { var m = P(); if (!(m instanceof PArr) || m.a.length < 6) throw new PSErr('concat'); self.gs.ctm = mmul(m.a.map(Number), self.gs.ctm); });
    def('matrix', function () { U(new PArr([1, 0, 0, 1, 0, 0], false)); });
    def('identmatrix', function () { var m = P(); for (var i = 0; i < 6; i++) m.a[i] = ID[i]; U(m); });
    def('initmatrix', function () { self.gs.ctm = ID.slice(); });
    def('currentmatrix', function () { var m = P(); for (var i = 0; i < 6; i++) m.a[i] = self.gs.ctm[i]; U(m); });
    def('defaultmatrix', function () { var m = P(); for (var i = 0; i < 6; i++) m.a[i] = ID[i]; U(m); });
    def('setmatrix', function () { var m = P(); self.gs.ctm = m.a.slice(0, 6).map(Number); });
    def('invertmatrix', function () { var m2 = P(), m1 = P(), iv = minv(m1.a); for (var i = 0; i < 6; i++) m2.a[i] = iv[i]; U(m2); });
    def('concatmatrix', function () { var m3 = P(), m2 = P(), m1 = P(), r = mmul(m1.a, m2.a); for (var i = 0; i < 6; i++) m3.a[i] = r[i]; U(m3); });
    def('transform', function () { var y = N(), x = N(), p = tpt(self.gs.ctm, x, y); U(p[0]); U(p[1]); });
    def('itransform', function () { var y = N(), x = N(), p = tpt(minv(self.gs.ctm), x, y); U(p[0]); U(p[1]); });
    def('dtransform', function () { var y = N(), x = N(), m = self.gs.ctm; U(m[0] * x + m[2] * y); U(m[1] * x + m[3] * y); });
    def('idtransform', function () { var y = N(), x = N(), m = minv(self.gs.ctm); U(m[0] * x + m[2] * y); U(m[1] * x + m[3] * y); });
    def('setlinewidth', function () { self.gs.lw = N(); });
    def('setlinecap', function () { self.gs.cap = ['butt', 'round', 'square'][N()] || 'butt'; });
    def('setlinejoin', function () { self.gs.join = ['miter', 'round', 'bevel'][N()] || 'miter'; });
    def('setmiterlimit', function () { self.gs.miter = N(); });
    def('setdash', function () { var ph = N(), a = P(); self.gs.dash = a instanceof PArr && a.a.length ? a.a.map(Number) : null; self.gs.dashPhase = ph; });
    def('setoverprint', function () { self.gs.op = !!P(); });
    def('currentlinewidth', function () { U(self.gs.lw); });
    def('setgray', function () { self.gs.cs = { fam: 'DeviceGray' }; self.gs.color = solidGray(N()); });
    def('setrgbcolor', function () { var b = N(), g = N(), r = N(); self.gs.cs = { fam: 'DeviceRGB' }; self.gs.color = solidRgb(r, g, b); });
    def('setcmykcolor', function () { var k = N(), y = N(), m = N(), c = N(); self.gs.cs = { fam: 'DeviceCMYK' }; self.gs.color = solidCmyk(c, m, y, k); });
    def('sethsbcolor', function () {
      var v = N(), s = N(), h = N(), r, g, b, i = Math.floor(h * 6) % 6, f = h * 6 - Math.floor(h * 6), p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
      var rgb = [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i]; self.gs.cs = { fam: 'DeviceRGB' }; self.gs.color = solidRgb(rgb[0], rgb[1], rgb[2]);
    });
    def('setcolorspace', function () { var o = P(); self.gs.cs = self.parseCS(o); var cs = self.gs.cs; self.gs.color = cs.fam === 'Separation' ? (function () { self.gs.cs = cs; self.setcolorN([1]); return self.gs.color; })() : cs.fam === 'DeviceCMYK' ? solidCmyk(0, 0, 0, 1) : cs.fam === 'DeviceRGB' ? solidRgb(0, 0, 0) : solidGray(0); });
    def('setcolor', function () {
      var comps = [];
      var cs = self.gs.cs, n = cs.fam === 'DeviceCMYK' ? 4 : cs.fam === 'DeviceRGB' ? 3 : 1;
      for (var i = 0; i < n; i++) comps.unshift(P());
      comps = comps.map(function (v) { return typeof v === 'number' ? v : 0; });
      self.setcolorN(comps);
    });
    def('setpattern', function () { P(); B.warn('パターンは未対応'); });
    def('currentcolorspace', function () { U(new PName(self.gs.cs.fam, true)); });
    // パス
    def('newpath', function () { self.gs.path = []; self.gs.cur = null; });
    def('moveto', function () { var y = N(), x = N(); self.moveto(x, y); });
    def('lineto', function () { var y = N(), x = N(); self.lineto(x, y); });
    def('curveto', function () { var y3 = N(), x3 = N(), y2 = N(), x2 = N(), y1 = N(), x1 = N(); self.curveto(x1, y1, x2, y2, x3, y3); });
    def('rmoveto', function () { var dy = N(), dx = N(), c = self.userCur(); self.moveto(c[0] + dx, c[1] + dy); });
    def('rlineto', function () { var dy = N(), dx = N(), c = self.userCur(); self.lineto(c[0] + dx, c[1] + dy); });
    def('rcurveto', function () { var d3y = N(), d3x = N(), d2y = N(), d2x = N(), d1y = N(), d1x = N(), c = self.userCur(); self.curveto(c[0] + d1x, c[1] + d1y, c[0] + d2x, c[1] + d2y, c[0] + d3x, c[1] + d3y); });
    def('closepath', function () { self.closepath(); });
    def('currentpoint', function () { var c = self.userCur(); U(c[0]); U(c[1]); });
    def('arc', function () { var a2 = N(), a1 = N(), r = N(), y = N(), x = N(); self.arc(x, y, r, a1, a2, true); });
    def('arcn', function () { var a2 = N(), a1 = N(), r = N(), y = N(), x = N(); self.arc(x, y, r, a1, a2, false); });
    def('arct', function () {
      var r = N(), y2 = N(), x2 = N(), y1 = N(), x1 = N(), c = self.userCur();
      var x0 = c[0], y0 = c[1], v1x = x0 - x1, v1y = y0 - y1, v2x = x2 - x1, v2y = y2 - y1;
      var l1 = Math.hypot(v1x, v1y), l2 = Math.hypot(v2x, v2y);
      if (l1 < 1e-9 || l2 < 1e-9 || r <= 0) { self.lineto(x1, y1); return; }
      v1x /= l1; v1y /= l1; v2x /= l2; v2y /= l2;
      var cosA = v1x * v2x + v1y * v2y, ang = Math.acos(Math.max(-1, Math.min(1, cosA))), sinA = Math.sin(ang);
      if (sinA < 1e-9) { self.lineto(x1, y1); return; }
      var t = r / Math.tan(ang / 2), p1x = x1 + v1x * t, p1y = y1 + v1y * t, p2x = x1 + v2x * t, p2y = y1 + v2y * t;
      self.lineto(p1x, p1y);
      var k = 4 / 3 * Math.tan((Math.PI - ang) / 4);
      self.curveto(p1x - v1x * k * t, p1y - v1y * k * t, p2x - v2x * k * t, p2y - v2y * k * t, p2x, p2y);
      U(p1x); U(p1y); U(p2x); U(p2y); self.os.length -= 4;
    });
    def('clippath', function () { if (self.bb) { var b = self.bb; self.gs.path = self.rectPath0(b[0], b[1], b[2] - b[0], b[3] - b[1]); self.gs.cur = [b[0], b[1]]; } });
    def('flattenpath', function () { }); def('reversepath', function () { B.warn('reversepath は未対応'); });
    def('strokepath', function () { B.warn('strokepath は未対応'); });
    def('pathbbox', function () { var b = pathBox(self.gs.path); U(b.l); U(b.t); U(b.r); U(b.b); });
    // 描画
    def('fill', function () { self.paint(true, false, 'nonzero'); self.gs.path = []; self.gs.cur = null; });
    def('eofill', function () { self.paint(true, false, 'evenodd'); self.gs.path = []; self.gs.cur = null; });
    def('stroke', function () { self.paint(false, true); self.gs.path = []; self.gs.cur = null; });
    def('clip', function () { self.setClip('nonzero'); });
    def('eoclip', function () { self.setClip('evenodd'); });
    def('rectfill', function () { var h = N(), w = N(), y = N(), x = N(); self.paint(true, false, 'nonzero', self.rectPath(x, y, w, h)); });
    def('rectstroke', function () { var h = N(), w = N(), y = N(), x = N(); self.paint(false, true, 'nonzero', self.rectPath(x, y, w, h)); });
    def('rectclip', function () { var h = N(), w = N(), y = N(), x = N(), sv = self.gs.path; self.gs.path = self.rectPath(x, y, w, h); self.setClip('nonzero'); self.gs.path = []; });
    def('shfill', function () { self.shfill(P()); });
    def('image', function () { B.warn('画像を読み飛ばした'); });
    def('imagemask', function () { B.warn('画像を読み飛ばした'); });
    def('colorimage', function () { B.warn('画像を読み飛ばした'); });
    // フォントと文字
    def('findfont', function () { var k = P(), d = new PDict(); d.m.set('/FontName', k); U(d); });
    def('scalefont', function () { var s = N(), f = P(); var d = new PDict(); f.m.forEach(function (v, k) { d.m.set(k, v); }); d.m.set('/Size', s); U(d); });
    def('makefont', function () { var m = P(), f = P(); var d = new PDict(); f.m.forEach(function (v, k) { d.m.set(k, v); }); d.m.set('/Size', Math.hypot(m.a[0], m.a[1])); U(d); });
    def('setfont', function () { var f = P(); var n = f.m.get('/FontName'); self.gs.font = { name: n instanceof PName ? n.n : '', size: f.m.get('/Size') || 1 }; });
    def('selectfont', function () { var sz = P(), n = P(); self.gs.font = { name: n instanceof PName ? n.n : '', size: typeof sz === 'number' ? sz : 12 }; });
    def('currentfont', function () { var d = new PDict(); d.m.set('/FontName', new PName((self.gs.font || {}).name || 'Helvetica', true)); d.m.set('/Size', (self.gs.font || {}).size || 1); U(d); });
    def('show', function () { var s = P(); self.showText(s.s); });
    def('ashow', function () { var s = P(); P(); P(); self.showText(s.s); });
    def('widthshow', function () { var s = P(); P(); P(); P(); P(); self.showText(s.s); });
    def('awidthshow', function () { var s = P(); for (var i = 0; i < 6; i++) P(); self.showText(s.s); });
    def('kshow', function () { var s = P(); P(); self.showText(s.s); });
    def('xshow', function () { P(); var s = P(); self.showText(s.s); });
    def('yshow', function () { P(); var s = P(); self.showText(s.s); });
    def('xyshow', function () { P(); var s = P(); self.showText(s.s); });
    def('stringwidth', function () { var s = P(), f = self.gs.font || { size: 12 }; U(s.s.length * f.size * 0.5); U(0); });
    def('charpath', function () { P(); P(); B.warn('charpath は未対応'); });

    if (this.dialect === 'agm') this.defAGM();
  };

  // Illustrator 9 以降の EPS が使う短縮演算子（Adobe_AGM の書き方）
  Interp.prototype.defAGM = function () {
    var self = this, sys = this.sys;
    function def(name, fn) { sys.m.set('/' + name, fn); }
    function alias(a, b) { sys.m.set('/' + a, sys.m.get('/' + b)); }
    var P = function () { return self.pop(); }, N = function () { return self.num(); }, U = function (v) { self.push(v); };
    alias('mo', 'moveto'); alias('li', 'lineto'); alias('cv', 'curveto'); alias('cp', 'closepath'); alias('np', 'newpath');
    alias('lw', 'setlinewidth'); alias('ml', 'setmiterlimit'); alias('ct', 'concat'); alias('pgsv', 'gsave'); alias('pgrs', 'grestore');
    def('lc', function () { self.gs.cap = ['butt', 'round', 'square'][N()] || 'butt'; });
    def('lj', function () { self.gs.join = ['miter', 'round', 'bevel'][N()] || 'miter'; });
    def('dsh', function () { var ph = N(), a = P(); self.gs.dash = a instanceof PArr && a.a.length ? a.a.map(Number) : null; });
    def('sop', function () { self.gs.op = !!P(); });
    def('cmyk', function () { var k = N(), y = N(), m = N(), c = N(); self.gs.cs = { fam: 'DeviceCMYK' }; self.gs.color = solidCmyk(c, m, y, k); });
    def('nzopmsc', function () { var k = N(), y = N(), m = N(), c = N(); self.gs.color = solidCmyk(c, m, y, k); });
    def('f', function () { self.paint(true, false, 'nonzero'); self.gs.path = []; self.gs.cur = null; });
    def('F', function () { self.paint(true, false, 'nonzero'); self.gs.path = []; self.gs.cur = null; });
    def('f*', function () { self.paint(true, false, 'evenodd'); self.gs.path = []; self.gs.cur = null; });
    def('@', function () { self.paint(false, true); self.gs.path = []; self.gs.cur = null; });
    def('clp', function () { self.setClip('nonzero'); self.gs.path = []; self.gs.cur = null; });
    def('eoclp', function () { self.setClip('evenodd'); self.gs.path = []; self.gs.cur = null; });
    def('sadj', function () { P(); });
    def('ct_VMDictPut', function () { P(); P(); });
    def('nf', function () { P(); P(); P(); });
    def('rp', function () { var proc = P(), n = N(); for (var i = 0; i < n; i++) self.execObj(proc); });
    def('msf', function () {
      var m = P(), nm = P(), name = nm instanceof PName ? nm.n : '';
      name = name.replace(/^[A-Z]{6}\+/, '').replace(/\*\d+$/, '');
      self.gs.font = { name: name, size: Math.hypot(m.a[0], m.a[1]) };
    });
    def('sh', function () { var s = P(); self.showText(s.s); });
    // リソース
    def('add_res', function () {
      var cat = P(), val = P(), name = P();
      var c = cat instanceof PName ? cat.n : '', nm = name instanceof PName ? name.n : String(name);
      if (self.res[c]) self.res[c][nm] = val;
    });
    def('get_res', function () {
      var cat = P(), name = P();
      var c = cat instanceof PName ? cat.n : '', nm = name instanceof PName ? name.n : String(name);
      var v = self.res[c] ? self.res[c][nm] : undefined;
      U(v === undefined ? null : v);
    });
    def('get_csa_by_name', function () { P(); U(null); });
    def('clonedict', function () { var d = P(), n = new PDict(); d.m.forEach(function (v, k) { n.m.set(k, v); }); U(n); });
    def('sepcs', function () { // tint dict sepcs → 色空間を特色にする
      var d = P(), t = P();
      var comps = d.m.get('/Components'), nm = d.m.get('/Name');
      self.gs.cs = { fam: 'Separation', name: nm instanceof PStr ? nm.s : '', comp: comps instanceof PArr ? comps.a.map(Number) : null, alt: 'DeviceCMYK' };
      self.gs.color = (function () { self.setcolorN([typeof t === 'number' ? t : 1]); return self.gs.color; })();
    });
    def('sep', function () { var t = P(); self.setcolorN([typeof t === 'number' ? t : 1]); });
    ['level3', 'level2'].forEach(function (n) { def(n, function () { U(true); }); });
  };

  function runPS(text, hdr, B, dialect) {
    var bb = hdr.hires || hdr.bb;
    var ip = new Interp(B, bb, dialect);
    B.mergeFillStroke = true;
    var start = 0, end = text.length;
    if (dialect === 'agm') {
      var p = text.indexOf('%%EndPageSetup');
      if (p >= 0) start = p;
      var q = text.indexOf('\n%%PageTrailer', start); if (q < 0) q = text.indexOf('\n%%Trailer', start); if (q > 0) end = q;
      ip.runSource(text.slice(0, end), start);
    } else {
      // 多ページは先頭ページだけ描く。Trailer 以降は読まない
      ip.runSource(text, 0);
    }
    return ip;
  }

  // ===================================================================== 入口
  function sniff(x) {
    if (x === null || x === undefined) return null;
    var u8 = typeof x === 'string' ? null : toU8(x), head;
    if (u8) {
      if (u8.length >= 4 && u8[0] === 0xC5 && u8[1] === 0xD0 && u8[2] === 0xD3 && u8[3] === 0xC6) return 'eps-binary';
      head = latin1(u8, 0, Math.min(u8.length, 4096));
    } else head = x.slice(0, 4096);
    head = head.replace(/^[\s\ufeff\u00ef\u00bb\u00bf]+/, '');
    var pi = head.indexOf('%PDF-');
    if (pi >= 0 && pi < 1024 && head.indexOf('%!PS') !== 0) return 'pdf';
    if (head.indexOf('%!PS') === 0) {
      var line = head.split(/[\r\n]/)[0];
      if (/EPSF/.test(line) || /%%BoundingBox/.test(head.slice(0, 2000)) && /EPSF/.test(head.slice(0, 600))) return 'eps';
      if (/Adobe Illustrator/.test(head) || /%AI\d+_/.test(head)) return 'ai-ps';
      return 'eps';
    }
    return null;
  }

  function parse(x) {
    var kind0 = sniff(x);
    if (kind0 === null) throw new Error('PostScript / EPS / AI として読めない');
    var u8 = typeof x === 'string' ? null : toU8(x), text;
    var B = new Builder();
    if (kind0 === 'pdf') {
      var off = 0;
      if (u8) { var s0 = latin1(u8, 0, Math.min(u8.length, 1024)); off = Math.max(0, s0.indexOf('%PDF-')); }
      return { kind: 'pdf-inside', pdfBytes: u8 ? u8.subarray(off) : null, warnings: [] };
    }
    if (kind0 === 'eps-binary') {
      var psOff = rd32(u8, 4), psLen = rd32(u8, 8);
      if (!psLen || psOff + psLen > u8.length) psLen = u8.length - psOff;
      u8 = u8.subarray(psOff, psOff + psLen);
      B.warn('バイナリEPSのプレビュー部分は使わず PostScript 部分だけ読んだ');
    }
    text = u8 ? latin1(u8) : x;
    text = text.replace(/\r\n?/g, '\n');

    var hdr = headerInfo(text), head = hdr.head;
    var hasAGM = /Adobe_AGM_Core/.test(text.slice(0, Math.min(text.length, 400000)));
    var aiNative = /%AI5_FileFormat|%AI3_ColorUsage|procset Adobe_Illustrator_AI[35]/.test(head) && text.indexOf('%%EndSetup') > 0 && !hasAGM;
    var isEps = kind0 === 'eps' || kind0 === 'eps-binary';
    if (/%AI5_FileFormat|%AI3_ColorUsage|procset Adobe_Illustrator_AI[35]/.test(head) && text.indexOf('%%EndSetup') < 0 && !hasAGM) throw new Error('Illustrator ファイルが途中で切れている（%%EndSetup が無い）');
    var bb = hdr.hires || hdr.bb, result;

    if (aiNative) {
      var isAI3 = /procset Adobe_Illustrator_AI3|Illustrator\(TM\)\s*3/.test(head) && !/%AI5_FileFormat/.test(head);
      var kind = isEps ? 'ai-eps' : (isAI3 ? 'ai3' : 'ai8');
      parseAINative(text, hdr, B, kind);
      return B.finish(kind, bb, { source: kind0 });
    }
    // Illustrator 9 以降: PDF互換データがあれば PDF として返す
    if (hasAGM || /%AI9_PrivateData/.test(text)) {
      if (u8) {
        var pi = latin1(u8).indexOf('%PDF-');
        if (pi > 0 && /%AI9_PrivateData/.test(text)) {
          var tail = latin1(u8).lastIndexOf('%%EOF');
          return { kind: 'pdf-inside', pdfBytes: u8.subarray(pi, tail > pi ? tail + 5 : u8.length), warnings: B.warnings() };
        }
      }
      B.warn('Illustrator 9 以降の EPS：PDF互換データが無いので、印刷用の PostScript から図形だけ読んだ（AI本体のデータは圧縮されていて読めない）');
      runPS(text, hdr, B, 'agm');
      return B.finish('ai-eps', bb, { source: kind0 });
    }
    runPS(text, hdr, B, 'ps');
    return B.finish('ps', bb, { source: kind0 });
  }

  var api = { sniff: sniff, parse: parse, version: 1 };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.BKPostScript = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this));
