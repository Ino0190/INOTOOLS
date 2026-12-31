// 人の 3D。腕と脚は、平安京の「鞠の童」と同じ仕組み(ゴムの曲げ)で動かす:
//  付け根から手首(足首)までを 1 本の筒にして、肘(膝)の関節は筒を丸ごと回さず、頂点ごとに重みを掛けてしならせる。
//  重み w = 筒の軸の上の位置 t(付け根 0・先 1)が、肘の前後 ±0.17 でなめらかに 0 → 1 になる値。頂点を「w × 肘の角度」だけ肘のまわりに回す。
//  手(足)をどこへ持っていくかを渡すと、肘(膝)の角度と付け根の向きを決める(2 本の骨の逆運動学)。
//  向き: 人の前が +x、上が +y、左右が z。足もとの真ん中が原点。単位は m。vendor/three.min.js が先に読み込まれていること。
//  使い方: const p = PLPerson.create({ body, legs, skin }); 親.add(p.g); p.pose({ hands: [左の的, 右の的], walk: 歩みの位相, stride: 歩幅 });
(function (root, createLibrary) {
  // PhysicsLab は標準の THREE、CadKit は編集画面の THREE モジュールで同じ人物を生成する。
  root.createPLPersonLibrary = createLibrary;
  if (root.THREE) root.PLPerson = createLibrary(root.THREE);
})(window, function (THREE) {
  const V3 = THREE.Vector3, BEND = 0.17;
  const smooth = (t, a, b) => { const x = Math.max(0, Math.min(1, (t - a) / (b - a))); return x * x * (3 - 2 * x); };

  // 1 本の筒。休みの形は、付け根を原点にして -y へ長さ L。r0 = 付け根の半径、r1 = 先の半径、te = 肘(膝)の位置(0..1)
  function limb(L, te, r0, r1, material, upperGain=0, jointGain=0) {
    const pts = [], cap = 4, body = 18;
    const jointRadius = r0*(1+jointGain);
    for (let i = 0; i <= cap; i++) { const a = i / cap * Math.PI / 2; pts.push(new THREE.Vector2(Math.max(1e-4, jointRadius * Math.sin(a)), jointRadius * Math.cos(a))); }
    for (let i = 1; i <= body; i++) {
      const t = i/body;
      const gain = (jointGain+(upperGain-jointGain)*smooth(t,0,.16))*(1-smooth(t,.31,te));
      pts.push(new THREE.Vector2((r0+(r1-r0)*t)*(1+gain),-L*t));
    }
    for (let i = 1; i <= cap; i++) { const a = i / cap * Math.PI / 2; pts.push(new THREE.Vector2(Math.max(1e-4, r1 * Math.cos(a)), -L - r1 * Math.sin(a))); }
    pts.reverse();   // 🚫 上から下へ並べたままだと面が裏返り、筒が外形線の黒い殻だけに見えた(LatheGeometry は下から上へ並べる)
    const geo = new THREE.LatheGeometry(pts, 12), pos = geo.getAttribute('position'), nor = geo.getAttribute('normal');
    const rp = Float32Array.from(pos.array), rn = Float32Array.from(nor.array), w = new Float32Array(pos.count);
    for (let i = 0; i < pos.count; i++) w[i] = smooth(-rp[i * 3 + 1] / L, te - BEND, te + BEND);
    geo.boundingSphere = new THREE.Sphere(new V3(), L + Math.max(r0, r1) + 0.02);   // どんな姿でも付け根から L の中にある
    geo.userData.olLive = true;                                                     // 外形線は、動いたあとの法線で押し出す(ploutline.js)
    const mesh = new THREE.Mesh(geo, material); mesh.castShadow = true;
    const L1 = L * te, L2 = L - L1, q = new THREE.Quaternion(), q2 = new THREE.Quaternion(), m = new THREE.Matrix4(), dir = new V3(), wb = new V3(), e = new V3(), pp = new V3(), cr = new V3();
    const api = { mesh, L, end: new V3(), fore: new V3(), flex: 0,
      // S = 付け根の位置、T = 手首(足首)を持っていく先、pole = 肘(膝)を向けたい向き。どれも親の座標
      set(S, T, pole) {
        dir.copy(T).sub(S); let d = dir.length(); if (d < 1e-6) { dir.set(0, -1, 0); d = 1e-6; } else dir.multiplyScalar(1 / d);
        d = Math.max(Math.abs(L1 - L2) + 1e-3, Math.min(L1 + L2 - 1e-4, d));
        const phi = Math.acos(Math.max(-1, Math.min(1, (d * d - L1 * L1 - L2 * L2) / (2 * L1 * L2))));   // 肘の曲げ(0 = まっすぐ)
        wb.set(L2 * Math.sin(phi), -L1 - L2 * Math.cos(phi), 0).multiplyScalar(1 / d); q.setFromUnitVectors(wb, dir);
        e.set(0, -L1, 0).applyQuaternion(q); e.addScaledVector(dir, -e.dot(dir)); pp.copy(pole).addScaledVector(dir, -pole.dot(dir));
        if (e.lengthSq() > 1e-10 && pp.lengthSq() > 1e-10) { const psi = Math.atan2(dir.dot(cr.crossVectors(e, pp)), e.dot(pp)); q2.setFromAxisAngle(dir, psi); q.premultiply(q2); }
        m.makeRotationFromQuaternion(q); const M = m.elements, P = pos.array, N = nor.array;
        for (let i = 0, k = 0; i < w.length; i++, k += 3) { const a = w[i] * phi, c = Math.cos(a), s = Math.sin(a);
          const x0 = rp[k], y0 = rp[k + 1] + L1, z = rp[k + 2], x = x0 * c - y0 * s, y = x0 * s + y0 * c - L1;
          P[k] = M[0] * x + M[4] * y + M[8] * z; P[k + 1] = M[1] * x + M[5] * y + M[9] * z; P[k + 2] = M[2] * x + M[6] * y + M[10] * z;
          const nx0 = rn[k], ny0 = rn[k + 1], nz = rn[k + 2], nx = nx0 * c - ny0 * s, ny = nx0 * s + ny0 * c;
          N[k] = M[0] * nx + M[4] * ny + M[8] * nz; N[k + 1] = M[1] * nx + M[5] * ny + M[9] * nz; N[k + 2] = M[2] * nx + M[6] * ny + M[10] * nz; }
        pos.needsUpdate = true; nor.needsUpdate = true; mesh.position.copy(S);
        api.flex = phi; api.end.copy(S).addScaledVector(dir, d); api.fore.set(Math.sin(phi), -Math.cos(phi), 0).applyQuaternion(q);   // 手首の位置と、前腕(すね)の向き
        return api; } };
    return api;
  }

  // 胴。腰の上から首の付け根までを 1 つの形にして、腕や脚と同じ仕組みで腰のすぐ上(y 1.03〜1.21)だけをしならせて前かがみにする。
  //  裾は腰の上のほう(y 0.97〜1.04)にかぶせ、腰より少しだけ広くする(利用者「上着が腰の方にも被っているべきかな」)。裾の下は内側へ巻き込んで閉じる。
  //  腰(ズボンの上の部分)は、裾の下に高さ 17 cm ぶん見える(利用者「腰がもうちょっと見えるといいな」＝高さのこと)
  //  形は 2 つを合わせた 1 つの面(利用者「両腕の間をハンガーみたいに繋げられる？そのハンガー部分が胴体と一体化しているイメージ」):
  //   ① 体: 回転体(下から 裾 → くびれ → 胸 → 首の付け根)を、前後に 0.58 倍に潰したもの(「胴体は少し前後が狭いと人っぽさが出るかも」)
  //   ② ハンガー: 左の肩(腕の付け根)から首の下を通って右の肩へ渡る、への字の筒。両端は腕の付け根と同じ太さ
  //  高さごとに、中心から外へ見て①か②のいちばん外の所を面にする＝継ぎ目のない 1 つの形になり、外形線も 1 つになる
  const PV = 1.09, SHY = 1.365, HEADY = 1.59;      // 前かがみの支点の高さ、肩(腕の付け根)の高さ、頭の部品の原点の高さ
  // 体つき。m = 男の人、f = 女の人(利用者「男の人だよね？女性も作れる？」)。女の人は、肩幅を狭く、くびれを細く、腕と脚を細くする。腰の幅は同じ。
  //  髪は、もみあげを細く長く、えり足を低くして、後ろで 1 つに結んだ髪(tail)を下げる。
  //  shz = 肩の左右の位置、hw・lr = 脚の左右の位置と太さ、arm = 腕の付け根と手首の太さ、prof = 胴の輪郭(高さ, 半径)
  const BUILD = {
    m: { key: 'm', scale: 0.975, shz: 0.2, hw: 0.085, lr: 0.072, arm: [0.045, 0.05], hand: 0.055, ankle: 0.052, tail: 0,
      prof: [[0.972, 0.15], [0.985, 0.166], [1.04, 0.163], [1.11, 0.15], [1.22, 0.172], [1.30, 0.184], [1.36, 0.176], [1.40, 0.146], [1.43, 0.10], [1.455, 0.06], [1.47, 0.02]] },
    f: { key: 'f', scale: 0.915, shz: 0.172, hw: 0.091, lr: 0.066, arm: [0.038, 0.043], hand: 0.048, ankle: 0.046, tail: 0.19,
      prof: [[0.972, 0.15], [0.985, 0.166], [1.04, 0.160], [1.11, 0.130], [1.22, 0.156], [1.30, 0.164], [1.36, 0.154], [1.40, 0.130], [1.43, 0.094], [1.455, 0.058], [1.47, 0.02]] } };
  // 旧CadKit保存モデルでは元の関節中心を再現する。現行は肩先と腿を広げ、袖口と裾を絞る。
  const fitted = {...BUILD.m, key:'m2', closeFit:true, shz:.212, lr:.0775, ankle:.053, arm:[.054,.0455]};
  const current = {...fitted, key:'m3', shz:fitted.shz*1.05, shoulderGain:.05, upperGain:.08, headScale:1.10, gluteDepth:.019};
  // 着座用。胸郭と骨盤から袖・腿へ太さをつなぎ、手首・足首と四肢長は既存の操作点に合わせる。
  const operator = {...current, key:'m4', shz:.228, hw:.089, lr:.085, arm:[.061,.046],
    upperGain:.14, shoulderGain:.09, chestDepth:.16,
    prof:current.prof.map(([y,r])=>[y,r*(1+.09*(1-smooth(y,1.35,1.45)))])};
  const cabOperator={...operator,key:'m6',scale:1.018,shz:.237,headScale:1.05,legLength:.83};
  const torsoRest = {};
  function torsoShape(b) {
    if (torsoRest[b.key]) return torsoRest[b.key];
    const K = 0.58, prof = b.prof, SHZ = b.shz;
    const sp = new THREE.SplineCurve(prof.map(q => new THREE.Vector2(q[1], q[0]))).getPoints(220);
    const R = y => { if (y <= sp[0].y) return sp[0].x; for (let k = 1; k < sp.length; k++) if (y <= sp[k].y) { const a = sp[k - 1], b = sp[k], f = (y - a.y) / Math.max(1e-9, b.y - a.y); return a.x + (b.x - a.x) * f; } return 0; };
    const hang = [[-SHZ, SHY], [-0.06, 1.398], [0, 1.402], [0.06, 1.398], [SHZ, SHY]];        // ハンガーの芯(z, y)。🚫 真ん中を y 1.424 まで上げたら、首が肩に埋まって見えた
    const inside = (x, y, z) => {
      const a = R(y);
      const chest = smooth(y,1.09,1.23)*(1-smooth(y,1.32,1.42)), hem = 1-smooth(y,1.00,1.12);
      const depth = a*K*(b.closeFit ? 1+(b.chestDepth??.065)*chest-.085*hem : 1);
      if (a > 1e-4 && (x/depth)**2 + (z/a)**2 <= 1) return true;
      // シャツが重なる高さではズボンの小判形に沿わせ、脇だけが裾を突き抜けるのを防ぐ。
      if(b.closeFit && y < 1.095){
        const cover=(b.lr+.006)*(1-smooth(y,1.045,1.095));
        if(x*x+Math.max(0,Math.abs(z)-b.hw)**2<=cover*cover)return true;
      }
      let best = 1e9, bz = 0; for (let k = 0; k + 1 < hang.length; k++) { const A = hang[k], B = hang[k + 1], dz = B[0] - A[0], dy = B[1] - A[1], f = Math.max(0, Math.min(1, ((z - A[0]) * dz + (y - A[1]) * dy) / (dz * dz + dy * dy))), qz = A[0] + dz * f, qy = A[1] + dy * f, d2 = (z - qz) * (z - qz) + (y - qy) * (y - qy); if (d2 < best) { best = d2; bz = qz; } }
      const shoulder = b.closeFit ? (.006+.053*(b.shoulderGain||0))*smooth(Math.abs(bz),.055,SHZ) : 0;
      const rho = .047+shoulder+.006*(1-Math.min(1,Math.abs(bz)/SHZ)); return x*x+best<=rho*rho; };
    const ys = [], N = 44; for (let y = 0.972; y < 1.30; y += 0.02) ys.push(y); for (let y = 1.30; y <= 1.47; y += 0.006) ys.push(y);
    const pos = [], idx = [], ring = (y, f) => { for (let i = 0; i < N; i++) { const a = i / N * Math.PI * 2, cx = Math.cos(a), cz = Math.sin(a); let r = 0.34; while (r > 0.002 && !inside(cx * r, y, cz * r)) r -= 0.004;
      if (r > 0.002) { let lo = r, hi = r + 0.004; for (let q = 0; q < 12; q++) { const m = (lo + hi) / 2; if (inside(cx * m, y, cz * m)) lo = m; else hi = m; } r = lo; } else r = 0.002;
      const x = cx*r*f, z = cz*r*f;
      // 背側の僧帽筋。首の後ろから肩先へ薄くなり、鎖骨側と腕の付け根は元の高さに戻る。
      const rise = .042*smooth(-x, -.010, .048)*(1-smooth(Math.abs(z), .052, SHZ+.01))*smooth(y, 1.27, 1.445);
      pos.push(x-.30*rise, y+rise, z); } };
    ring(0.972, 0.62); pos.forEach((v, k) => { if (k % 3 === 1) pos[k] = 0.994; });      // 裾の下: 内側へ巻き込む
    ys.forEach(y => ring(y, 1));
    { const n0 = pos.length - N * 3, yTop = pos[n0 + 1] + 0.003; for (let i = 0; i < N; i++) pos.push(pos[n0 + i * 3] * 0.02, yTop, pos[n0 + i * 3 + 2] * 0.02); }      // いちばん上を閉じる
    const M = pos.length / 3 / N; for (let k = 0; k + 1 < M; k++) for (let i = 0; i < N; i++) { const a = k * N + i, b = k * N + (i + 1) % N, c = a + N, d = b + N; idx.push(a, b, c, b, d, c); }
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); g.setIndex(idx); g.computeVertexNormals();
    const probe = Math.floor(M / 2) * N + Math.round(N / 4);                                // 真ん中の高さの +z 側の点。法線が外を向いていなければ面を裏返す
    if (g.getAttribute('normal').getZ(probe) < 0) { for (let f = 0; f < idx.length; f += 3) { const t = idx[f + 1]; idx[f + 1] = idx[f + 2]; idx[f + 2] = t; } g.setIndex(idx); g.computeVertexNormals(); }
    return torsoRest[b.key] = { pos: Float32Array.from(g.getAttribute('position').array), nor: Float32Array.from(g.getAttribute('normal').array), idx };
  }
  function torso(material, b) {
    const T = torsoShape(b), geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.BufferAttribute(Float32Array.from(T.pos), 3)); geo.setAttribute('normal', new THREE.BufferAttribute(Float32Array.from(T.nor), 3)); geo.setIndex(T.idx);
    const pos = geo.getAttribute('position'), nor = geo.getAttribute('normal'), rp = T.pos, rn = T.nor, w = new Float32Array(pos.count);
    for (let i = 0; i < pos.count; i++) w[i] = smooth(rp[i * 3 + 1], 1.03, 1.21);
    geo.boundingSphere = new THREE.Sphere(new V3(0, 1.15, 0), 0.75); geo.boundingBox = new THREE.Box3(new V3(-0.6, 0.9, -0.6), new V3(0.6, 1.6, 0.6)); geo.userData.olLive = true;
    const mesh = new THREE.Mesh(geo, material); mesh.castShadow = true;
    return { mesh, bend(lean) { const P = pos.array, N = nor.array;
      for (let i = 0, k = 0; i < w.length; i++, k += 3) { const a = -lean * w[i], c = Math.cos(a), sn = Math.sin(a), x = rp[k], y = rp[k + 1] - PV;
        P[k] = x * c - y * sn; P[k + 1] = x * sn + y * c + PV; N[k] = rn[k] * c - rn[k + 1] * sn; N[k + 1] = rn[k] * sn + rn[k + 1] * c; }
      pos.needsUpdate = true; nor.needsUpdate = true; } };
  }

  // 形を変えた球の法線を作り直す。継ぎ目とてっぺんの、同じ位置にある点の法線は平均してそろえる
  function weld(geo) {
    geo.computeVertexNormals(); const pos = geo.getAttribute('position'), nor = geo.getAttribute('normal'), sum = new Map(), key = i => Math.round(pos.getX(i) * 1e5) + ',' + Math.round(pos.getY(i) * 1e5) + ',' + Math.round(pos.getZ(i) * 1e5);
    for (let i = 0; i < pos.count; i++) { const q = sum.get(key(i)) || [0, 0, 0]; q[0] += nor.getX(i); q[1] += nor.getY(i); q[2] += nor.getZ(i); sum.set(key(i), q); }
    for (let i = 0; i < pos.count; i++) { const q = sum.get(key(i)), l = Math.hypot(q[0], q[1], q[2]) || 1; nor.setXYZ(i, q[0] / l, q[1] / l, q[2] / l); }
    geo.computeBoundingBox(); geo.computeBoundingSphere(); return geo;
  }
  // 水平断面を顎先・下顎角・頬骨・こめかみ・後頭部・頭頂へつなぐ。前は +x。
  // 各段は [高さ, 正面, 後端, 半幅]。顔面の起伏は同じ皮膚面に付ける。
  const skull = [
    [-.122, .049, .044, .003], [-.116, .069, .020, .024], [-.104, .078,-.019,.045],
    [-.084, .080,-.057,.060], [-.061,.086,-.077,.071], [-.040,.088,-.092,.077],
    [-.018,.090,-.104,.082], [.008,.092,-.108,.083], [.032,.093,-.106,.082],
    [.054,.088,-.099,.080], [.074,.077,-.089,.072], [.091,.057,-.073,.057],
    [.102,.031,-.050,.036], [.107,-.007,-.011,.002]
  ];
  const bell = (v, w) => Math.exp(-(v * v) / (w * w));
  // 下唇の下のくぼみ・顎隆起・耳の下の下顎角を別々の高さに置く。
  const operatorSkull=skull.map(([h,front,back,width])=>{
    const cranium=bell(h-.005,.058);
    return [h,front,back-.009*cranium,width+.002*cranium];
  });
  const cabSkull=operatorSkull.map(row=>row.slice());
  // Carry the back of the occiput down into the nape, with a small flare at
  // the collar. The front contours turn back under the chin into the throat.
  const napeSkull=[
    [-.165,-.004,-.017,.003],[-.150,.023,-.069,.040],[-.135,.030,-.077,.048],
    [-.124,.034,-.073,.049],[-.118,.054,-.070,.050],[-.116,.069,-.069,.051],
    [-.104,.078,-.070,.054],[-.084,.080,-.075,.063],[-.061,.086,-.084,.073],
    ...cabSkull.filter(row=>row[0]>-.061)
  ];
  const heads = new Map();
  function headGeo(profileRows=skull) {
    if (heads.has(profileRows)) return heads.get(profileRows);
    const geo = new THREE.SphereGeometry(1, 80, 64), pos = geo.getAttribute('position');
    const profile = new THREE.CatmullRomCurve3(profileRows.map(p => new V3(p[1], p[2], p[3])), false, 'catmullrom', .45);
    for (let i = 0; i < pos.count; i++) {
      const uy=pos.getY(i),low=profileRows[0][0],y=low+(uy+1)*.5*(profileRows.at(-1)[0]-low);
      let k = 0; while (k < profileRows.length - 2 && y > profileRows[k + 1][0]) k++;
      const f = (y - profileRows[k][0]) / (profileRows[k+1][0] - profileRows[k][0]);
      const r = profile.getPoint(Math.max(0,Math.min(1,(k + f) / (profileRows.length - 1))));
      const angle = Math.atan2(pos.getZ(i), pos.getX(i)), c = Math.cos(angle);
      let z = Math.abs(uy) > .99999 ? 0 : r.z * Math.sin(angle);
      let x = (r.x + r.y) / 2;
      if (Math.abs(uy) < .99999) x += (r.x - r.y) / 2 * Math.sign(c) * Math.pow(Math.abs(c), c > 0 ? .70 : 1);
      if(profileRows===cabSkull||profileRows===napeSkull){
        const jaw=bell(y+.086,.023);
        z*=1+.062*jaw*(1-c*c);
        // Keep the chin behind the lower lip and shorten its underside.
        x-=.003*bell(y+.103,.016)*bell(z,.035)*smooth(x,.018,.065);
      }
      if(profileRows===operatorSkull){
        const chin=bell(y+.106,.017)*bell(z,.035);
        const fold=bell(y+.082,.007)*bell(z,.021);
        // 顎先だけを前に出す。口の下のくぼみは頬まで一周させない。
        x+=(.0105*chin-.0018*fold)*smooth(x,.018,.065)+.011*(1-smooth(y,-.120,-.102));
        z*=1+.072*bell(y+.081,.022)*(1-c*c);

      }
      if (c > 0) {
        const side = Math.abs(z);
        const nose = .013 * bell(z,.011) * bell(y+.020,.030) + .020 * bell(z,.014) * bell(y+.038,.013);
        const wing = .008 * bell(side-.012,.006) * bell(y+.043,.006);
        const brow = .005 * bell(side-.034,.020) * bell(y-.015,.009);
        const orbit = -.0055 * bell(side-.033,.019) * bell(y+.003,.009);
        const cheek = .006 * bell(side-.048,.020) * bell(y+.030,.019);
        const lips = .004 * bell(z,.021) * bell(y+.070,.007);
        x += c * (nose + wing + brow + orbit + cheek + lips);
      }
      const jawLift=(profileRows===cabSkull||profileRows===napeSkull) ? .004*(1-smooth(y,-.12,-.095)) : 0;
      pos.setXYZ(i,x,y+jawLift,z);
    }
    // CADへ姿勢を焼き込んでも、顔と髪の模様は頭の局所座標に固定する。
    geo.setAttribute('plHeadPoint', pos.clone());
    heads.set(profileRows,weld(geo));return geo;
  }
  // 耳輪とくぼみを一枚の面で作る。上は後ろへ傾き、耳たぶは頭に沿う。
  const ears = new Map();
  function earGeo(side) {
    if (ears.has(side)) return ears.get(side);
    const pos = [], idx = [], n = 24;
    const rings = [[.01,.004],[.32,.0045],[.55,.0075],[.70,.007],[.84,.011],[1,.001]];
    rings.forEach(([r,depth]) => {
      for (let i=0;i<n;i++) {
        const a = i * 2 * Math.PI / n, v = r * Math.sin(a);
        pos.push(.015*r*Math.cos(a)*(1+.18*v)-.004*v,.028*v,side*(depth-.004*v*v));
      }
    });
    for(let j=0;j<rings.length-1;j++) for(let i=0;i<n;i++) {
      const a=j*n+i,b=j*n+(i+1)%n,c=a+n,d=b+n;
      if(side>0) idx.push(a,c,b,b,c,d); else idx.push(a,b,c,b,d,c);
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position',new THREE.Float32BufferAttribute(pos,3)); geo.setIndex(idx); geo.computeVertexNormals();
    ears.set(side,geo); return geo;
  }
  // 手: 雰囲気だけの形(利用者「人の手は作れる？雰囲気でいい」)。指 4 本をまとめた平たい板(ミトン)と、親指。指は動かない。
  //  部品の向き: 指先が -y、親指が +x、手のひらの厚みが z。原点は手首。大きさは k 倍
  let handShape = null;
  function handGeo() {
    if (handShape) return handShape;
    const mit = new THREE.SphereGeometry(1, 16, 12), pm = mit.getAttribute('position');
    for (let i = 0; i < pm.count; i++) { const x = pm.getX(i), y = pm.getY(i), z = pm.getZ(i), t = (1 - y) / 2; pm.setXYZ(i, x * (0.036 + 0.01 * Math.sin(Math.PI * Math.min(1, t * 1.15))), -0.085 + y * 0.085, z * (0.019 - 0.007 * t) - 0.012 * t * t); }      // 手首から指先へ: 幅は甲で広く、厚みは指先で薄く、指先を少し手のひら側へ曲げる
    const th = new THREE.SphereGeometry(1, 10, 8), pt = th.getAttribute('position');
    for (let i = 0; i < pt.count; i++) { const x = pt.getX(i), y = pt.getY(i), z = pt.getZ(i), c = Math.cos(-0.6), sn = Math.sin(-0.6), X = x * 0.014, Y = y * 0.034; pt.setXYZ(i, 0.044 + X * c - Y * sn, -0.052 + X * sn + Y * c, z * 0.013 - 0.006); }      // 親指: 甲の横から斜め前へ
    weld(mit); weld(th);
    return handShape = { mit, th };
  }
  // 同じ頭部断面で帽体と帽子の下に見える頭を分け、頭頂の肌や髪が帽体を突き抜けるのを防ぐ。
  const caps = new Map();
  function capParts(profileRows) {
    if (caps.has(profileRows)) return caps.get(profileRows);
    const skull = headGeo(profileRows), {widthSegments: cols, heightSegments: rows} = skull.parameters;
    const rimRow = Math.round(rows*.40), firstFaceVertex = rimRow*(cols+1);
    const shell = skull.clone(), skin = skull.clone(), upper = [], lower = [];
    const ids = skull.index.array;
    for (let i=0; i<ids.length; i+=3) {
      const face=[ids[i],ids[i+1],ids[i+2]];
      (Math.min(...face)<firstFaceVertex ? upper : lower).push(...face);
    }
    skin.setIndex(lower); shell.setIndex(upper);
    const p=shell.attributes.position, n=skull.attributes.normal;
    for (let i=0; i<firstFaceVertex+cols+1; i++) {
      p.setXYZ(i,p.getX(i)+.006*n.getX(i),p.getY(i)+.007*n.getY(i),p.getZ(i)+.006*n.getZ(i));
    }
    // リムを下へ折り返し、つばの両側や後ろからも頭との隙間が見えないようにする。
    const xyz=Array.from(p.array.slice(0,(firstFaceVertex+cols+1)*3)), next=xyz.length/3;
    for(let i=0;i<=cols;i++){
      const k=firstFaceVertex+i;xyz.push(p.getX(k)*.945,p.getY(k)-.006,p.getZ(k)*.945);
      if(i<cols)upper.push(k,next+i,k+1,next+i,next+i+1,k+1);
    }
    const crown=new THREE.BufferGeometry();crown.setAttribute('position',new THREE.Float32BufferAttribute(xyz,3));crown.setIndex(upper);
    shell.dispose();
    const parts={skin,crown:weld(crown)};caps.set(profileRows,parts);return parts;
  }
  // Oval moulded shell, integral peak, rolled edge and inner return above the ears.
  function helmetGeo(roomier=false) {
    const points=[],indices=[],cols=72;
    const radiusZ=roomier?.104:.096,radiusX=roomier?.123:.117,crown=roomier?.114:.106;
    const ring=(r,h,peak=0,rib=0)=>{
      for(let i=0;i<cols;i++){
        const a=2*Math.PI*i/cols,c=Math.cos(a),z=radiusZ*r*Math.sin(a);
        const ridge=.005*bell(z,.018)*rib;
        const front=Math.max(0,c);
        points.push(-.009+radiusX*r*c+peak*front**4,h+(.004*c+.003*(1-c*c))*r+ridge,z);
      }
    };
    for(let k=0;k<=24;k++){
      const t=(.0001+(1-.0001)*k/24)*Math.PI/2;
      ring(Math.sin(t),.023+crown*Math.cos(t),0,Math.cos(t));
    }
    ring(1.02,.022,.007);ring(1.045,.019,.027);ring(1.042,.016,.027);
    ring(1.005,.016,.005);ring(.953,.020);ring(.945,.028);
    for(let k=23;k>=0;k--){
      const t=(.0001+(1-.0001)*k/24)*Math.PI/2;
      ring(.945*Math.sin(t),.028+(crown-.013)*Math.cos(t));
    }
    for(let j=0;j<points.length/(3*cols)-1;j++)for(let i=0;i<cols;i++){
      const a=j*cols+i,b=j*cols+(i+1)%cols;
      indices.push(a,b,a+cols,b,b+cols,a+cols);
    }
    const g=new THREE.BufferGeometry();g.setAttribute('position',new THREE.Float32BufferAttribute(points,3));
    g.setIndex(indices);return weld(g);
  }
  function helmetStrap(skull){
    const surface=new THREE.Mesh(skull),ray=new THREE.Raycaster(),dir=new V3(0,0,-1);
    const path=new THREE.CatmullRomCurve3([
      new V3(.019,.021,.085),new V3(.016,-.020,.084),new V3(.028,-.068,.065),
      new V3(.044,-.097,.042),new V3(.052,-.114,.023),new V3(.055,-.121,0)
    ]);
    const half=path.getPoints(22),points=[],indices=[];
    for(const side of [1,-1]){
      const line=side===1?half:half.slice(0,-1).reverse();
      for(const p of line){
        for(const edge of [-.004,.004]){
          const x=p.x+edge;
          ray.set(new V3(x,p.y,.14),dir);
          const hit=ray.intersectObject(surface,false)[0];
          const radius=p===half.at(-1)?0:Math.max(p.z,(hit?.point.z||0)+.0015);
          points.push(x,p.y,side*radius);
        }
      }
    }
    for(let i=0;i<points.length/3-2;i+=2)indices.push(i,i+2,i+1,i+1,i+2,i+3);
    const g=new THREE.BufferGeometry();g.setAttribute('position',new THREE.Float32BufferAttribute(points,3));
    g.setIndex(indices);g.computeVertexNormals();return g;
  }
  // 髪と目鼻口は頭の面上の色。通常の引きのカメラでも小部品の外形線が顔を覆わない。
  function headMat(skin, hairColor, b) {
    const m = skin.clone();
    m.onBeforeCompile = sh => {
      sh.uniforms.plShortCut = {value:b===cabOperator?1:0};
      sh.uniforms.plHair = {value: hairColor};
      sh.uniforms.plNape = {value: b.tail ? -.073 : -.052};
      sh.vertexShader = 'attribute vec3 plHeadPoint; varying vec3 vHeadP;\n' + sh.vertexShader.replace('#include <begin_vertex>','#include <begin_vertex>\nvHeadP=plHeadPoint;');
      sh.fragmentShader = `varying vec3 vHeadP;
        uniform vec3 plHair; uniform float plNape; uniform float plShortCut;
        float oval(vec2 p, vec2 r) {
          float d=length(p/r), w=max(.05,fwidth(d));
          return 1.-smoothstep(1.-w,1.+w,d);
        }
        ` + sh.fragmentShader.replace('#include <color_fragment>', `#include <color_fragment>
        vec3 skinTone=diffuseColor.rgb; float y=vHeadP.y, z=vHeadP.z, s=abs(z);
        if(vHeadP.x>.038) {
          float eye=s-.033, lid=-.002+.0015*eye/.015;
          float whites=oval(vec2(eye,y-lid),vec2(.013,.0036));
          diffuseColor.rgb=mix(diffuseColor.rgb,mix(skinTone,vec3(.84),.50),whites);
          diffuseColor.rgb=mix(diffuseColor.rgb,plHair*.60,whites*oval(vec2(eye,y-lid),vec2(.0040,.0043)));
          float arc=1.-pow(clamp(eye/.014,-1.,1.),2.);
          float upper=oval(vec2(eye,y-lid-.003*arc),vec2(.014,.0011));
          diffuseColor.rgb=mix(diffuseColor.rgb,plHair,upper*.83);
          float brow=.014+.004*arc-.001*eye/.014;
          diffuseColor.rgb=mix(diffuseColor.rgb,plHair,oval(vec2(eye,y-brow),vec2(.018,.0024))*.84);
          float nostril=oval(vec2(s-.009,y+.045),vec2(.0033,.0017));
          diffuseColor.rgb=mix(diffuseColor.rgb,skinTone*vec3(.50,.36,.32),nostril);
          float lipLine=-.071+.0018*pow(min(1.,s/.021),1.8);
          float lips=oval(vec2(z,y-lipLine+.001),vec2(.021,.0033));
          diffuseColor.rgb=mix(diffuseColor.rgb,skinTone*vec3(.85,.61,.59),lips);
          diffuseColor.rgb=mix(diffuseColor.rgb,skinTone*vec3(.55,.38,.35),oval(vec2(z,y-lipLine),vec2(.021,.00085)));
        }
        float a=atan(z,vHeadP.x+.002), t=abs(a);
        float fringe=.042+.009*sin(2.6*a+.55)+.003*sin(5.*a-.3);
        float hairline=mix(fringe,.005,smoothstep(.65,1.15,t));
        hairline-=.025*exp(-pow((t-1.21)/.115,2.));
        hairline=mix(hairline,.022,smoothstep(1.29,1.55,t));
        hairline=mix(hairline,plNape,smoothstep(1.67,2.35,t));
        if(plShortCut>.5){
          hairline=mix(fringe,-.030,smoothstep(.75,1.32,t));
          hairline=mix(hairline,-.049,smoothstep(1.48,1.93,t));
          hairline=mix(hairline,-.061,smoothstep(1.95,2.70,t))+.0015*sin(12.*a);
        }
        float edge=y-hairline, aa=max(fwidth(edge),.0007);
        float flow=cos(11.*a-22.*y+1.1*sin(a));
        vec3 hair=plHair*(1.+.13*flow)+vec3(.006,.004,.003)*(.5+.5*flow);
        float coverage=smoothstep(-aa,aa,edge);
        if(plShortCut>.5 && s>.060){
          vec2 pinna=vec2(vHeadP.x+.014+.14*(y+.011),y+.011);
          coverage*=1.-oval(pinna,vec2(.014,.026));
        }
        diffuseColor.rgb=mix(diffuseColor.rgb,hair,coverage);`);
    };
    m.customProgramCacheKey = () => 'plPersonFace2'; return m;
  }
  // 靴: 上半分の球を、長さ 27 cm・幅 12〜13 cm に伸ばし、かかとの側を高く(9.5 cm)、つま先の側を低く(5.5 cm)する。足首(半径 5.2 cm)より幅を広くして、ズボンの裾から靴が見えるようにする(利用者「靴も丸みをつけたいね」)。底は y=0、足首の真下が原点
  function shoeGeo() {
    const geo = new THREE.SphereGeometry(1, 20, 10, 0, Math.PI * 2, 0, Math.PI / 2), pos = geo.getAttribute('position');
    for (let i = 0; i < pos.count; i++) { const x = pos.getX(i), k = x * 0.5 + 0.5; pos.setXYZ(i, x * 0.135 + 0.05, pos.getY(i) * (0.095 - 0.04 * k * k), pos.getZ(i) * (0.06 + 0.006 * k)); }
    return weld(geo);
  }

  // 腰: 左右の脚の筒をそのまま上へ延ばし、あいだを埋めた形。上から見た輪郭は、脚の円(半径 LR、中心 z=±HW)2 つを直線でつないだ小判形。
  //  y0(股)から y1(腰の上)まで立ち上げ、上下のふちだけ小さく丸める(re)。脚の外側とは段差なしにつながり、横へは広がらない
  function hipGeo(HW, LR, y0, y1, re, gluteDepth=0) {
    const n = 10, ring = [], prof = [[y0, 0.002]], q = 5;
    for (let i = 0; i <= n; i++) { const a = i / n * Math.PI; ring.push([Math.cos(a), Math.sin(a), 1]); }            // +z 側の半円
    for (let i = 0; i <= n; i++) { const a = Math.PI + i / n * Math.PI; ring.push([Math.cos(a), Math.sin(a), -1]); }   // -z 側の半円
    for (let i = 0; i <= q; i++) { const a = i / q * Math.PI / 2; prof.push([y0 + re * (1 - Math.cos(a)), LR - re + re * Math.sin(a)]); }
    if(gluteDepth)for(let i=1;i<10;i++)prof.push([y0+re+(y1-y0-2*re)*i/10,LR]);
    for (let i = 0; i <= q; i++) { const a = i / q * Math.PI / 2; prof.push([y1 - re + re * Math.sin(a), LR - re + re * Math.cos(a)]); }
    prof.push([y1, 0.002]);
    const m = ring.length, pos = [], idx = [];
    for(const [y,radius] of prof){
      const fullness=gluteDepth*smooth(y,y0,y0+.085)*(1-smooth(y,y0+.105,y1-.045));
      for(const [x,z,side] of ring){
        pos.push(radius*x-fullness*Math.max(0,-x)**2,y,side*HW+radius*z);
      }
    }
    for (let k = 0; k + 1 < prof.length; k++) for (let i = 0; i < m; i++) { const a = k * m + i, b = k * m + (i + 1) % m, c = a + m, d = b + m; idx.push(a, c, b, b, c, d); }
    const geo = new THREE.BufferGeometry(); geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); geo.setIndex(idx); geo.computeVertexNormals();
    const mid = Math.floor(prof.length / 2) * m + Math.floor(n / 2);                                                   // +z 側のいちばん外の点。法線が外(+z)を向いていなければ、面の向きを裏返す
    if (geo.getAttribute('normal').getZ(mid) < 0) { for (let f = 0; f < idx.length; f += 3) { const t = idx[f + 1]; idx[f + 1] = idx[f + 2]; idx[f + 2] = t; } geo.setIndex(idx); geo.computeVertexNormals(); }
    geo.computeBoundingBox(); geo.computeBoundingSphere(); return geo;
  }

  // 人。opts: { body, legs, skin, shoes, hair, cap } は材質(無ければ既定の色。cap: false で帽子なし)、sex: 'm'(既定)か 'f'。身長は、靴底から髪の頂点まで約 1.65 m / 1.55 m
  function create(opts) {
    opts = opts || {};
    const mk = c => new THREE.MeshStandardMaterial({ color: c, roughness: 0.7, metalness: 0.1 });
    const body = opts.body || mk(0x5f7fa6), legM = opts.legs || mk(0x3a4552), skin = opts.skin || mk(0xe9c9a8), shoeM = opts.shoes || mk(0x6a5646), hairM = opts.hair || mk(0x2b2623), shoe = shoeGeo();
    const b = opts.sex === 'f' ? BUILD.f : opts.bodyVersion === 1 ? BUILD.m : opts.bodyVersion === 2 ? fitted : opts.bodyVersion >= 6 ? cabOperator : opts.bodyVersion >= 4 ? operator : current, SHZ = b.shz, KS = 1 / b.scale;
    // g = 外へ渡す入れ物(足もとの真ん中が原点)。in0 = 体つきの倍率を掛けた中身。手の的などは g の座標で受け取り、中で倍率を戻す
    const g = new THREE.Group(), in0 = new THREE.Group(), CROTCH = 0.80, WAIST = 1.04, HIP = 0.85, HW = b.hw, LR = b.lr, up = new THREE.Group(); in0.scale.setScalar(b.scale); g.add(in0); up.position.y = PV; in0.add(up);     // up = 胸から上(前かがみで支点のまわりに回す)。首・頭・腕が乗る
    const add = (par, geo, mat, x, y, z) => { const me = new THREE.Mesh(geo, mat); me.position.set(x, y, z); me.castShadow = true; par.add(me); return me; };
    const tr = torso(body, b); in0.add(tr.mesh);
    // 下半身は、U の字を伏せた形(利用者「左右の脚が、腰のところで繋がって、Uの字を伏せたような下半身に」)。
    //  腰は、股(y 0.80)から腰の上(y 1.04)までの高さのある形。左右の脚の筒をそのまま上へ延ばしてあいだを埋めたもので、幅は脚の外側と同じ(横へは広げない)。
    //  🚫 1 版: 半分の輪でつなぎ、腰が丸く盛り上がった(「腰のUを伏せた部分のRは控えめがいいかも」)
    //  🚫 2 版: 脚と同じ太さの筒でつなぎ、シャツの裾を細くして腰を見せたら、腰が横に広がって見えた(「腰が横に広がってるけど、自分が言いたいのは腰の部分の高さ」)
    //  🚫 3 版: 角の丸い箱にしたら、脚より前後に出っ張って、腰に箱を巻いたように見えた
    add(in0, hipGeo(HW, LR, CROTCH, WAIST, 0.022,b.gluteDepth), legM, 0, 0, 0).name = '腰';
    const neck = add(up, new THREE.CylinderGeometry(0.044, 0.053, 0.14, 14), skin, -0.006, 1.47 - PV, 0); neck.name = '首'; neck.rotation.z = -0.1;   // 首: 少し前へ傾けて、頭の下へ入る。上の端は頭の中に隠す
    // 頭・耳・帽子・結んだ髪は、首の上の端を支点にした入れ物(hd)に入れる。前かがみの姿勢で顔を上げるとき、hd を回す(乗り物の人で使う)
    const HV = new V3(0, 1.50 - PV, 0), hd = new THREE.Group(); hd.position.copy(HV); up.add(hd); const addH = (geo, mat, x, y, z) => add(hd, geo, mat, x - HV.x, y - HV.y, z);
    hd.scale.setScalar(b.headScale||1);
    const profileRows=opts.bodyVersion>=7?napeSkull:b===cabOperator?cabSkull:opts.bodyVersion>=5?operatorSkull:undefined;
    const skull = opts.cap === false || b===cabOperator ? headGeo(profileRows) : capParts(profileRows).skin;
    addH(skull, headMat(skin, hairM.color, b), 0.008, HEADY - PV, 0).name = '顔と髪';
    for (const side of [-1, 1]) {
      const ear = addH(earGeo(side), skin, -.006, HEADY-.011-PV, side*.080);
      ear.name = side > 0 ? '右耳' : '左耳'; ear.userData.noOutline = true;
    }
    // 帽子(利用者「これに帽子を被せよう」): 上着と同じ色。つばを前(+x)へ出して、少し下げる。帽子の下から、もみあげ・耳のまわり・後ろの髪が見える
    if (b===cabOperator && opts.cap!==false) {
      const shell=new THREE.MeshStandardMaterial({color:0xf2c153,roughness:.43,metalness:.02});
      addH(helmetGeo(opts.bodyVersion>=7),shell,.008,HEADY-PV,0).name='作業用ヘルメット';
      const webbing=new THREE.MeshStandardMaterial({color:0x4a4842,roughness:.94,side:THREE.DoubleSide});
      addH(helmetStrap(skull),webbing,.008,HEADY-PV,0).name='あごひも';
    } else if (opts.cap !== false) { const capM = opts.cap && opts.cap.isMaterial ? opts.cap : body; addH(capParts(profileRows).crown, capM, 0.008, HEADY - PV, 0).name = '作業帽';
      const brim = addH(new THREE.CylinderGeometry(0.086, 0.086, 0.012, 20, 1, false, 0, Math.PI), capM, 0.076, HEADY + 0.034 - PV, 0); brim.name = '帽子のつば'; brim.scale.set(1.2, 1, 1); brim.rotation.z = -0.12; }
    // 後ろで 1 つに結んだ髪(女の人): 頭の後ろの、帽子のすぐ下から、少し後ろへ反って下がる
    if (b.tail) {
      const strand = new THREE.SphereGeometry(1, 20, 18), points = strand.getAttribute('position');
      for (let i=0; i<points.count; i++) {
        const t=(1-points.getY(i))/2, radius=.029*(1-.62*t);
        const x=-.092-.044*Math.sin(t*2.55)-.018*t, z=.012*t*t;
        points.setXYZ(i,x+points.getX(i)*radius,-.024-b.tail*.83*t,z+points.getZ(i)*radius*1.14);
      }
      addH(weld(strand),hairM,.008,HEADY-PV,0);
      const band=addH(new THREE.SphereGeometry(1,16,10),shoeM,-.097,HEADY-.040-PV,0);
      band.scale.set(.018,.009,.020); band.userData.noOutline=true;
    }
    const SH = [-1, 1].map(s => new V3(0, SHY - PV, s * SHZ)), HP = [-1, 1].map(s => new V3(0, HIP, s * HW));
    const arms = SH.map(() => { const a = limb(0.58, 0.5, b.arm[0], b.arm[1], body, b.upperGain, b.shoulderGain); up.add(a.mesh); const H = handGeo(), hg = new THREE.Group(); hg.scale.setScalar(b.hand / 0.055); add(hg, H.mit, skin, 0, 0, 0); add(hg, H.th, skin, 0, 0, 0); up.add(hg); a.hand = hg; return a; });
    const legs = HP.map(() => { const l = limb(b.legLength||0.795, 0.5, LR, b.ankle, legM, b.upperGain); in0.add(l.mesh); l.foot = add(in0, shoe, shoeM, 0, 0, 0); return l; });
    const armPole = s => new V3(-0.6, -0.5, s * 0.7), kneePole = new V3(1, 0.2, 0), t = new V3(), t2 = new V3(), zAxis = new V3(0, 0, 1), hh = [new V3(), new V3()], hv = new V3(), hx = new V3(), hy = new V3(), hz = new V3(), hm = new THREE.Matrix4(), HAND_L = 0.07;
    const P = { g, up, seatHeight: .83 * b.scale, head: hd, headC: new V3(0.008, HEADY - PV, 0).sub(HV), arms, legs, torso: tr, sex: b === BUILD.f ? 'f' : 'm', lean: 0, bent: -1,      // head = 頭の入れ物(rotation.z を正にすると顔が上がる)、headC = その中での頭の中心
      // hands: [s=-1(左)の手の的, s=+1(右)の手の的](人の座標。null なら下ろす)。walk: 歩みの位相 [rad]、stride: 歩幅の半分 [m](0 で立つ)
      // wristTargets: true のとき hands は手首の的。握りの向きを呼び出し側で決める場合に使う。
      // feet: [左の足首の的, 右の足首の的](人の座標。渡すと、歩みの代わりにそこへ足を置く。乗り物に座らせるときに使う)。knee: 膝を向けたい向き
      pose(o) {
        o = o || {}; const hands = (o.hands || [null, null]).map((h, i) => h ? hh[i].copy(h).multiplyScalar(KS) : null), st = (o.stride || 0) * KS, ph = o.walk || 0;   // 的と歩幅は、体つきの倍率を戻して中の座標にする
        // 手が届かない分だけ前かがみになる(最大 0.6 rad)。肘が 60° ほど曲がった姿で届く所まで寄る。急に変わらないように少しずつ寄せる
        let want = 0; hands.forEach((h, i) => { if (!h) return; let ln = 0; for (; ln < 0.6; ln += 0.04) { if (t.copy(SH[i]).applyAxisAngle(zAxis, -ln).setY(t.y + PV).distanceTo(h) <= arms[i].L * 0.86) break; } want = Math.max(want, ln); });
        P.lean += (want - P.lean) * (o.snap ? 1 : 0.2); if (Math.abs(P.lean) < 1e-3) P.lean = 0; up.rotation.z = -P.lean;
        if (P.bent !== P.lean) { tr.bend(P.lean); P.bent = P.lean; }
        arms.forEach((a, i) => { const s = i ? 1 : -1, h = hands[i];
          if (h) t.set(h.x, h.y - PV, h.z).applyAxisAngle(zAxis, P.lean); else t.set(SH[i].x + 0.05 + (st ? -Math.sin(ph + (i ? 0 : Math.PI)) * st * 0.6 : 0), SH[i].y - 0.56, SH[i].z + s * 0.05);
          if (h && !o.wristTargets) { hv.copy(t).sub(SH[i]); const hl = hv.length(); if (hl > 0.2) t.addScaledVector(hv, -HAND_L * (b.hand / 0.055) / hl); }      // 渡された的は手のひらの真ん中。手首は、そのぶん手前に置く
          a.set(SH[i], t, armPole(s)); a.hand.position.copy(a.end);
          // 手の向き: 指先を前腕の向きへ、親指を前上へ(下ろした腕では、手のひらが体の側を向く)。左手は、厚みの向きを裏返して手のひらを内側にする
          hy.copy(a.fore).multiplyScalar(-1); hx.set(1, 0.6, 0).addScaledVector(hy, -(hy.x + 0.6 * hy.y)); if (hx.lengthSq() < 1e-6) hx.set(0, 0, 1); hx.normalize(); hz.crossVectors(hx, hy); hm.makeBasis(hx, hy, hz); a.hand.quaternion.setFromRotationMatrix(hm); a.hand.scale.z = Math.abs(a.hand.scale.x) * (s > 0 ? 1 : -1); });
        legs.forEach((l, i) => { const p = ph + (i ? Math.PI : 0), ft = o.feet && o.feet[i]; if (ft) t2.copy(ft).multiplyScalar(KS); else t2.set(st ? Math.sin(p) * st : 0, 0.06 + (st ? Math.max(0, Math.cos(p)) * st * 0.4 : 0), HP[i].z);
          l.set(HP[i], t2, o.knee || kneePole); if (ft) { l.foot.position.set(l.end.x, l.end.y - 0.06, l.end.z); l.foot.rotation.z = o.footTilt || 0; return; } l.foot.position.set(l.end.x, Math.max(0, l.end.y - 0.06), l.end.z); l.foot.rotation.z = st ? -0.5 * Math.max(0, -Math.sin(p)) * Math.min(1, l.foot.position.y / 0.02 + 0.3) : 0; });   // 後ろへ蹴る足は、つま先を少し下げる
        return P; } };
    return P.pose({ snap: true });
  }
  return { create, limb };
});
