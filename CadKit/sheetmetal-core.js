/* ============================================================================
 * CadKit 板金モードの計算の核（2026-12-15）
 *   外寸（外側面の折り目の交点どうしの長さ）+ 板厚 t・曲げ半径 R・K係数 から、
 *   曲げしろ・展開長・曲げ表・穴の展開位置・3D断面の外形・展開図(SVG/DXF) を作る。
 *   さらに SolidCraft の強みを取り込んだ次の2つを持つ。
 *     ・式つきパラメータ ("W/2 - wall")      ← 寸法を変えると全部が再計算される
 *     ・パラメータ掃引 sweep()               ← 値を振って、どこで壊れるか/何が動くかを表にする
 *   DOM にも three.js にも触らない（node でそのまま試験できる）。index.html には
 *   sheetmetal-embed.py が /*SM-CORE-BEGIN*／END の間へ埋め込む。直すのはこのファイル。
 *
 * ■ 長さの意味（HeianController v7 で 2026-12-15 に確定）
 *   mould[k] は「外側面（進行方向の左側の面）を延長した折り目の交点（仮想の尖った角）どうし」の長さ。
 *   平らな部分 leg = mould − 前後の曲げのセットバック
 *   セットバック sb = (進行方向の左側が凸なら R+t、凹なら R) · tan(θ/2)
 *   曲げしろ BA = θ·(R + K·t)    展開長 = Σleg + ΣBA
 *   進行方向は front→back(free end→free end)。dir:'down'=右回り(CW)、'up'=左回り(CCW)。
 *   座標 (u,v)：u=奥へ(+Z)、v=上(+Y)。heading は度。0=+u、90=+v、180=-u。
 * ========================================================================== */
(function(root){
'use strict';
const D2R=Math.PI/180;

/* ------------------------------ 式の評価 ------------------------------ */
// 数式を eval せず自前で読む。使える: 数, 名前, + - * / ^ ( ), sin cos tan asin acos atan sqrt abs min max round floor ceil, pi, deg
function evalExpr(src,vars){
  const s=String(src);let i=0;
  const FN={sin:x=>Math.sin(x),cos:x=>Math.cos(x),tan:x=>Math.tan(x),asin:Math.asin,acos:Math.acos,atan:Math.atan,sqrt:Math.sqrt,abs:Math.abs,
    min:Math.min,max:Math.max,round:Math.round,floor:Math.floor,ceil:Math.ceil};
  const CONST={pi:Math.PI,deg:D2R};
  const ws=()=>{while(i<s.length&&/\s/.test(s[i]))i++;};
  const err=m=>{throw new Error('式「'+s+'」: '+m);};
  function num(){ws();const m=/^(\d+\.?\d*|\.\d+)(e[+-]?\d+)?/i.exec(s.slice(i));if(!m)return null;i+=m[0].length;return parseFloat(m[0]);}
  function ident(){ws();const m=/^[A-Za-z_\u3040-\u30ff\u4e00-\u9fff][A-Za-z0-9_\u3040-\u30ff\u4e00-\u9fff]*/.exec(s.slice(i));if(!m)return null;i+=m[0].length;return m[0];}
  function atom(){
    ws();
    if(s[i]==='('){i++;const v=expr();ws();if(s[i]!==')')err('「)」が足りない');i++;return v;}
    const n=num();if(n!==null){ws();const id0=/^(deg|°)/.exec(s.slice(i));if(id0){i+=id0[0].length;return n*D2R;}return n;}
    const id=ident();if(id===null)err('位置'+(i+1)+'で読めない');
    ws();
    if(s[i]==='('){
      i++;const args=[];ws();
      if(s[i]!==')'){for(;;){args.push(expr());ws();if(s[i]===','){i++;continue;}break;}}
      if(s[i]!==')')err('「)」が足りない');i++;
      if(!FN[id])err('関数「'+id+'」は使えない');return FN[id](...args);
    }
    if(Object.prototype.hasOwnProperty.call(vars,id))return vars[id]();
    if(id in CONST)return CONST[id];
    err('名前「'+id+'」がない');
  }
  function pow(){const b=atom();ws();if(s[i]==='^'){i++;return Math.pow(b,unary());}return b;}
  function unary(){ws();if(s[i]==='-'){i++;return -unary();}if(s[i]==='+'){i++;return unary();}return pow();}
  function term(){let v=unary();for(;;){ws();if(s[i]==='*'){i++;v*=unary();}else if(s[i]==='/'){i++;const d=unary();if(d===0)err('0で割った');v/=d;}else return v;}}
  function expr(){let v=term();for(;;){ws();if(s[i]==='+'){i++;v+=term();}else if(s[i]==='-'){i++;v-=term();}else return v;}}
  const out=expr();ws();if(i<s.length)err('位置'+(i+1)+'から先が読めない');
  if(!Number.isFinite(out))err('数にならない');
  return out;
}
// params: {name: 数 | 式文字列}。名前どうしの参照を解き、循環は止める。返り値: {name: 数}
function resolveParams(params){
  const raw=params||{},done={},busy={};
  const get=name=>{
    if(name in done)return done[name];
    if(busy[name])throw new Error('パラメータ「'+name+'」が自分自身を参照している（循環）');
    busy[name]=true;
    const v=raw[name];
    let r;
    if(typeof v==='number')r=v;
    else if(typeof v==='string'){const vars={};for(const k of Object.keys(raw))vars[k]=()=>get(k);r=evalExpr(v,vars);}
    else throw new Error('パラメータ「'+name+'」は数か式で書く');
    busy[name]=false;done[name]=r;return r;
  };
  for(const k of Object.keys(raw))get(k);
  return done;
}
function resolveValue(v,scope,label){
  if(typeof v==='number')return v;
  if(typeof v==='string'){const vars={};for(const k of Object.keys(scope))vars[k]=()=>scope[k];
    try{return evalExpr(v,vars);}catch(e){throw new Error((label?label+': ':'')+e.message);}}
  throw new Error((label||'値')+'は数か式で書く');
}

/* ------------------------------ 規格ライブラリ（材料・板厚・曲げの規則・金型） ------------------------------ */
// 値は一般的な目安（各社の金型・設備・材料のロットで違う）。spec.standard:{material,thickness,innerR?} を書くと t・K・内R・穴の最小距離の既定を埋める（明示した値が優先）。
//   最小内R = 材料の比 × 板厚 / 最小フランジ長さ = 係数 × 板厚（平らな部分）/ 穴から曲げ線 = 2.5t + 内R / 穴から縁 = 2t / 穴と穴 = 2t / 曲げ逃げ幅 = t（1以上）・深さ = 内R + t + 0.5
const STD_THICKNESS=[0.4,0.5,0.6,0.8,1.0,1.2,1.6,2.0,2.3,3.2,4.0,4.5,5.0,6.0];   // JIS の板厚の呼び（mm）
const STD_GAUGE=[{ga:22,t:0.76},{ga:20,t:0.91},{ga:18,t:1.21},{ga:16,t:1.52},{ga:14,t:1.9},{ga:12,t:2.66},{ga:10,t:3.42}];   // 鋼板のゲージ番号（米国 MSG）の目安
const STD_MATERIALS={
  SPCC:{name:'冷間圧延鋼板',density:7.85,yield:185,tensile:270,K:0.40,minRatio:1.0,flangeCoef:4,gauge:true},
  SECC:{name:'電気亜鉛めっき鋼板',density:7.85,yield:185,tensile:270,K:0.40,minRatio:1.0,flangeCoef:4,gauge:true},
  SS400:{name:'一般構造用圧延鋼材',density:7.85,yield:245,tensile:400,K:0.42,minRatio:1.5,flangeCoef:4,gauge:false},
  SUS304:{name:'ステンレス鋼',density:7.93,yield:205,tensile:520,K:0.45,minRatio:1.5,flangeCoef:5,gauge:false},
  A5052:{name:'アルミ合金 5052-H32',density:2.68,yield:195,tensile:235,K:0.38,minRatio:1.5,flangeCoef:4,gauge:false},
  A1050:{name:'純アルミ 1050-H14',density:2.71,yield:85,tensile:105,K:0.35,minRatio:0.5,flangeCoef:3,gauge:false},
  C1100:{name:'タフピッチ銅',density:8.94,yield:70,tensile:220,K:0.35,minRatio:0.5,flangeCoef:3,gauge:false}};
// 曲げ金型（Vダイ）: 板厚 → V幅・最小フランジ長さ（≒0.7V）・曲げ半径（≒V/6）
const STD_DIES=[{t:0.4,V:4},{t:0.5,V:4},{t:0.6,V:5},{t:0.8,V:6},{t:1.0,V:8},{t:1.2,V:8},{t:1.6,V:12},{t:2.0,V:16},{t:2.3,V:16},{t:3.2,V:25},{t:4.0,V:32},{t:4.5,V:40},{t:5.0,V:40},{t:6.0,V:50}]
  .map(d=>Object.assign(d,{minFlange:+(d.V*0.7).toFixed(1),bendR:+(d.V/6).toFixed(1)}));
function stdRule(material,thickness,innerR){
  const m=STD_MATERIALS[material];
  if(!m)throw new Error('規格: 材料「'+material+'」は表に無い（'+Object.keys(STD_MATERIALS).join('・')+'）');
  if(!(thickness>0))throw new Error('規格: 板厚 thickness は 0 より大きく');
  const t=thickness,minR=+(m.minRatio*t).toFixed(4),R=innerR!==undefined?innerR:minR;
  let die=STD_DIES[0];for(const d of STD_DIES)if(Math.abs(d.t-t)<Math.abs(die.t-t)-1e-12)die=d;
  const nominal=STD_THICKNESS.some(x=>Math.abs(x-t)<1e-9),g=m.gauge?STD_GAUGE.find(x=>Math.abs(x.t-t)<0.011):null;
  return{material,materialName:m.name,thickness:t,nominal,gauge:g?g.ga:null,density:m.density,yield:m.yield,tensile:m.tensile,K:m.K,
    minInnerR:minR,innerR:R,minFlange:+(m.flangeCoef*t).toFixed(4),flangeCoef:m.flangeCoef,holeToBend:+(2.5*t+R).toFixed(4),holeToEdge:+(2*t).toFixed(4),holeToHole:+(2*t).toFixed(4),
    relief:{width:+Math.max(1,t).toFixed(3),depth:+(R+t+0.5).toFixed(3)},die:{V:die.V,minFlange:die.minFlange,bendR:die.bendR,t:die.t}};
}
function standards(q){
  q=q||{};const out={};
  const mats=Object.keys(STD_MATERIALS).filter(k=>!q.query||(k+STD_MATERIALS[k].name).toLowerCase().includes(String(q.query).toLowerCase()));
  out.materials=mats.map(k=>Object.assign({id:k},STD_MATERIALS[k]));out.thickness=STD_THICKNESS.slice();out.gauge=STD_GAUGE.slice();out.dies=STD_DIES.slice();
  if(q.material&&q.thickness)out.rule=stdRule(q.material,+q.thickness,q.innerR);
  out.note='値は一般的な目安。各社の金型・設備・材料で違う';
  return out;
}

/* ------------------------------ 展開・外形 ------------------------------ */
const dirOf=h=>[Math.cos(h*D2R),Math.sin(h*D2R)];
const leftN=h=>[-Math.sin(h*D2R),Math.cos(h*D2R)];
const rightN=h=>[Math.sin(h*D2R),-Math.cos(h*D2R)];
const rot=(w,deg)=>{const c=Math.cos(deg*D2R),s=Math.sin(deg*D2R);return[w[0]*c-w[1]*s,w[0]*s+w[1]*c];};

// spec の数式を全部数にして返す（params を使う）。spec 自体は壊さない。
function resolveSpec(spec,overrides){
  const params=resolveParams(Object.assign({},spec.params||{},overrides||{}));
  const stdIn=spec.standard?stdRule(spec.standard.material,spec.standard.thickness,spec.standard.innerR):null;   // 規格（使った時だけ）
  const stdDef=stdIn?{t:stdIn.thickness,K:stdIn.K,R:stdIn.innerR}:{};
  const pick=(k,dflt)=>spec[k]!==undefined?resolveValue(spec[k],params,k):(k in params?params[k]:(stdDef[k]!==undefined?stdDef[k]:dflt));
  const num=(v,label)=>resolveValue(v,params,label);
  const out={name:spec.name||'板金',params,
    t:pick('t',2),R:pick('R',2),K:pick('K',0.4),W:pick('W',100),
    mould:(spec.mould||[]).map((v,i)=>num(v,'mould['+i+']')),
    bends:(spec.bends||[]).map((b,i)=>({angle:num(b.angle,'bends['+i+'].angle'),dir:b.dir==='up'?'up':'down'})),
    heading0:spec.heading0!==undefined?num(spec.heading0,'heading0'):180,
    rules:Object.assign({bendToHole:8,edgeKeepout:18},spec.rules||{}),
    faceNames:spec.faceNames||null,
    holes:(spec.holes||[]).map((h,i)=>{const o=Object.assign({},h);
      for(const k of['x','y','yEnd','dia','w','h']) if(o[k]!==undefined)o[k]=num(o[k],(h.id||('holes['+i+']'))+'.'+k);return o;})};
  // ヘム・ビード（使った時だけ付く。無ければ従来と同じ形のまま）
  if(spec.hems&&spec.hems.length)out.hems=spec.hems.map((h,i)=>{const o=Object.assign({},h);
    for(const k of['length','gap','R','angle'])if(o[k]!==undefined)o[k]=num(o[k],'hems['+i+'].'+k);return o;});
  if(spec.pathFlanges&&spec.pathFlanges.length)out.pathFlanges=spec.pathFlanges.map((f,i)=>{const o=Object.assign({},f);
    for(const k of['height','angle','radius'])if(o[k]!==undefined)o[k]=num(o[k],'pathFlanges['+i+'].'+k);return o;});
  if(spec.corners&&spec.corners.length)out.corners=spec.corners.map((c,i)=>{const o=Object.assign({},c);
    for(const k of['gap','radius'])if(o[k]!==undefined)o[k]=num(o[k],'corners['+i+'].'+k);return o;});
  if(stdIn){const R=out.R;out.standard=Object.assign({},stdIn,{usedT:out.t,usedK:out.K,usedR:out.R});
    out.rules=Object.assign({bendToHole:+(2.5*out.t+R).toFixed(4),edgeKeepout:+(2*out.t).toFixed(4)},spec.rules||{});}
  if(spec.perforations&&spec.perforations.length)out.perforations=spec.perforations.map((q,i)=>perfResolve(q,i,params));
  if(spec.plate)out.plate=spec.plate;
  if(spec.beads&&spec.beads.length)out.beads=spec.beads.map((b,i)=>{const o=Object.assign({},b);
    for(const k of['x','y','yEnd','length','width','depth','angle'])if(o[k]!==undefined)o[k]=num(o[k],(b.id||('beads['+i+']'))+'.'+k);return o;});
  return out;
}

function solve(rs){
  const{t,R,K,W}=rs;
  const bends=rs.bends,n=bends.length,Lm=rs.mould;
  if(!(t>0))throw new Error('板厚 t は 0 より大きく');
  if(R<0)throw new Error('曲げ半径 R は 0 以上');
  if(!(K>=0&&K<=1))throw new Error('K係数は 0〜1');
  if(!(W>0))throw new Error('幅 W は 0 より大きく');
  if(Lm.length!==n+1)throw new Error('外寸 mould は曲げの数+1本（'+(n+1)+'本）必要。いま'+Lm.length+'本');
  for(let i=0;i<n;i++){const a=bends[i].angle;if(!(a>0&&a<180))throw new Error('曲げ'+(i+1)+'の角度は 0〜180 度');}
  const turn=bends.map(b=>b.angle*(b.dir==='up'?1:-1));
  const head=[rs.heading0];for(let i=0;i<n;i++)head.push(head[i]+turn[i]);
  const sb=bends.map((b,i)=>(turn[i]<0?R+t:R)*Math.tan(b.angle*D2R/2));
  const BA=bends.map(b=>b.angle*D2R*(R+K*t));
  const legs=Lm.map((L,k)=>L-(k>0?sb[k-1]:0)-(k<n?sb[k]:0));
  legs.forEach((l,k)=>{if(!(l>0))throw new Error('面'+(k+1)+'の平らな部分が '+l.toFixed(2)+' mm になる（外寸'+Lm[k]+'mm が曲げの食い込みより短い）');});
  // 展開位置
  let S=0;const spans=[],bendRows=[];
  for(let k=0;k<=n;k++){
    spans.push({s0:S,s1:S+legs[k],leg:legs[k],mould:Lm[k]});S+=legs[k];
    if(k<n){bendRows.push({n:k+1,angle:bends[k].angle,dir:bends[k].dir,radius:turn[k]<0?R:R,
      inner:turn[k]<0?R:R+t,outer:turn[k]<0?R+t:R,allowance:BA[k],setback:sb[k],sStart:S,sCenter:S+BA[k]/2,sEnd:S+BA[k],length:W});S+=BA[k];}
  }
  const flatLength=S;
  // 外寸の折れ線（左側の面の仮想の角）
  const corners=[[0,0]];
  for(let k=0;k<=n;k++){const d=dirOf(head[k]);const p=corners[k];corners.push([p[0]+Lm[k]*d[0],p[1]+Lm[k]*d[1]]);}
  // 断面の外形（曲げは半径どおりの弧）。左側=外側面、右側=内側面（板厚 t）。
  const left=[],right=[];
  let A=corners[0].slice();
  const pushPt=(p,h)=>{left.push(p);const r=rightN(h);right.push([p[0]+t*r[0],p[1]+t*r[1]]);};
  const arcs=[];
  for(let k=0;k<=n;k++){
    const d=dirOf(head[k]),B=[A[0]+legs[k]*d[0],A[1]+legs[k]*d[1]];
    if(k===0)pushPt(A,head[k]);
    pushPt(B,head[k]);
    if(k<n){
      const rL=turn[k]<0?R+t:R;
      const nrm=turn[k]<0?rightN(head[k]):leftN(head[k]);
      const C=[B[0]+nrm[0]*rL,B[1]+nrm[1]*rL],w0=[B[0]-C[0],B[1]-C[1]];
      const steps=Math.max(2,Math.ceil(Math.abs(turn[k])/3));
      for(let j=1;j<=steps;j++){const phi=turn[k]*j/steps,w=rot(w0,phi);pushPt([C[0]+w[0],C[1]+w[1]],head[k]+phi);}
      arcs.push({bend:k+1,center:C,rLeft:rL,rRight:turn[k]<0?R:R+t});
      const wl=rot(w0,turn[k]);A=[C[0]+wl[0],C[1]+wl[1]];
    }
  }
  const outline=left.concat(right.slice().reverse());
  const bb=pts=>{let u0=Infinity,u1=-Infinity,v0=Infinity,v1=-Infinity;for(const p of pts){u0=Math.min(u0,p[0]);u1=Math.max(u1,p[0]);v0=Math.min(v0,p[1]);v1=Math.max(v1,p[1]);}return{u0,u1,v0,v1,depth:u1-u0,height:v1-v0};};
  // 穴
  const holes=rs.holes.map(h=>{
    const k=h.face;
    if(!Number.isInteger(k)||k<0||k>n)throw new Error('穴「'+h.id+'」の face は 0〜'+n+' の整数');
    let dist;
    if(h.y!==undefined)dist=h.y;else if(h.yEnd!==undefined)dist=Lm[k]-h.yEnd;else throw new Error('穴「'+h.id+'」に y（始点の角から）か yEnd（終点の角から）が要る');
    const lo=k>0?sb[k-1]:0,hi=Lm[k]-(k<n?sb[k]:0);
    const d=dirOf(head[k]),c=corners[k],ln=leftN(head[k]);
    const isRect=h.w!==undefined&&h.h!==undefined;
    const rs_=isRect?h.h/2:h.dia/2,rx=isRect?h.w/2:h.dia/2;
    return Object.assign({},h,{
      dist,flatX:h.x,flatS:spans[k].s0+(dist-lo),shape:isRect?'rect':'circle',rx,rs:rs_,
      pos:[c[0]+dist*d[0],c[1]+dist*d[1]],normal:ln,
      inLeg:(dist-rs_>=lo-1e-9)&&(dist+rs_<=hi+1e-9)});
  });
  // 検査
  const warnings=[];
  for(const h of holes){
    h.nearestBend=null;h.bendGap=Infinity;
    for(const b of bendRows){const g=Math.abs(h.flatS-b.sCenter)-h.rs;if(g<h.bendGap){h.bendGap=g;h.nearestBend=b.n;}}
    h.edgeGap=Math.min(h.flatX-h.rx,W-h.flatX-h.rx);
    if(!h.inLeg)warnings.push('穴「'+h.id+'」が曲げ部分にかかっている（面'+h.face+'の平らな部分に収まらない）');
    if(h.bendGap<rs.rules.bendToHole)warnings.push('穴「'+h.id+'」: 曲げB'+h.nearestBend+'まで '+h.bendGap.toFixed(1)+' mm < '+rs.rules.bendToHole+' mm');
    if(!h.edgeExempt&&h.edgeGap<rs.rules.edgeKeepout)warnings.push('穴「'+h.id+'」: 端まで '+h.edgeGap.toFixed(1)+' mm < '+rs.rules.edgeKeepout+' mm');
    if(h.flatX-h.rx<0||h.flatX+h.rx>W)warnings.push('穴「'+h.id+'」が板の幅からはみ出す');
  }
  const mb=bb(corners),ob=bb(outline);
  return{name:rs.name,t,R,K,W,n,params:rs.params,rules:rs.rules,
    mould:Lm,angles:bends.map(b=>b.angle),dirs:bends.map(b=>b.dir),turn,heading:head,
    setbacks:sb,allowances:BA,legs,spans,bends:bendRows,arcs,flatLength,
    corners,outline,left,right,mouldBox:mb,partBox:ob,holes,warnings,faceNames:rs.faceNames};
}
function build(spec,overrides){
  const rs=resolveSpec(spec,overrides),sol=solve(rs);
  if(rs.hems)applyHems(sol,rs);      // ヘム: 自由端の折り返し（曲げ表に種別 hem の行が付く）
  if(rs.pathFlanges)applyPathFlanges(sol,rs);   // パスフランジ・角の接合（平板の縁に沿って立てる）
  if(rs.beads)applyBeads(sol,rs);    // ビード: 板の面の補強のへこみ・リブ
  if(rs.perforations)applyPerforations(sol,rs);   // 穴あけ配置（規則正しく並べる穴。曲げ・縁・既存の穴に近い穴は自動で除く）
  if(rs.standard)stdWarnings(sol,rs);             // 規格の警告（最小内R・最小フランジ長さ・穴どうしの間隔）
  return sol;
}

/* ------------------------------ ヘム（折り返し） ------------------------------ */
// 自由端の先に「曲げ + 戻り長さ」を足す。曲げは spec の K で展開する。
//   展開長への加算 = 角度(rad)·(内R + K·t) + 戻り長さ（曲げの終わり＝接線から自由端まで）
//   closed/open で length を「折り返しの外側の端から自由端まで」(measure:'outer'、既定)で書くなら
//     戻り長さ(接線) = length − (内R + t)      ※展開長 = 曲げしろ + 戻り長さ(外側基準) − (内R + 板厚)
//   closed は内R = 0.05t（隙間 0.1t）。open は 隙間 gap = 2×内R。teardrop は角度 180+α の輪＋斜めの戻り、rolled は輪だけ。
const HEM_TYPES=['closed','open','teardrop','rolled'];
const HEM_FORMULA='ヘム展開加算 = θ·(内R+K·t) + 戻り長さ(接線基準)。closed/open の length は外側基準なら 戻り長さ = length − (内R+t)';
function hemResolve(h,t,K,i){
  const id=h.id||('H'+(i+1)),type=h.type||'closed';
  if(!HEM_TYPES.includes(type))throw new Error('ヘム「'+id+'」: type は closed|open|teardrop|rolled のどれか');
  const end=h.end==='start'?'start':'end',side=h.side==='out'?'out':'in';
  const measure=h.measure==='tangent'?'tangent':'outer';
  let R,angle,lenT,lenO=null;
  if(type==='closed'){R=0.05*t;angle=180;}
  else if(type==='open'){R=h.gap!==undefined?h.gap/2:(h.R!==undefined?h.R:t/2);angle=180;}
  else if(type==='teardrop'){R=h.R!==undefined?h.R:t;angle=h.angle!==undefined?h.angle:200;}
  else{R=h.R!==undefined?h.R:t;angle=h.angle!==undefined?h.angle:270;}
  if(!(R>=0))throw new Error('ヘム「'+id+'」の内側R は 0 以上');
  if(!(angle>0&&angle<360))throw new Error('ヘム「'+id+'」の角度は 0〜360 度');
  if(type==='teardrop'&&!(angle>180))throw new Error('ヘム「'+id+'」: teardrop の角度は 180 度より大きく（戻りが板へ向かう）');
  if(type==='closed'||type==='open'){
    const L=h.length!==undefined?h.length:4*t;
    if(measure==='outer'){lenO=L;lenT=L-(R+t);}else{lenT=L;lenO=L+R+t;}
    if(!(lenT>0))throw new Error('ヘム「'+id+'」: 戻り長さ '+L+' mm が短すぎる（折り返しの輪の分 '+(R+t).toFixed(2)+' mm を引くと残らない）');
  }else if(type==='teardrop'){lenT=h.length!==undefined?h.length:3*t;if(!(lenT>0))throw new Error('ヘム「'+id+'」: 戻り長さは 0 より大きく');}
  else lenT=0;
  const BA=angle*D2R*(R+K*t);
  return{id,type,end,side,R,angle,gap:2*R,lenT,lenO,BA,added:BA+lenT,measure};
}
// 計算の外形: (p,h) から items（leg / arc）を辿って左右の点列を返す
function hemWalk(p,h,t,items,withStart){
  const L=[],Rr=[];
  const push=(q,hh)=>{L.push(q);const r=rightN(hh);Rr.push([q[0]+t*r[0],q[1]+t*r[1]]);};
  if(withStart)push(p,h);
  for(const it of items){
    if(it.leg!==undefined){const d=dirOf(h);p=[p[0]+it.leg*d[0],p[1]+it.leg*d[1]];push(p,h);}
    else{const turn=it.turn,R=it.R,rL=turn<0?R+t:R,nrm=turn<0?rightN(h):leftN(h);
      const C=[p[0]+nrm[0]*rL,p[1]+nrm[1]*rL],w0=[p[0]-C[0],p[1]-C[1]];
      const steps=Math.max(2,Math.ceil(Math.abs(turn)/3));
      for(let j=1;j<=steps;j++){const phi=turn*j/steps,w=rot(w0,phi);push([C[0]+w[0],C[1]+w[1]],h+phi);}
      const wl=rot(w0,turn);p=[C[0]+wl[0],C[1]+wl[1]];h+=turn;}
  }
  return{L,Rr,p,h};
}
function bboxOf(pts){let u0=Infinity,u1=-Infinity,v0=Infinity,v1=-Infinity;for(const p of pts){u0=Math.min(u0,p[0]);u1=Math.max(u1,p[0]);v0=Math.min(v0,p[1]);v1=Math.max(v1,p[1]);}return{u0,u1,v0,v1,depth:u1-u0,height:v1-v0};}
function applyHems(sol,rs){
  const t=sol.t,K=sol.K,n=sol.n;
  const hs=rs.hems.map((h,i)=>hemResolve(h,t,K,i));
  const ends={};for(const h of hs){if(ends[h.end])throw new Error('ヘムは自由端ごとに 1 つ（'+(h.end==='start'?'始点':'終点')+'側が重複）');ends[h.end]=h;}
  let left=sol.left.slice(),right=sol.right.slice();
  const spans=sol.spans.map(x=>Object.assign({},x)),rows=sol.bends.map(x=>Object.assign({},x));
  const legs=sol.legs.slice(),allow=sol.allowances.slice();
  const names=(sol.faceNames&&sol.faceNames.slice())||sol.spans.map((_,k)=>'面'+k);
  const hemRows=[];
  const mkRow=(h,sStart)=>({n:null,label:h.id,kind:'hem',hemType:h.type,angle:h.angle,dir:h.side==='out'?'up':'down',radius:h.R,inner:h.R,outer:h.R+t,
    allowance:h.BA,setback:0,sStart,sCenter:sStart+h.BA/2,sEnd:sStart+h.BA,length:sol.W,returnLen:h.lenT,gap:h.gap,measure:h.measure,formula:HEM_FORMULA});
  let shift=0;
  const sg=h=>h.side==='out'?1:-1;
  // 始点側（S=0 の自由端）
  const hs0=ends.start;
  if(hs0){
    const turn=sg(hs0)*hs0.angle,head0=sol.heading[0],p0=left[0];
    const items=hs0.type==='rolled'?[{arc:1,turn,R:hs0.R}]:[{leg:hs0.lenT},{arc:1,turn,R:hs0.R}];
    const w=hemWalk([0,0],head0-turn,t,items,true);
    const tr=[p0[0]-w.p[0],p0[1]-w.p[1]];
    const mv=q=>[q[0]+tr[0],q[1]+tr[1]];
    left=w.L.slice(0,-1).map(mv).concat(left);right=w.Rr.slice(0,-1).map(mv).concat(right);
    shift=hs0.lenT+hs0.BA;
    for(const sp of spans){sp.s0+=shift;sp.s1+=shift;}
    for(const r of rows){r.sStart+=shift;r.sCenter+=shift;r.sEnd+=shift;}
    const row=mkRow(hs0,hs0.lenT);hemRows.push(row);
    if(hs0.type!=='rolled'){spans.unshift({s0:0,s1:hs0.lenT,leg:hs0.lenT,mould:hs0.lenO!==null?hs0.lenO:hs0.lenT,hem:hs0.id});names.unshift('ヘム戻り '+hs0.id);legs.unshift(hs0.lenT);}
    allow.unshift(hs0.BA);rows.unshift(row);
    for(const h of sol.holes)h.flatS+=shift;
  }
  let S=sol.flatLength+shift;
  const hs1=ends.end;
  if(hs1){
    const turn=sg(hs1)*hs1.angle;
    const items=hs1.type==='rolled'?[{arc:1,turn,R:hs1.R}]:[{arc:1,turn,R:hs1.R},{leg:hs1.lenT}];
    const w=hemWalk(left[left.length-1],sol.heading[n],t,items,false);
    left=left.concat(w.L);right=right.concat(w.Rr);
    const row=mkRow(hs1,S);hemRows.push(row);rows.push(row);allow.push(hs1.BA);
    S+=hs1.BA;
    if(hs1.type!=='rolled'){spans.push({s0:S,s1:S+hs1.lenT,leg:hs1.lenT,mould:hs1.lenO!==null?hs1.lenO:hs1.lenT,hem:hs1.id});names.push('ヘム戻り '+hs1.id);legs.push(hs1.lenT);S+=hs1.lenT;}
  }
  // 検査（目安。値は板厚 t の倍数）
  const warn=sol.warnings;
  for(const h of hs){
    const where=(h.end==='start'?'始点側':'終点側')+'ヘム'+h.id;
    if(h.type==='closed'||h.type==='open'){
      const lo=4*t;if((h.lenO!==null?h.lenO:h.lenT)<lo-1e-9)warn.push(where+': 戻り長さ '+(h.lenO!==null?h.lenO:h.lenT).toFixed(2)+' mm < 4t（'+lo.toFixed(1)+' mm）。短いと折り曲げ中に戻りが外れる');
    }
    if(h.type==='open'&&h.gap<t-1e-9)warn.push(where+': 隙間 '+h.gap.toFixed(2)+' mm < 板厚 '+t+' mm（open ヘムは隙間 ≧ 板厚が目安。閉じるなら closed）');
    if(h.type==='teardrop'){
      if(h.R<t-1e-9)warn.push(where+': 涙形の内側R '+h.R.toFixed(2)+' mm < 板厚 '+t+' mm（割れの目安: 内R ≧ 板厚）');
      if(h.lenT<2.5*t-1e-9)warn.push(where+': 戻り長さ '+h.lenT.toFixed(2)+' mm < 2.5t');
    }
    if(h.type==='rolled'){
      if(h.R<t-1e-9)warn.push(where+': 巻き込みの内側R '+h.R.toFixed(2)+' mm < 板厚 '+t+' mm');
      if(h.angle>300)warn.push(where+': 巻き込み角 '+h.angle+'° が大きく、巻きの先が板に当たる');
    }
    if(h.R<0.5*t-1e-9&&h.type!=='closed'&&h.type!=='open')warn.push(where+': 内側R が板厚の半分未満');
  }
  for(const g of sol.holes)for(const r of hemRows){
    const gap=Math.abs(g.flatS-r.sCenter)-g.rs;
    if(gap<rs.rules.bendToHole)warn.push('穴「'+g.id+'」: ヘム'+r.label+'まで '+gap.toFixed(1)+' mm < '+rs.rules.bendToHole+' mm');
  }
  const out=left.concat(right.slice().reverse());
  sol.left=left;sol.right=right;sol.outline=out;sol.partBox=bboxOf(out);
  sol.spans=spans;sol.bends=rows;sol.legs=legs;sol.allowances=allow;sol.faceNames=names;
  sol.spanOffset=(hs0&&hs0.type!=='rolled')?1:0;sol.flatLength=S;sol.hems=hs;sol.hemRows=hemRows;sol.hemFlat=hs.reduce((a,h)=>a+h.added,0);sol.hemStartShift=shift;
  return sol;
}

/* ------------------------------ ビード（補強のへこみ・リブ） ------------------------------ */
// 板の平らな面を、厚みを保ったまま片側へ押し出す。断面は
//   line/round … 山形（cos² の滑らかな形）  rect … 台形（壁 60°、上は平ら）
// 展開図では板を引き込む。引き込み量 ΔL = 断面の弧長 − 幅。ブランク（切り出す板）はその分だけ大きい（式で近似）。
//   展開長（曲げ・ヘムまで）は変えず、ブランクの増分を sol.beadDraw に別に持つ（line/rect は S 方向の成分 ΔL·|sinα|、round は ΔL）
const BEAD_KINDS=['line','round','rect'];
const BEAD_RULE={toBend:3,toHole:3,toEdge:3,toBead:2};  // t の倍数（目安）
function beadSection(kind,w,d,n){
  n=n||16;const a=w/2,pts=[];
  if(kind==='rect'){const top=Math.max(0,a-d/Math.tan(60*D2R));return top>1e-6?[[-a,0],[-top,d],[top,d],[a,0]]:[[-a,0],[0,d],[a,0]];}
  for(let i=0;i<=n;i++){const x=-a+w*i/n;pts.push([x,d*Math.pow(Math.cos(Math.PI*x/w),2)]);}
  return pts;
}
function polyLen(pts){let L=0;for(let i=1;i<pts.length;i++)L+=Math.hypot(pts[i][0]-pts[i-1][0],pts[i][1]-pts[i-1][1]);return L;}
function beadResolve(b,i){
  const id=b.id||('BD'+(i+1)),kind=b.kind||'line';
  if(!BEAD_KINDS.includes(kind))throw new Error('ビード「'+id+'」: kind は line|round|rect');
  const w=b.width,d=b.depth;
  if(!(w>0))throw new Error('ビード「'+id+'」: 幅 width は 0 より大きく');
  if(!(d>0))throw new Error('ビード「'+id+'」: 深さ depth は 0 より大きく');
  if(!Number.isInteger(b.face))throw new Error('ビード「'+id+'」: face（面の番号）が要る');
  if(b.x===undefined)throw new Error('ビード「'+id+'」: x（幅方向の位置）が要る');
  if(b.y===undefined&&b.yEnd===undefined)throw new Error('ビード「'+id+'」: y か yEnd（面の始点/終点の角から）が要る');
  const len=kind==='round'?w:b.length;
  if(!(len>0))throw new Error('ビード「'+id+'」: 長さ length は 0 より大きく');
  if(kind!=='round'&&len<w)throw new Error('ビード「'+id+'」: 長さ '+len+' は幅 '+w+' 以上に');
  const sec=beadSection(kind,w,d);
  return{id,kind,face:b.face,side:b.side==='in'?'in':'out',end:kind==='round'?'round':(b.end==='round'?'round':'flat'),
    x:b.x,y:b.y,yEnd:b.yEnd,length:len,width:w,depth:d,angle:kind==='round'?0:(b.angle||0),section:sec,crossLen:polyLen(sec)};
}
function segDist(a,b,c,d){
  const pt=(p,q1,q2)=>{const dv=[q2[0]-q1[0],q2[1]-q1[1]],dd=dv[0]*dv[0]+dv[1]*dv[1],u=dd>0?Math.max(0,Math.min(1,((p[0]-q1[0])*dv[0]+(p[1]-q1[1])*dv[1])/dd)):0;return Math.hypot(p[0]-q1[0]-u*dv[0],p[1]-q1[1]-u*dv[1]);};
  const o=(p,q,r)=>(q[0]-p[0])*(r[1]-p[1])-(q[1]-p[1])*(r[0]-p[0]);
  if(o(a,b,c)*o(a,b,d)<0&&o(c,d,a)*o(c,d,b)<0)return 0;
  return Math.min(pt(a,c,d),pt(b,c,d),pt(c,a,b),pt(d,a,b));
}
function applyBeads(sol,rs){
  const t=sol.t,W=sol.W,n=sol.n,warn=sol.warnings;
  const bs=[],R=BEAD_RULE;
  rs.beads.forEach((b,i)=>{
    const r=beadResolve(b,i),k=r.face;
    if(k<0||k>n)throw new Error('ビード「'+r.id+'」の face は 0〜'+n+' の整数（ヘムの戻り面ではなく元の面の番号）');
    const lo=k>0?sol.setbacks[k-1]:0,hi=sol.mould[k]-(k<n?sol.setbacks[k]:0);
    const dist=r.y!==undefined?r.y:sol.mould[k]-r.yEnd;
    const flatS=sol.spans[k+(sol.spanOffset||0)].s0+(dist-lo);
    const d=dirOf(sol.heading[k]),c=sol.corners[k],ln=leftN(sol.heading[k]);
    const ca=Math.cos(r.angle*D2R),sa=Math.sin(r.angle*D2R),hl=r.length/2;
    const a=r.width/2,core=r.kind==='round'?0:(r.end==='round'?hl-a:hl);   // 丸端は 半径 a の半円が両端に付くので、軸の芯は短い
    const p0=[r.x-core*ca,flatS-core*sa],p1=[r.x+core*ca,flatS+core*sa];
    const lo2=flatS-(dist-lo),hi2=lo2+(hi-lo);               // この面の平らな部分の S の範囲
    const draw=r.crossLen-r.width,drawS=r.kind==='round'?draw:draw*Math.abs(sa);
    const row=Object.assign({},r,{flatX:r.x,flatS,dist,p0,p1,draw,drawS,pos:[c[0]+dist*d[0],c[1]+dist*d[1]],normal:ln,
      endpoints:r.kind==='round'?[[r.x,flatS]]:[p0,p1]});
    // 検査（目安は t の倍数）
    const pts=r.kind==='round'||r.end==='round'?[p0,p1].flatMap(q=>[[q[0]-a,q[1]-a],[q[0]+a,q[1]+a]])
      :[[0,a],[0,-a]].flatMap(w=>[-1,1].map(sg=>[r.x+sg*core*ca-w[1]*sa,flatS+sg*core*sa+w[1]*ca]));
    const ext=[Math.min(...pts.map(q=>q[0])),Math.max(...pts.map(q=>q[0])),Math.min(...pts.map(q=>q[1])),Math.max(...pts.map(q=>q[1]))];
    const nm='ビード「'+r.id+'」';
    if(ext[2]<lo2-1e-9||ext[3]>hi2+1e-9)warn.push(nm+'が面'+k+'の平らな部分に収まらない（曲げ部へかかる）');
    if(ext[0]<R.toEdge*t||W-ext[1]<R.toEdge*t)warn.push(nm+': 板の端まで '+Math.min(ext[0],W-ext[1]).toFixed(1)+' mm < '+R.toEdge+'t');
    for(const b2 of sol.bends){
      const g=Math.max(b2.sStart-ext[3],ext[2]-b2.sEnd);
      if(g<R.toBend*t-1e-9)warn.push(nm+': '+(b2.label||('曲げB'+b2.n))+'まで '+g.toFixed(1)+' mm < '+R.toBend+'t（'+(R.toBend*t).toFixed(1)+' mm）');
    }
    for(const h of sol.holes){
      const q=[h.flatX-p0[0],h.flatS-p0[1]],dv=[p1[0]-p0[0],p1[1]-p0[1]],dd=dv[0]*dv[0]+dv[1]*dv[1];
      const u=dd>0?Math.max(0,Math.min(1,(q[0]*dv[0]+q[1]*dv[1])/dd)):0;
      const g=Math.hypot(q[0]-u*dv[0],q[1]-u*dv[1])-a-Math.max(h.rx,h.rs);
      if(g<R.toHole*t-1e-9)warn.push(nm+': 穴「'+h.id+'」まで '+g.toFixed(1)+' mm < '+R.toHole+'t');
    }
    if(r.depth>3*t+1e-9)warn.push(nm+': 深さ '+r.depth+' mm > 3t（板が裂ける目安）');
    if(r.width<3*r.depth-1e-9)warn.push(nm+': 幅 '+r.width+' mm < 深さの3倍（急すぎて割れる目安）');
    bs.push(row);
  });
  for(let i=0;i<bs.length;i++)for(let j=i+1;j<bs.length;j++){
    const A=bs[i],B=bs[j];if(A.face!==B.face)continue;
    const g=segDist(A.p0,A.p1,B.p0,B.p1)-A.width/2-B.width/2;   // 芯の線分どうしの最短距離 − 半幅（丸端なら正確、平端は安全側）
    if(g<R.toBead*t-1e-9)warn.push('ビード「'+A.id+'」と「'+B.id+'」の間隔 '+g.toFixed(1)+' mm < '+R.toBead+'t');
  }
  sol.beads=bs;
  sol.beadDraw={perBead:bs.map(b=>({id:b.id,draw:+b.draw.toFixed(4),drawS:+b.drawS.toFixed(4)})),total:bs.reduce((a,b)=>a+b.draw,0),inS:bs.reduce((a,b)=>a+b.drawS,0),
    formula:'引き込み ΔL = 断面の弧長 − 幅。ブランクの増分(S方向) = Σ ΔL·|sinα|（round は ΔL）'};
  sol.flatLengthBlank=sol.flatLength+sol.beadDraw.inS;
  return sol;
}

/* ------------------------------ 穴あけ配置（Perforate） ------------------------------ */
// spec.perforations: [{id?, face, kind:'round'|'slot'|'rect'|'hex', 大きさ, angle, pattern:'grid'|'stagger'|'circle'|'path', 配置..., region|margin, keepout?}]
//   大きさ: round=dia / slot=w(幅)・length(全長) / rect=w・h / hex=a(1辺。または dia=向かい合う角どうし・across=向かい合う辺どうし)。angle は面の中での向き（度）
//   座標は面の座標: x=幅方向（0〜W）、y=面の始点の角からの距離（板金の穴・ビードと同じ）
//   grid/stagger: cols・rows・pitchX・pitchY と中心 x,y。region:{x0,x1,y0,y1}（か margin=面の平らな部分から内側への余白）を与えて cols/rows を省くと、領域に入るだけ並べる。stagger は奇数行を pitchX/2 ずらす
//   circle: 中心 x,y・radius・count・startAngle。 path: points:[[x,y],...]（折れ線）・pitch（等間隔。count で上限）・follow:true で穴を線の向きに回す
//   除く規則（keepout の bend/edge/hole で上書き可。既定は 曲げまで 2.5t+内R・縁まで 2t・穴どうし 2t。spec.standard があればその表）。除いた数と理由が結果に付く
const PERF_KINDS=['round','slot','rect','hex'],PERF_PATTERNS=['grid','stagger','circle','path'];
function perfResolve(q,i,scope){
  const nv=(v,l)=>resolveValue(v,scope,l),id=q.id||('PF'+(i+1)),o=Object.assign({},q,{id});
  for(const k of['dia','w','h','a','across','length','angle','x','y','pitchX','pitchY','pitch','cols','rows','margin','radius','count','startAngle'])if(o[k]!==undefined)o[k]=nv(o[k],'perforations['+i+'].'+k);
  if(o.region)o.region=Object.fromEntries(Object.entries(o.region).map(([k,v])=>[k,nv(v,'perforations['+i+'].region.'+k)]));
  if(o.center)o.center=o.center.map((v,j)=>nv(v,'perforations['+i+'].center'+j));
  if(o.points)o.points=o.points.map((p,j)=>p.map((v,m)=>nv(v,'perforations['+i+'].points['+j+']')));
  if(o.keepout)o.keepout=Object.fromEntries(Object.entries(o.keepout).map(([k,v])=>[k,nv(v,'perforations['+i+'].keepout.'+k)]));
  return o;
}
// 穴1個の形（原点中心・angle=0）: 面積 area・外接円の半径 rb・多角形の頂点 poly（round は null）・要素数 dxfN
function perfShape(q){
  const kind=q.kind||'round',id=q.id;
  if(!PERF_KINDS.includes(kind))throw new Error('穿孔「'+id+'」: kind は round|slot|rect|hex');
  if(kind==='round'){if(!(q.dia>0))throw new Error('穿孔「'+id+'」: round は dia（直径）が要る');return{kind,area:Math.PI*q.dia*q.dia/4,rb:q.dia/2,poly:null,size:'φ'+q.dia};}
  if(kind==='rect'){if(!(q.w>0&&q.h>0))throw new Error('穿孔「'+id+'」: rect は w・h が要る');
    return{kind,area:q.w*q.h,rb:Math.hypot(q.w,q.h)/2,poly:[[-q.w/2,-q.h/2],[q.w/2,-q.h/2],[q.w/2,q.h/2],[-q.w/2,q.h/2]],size:q.w+'×'+q.h};}
  if(kind==='hex'){const a=q.a>0?q.a:(q.dia>0?q.dia/2:(q.across>0?q.across/Math.sqrt(3):0));if(!(a>0))throw new Error('穿孔「'+id+'」: hex は a（1辺）か dia か across が要る');
    const poly=[];for(let k=0;k<6;k++)poly.push([a*Math.cos(k*Math.PI/3),a*Math.sin(k*Math.PI/3)]);
    return{kind,area:3*Math.sqrt(3)/2*a*a,rb:a,poly,a,size:'六角 辺'+(+a.toFixed(3))};}
  if(!(q.w>0&&q.length>=q.w))throw new Error('穿孔「'+id+'」: slot は w（幅）と length（全長。w 以上）が要る');
  const r=q.w/2,L=q.length-q.w,n=16,poly=[];
  for(let k=0;k<=n;k++){const an=-Math.PI/2+Math.PI*k/n;poly.push([L/2+r*Math.cos(an),r*Math.sin(an)]);}
  for(let k=0;k<=n;k++){const an=Math.PI/2+Math.PI*k/n;poly.push([-L/2+r*Math.cos(an),r*Math.sin(an)]);}
  return{kind,area:L*q.w+Math.PI*r*r,rb:q.length/2,poly,slotL:L,r,size:q.w+'×'+q.length};
}
const perfRot=(p,deg)=>{const c=Math.cos(deg*D2R),s=Math.sin(deg*D2R);return[p[0]*c-p[1]*s,p[0]*s+p[1]*c];};
function perfOutline(h){   // 展開図・DXF 用の輪郭（面座標の x・S）
  const sh=h.shape;
  if(sh.kind==='round')return{type:'circle',c:[h.flatX,h.flatS],r:h.rb};
  if(sh.kind==='slot'){const hl=sh.slotL/2,a=h.angle,r=sh.r,P=(x,y)=>{const q=perfRot([x,y],a);return[h.flatX+q[0],h.flatS+q[1]];};
    return{type:'slot',p:[P(-hl,-r),P(hl,-r),P(hl,r),P(-hl,r)],caps:[{c:P(hl,0),a0:a-90,a1:a+90},{c:P(-hl,0),a0:a+90,a1:a+270}],r};}
  return{type:'poly',pts:sh.poly.map(p=>{const q=perfRot(p,h.angle);return[h.flatX+q[0],h.flatS+q[1]];})};
}
function applyPerforations(sol,rs){
  const n=sol.n,off=sol.spanOffset||0,t=sol.t,W=sol.W,R=sol.R,warn=sol.warnings,std=rs.standard;
  const rows=[],all=[],taken=sol.holes.map(h=>({x:h.flatX,s:h.flatS,rb:Math.max(h.rx,h.rs),face:h.face,id:h.id}));
  rs.perforations.forEach((q,i)=>{
    const id=q.id,k=q.face,pat=q.pattern||'grid';
    if(!Number.isInteger(k)||k<0||k>n)throw new Error('穿孔「'+id+'」: face は 0〜'+n+' の整数');
    if(!PERF_PATTERNS.includes(pat))throw new Error('穿孔「'+id+'」: pattern は grid|stagger|circle|path');
    const sh=perfShape(q),ang=q.angle||0;
    const lo=k>0?sol.setbacks[k-1]:0,hi=sol.mould[k]-(k<n?sol.setbacks[k]:0),sp=sol.spans[k+off];
    const kp=Object.assign({bend:std?std.holeToBend:2.5*t+R,edge:std?std.holeToEdge:2*t,hole:std?std.holeToHole:2*t},q.keepout||{});
    // 穴の半分の広がり（x 方向 ex・y 方向 ey）
    let ex=sh.rb,ey=sh.rb;
    if(sh.poly){const pr=sh.poly.map(p=>perfRot(p,ang));ex=Math.max(...pr.map(p=>Math.abs(p[0])));ey=Math.max(...pr.map(p=>Math.abs(p[1])));}
    const pts=[];let cellArea=null,regionArea=null;
    if(pat==='grid'||pat==='stagger'){
      let reg=q.region?{x0:q.region.x0,x1:q.region.x1,y0:q.region.y0,y1:q.region.y1}:null;
      const m=q.margin!==undefined?q.margin:null;
      if(!reg&&m!==null)reg={x0:0,x1:W,y0:lo,y1:hi};
      if(reg&&m!==null){reg.x0+=m;reg.x1-=m;reg.y0+=m;reg.y1-=m;}
      const px=q.pitchX,py=q.pitchY!==undefined?q.pitchY:q.pitchX;
      if(!(px>0&&py>0))throw new Error('穿孔「'+id+'」: pitchX（と pitchY）が要る');
      const st=pat==='stagger';let cols=q.cols,rws=q.rows,cx,cy;
      if(reg){
        if(!(reg.x1>reg.x0&&reg.y1>reg.y0))throw new Error('穿孔「'+id+'」: 領域が空（余白が大きすぎる）');
        const rw=reg.x1-reg.x0,rh=reg.y1-reg.y0;
        if(cols===undefined)cols=Math.max(1,Math.floor((rw-2*ex-(st?px/2:0))/px+1e-9)+1);
        if(rws===undefined)rws=Math.max(1,Math.floor((rh-2*ey)/py+1e-9)+1);
        cx=(reg.x0+reg.x1)/2;cy=(reg.y0+reg.y1)/2;regionArea=rw*rh;
        if(q.x!==undefined)cx=q.x;if(q.y!==undefined)cy=q.y;
      }else{
        if(!(cols>0&&rws>0&&(q.center||(q.x!==undefined&&q.y!==undefined))))throw new Error('穿孔「'+id+'」: cols・rows と中心 x,y（か region/margin）が要る');
        cx=q.x!==undefined?q.x:q.center[0];cy=q.y!==undefined?q.y:q.center[1];
        regionArea=cols*px*rws*py;
      }
      cellArea=px*py;
      const spanX=(cols-1)*px+(st?px/2:0),spanY=(rws-1)*py;
      for(let r=0;r<rws;r++)for(let c=0;c<cols;c++){
        const shift=st&&r%2===1?px/2:0;
        pts.push({x:cx-spanX/2+c*px+shift,y:cy-spanY/2+r*py,a:ang,reg});
      }
      if(reg)for(const p of pts)p.reg=reg;
      q._px=px;q._py=py;
    }else if(pat==='circle'){
      const c=q.center||(q.x!==undefined&&q.y!==undefined?[q.x,q.y]:null);
      if(!c||!(q.radius>0)||!(q.count>=1))throw new Error('穿孔「'+id+'」: circle は 中心 x,y・radius・count が要る');
      const a0=q.startAngle||0;
      for(let j=0;j<q.count;j++){const an=(a0+360*j/q.count)*D2R;pts.push({x:c[0]+q.radius*Math.cos(an),y:c[1]+q.radius*Math.sin(an),a:q.follow?ang+a0+360*j/q.count+90:ang});}
      regionArea=(hi-lo)*W;
    }else{
      const P=q.points;if(!P||P.length<2||!(q.pitch>0))throw new Error('穿孔「'+id+'」: path は points（2点以上）と pitch が要る');
      let along=0,next=0,cnt=0;
      for(let j=1;j<P.length&&(!q.count||cnt<q.count);j++){
        const a=P[j-1],b=P[j],L=Math.hypot(b[0]-a[0],b[1]-a[1]);if(L<1e-12)continue;
        const ds=Math.atan2(b[1]-a[1],b[0]-a[0])/D2R;
        while(next<=along+L+1e-9&&(!q.count||cnt<q.count)){const u=(next-along)/L;pts.push({x:a[0]+(b[0]-a[0])*u,y:a[1]+(b[1]-a[1])*u,a:q.follow?ang+ds:ang});next+=q.pitch;cnt++;}
        along+=L;
      }
      regionArea=(hi-lo)*W;
    }
    // 除く（曲げ・縁・既存の穴・領域）
    const rem={bend:0,edge:0,hole:0,region:0},removedList=[],kept=[];
    for(const p of pts){
      let exx=ex,eyy=ey;
      if(sh.poly&&p.a!==ang){const pr=sh.poly.map(v=>perfRot(v,p.a));exx=Math.max(...pr.map(v=>Math.abs(v[0])));eyy=Math.max(...pr.map(v=>Math.abs(v[1])));}
      const flatS=sp.s0+(p.y-lo),sMin=flatS-eyy,sMax=flatS+eyy;
      let why=null;
      if(p.reg&&(p.x-exx<p.reg.x0-1e-9||p.x+exx>p.reg.x1+1e-9||p.y-eyy<p.reg.y0-1e-9||p.y+eyy>p.reg.y1+1e-9))why='region';
      if(!why&&(sMin<sp.s0-1e-9||sMax>sp.s1+1e-9))why='bend';
      if(!why)for(const b of sol.bends){const g=b.sCenter<sMin?sMin-b.sCenter:(b.sCenter>sMax?b.sCenter-sMax:0);if(g<kp.bend-1e-9){why='bend';break;}}
      if(!why&&(p.x-exx<kp.edge-1e-9||W-(p.x+exx)<kp.edge-1e-9||(k===0&&sMin-sp.s0<kp.edge-1e-9)||(k===n&&sp.s1-sMax<kp.edge-1e-9)))why='edge';
      if(!why)for(const o of taken){const g=Math.hypot(o.x-p.x,o.s-flatS)-o.rb-sh.rb;if(g<kp.hole-1e-9){why='hole';break;}}
      if(why){rem[why]++;if(removedList.length<40)removedList.push({x:+p.x.toFixed(3),y:+p.y.toFixed(3),reason:why});continue;}
      kept.push(Object.assign({},p,{flatS}));
    }
    // 同じ配置の中の穴どうしの間隔（ピッチが細すぎる時の警告）
    const nm='穿孔「'+id+'」';
    let minWeb=null;
    if(kept.length>1){const c0=kept[0];for(let a=0;a<Math.min(kept.length,400);a++)for(let b=a+1;b<Math.min(kept.length,400);b++){const g=Math.hypot(kept[a].x-kept[b].x,kept[a].flatS-kept[b].flatS)-2*sh.rb;if(minWeb===null||g<minWeb)minWeb=g;}}
    if(minWeb!==null&&sh.kind==='round'&&minWeb<kp.hole-1e-9)warn.push(nm+': 穴どうしのすき間 '+minWeb.toFixed(2)+' mm < '+kp.hole.toFixed(2)+' mm（ピッチが細い）');
    const total=kept.length*sh.area;
    for(const p of kept){
      const row={pid:id,face:k,shape:sh,kind:sh.kind,rb:sh.rb,angle:p.a,flatX:p.x,flatS:p.flatS,dist:p.y,
        pos:[sol.corners[k][0]+p.y*Math.cos(sol.heading[k]*D2R),sol.corners[k][1]+p.y*Math.sin(sol.heading[k]*D2R)],normal:leftN(sol.heading[k]),area:sh.area};
      all.push(row);taken.push({x:p.x,s:p.flatS,rb:sh.rb,face:k,id});
    }
    const removed=rem.bend+rem.edge+rem.hole+rem.region;
    rows.push({id,face:k,kind:sh.kind,pattern:pat,size:sh.size,angle:ang,requested:pts.length,count:kept.length,removed:{total:removed,bend:rem.bend,edge:rem.edge,hole:rem.hole,region:rem.region},removedList,
      holeArea:sh.area,totalArea:total,regionArea,openRatio:regionArea>0?total/regionArea:null,keepout:kp,
      pitchX:q._px,pitchY:q._py,minWeb:minWeb});
    if(regionArea>0&&total/regionArea>0.6)warn.push(nm+': 開口率 '+(100*total/regionArea).toFixed(0)+'% が高い（板が弱くなる）');
  });
  sol.perforations=rows;sol.perfHoles=all;
  sol.perfSummary={count:all.length,totalArea:all.reduce((a,h)=>a+h.area,0)};
  return sol;
}
function perfTable(sol){
  return(sol.perforations||[]).map(r=>({id:r.id,face:r.face,kind:r.kind,pattern:r.pattern,size:r.size,requested:r.requested,count:r.count,removed:r.removed.total,
    removedBend:r.removed.bend,removedEdge:r.removed.edge,removedHole:r.removed.hole,removedRegion:r.removed.region,holeArea:+r.holeArea.toFixed(4),totalArea:+r.totalArea.toFixed(3),
    regionArea:r.regionArea===null?null:+r.regionArea.toFixed(2),openRatio:r.openRatio===null?null:+r.openRatio.toFixed(5)}));
}
function stdWarnings(sol,rs){
  const std=rs.standard,w=sol.warnings,t=sol.t;
  if(sol.R<std.minInnerR-1e-9)w.push('規格: 内R '+sol.R+' mm < '+std.material+' t'+t+' の最小内R '+std.minInnerR+' mm（割れる目安）');
  if(sol.n>0)sol.legs.forEach((l,k)=>{if(l<std.minFlange-1e-9)w.push('規格: 面'+k+'の平らな部分 '+l.toFixed(2)+' mm < 最小フランジ長さ '+std.minFlange+' mm（'+std.flangeCoef+'t）');});
  const hs=sol.holes;
  for(let i=0;i<hs.length;i++)for(let j=i+1;j<hs.length;j++){if(hs[i].face!==hs[j].face)continue;
    const g=Math.hypot(hs[i].flatX-hs[j].flatX,hs[i].flatS-hs[j].flatS)-Math.max(hs[i].rx,hs[i].rs)-Math.max(hs[j].rx,hs[j].rs);
    if(g<std.holeToHole-1e-9)w.push('規格: 穴「'+hs[i].id+'」と「'+hs[j].id+'」の間隔 '+g.toFixed(1)+' mm < '+std.holeToHole+' mm');}
  sol.standard=std;
}

/* ------------------------------ パスフランジ・角の接合 ------------------------------ */
// 平板（曲げの無い spec。幅 W × 長さ mould[0]、または spec.plate.outline）の縁に沿ってフランジを立てる。
//   plate.outline: [[x,y],{arc:[x,y],c:[cx,cy]},...] 点か、直前の点から [x,y] まで中心 c の円弧（短い方）。反時計回りに直す
//   pathFlanges: [{id?, path:[[x,y],...] (外形の連続する頂点) か edges:[辺の番号], height(外側の高さ), angle(既定90), radius(内R・既定t), side:'up'|'down'}]
//   展開（外形の縁からの出っ張り） e = 脚 + 曲げしろ − セットバック, 脚 = height − sb, sb=(R+t)·tan(θ/2), 曲げしろ=θ(R+K·t)
//   円弧のパス: 曲げ線の弧長 = φ·(ρ − sb + 曲げしろ/2)（ρ=縁の円弧の半径。平板の面で曲げが始まる半径 ρ−sb から曲げしろ分の帯の真ん中）
//   角: corners [{between:[辺i,辺j] か at:[x,y], type:open|closed|overlap|miter|round, gap, radius, overlapSide:'first'|'second'}]
//     展開図の角（オフセット線の交点 M から、各フランジの端を引く量 trim）: miter 0/0・closed 0/t・open 0/(t+gap)・overlap 重ねる側 −t/反対 0・round r/r（M中心の丸い逃げ）
const PF_CORNER_TYPES=['open','closed','overlap','miter','round'];
function plateOutline(sol,rs){
  let items;
  if(rs.plate&&rs.plate.outline)items=rs.plate.outline;
  else items=[[0,0],[sol.W,0],[sol.W,sol.mould[0]],[0,sol.mould[0]]];
  const pts=[],edges=[];
  for(const it of items){
    if(Array.isArray(it))pts.push(it.slice(0,2));
    else if(it&&it.arc){pts.push(it.arc.slice(0,2));edges[pts.length-2]={arc:true,c:it.c};}
  }
  const n=pts.length;
  // 反時計回りに
  let ar=0;for(let i=0;i<n;i++){const a=pts[i],b=pts[(i+1)%n];ar+=a[0]*b[1]-b[0]*a[1];}
  if(ar<0){pts.reverse();const e2=[];for(let i=0;i<n;i++){const old=edges[n-2-i<0?n-2-i+n:n-2-i];e2[i]=old;}edges.length=0;e2.forEach((x,i)=>{edges[i]=x;});}
  const E=[];
  for(let i=0;i<n;i++){const a=pts[i],b=pts[(i+1)%n],ed=edges[i];
    if(ed&&ed.arc){const c=ed.c,ra=Math.hypot(a[0]-c[0],a[1]-c[1]);let a0=Math.atan2(a[1]-c[1],a[0]-c[0]),a1=Math.atan2(b[1]-c[1],b[0]-c[0]);let d=a1-a0;while(d>Math.PI)d-=2*Math.PI;while(d<-Math.PI)d+=2*Math.PI;
      E.push({k:'arc',a,b,c,r:ra,a0,sweep:d,len:Math.abs(d)*ra});}
    else{const l=Math.hypot(b[0]-a[0],b[1]-a[1]);E.push({k:'line',a,b,d:[(b[0]-a[0])/l,(b[1]-a[1])/l],len:l});}}
  return{pts,E};
}
function arcPts(c,r,a0,sw,step){const n=Math.max(2,Math.ceil(Math.abs(sw)/(step*D2R||0.087)));const o=[];for(let i=0;i<=n;i++){const a=a0+sw*i/n;o.push([c[0]+r*Math.cos(a),c[1]+r*Math.sin(a)]);}return o;}
function applyPathFlanges(sol,rs){
  if(sol.n!==0)throw new Error('パスフランジは平板（曲げ無しの spec。mould は1本）に付ける');
  const t=sol.t,K=sol.K,warn=sol.warnings,PO=plateOutline(sol,rs),E=PO.E,n=E.length;
  const fl=new Array(n).fill(null),rows=[];
  (rs.pathFlanges||[]).forEach((f,fi)=>{
    const id=f.id||('PF'+(fi+1));let idx=[];
    if(Array.isArray(f.edges))idx=f.edges.slice();
    else if(Array.isArray(f.path)){
      for(let q=0;q+1<f.path.length;q++){const a=f.path[q],b=f.path[q+1];
        const i=E.findIndex(e=>Math.hypot(e.a[0]-a[0],e.a[1]-a[1])<1e-6&&Math.hypot(e.b[0]-b[0],e.b[1]-b[1])<1e-6);
        if(i<0)throw new Error('パスフランジ「'+id+'」: path の '+(q+1)+'番目の線分が板の外形の辺と一致しない（点は外形の連続する頂点で）');idx.push(i);}
      if(f.closed)idx.push(E.findIndex(e=>Math.hypot(e.a[0]-f.path[f.path.length-1][0],e.a[1]-f.path[f.path.length-1][1])<1e-6));
    }else throw new Error('パスフランジ「'+id+'」に path か edges が要る');
    const H=f.height,th=(f.angle!==undefined?f.angle:90),Rf=f.radius!==undefined?f.radius:t;
    if(!(H>0))throw new Error('パスフランジ「'+id+'」: height は 0 より大きく');
    if(!(th>0&&th<180))throw new Error('パスフランジ「'+id+'」: angle は 0〜180 度');
    if(!(Rf>=0))throw new Error('パスフランジ「'+id+'」: radius は 0 以上');
    const sb=(Rf+t)*Math.tan(th*D2R/2),leg=H-sb,BA=th*D2R*(Rf+K*t);
    if(!(leg>0))throw new Error('パスフランジ「'+id+'」: 高さ '+H+' mm が曲げの食い込み '+sb.toFixed(2)+' mm より短い');
    const ext=leg+BA-sb;
    if(H<2*(Rf+t)-1e-9)warn.push('パスフランジ「'+id+'」: 高さ '+H+' mm < 2(R+t)='+(2*(Rf+t)).toFixed(1)+' mm（最小フランジ高さの目安）');
    for(const i of idx){
      if(i<0||i>=n)throw new Error('パスフランジ「'+id+'」: 辺 '+i+' が外形に無い');
      const e=E[i];
      if(fl[i])warn.push('パスフランジ「'+id+'」と「'+fl[i].id+'」が同じ辺 '+i+' に重なる（干渉）');
      fl[i]={id,H,th,Rf,sb,leg,BA,ext,side:f.side==='down'?'down':'up'};
      const row={id,edge:i,kind:e.k,length:e.len,height:H,angle:th,R:Rf,setback:sb,legFlat:leg,allowance:BA,ext,side:fl[i].side,
        bendLineLength:e.k==='arc'?Math.abs(e.sweep)*(e.r-sb+BA/2):e.len,blankEdgeLength:e.k==='arc'?Math.abs(e.sweep)*(e.r+ext):e.len};
      if(e.k==='arc'){
        row.arcRadius=e.r;row.sweepDeg=Math.abs(e.sweep)/D2R;
        if(e.r-sb<=0)warn.push('パスフランジ「'+id+'」: 円弧の半径 '+e.r.toFixed(1)+' mm が曲げの食い込み '+sb.toFixed(1)+' mm 以下（急に曲がりすぎ）');
        else if(e.r<3*(Rf+t))warn.push('パスフランジ「'+id+'」: 円弧の半径 '+e.r.toFixed(1)+' mm < 3(R+t)（曲がりが急で展開が縮む目安）');
      }
      if(e.len<2*sb)warn.push('パスフランジ「'+id+'」: 辺 '+i+' の長さ '+e.len.toFixed(1)+' mm が短い（曲げ線の長さ不足）');
      rows.push(row);
    }
  });
  // 角（頂点 i = 辺 i-1 と辺 i の間）
  const cornerSpec=new Array(n).fill(null);
  for(const c of (rs.corners||[])){
    if(!PF_CORNER_TYPES.includes(c.type||'miter'))throw new Error('角の type は open|closed|overlap|miter|round');
    let v=-1;
    if(Array.isArray(c.between)){const a=c.between[0],b=c.between[1];if(((a+1)%n)===b)v=b;else if(((b+1)%n)===a)v=a;else throw new Error('角 between は隣り合う辺の番号');}
    else if(Array.isArray(c.at))v=PO.pts.findIndex(p=>Math.hypot(p[0]-c.at[0],p[1]-c.at[1])<1e-6);
    if(v<0)throw new Error('角の位置（between か at）が外形の頂点に合わない');
    cornerSpec[v]=c;
  }
  // フランジ側の法線（外向き）と、オフセット線
  const nOut=e=>e.k==='line'?[e.d[1],-e.d[0]]:null;   // 反時計回りの外形では進行方向の右が外
  const offLine=(e,d)=>{const nn=nOut(e);return{p:[e.a[0]+nn[0]*d,e.a[1]+nn[1]*d],d:e.d};};
  const crossI=(p,d,q,e)=>{const den=d[0]*e[1]-d[1]*e[0];if(Math.abs(den)<1e-12)return null;const s=((q[0]-p[0])*e[1]-(q[1]-p[1])*e[0])/den;return[p[0]+d[0]*s,p[1]+d[1]*s];};
  const out=[],cornerRows=[],cuts=[];
  const ex=i=>fl[i]?fl[i].ext:0;
  for(let i=0;i<n;i++){
    const e=E[i],pe=E[(i-1+n)%n],V=e.a;   // V は辺 pe の終点 = 辺 e の始点
    const cs=cornerSpec[i],ty=cs?(cs.type||'miter'):'miter';
    // 辺 pe の終端点 と 辺 e の始端点
    let endA=null,startB=null;
    const eA=ex((i-1+n)%n),eB=ex(i);
    if(pe.k==='line'&&e.k==='line'){
      const la=offLine(pe,eA),lb=offLine(e,eB);
      const M=crossI(la.p,la.d,lb.p,lb.d)||V;
      let tA=0,tB=0,note='';
      if(eA>0&&eB>0){
        if(ty==='closed')tB=t;
        else if(ty==='open')tB=t+(cs.gap!==undefined?cs.gap:t);
        else if(ty==='overlap'){const sec=cs.overlapSide==='second';if(sec){tB=-t;}else{tA=-t;}}
        else if(ty==='round'){const r=cs.radius!==undefined?cs.radius:2*t;tA=r;tB=r;cuts.push({vertex:i,c:M,r});}
        if(ty==='open'&&(cs.gap!==undefined?cs.gap:t)<t-1e-9)warn.push('角（頂点 '+i+'）: 隙間 '+cs.gap+' mm < 板厚 '+t+' mm');
        if(ty==='overlap'&&false)0;
        cornerRows.push({vertex:i,type:ty,gap:cs&&cs.gap,radius:cs&&cs.radius,overlapSide:cs&&cs.overlapSide,trimFirst:tA,trimSecond:tB,M});
        if(ty==='overlap')warn.push('角（頂点 '+i+'）: 3D の overlap は closed と同じ形（重ね代の段差は作らない）。展開図は重ねる側を t 伸ばす');
        if(ty==='round')warn.push('角（頂点 '+i+'）: 3D の round は両フランジを逃げ半径ぶん角から引いた形（丸い切り欠きではなく直線の逃げ）');
      }
      endA=[M[0]-tA*pe.d[0],M[1]-tA*pe.d[1]];startB=[M[0]+tB*e.d[0],M[1]+tB*e.d[1]];
      if(ty==='round'&&eA>0&&eB>0)out.push({pt:endA},{arc:{c:M,r:tA,from:endA,to:startB}});
      else out.push({pt:endA});
      out.push({pt:startB});
    }else{
      // 円弧が絡む頂点: 各縁の端点を、そのオフセット位置へ（接線がそろっていれば同じ点になる）
      const pa=pe.k==='arc'?[pe.c[0]+(pe.b[0]-pe.c[0])*(pe.r+eA)/pe.r,pe.c[1]+(pe.b[1]-pe.c[1])*(pe.r+eA)/pe.r]:[V[0]+nOut(pe)[0]*eA,V[1]+nOut(pe)[1]*eA];
      const pb=e.k==='arc'?[e.c[0]+(e.a[0]-e.c[0])*(e.r+eB)/e.r,e.c[1]+(e.a[1]-e.c[1])*(e.r+eB)/e.r]:[V[0]+nOut(e)[0]*eB,V[1]+nOut(e)[1]*eB];
      out.push({pt:pa},{pt:pb});
      if(eA>0&&eB>0&&cs)cornerRows.push({vertex:i,type:ty,gap:cs.gap,radius:cs.radius,trimFirst:0,trimSecond:0,M:pa});
    }
    // 辺 e 自体（円弧なら途中の点を足す）
    if(e.k==='arc'){const pts=arcPts(e.c,e.r+eB,e.a0,e.sweep,5);out.push({arcRun:{c:e.c,r:e.r+eB,a0:e.a0,sweep:e.sweep,pts:pts.slice(1,-1)}});}
  }
  // 点列に展開
  const poly=[];
  for(const o of out){if(o.pt)poly.push(o.pt);else if(o.arcRun)for(const q of o.arcRun.pts)poly.push(q);else if(o.arc){const c=o.arc.c,r=o.arc.r;let a0=Math.atan2(o.arc.from[1]-c[1],o.arc.from[0]-c[0]),a1=Math.atan2(o.arc.to[1]-c[1],o.arc.to[0]-c[0]);let d=a1-a0;while(d>Math.PI)d-=2*Math.PI;while(d<-Math.PI)d+=2*Math.PI;for(const q of arcPts(c,r,a0,d,10).slice(1,-1))poly.push(q);}}
  // 隣り合う2つのフランジが同じ頂点で交わるのに、角が指定されない時は miter（既定）。展開図の外形の面積（ぬき形）
  let area=0;for(let i=0;i<poly.length;i++){const a=poly[i],b=poly[(i+1)%poly.length];area+=a[0]*b[1]-b[0]*a[1];}
  // 3D 用: 平板の平らな部分（フランジの縁を sb だけ内側へ）。直線の縁はオフセット線の交点、円弧は半径を縮める
  {const ins=[];
   for(let i=0;i<n;i++){
    const e=E[i],pe=E[(i-1+n)%n],dA=fl[(i-1+n)%n]?-fl[(i-1+n)%n].sb:0,dB=fl[i]?-fl[i].sb:0;
    if(pe.k==='line'&&e.k==='line'){const la=offLine(pe,dA),lb=offLine(e,dB);ins.push(crossI(la.p,la.d,lb.p,lb.d)||e.a);}
    else ins.push(pe.k==='arc'?[pe.c[0]+(pe.b[0]-pe.c[0])*(pe.r+dA)/pe.r,pe.c[1]+(pe.b[1]-pe.c[1])*(pe.r+dA)/pe.r]:e.a);
    if(e.k==='arc'){const pp=arcPts(e.c,e.r+dB,e.a0,e.sweep,5);for(const q of pp.slice(0,-1)){if(q!==pp[0])ins.push(q);} if(pp.length)ins.push(e.k==='arc'?[e.c[0]+(e.b[0]-e.c[0])*(e.r+dB)/e.r,e.c[1]+(e.b[1]-e.c[1])*(e.r+dB)/e.r]:e.b);}
   }
   sol.plateFlat=ins;}
  sol.pathFlanges=rows;sol.pfCorners=cornerRows;sol.pfFl=fl;sol.pfCuts=cuts;sol.plate={pts:PO.pts,edges:E};
  sol.blank={outline:poly,area:Math.abs(area)/2};
  // 曲げ表（種別 pathflange）
  sol.pfBends=rows.map(r=>({bend:r.id+(rows.filter(x=>x.id===r.id).length>1?'.'+r.edge:''),kind:'pathflange',angle:r.angle,dir:r.side==='down'?'DOWN(谷)':'UP(山)',innerR:r.R,allowance:+r.allowance.toFixed(3),setback:+r.setback.toFixed(3),
    length:+r.length.toFixed(3),bendLineLength:+r.bendLineLength.toFixed(3),pathKind:r.kind}));
  for(const c of cornerRows){
    const eFirst=0;void eFirst;
    if(c.type==='overlap'&&false)0;
  }
  return sol;
}

/* ------------------------------ 既存ソリッドを板金として認識 ------------------------------ */
// 入力 data は glue が B-rep から読んだ面の一覧（DOM・OCCT に触らないので node で試験できる）
//   faces:[{kind:'plane',normal,p,area,edges:[{k:'line'|'arc',a,b,m?,c?,r?}]} | {kind:'cyl',axis,loc,r,reversed,area} | {kind:'other',type}]
// 方針: 板金 = 「一つの向き e へ押し出した断面（厚み一定の帯）」。端面（法線 ±e の平面が2枚）の輪郭から、
//   帯の2本の縁（外側・内側）と自由端2辺を見つけ、直線→脚、円弧→曲げ（R・角度・向き）に直して spec にする。
//   曲げが細かい多角形（板金の3D生成が作る 3°刻みの折れ線）でも、等長・等角の連なりを円弧に戻して読む。
const v3={sub:(a,b)=>[a[0]-b[0],a[1]-b[1],a[2]-b[2]],add:(a,b)=>[a[0]+b[0],a[1]+b[1],a[2]+b[2]],mul:(a,k)=>[a[0]*k,a[1]*k,a[2]*k],
  dot:(a,b)=>a[0]*b[0]+a[1]*b[1]+a[2]*b[2],cross:(a,b)=>[a[1]*b[2]-a[2]*b[1],a[2]*b[0]-a[0]*b[2],a[0]*b[1]-a[1]*b[0]],
  len:a=>Math.hypot(a[0],a[1],a[2]),norm:a=>{const l=Math.hypot(a[0],a[1],a[2])||1;return[a[0]/l,a[1]/l,a[2]/l];}};
const d2=(a,b)=>Math.hypot(a[0]-b[0],a[1]-b[1]);
const cr2=(a,b)=>a[0]*b[1]-a[1]*b[0];
function recFail(reason,extra){return Object.assign({ok:false,recognized:false,reason},extra||{});}
function revEdge(e){return e.k==='line'?{k:'line',a:e.b,b:e.a}:{k:'arc',a:e.b,b:e.a,m:e.m,c:e.c,r:e.r};}
function arcSweep(e){return 2*Math.atan2(cr2([e.a[0]-e.c[0],e.a[1]-e.c[1]],[e.m[0]-e.c[0],e.m[1]-e.c[1]]),(e.a[0]-e.c[0])*(e.m[0]-e.c[0])+(e.a[1]-e.c[1])*(e.m[1]-e.c[1]));}
function orderLoop(edges,eps){
  const E=edges.slice(),used=E.map(()=>false),out=[E[0]];used[0]=true;let cur=E[0].b;
  for(let c=1;c<E.length;c++){
    let f=-1,flip=false;
    for(let i=0;i<E.length;i++){if(used[i])continue;if(d2(E[i].a,cur)<eps){f=i;break;}if(d2(E[i].b,cur)<eps){f=i;flip=true;break;}}
    if(f<0)return null;used[f]=true;const e=flip?revEdge(E[f]):E[f];out.push(e);cur=e.b;
  }
  return d2(cur,out[0].a)<eps?out:null;
}
function circle3(a,b,c){
  const A=b[0]-a[0],B=b[1]-a[1],C=c[0]-a[0],D=c[1]-a[1],E=2*(A*D-B*C);
  if(Math.abs(E)<1e-12)return null;
  const ux=(D*(A*A+B*B)-B*(C*C+D*D))/E,uy=(A*(C*C+D*D)-C*(A*A+B*B))/E;
  return{c:[a[0]+ux,a[1]+uy],r:Math.hypot(ux,uy)};
}
// 折れ線の弧（等長・等角の連なり）を円弧へ戻す
function mergeFacets(loop,tol){
  const n=loop.length,isL=loop.map(e=>e.k==='line'),len=loop.map(e=>d2(e.a,e.b));
  const ang=loop.map(e=>Math.atan2(e.b[1]-e.a[1],e.b[0]-e.a[0]));
  const turn=loop.map((e,i)=>{const j=(i+1)%n;let a=ang[j]-ang[i];while(a>Math.PI)a-=2*Math.PI;while(a<-Math.PI)a+=2*Math.PI;return a;});
  const link=loop.map((e,i)=>{const j=(i+1)%n;return isL[i]&&isL[j]&&Math.abs(len[i]-len[j])<=0.03*Math.max(len[i],len[j])+1e-6&&Math.abs(turn[i])>0.2*D2R&&Math.abs(turn[i])<=12*D2R;});
  if(link.every(x=>x))return loop;
  // 連なりの先頭（直前が link でない）から集める
  const out=[],done=new Array(n).fill(false);
  let start=link.findIndex((x,i)=>!link[(i-1+n)%n]);if(start<0)start=0;
  for(let q=0;q<n;q++){
    const i=(start+q)%n;if(done[i])continue;
    let run=[i];done[i]=true;let k=i;
    while(link[k]&&!done[(k+1)%n]){k=(k+1)%n;run.push(k);done[k]=true;}
    if(run.length>=2){
      const ts=run.slice(0,-1).map(x=>turn[x]),mean=ts.reduce((a,b)=>a+b,0)/ts.length;
      const ok=ts.every(x=>Math.abs(x-mean)<=0.15*Math.abs(mean)+0.1*D2R);
      const vs=[loop[run[0]].a].concat(run.map(x=>loop[x].b));
      const cc=circle3(vs[0],vs[Math.floor(vs.length/2)],vs[vs.length-1]);
      if(ok&&cc&&vs.every(v=>Math.abs(d2(v,cc.c)-cc.r)<=Math.max(tol,0.02))){
        out.push({k:'arc',a:vs[0],b:vs[vs.length-1],m:vs[Math.floor(vs.length/2)],c:cc.c,r:cc.r,faceted:run.length});
        continue;
      }
    }
    for(const x of run)out.push(loop[x]);
  }
  return out;
}
function pairChains(A,B,t,tol){
  for(let m=0;m<A.length;m++){
    const a=A[m],b=B[B.length-1-m];if(a.k!==b.k)return false;
    if(a.k==='line'){
      const da=[a.b[0]-a.a[0],a.b[1]-a.a[1]],db=[b.b[0]-b.a[0],b.b[1]-b.a[1]],la=Math.hypot(da[0],da[1]),lb=Math.hypot(db[0],db[1]);
      if(la<1e-9||lb<1e-9)return false;
      if(Math.abs(cr2(da,db))/(la*lb)>2e-3||(da[0]*db[0]+da[1]*db[1])>0)return false;
      const dist=Math.abs(cr2([db[0]/lb,db[1]/lb],[a.a[0]-b.a[0],a.a[1]-b.a[1]]));
      if(Math.abs(dist-t)>tol)return false;
    }else{
      if(d2(a.c,b.c)>tol||Math.abs(Math.abs(a.r-b.r)-t)>tol)return false;
      if(Math.abs(arcSweep(a)+arcSweep(b))>0.5*D2R)return false;
    }
  }
  return true;
}
function lineX(p,d,q,e){const den=cr2(d,e);if(Math.abs(den)<1e-12)return null;const s=cr2([q[0]-p[0],q[1]-p[1]],e)/den;return[p[0]+d[0]*s,p[1]+d[1]*s];}
// 端面の輪郭（2D の線・円弧）から 板厚・曲げ・外寸を読む
function recognizeProfile(edges,opts){
  opts=opts||{};const tol=opts.tol!==undefined?opts.tol:0.05;
  if(!edges||edges.length<4)return recFail('端面の輪郭の辺が少なすぎる（'+(edges?edges.length:0)+'本）');
  let loop=orderLoop(edges,0.01);
  if(!loop)return recFail('端面の輪郭が1周につながらない（穴や段のある面？）');
  loop=mergeFacets(loop,tol);
  const n=loop.length,isLine=e=>e.k==='line',len=e=>d2(e.a,e.b);
  let best=null;
  for(let i=0;i<n;i++)for(let j=i+1;j<n;j++){
    const ei=loop[i],ej=loop[j];if(!isLine(ei)||!isLine(ej))continue;
    const ti=len(ei),tj=len(ej);if(Math.abs(ti-tj)>tol)continue;
    const A=loop.slice(i+1,j),B=loop.slice(j+1).concat(loop.slice(0,i));
    if(A.length!==B.length||!A.length)continue;
    if(!pairChains(A,B,ti,tol))continue;
    if(!best||ti<best.t)best={t:ti,i,j,A,B};
  }
  if(!best)return recFail('断面を「同じ厚みの帯」として読めない（厚みが一様でない・面取りや段がある・曲げが円筒でない など）');
  // 面積の向き（反時計回りなら内側は進行方向の左）。板の材料が右に来る向きで縁を辿る
  const verts=[];for(const e of loop){verts.push(e.a);if(e.k==='arc')verts.push(e.m);}
  let area=0;for(let q=0;q<verts.length;q++){const a=verts[q],b=verts[(q+1)%verts.length];area+=a[0]*b[1]-b[0]*a[1];}
  const ccw=area>0,rev=seq=>seq.slice().reverse().map(revEdge);
  const cands=[ccw?rev(best.A):best.A,ccw?rev(best.B):best.B];
  const firstArc=sq=>{const a=sq.find(e=>e.k==='arc');return a?arcSweep(a):0;};
  let seq=cands[0];if(!(firstArc(seq)<0)&&firstArc(cands[1])<0)seq=cands[1];
  const t=best.t,m=seq.length;
  if(m%2!==1||!isLine(seq[0])||!isLine(seq[m-1]))return recFail('自由端のすぐ隣が曲げになっている（平らな部分が無い）');
  for(let k=0;k<m;k++){if(k%2===0&&!isLine(seq[k]))return recFail('曲げが2つ続いている（間に平らな部分が無い）');if(k%2===1&&isLine(seq[k]))return recFail('曲げが円弧でない（折れ角・面取り）。直線どうしが直接つながっている');}
  const nb=(m-1)/2,sweeps=[],Rs=[];
  {const sw0=[];for(let k=1;k<m;k+=2)sw0.push(Math.abs(arcSweep(seq[k]))/D2R);
   const hi=sw0.findIndex(a=>a>=179.5);
   if(hi>=0)return recFail('曲げ'+(hi+1)+'が '+sw0[hi].toFixed(1)+'°（180°近い折り返し＝ヘム、またはそれ以上の巻き）。0〜180° の曲げだけ読める。ヘムは hems で入力する');}
  for(let k=1;k<m;k+=2){
    const sw=arcSweep(seq[k]);sweeps.push(sw);
    const down=sw<0;Rs.push(down?seq[k].r-t:seq[k].r);
  }
  const R=nb?Rs.reduce((a,b)=>a+b,0)/nb:0;
  if(nb&&Rs.some(r=>Math.abs(r-R)>Math.max(tol,0.05)))return recFail('曲げの内側Rが一様でない（'+Rs.map(r=>r.toFixed(2)).join(' / ')+' mm）。板金の入力は1つの R');
  if(R<-tol)return recFail('曲げの内側Rが負になる（板厚 '+t.toFixed(2)+' mm と合わない）');
  const bends=sweeps.map(sw=>({angle:Math.abs(sw)/D2R,dir:sw<0?'down':'up'}));
  const bad=bends.findIndex(b=>!(b.angle>0.5&&b.angle<179.5));
  if(bad>=0)return recFail('曲げ'+(bad+1)+'が '+bends[bad].angle.toFixed(1)+'° （0〜180° の曲げだけ読める。180°近くはヘム: hems で入力）');
  const lines=[];for(let k=0;k<m;k+=2)lines.push(seq[k]);
  const dirs=lines.map(e=>{const l=len(e);return[(e.b[0]-e.a[0])/l,(e.b[1]-e.a[1])/l];});
  const corners=[lines[0].a];
  for(let k=0;k<nb;k++){const c=lineX(lines[k].a,dirs[k],lines[k+1].a,dirs[k+1]);if(!c)return recFail('隣の脚が平行で交点が取れない');corners.push(c);}
  corners.push(lines[nb].b);
  const mould=[];for(let k=0;k<=nb;k++)mould.push(d2(corners[k],corners[k+1]));
  const heading0=Math.atan2(dirs[0][1],dirs[0][0])/D2R;
  return{ok:true,t,R:Math.max(0,R),bends,mould,heading0,lines:lines.map((e,k)=>({a:e.a,b:e.b,dir:dirs[k],len:len(e),corner:corners[k]})),
    facetedBends:seq.filter(e=>e.k==='arc'&&e.faceted).length,trueArcBends:seq.filter(e=>e.k==='arc'&&!e.faceted).length,edgeCount:edges.length};
}
function recognizeSolid(data,opts){
  opts=opts||{};
  const tol=opts.tol!==undefined?opts.tol:0.05,K=opts.kFactor!==undefined?opts.kFactor:0.4,maxRatio=opts.maxThicknessRatio!==undefined?opts.maxThicknessRatio:0.25;
  const faces=(data&&data.faces)||[];
  if(!faces.length)return recFail('面が読めない（B-rep の体ではない）');
  const odd=faces.filter(f=>f.kind==='other');
  if(odd.length){const kinds=Array.from(new Set(odd.map(f=>f.type||'曲面'))).join('・');return recFail('平面・円筒以外の面がある（'+kinds+' が '+odd.length+' 面）。板金として読めるのは平面と円筒だけ');}
  const planes=faces.filter(f=>f.kind==='plane'),cyls=faces.filter(f=>f.kind==='cyl');
  if(!planes.length)return recFail('平面が無い');
  const cand=[];
  const addC=a=>{a=v3.norm(a);const f=a.find(x=>Math.abs(x)>1e-6);const s=f<0?-1:1;const u=v3.mul(a,s);if(!cand.some(c=>Math.abs(v3.dot(c,u))>0.99999))cand.push(u);};
  for(const f of planes)addC(f.normal);for(const f of cyls)addC(f.axis);
  const reasons=[],oks=[];
  for(const e of cand){
    const r=tryAxis(e);if(r.ok)oks.push(r);else reasons.push(r);
  }
  function tryAxis(e){
    const caps=[],sides=[];
    for(const f of planes){const c=Math.abs(v3.dot(f.normal,e));if(c>0.99999)caps.push(f);else if(c<1e-3)sides.push(f);else return recFail('押し出し方向に対して斜めの平面がある（角度 '+(Math.acos(Math.min(1,c))/D2R).toFixed(1)+'°）',{score:1});}
    if(caps.length!==2)return recFail('端面が2枚でない（'+caps.length+'枚）。曲げ軸が複数方向（箱型）・段・角穴がある',{score:caps.length>2?3:2});
    if(v3.dot(caps[0].normal,caps[1].normal)>-0.99)return recFail('端面が向かい合っていない',{score:3});
    for(const c of cyls){const ca=Math.abs(v3.dot(c.axis,e));if(!(ca>0.99999||ca<1e-3))return recFail('押し出し方向に斜めの円筒がある',{score:1});}
    const sOf=f=>v3.dot(f.p,e);caps.sort((a,b)=>sOf(a)-sOf(b));
    const W=sOf(caps[1])-sOf(caps[0]);
    if(!(W>1e-6))return recFail('幅が0',{score:3});
    const a0=Math.abs(e[0])<0.9?[1,0,0]:[0,1,0];
    const u=v3.norm(v3.sub(a0,v3.mul(e,v3.dot(a0,e)))),v=v3.cross(e,u),o=caps[0].p;
    const to2=q=>{const w=v3.sub(q,o);return[v3.dot(w,u),v3.dot(w,v)];};
    const cap=caps[0],edges=(cap.edges||[]);
    if(!edges.length||edges.some(x=>x.k!=='line'&&x.k!=='arc'))return recFail('端面の輪郭を読めない',{score:4});
    const e2=edges.map(x=>x.k==='line'?{k:'line',a:to2(x.a),b:to2(x.b)}:{k:'arc',a:to2(x.a),b:to2(x.b),m:to2(x.m),c:to2(x.c),r:x.r});
    const pr=recognizeProfile(e2,{tol});
    if(!pr.ok){pr.score=5;return pr;}
    return{ok:true,e,u,v,o,W,pr,caps,sides,to2,capStartS:sOf(caps[0])};
  }
  if(!oks.length){
    // いちばん「惜しかった」理由を返す（重複を除いて先頭）
    reasons.sort((a,b)=>(b.score||0)-(a.score||0));
    const uniq=Array.from(new Set(reasons.map(x=>x.reason)));
    return recFail(uniq[0]||'板金として読めない',{allReasons:uniq});
  }
  oks.sort((a,b)=>a.pr.t-b.pr.t||b.pr.lines.reduce((x,l)=>x+l.len,0)-a.pr.lines.reduce((x,l)=>x+l.len,0));
  const r=oks[0],pr=r.pr,t=pr.t,W=r.W;
  const flatEst=pr.lines.reduce((a,l)=>a+l.len,0)+pr.bends.reduce((a,b)=>a+b.angle*D2R*(pr.R+K*t),0);
  if(t>maxRatio*Math.min(W,flatEst))return recFail('板厚 '+t.toFixed(2)+' mm が体の大きさ（幅 '+W.toFixed(1)+' × 展開 '+flatEst.toFixed(1)+' mm）に比べて厚すぎる。板金ではなく塊（板厚/小さい方の寸法 = '+(t/Math.min(W,flatEst)).toFixed(2)+' > '+maxRatio+'）');
  // 穴（板を貫く円筒）: 押し出し方向に垂直な軸の円筒
  const holes=[],warnings=[],seen=[];
  for(const c of cyls){
    if(Math.abs(v3.dot(c.axis,r.e))>0.5)continue;
    const ax2=[v3.dot(c.axis,r.u),v3.dot(c.axis,r.v)],al=Math.hypot(ax2[0],ax2[1]);
    const dir2=[ax2[0]/al,ax2[1]/al],P=r.to2(c.loc),xe=v3.dot(v3.sub(c.loc,r.o),r.e);
    // 同じ穴（円筒が2枚に割れている）をまとめる
    const key=[c.r,xe,P,dir2];
    if(seen.some(s=>Math.abs(s.r-c.r)<1e-3&&Math.abs(s.xe-xe)<1e-3&&Math.abs(cr2(dir2,[P[0]-s.P[0],P[1]-s.P[1]]))<1e-3&&Math.abs(cr2(dir2,s.dir))<1e-3))continue;
    seen.push({r:c.r,xe,P,dir:dir2});void key;
    let placed=null;
    pr.lines.forEach((ln,k)=>{
      if(placed)return;
      if(Math.abs(ln.dir[0]*dir2[0]+ln.dir[1]*dir2[1])>1e-3)return;  // 穴の軸が脚に垂直なものだけ
      const Q=lineX(P,dir2,ln.a,ln.dir);if(!Q)return;
      const sa=(Q[0]-ln.a[0])*ln.dir[0]+(Q[1]-ln.a[1])*ln.dir[1];
      if(sa<-c.r*0.0-tol||sa>ln.len+tol)return;
      const dist=(Q[0]-ln.corner[0])*ln.dir[0]+(Q[1]-ln.corner[1])*ln.dir[1];
      placed={face:k,x:+(W-xe).toFixed(3),y:+dist.toFixed(3),dia:+(2*c.r).toFixed(3)};
    });
    if(placed)holes.push(placed);else warnings.push('穴（径 '+(2*c.r).toFixed(2)+' mm）の位置が平らな部分に見つからない（曲げ部の穴・斜めの穴は未対応）');
  }
  holes.forEach((h,i)=>{h.id='H'+(i+1);});
  const spec={name:opts.name||'認識した板金',params:{t:+t.toFixed(4),R:+pr.R.toFixed(4),K,W:+W.toFixed(4)},
    mould:pr.mould.map(x=>+x.toFixed(4)),bends:pr.bends.map(b=>({angle:+b.angle.toFixed(3),dir:b.dir})),heading0:+pr.heading0.toFixed(3),
    holes:holes.map(h=>({id:h.id,face:h.face,x:h.x,y:h.y,dia:h.dia}))};
  if(!holes.length)spec.holes=[];
  // 基準面: 平らな部分がいちばん長い脚（板の面積が最大）
  let bk=0;pr.lines.forEach((l,k)=>{if(l.len>pr.lines[bk].len)bk=k;});
  let sol;try{sol=build(spec);}catch(err){return recFail('読み取った寸法で板金を組めない: '+err.message,{spec});}
  if(data.volume!==undefined&&data.volume>0){
    // 体積の突き合わせ（ボス・段・角穴・斜めの穴など、読み取りに入らない形を見逃さない）
    let th=0;for(const l of pr.lines)th+=l.len*t;for(const b of pr.bends)th+=b.angle*D2R*(pr.R+t/2)*t;
    th*=W;for(const h of holes)th-=Math.PI*(h.dia/2)*(h.dia/2)*t;
    const vt=opts.volumeTol!==undefined?opts.volumeTol:0.02;
    if(Math.abs(data.volume-th)>vt*th)return recFail('体積が合わない（体 '+data.volume.toFixed(0)+' mm³・読み取った板金 '+th.toFixed(0)+' mm³・差 '+((data.volume-th)/th*100).toFixed(1)+'%）。ボス・段・角穴・斜めの穴・曲げ部の穴など、板厚と円筒の穴だけでは表せない形がある',{score:6,spec});
  }
  const lineSum=pr.lines.reduce((a,l)=>a+l.len,0),baSum=pr.bends.reduce((a,b)=>a+b.angle*D2R*(pr.R+K*t),0);
  const outerArea=Math.max(...r.sides.map(f=>f.area||0));
  return{ok:true,recognized:true,spec,
    thickness:+t.toFixed(4),innerR:+pr.R.toFixed(4),bendCount:pr.bends.length,holeCount:holes.length,width:+W.toFixed(4),
    baseFace:{leg:bk,length:+pr.lines[bk].len.toFixed(3),area_mm2:+(pr.lines[bk].len*W).toFixed(2)},
    extrudeAxis:r.e.map(x=>+x.toFixed(4)),
    bends:pr.bends.map((b,k)=>({n:k+1,angle:+b.angle.toFixed(3),dir:b.dir,innerR:+pr.R.toFixed(4)})),
    holes,outline:{width:+W.toFixed(3),flatLength:+sol.flatLength.toFixed(3)},
    flatLength:sol.flatLength,roundTrip:{flatLength:sol.flatLength,legSum:lineSum,allowanceSum:baSum,diff:+(sol.flatLength-(lineSum+baSum)).toFixed(6)},
    reading:{facetedBends:pr.facetedBends,trueArcBends:pr.trueArcBends,profileEdges:pr.edgeCount,sidePlaneMaxArea:outerArea,kFactor:K},
    warnings:warnings.concat(sol.warnings)};
}

/* ------------------------------ 出力 ------------------------------ */
const f2=x=>(Math.round(x*100)/100).toFixed(2);
function bendTable(sol){
  return sol.bends.map(b=>Object.assign({bend:b.label||('B'+b.n),angle:b.angle,dir:b.dir==='up'?'UP(山)':'DOWN(谷)',innerR:b.inner,allowance:+b.allowance.toFixed(3),
    setback:+b.setback.toFixed(3),sCenter:+b.sCenter.toFixed(2),sStart:+b.sStart.toFixed(2),sEnd:+b.sEnd.toFixed(2),length:b.length},
    b.kind==='hem'?{kind:'hem',hemType:b.hemType,returnLen:+b.returnLen.toFixed(3),gap:+b.gap.toFixed(3)}:{})).concat(sol.pfBends||[]);
}
function pathFlangeTable(sol){return(sol.pfBends||[]).slice();}
function beadTable(sol){
  return (sol.beads||[]).map(b=>({id:b.id,kind:b.kind,face:b.face,side:b.side,x:+b.flatX.toFixed(2),s:+b.flatS.toFixed(2),length:b.length,width:b.width,depth:b.depth,angle:b.angle,end:b.end,
    crossLen:+b.crossLen.toFixed(3),draw:+b.draw.toFixed(3)}));
}
function holeTable(sol){
  return sol.holes.map(h=>({id:h.id,label:h.label||'',face:h.face,shape:h.shape,size:h.shape==='rect'?h.w+'×'+h.h:'φ'+h.dia,
    x:+h.flatX.toFixed(2),s:+h.flatS.toFixed(2),pos3d:[+h.pos[0].toFixed(2),+h.pos[1].toFixed(2)],nearestBend:'B'+h.nearestBend,bendGap:+h.bendGap.toFixed(2),edgeGap:+h.edgeGap.toFixed(2)}));
}
function markdown(sol){
  const m=[];
  m.push('# '+sol.name+' 板金展開');
  m.push('- 板厚 t'+sol.t+' / 内R'+sol.R+' / K'+sol.K+' / 幅 W'+sol.W);
  m.push('- **展開長 L = '+f2(sol.flatLength)+' mm**（平らな部分 '+f2(sol.legs.reduce((a,b)=>a+b,0))+' + 曲げしろ '+f2(sol.allowances.reduce((a,b)=>a+b,0))+'）');
  m.push('- 外寸（断面の外形） 奥行 '+f2(sol.mouldBox.depth)+' × 高さ '+f2(sol.mouldBox.height)+' mm（折り目の交点どうし）／実形状 '+f2(sol.partBox.depth)+' × '+f2(sol.partBox.height)+' mm');
  m.push('');m.push('| 曲げ | 角度 | 向き | 内R | 曲げしろ | セットバック | S中心 |');m.push('|---|---|---|---|---|---|---|');
  for(const b of bendTable(sol))m.push('| '+b.bend+' | '+b.angle+'° | '+b.dir+' | R'+b.innerR+' | '+b.allowance+' | '+b.setback+' | '+b.sCenter+' |');
  m.push('');m.push('| 面 | 外寸 | 平らな部分 | S開始 | S終了 |');m.push('|---|---|---|---|---|');
  sol.spans.forEach((s,k)=>m.push('| '+(sol.faceNames&&sol.faceNames[k]||('面'+k))+' | '+s.mould+' | '+f2(s.leg)+' | '+f2(s.s0)+' | '+f2(s.s1)+' |'));
  m.push('');m.push('| 穴 | 面 | X | S | 径 | 最寄り曲げ | 曲げまで | 端まで |');m.push('|---|---|---|---|---|---|---|---|');
  for(const h of holeTable(sol))m.push('| '+h.id+' | '+h.face+' | '+h.x+' | '+h.s+' | '+h.size+' | '+h.nearestBend+' | '+h.bendGap+' | '+h.edgeGap+' |');
  if(sol.hems&&sol.hems.length){
    m.push('');m.push('## ヘム（折り返し）');m.push('- 式: '+HEM_FORMULA);
    m.push('| ヘム | 端 | 種別 | 向き | 内R | 角度 | 隙間 | 戻り長さ(接線) | 曲げしろ | 展開加算 |');m.push('|---|---|---|---|---|---|---|---|---|---|');
    for(const h of sol.hems)m.push('| '+h.id+' | '+(h.end==='start'?'始点':'終点')+' | '+h.type+' | '+(h.side==='out'?'外':'内')+' | R'+f2(h.R)+' | '+h.angle+'° | '+f2(h.gap)+' | '+f2(h.lenT)+' | '+f2(h.BA)+' | '+f2(h.added)+' |');
  }
  if(sol.pathFlanges&&sol.pathFlanges.length){
    m.push('');m.push('## パスフランジ');m.push('- 式: 展開の出っ張り e = 脚 + 曲げしろ − セットバック（脚=高さ−sb, sb=(R+t)tan(θ/2)）。円弧の曲げ線長 = φ·(ρ−sb+曲げしろ/2)');
    m.push('| フランジ | 辺 | 種別 | 高さ | 角度 | 内R | 曲げしろ | sb | e | 曲げ線長 |');m.push('|---|---|---|---|---|---|---|---|---|---|');
    for(const r of sol.pathFlanges)m.push('| '+r.id+' | '+r.edge+' | '+r.kind+' | '+r.height+' | '+r.angle+'° | R'+f2(r.R)+' | '+f2(r.allowance)+' | '+f2(r.setback)+' | '+f2(r.ext)+' | '+f2(r.bendLineLength)+' |');
    if(sol.pfCorners.length){m.push('| 角(頂点) | 種類 | 引く量(前/後) |');m.push('|---|---|---|');for(const c of sol.pfCorners)m.push('| '+c.vertex+' | '+c.type+' | '+f2(c.trimFirst)+' / '+f2(c.trimSecond)+' |');}
    m.push('- ブランク外形の面積 '+f2(sol.blank.area)+' mm²');
  }
  if(sol.beads&&sol.beads.length){
    m.push('');m.push('## ビード');m.push('- 式: '+sol.beadDraw.formula+'。ブランク(S方向)の増分 '+f2(sol.beadDraw.inS)+' mm → '+f2(sol.flatLengthBlank)+' mm');
    m.push('| ビード | 種別 | 面 | 側 | X | S | 長さ | 幅 | 深さ | 角度 | 端 | 断面弧長 | 引き込み |');m.push('|---|---|---|---|---|---|---|---|---|---|---|---|---|');
    for(const b of beadTable(sol))m.push('| '+b.id+' | '+b.kind+' | '+b.face+' | '+(b.side==='in'?'内':'外')+' | '+b.x+' | '+b.s+' | '+b.length+' | '+b.width+' | '+b.depth+' | '+b.angle+'° | '+b.end+' | '+b.crossLen+' | '+b.draw+' |');
  }
  if(sol.perforations&&sol.perforations.length){
    m.push('');m.push('## 穴あけ配置');m.push('- 開口率 = 穴の総面積 / 領域の面積（領域=region・margin か、並べた範囲 cols×pitchX × rows×pitchY）。除いた穴は 曲げ線・縁・既存の穴 への近さで判定');
    m.push('| 配置 | 面 | 種類 | 方式 | 寸法 | 要求 | 数 | 除いた(曲げ/縁/穴/領域) | 1個の面積 | 総面積 | 領域面積 | 開口率 |');m.push('|---|---|---|---|---|---|---|---|---|---|---|---|');
    for(const r of perfTable(sol))m.push('| '+r.id+' | '+r.face+' | '+r.kind+' | '+r.pattern+' | '+r.size+' | '+r.requested+' | '+r.count+' | '+r.removed+'（'+r.removedBend+'/'+r.removedEdge+'/'+r.removedHole+'/'+r.removedRegion+'） | '+r.holeArea+' | '+r.totalArea+' | '+r.regionArea+' | '+(r.openRatio===null?'':(100*r.openRatio).toFixed(2)+'%')+' |');
  }
  if(sol.standard){const st=sol.standard;m.push('');m.push('## 規格');m.push('- '+st.material+'（'+st.materialName+'）t'+st.thickness+' / K'+st.K+' / 最小内R '+st.minInnerR+' / 最小フランジ長さ '+st.minFlange+' / 穴から曲げ '+st.holeToBend+' / 穴から縁 '+st.holeToEdge+' / 穴と穴 '+st.holeToHole+'（目安。各社の金型・設備で違う）');}
  if(sol.warnings.length){m.push('');m.push('## 要確認');for(const w of sol.warnings)m.push('- '+w);}
  return m.join('\n')+'\n';
}
const esc=s=>String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
function beadPathD(b){
  const f=x=>(Math.round(x*1000)/1000),hw=b.width/2;
  if(b.kind==='round')return 'M'+f(b.flatX-hw)+' '+f(b.flatS)+'a'+f(hw)+' '+f(hw)+' 0 1 0 '+f(2*hw)+' 0a'+f(hw)+' '+f(hw)+' 0 1 0 '+f(-2*hw)+' 0z';
  const ca=Math.cos(b.angle*D2R),sa=Math.sin(b.angle*D2R),hl=b.length/2,rl=b.end==='round'?hl-hw:hl;
  const P=(a,w)=>[b.flatX+ca*a-sa*w,b.flatS+sa*a+ca*w];
  const A=P(-rl,hw),B=P(rl,hw),C=P(rl,-hw),D=P(-rl,-hw);
  if(b.end==='round')return 'M'+f(A[0])+' '+f(A[1])+'L'+f(B[0])+' '+f(B[1])+'A'+f(hw)+' '+f(hw)+' 0 0 0 '+f(C[0])+' '+f(C[1])+'L'+f(D[0])+' '+f(D[1])+'A'+f(hw)+' '+f(hw)+' 0 0 0 '+f(A[0])+' '+f(A[1])+'z';
  return 'M'+f(A[0])+' '+f(A[1])+'L'+f(B[0])+' '+f(B[1])+'L'+f(C[0])+' '+f(C[1])+'L'+f(D[0])+' '+f(D[1])+'z';
}
function flatSVG(sol,opts){
  opts=opts||{};const W=sol.W,L=sol.flatLength,M=24,Wp=W+M*2,Hp=L+M*2;
  const out=[];
  out.push('<svg xmlns="http://www.w3.org/2000/svg" data-cadkit-sheetmetal-flat="1" viewBox="'+(-M)+' '+(-M)+' '+Wp.toFixed(2)+' '+Hp.toFixed(2)+'" width="'+(Wp*2).toFixed(0)+'" height="'+(Hp*2).toFixed(0)+'" font-family="sans-serif">');
  out.push('<rect x="'+(-M)+'" y="'+(-M)+'" width="'+Wp.toFixed(2)+'" height="'+Hp.toFixed(2)+'" fill="#fff"/>');
  out.push('<rect x="0" y="0" width="'+W+'" height="'+L.toFixed(3)+'" fill="#fbfbf7" stroke="#111" stroke-width="0.6"/>');
  const pal=['#eef3fb','#fff4e8','#eef9ee','#f3eefb','#f7eeef','#eef7fb','#f5f5e8'];
  sol.spans.forEach((s,k)=>{out.push('<rect x="0" y="'+s.s0.toFixed(3)+'" width="'+W+'" height="'+(s.s1-s.s0).toFixed(3)+'" fill="'+pal[k%pal.length]+'" opacity="0.7"/>');
    out.push('<text x="3" y="'+(s.s0+6).toFixed(2)+'" font-size="4.2" fill="#888">'+esc(sol.faceNames&&sol.faceNames[k]||('面'+k))+'</text>');});
  for(const b of sol.bends){const y=b.sCenter.toFixed(3);
    out.push('<line x1="0" y1="'+y+'" x2="'+W+'" y2="'+y+'" stroke="#c0392b" stroke-width="0.5" stroke-dasharray="7,2,1.5,2"/>');
    out.push('<text x="'+(W/2)+'" y="'+(b.sCenter-1.5).toFixed(2)+'" font-size="4.4" fill="#c0392b" text-anchor="middle">'+(b.label||('B'+b.n))+' ∠'+b.angle+'° R'+b.inner+' '+(b.dir==='up'?'UP':'DOWN')+'</text>');}
  if(sol.blank){
    out.push('<g id="blank" data-layer="BLANK" fill="none" stroke="#b9770e" stroke-width="0.6"><path d="M'+sol.blank.outline.map(q=>q[0].toFixed(3)+' '+q[1].toFixed(3)).join('L')+'z"/>');
    for(const r of sol.pathFlanges)out.push('<text x="'+sol.plate.edges[r.edge].a[0].toFixed(2)+'" y="'+sol.plate.edges[r.edge].a[1].toFixed(2)+'" font-size="4" fill="#b9770e" stroke="none">'+esc(r.id)+'</text>');
    out.push('</g>');
  }
  if(sol.beads&&sol.beads.length){
    out.push('<g id="bead" data-layer="BEAD" fill="none" stroke="#0e8a7d" stroke-width="0.5">');
    for(const b of sol.beads){
      out.push('<path data-bead="'+esc(b.id)+'" d="'+beadPathD(b)+'"/>');
      out.push('<text x="'+(b.flatX+b.width/2+1).toFixed(2)+'" y="'+(b.flatS-b.width/2-0.8).toFixed(2)+'" font-size="3.4" fill="#0e8a7d" stroke="none">'+esc(b.id)+'</text>');
    }
    out.push('</g>');
  }
  for(const h of sol.holes){
    const col=h.shape==='rect'?'#8e44ad':'#1f6feb';
    if(h.shape==='rect')out.push('<rect x="'+(h.flatX-h.w/2).toFixed(3)+'" y="'+(h.flatS-h.h/2).toFixed(3)+'" width="'+h.w+'" height="'+h.h+'" fill="none" stroke="'+col+'" stroke-width="0.6"/>');
    else out.push('<circle cx="'+h.flatX.toFixed(3)+'" cy="'+h.flatS.toFixed(3)+'" r="'+(h.dia/2)+'" fill="none" stroke="'+col+'" stroke-width="0.6"/>');
    const cl=Math.max(h.rx,h.rs)+2.5;
    out.push('<path d="M'+(h.flatX-cl).toFixed(2)+' '+h.flatS.toFixed(2)+'H'+(h.flatX+cl).toFixed(2)+'M'+h.flatX.toFixed(2)+' '+(h.flatS-cl).toFixed(2)+'V'+(h.flatS+cl).toFixed(2)+'" stroke="'+col+'" stroke-width="0.25"/>');
    if(opts.labels!==false)out.push('<text x="'+(h.flatX+h.rx+1).toFixed(2)+'" y="'+(h.flatS-h.rs-0.8).toFixed(2)+'" font-size="3.4" fill="#333">'+esc(h.id)+'</text>');
  }
  if(sol.perfHoles&&sol.perfHoles.length){
    const f3=x=>(Math.round(x*1000)/1000);
    out.push('<g id="perf" data-layer="PERF" fill="none" stroke="#1f6feb" stroke-width="0.4">');
    for(const h of sol.perfHoles){const o=perfOutline(h);
      if(o.type==='circle')out.push('<circle data-perf="'+esc(h.pid)+'" cx="'+f3(o.c[0])+'" cy="'+f3(o.c[1])+'" r="'+f3(o.r)+'"/>');
      else if(o.type==='slot'){const q=o.p,r=f3(o.r);out.push('<path data-perf="'+esc(h.pid)+'" d="M'+f3(q[0][0])+' '+f3(q[0][1])+'L'+f3(q[1][0])+' '+f3(q[1][1])+'A'+r+' '+r+' 0 0 1 '+f3(q[2][0])+' '+f3(q[2][1])+'L'+f3(q[3][0])+' '+f3(q[3][1])+'A'+r+' '+r+' 0 0 1 '+f3(q[0][0])+' '+f3(q[0][1])+'z"/>');}
      else out.push('<polygon data-perf="'+esc(h.pid)+'" points="'+o.pts.map(q=>f3(q[0])+','+f3(q[1])).join(' ')+'"/>');}
    out.push('</g>');
  }
  out.push('<text x="0" y="-9" font-size="6" font-weight="700" fill="#111">'+esc(sol.name)+' 展開図</text>');
  out.push('<text x="0" y="-3" font-size="4" fill="#555">t'+sol.t+' / 内R'+sol.R+' / K'+sol.K+' ・ ブランク '+W+' × '+f2(L)+' mm ・ S基準=自由端=0</text>');
  out.push('</svg>');
  return out.join('\n');
}
function flatDXF(sol){
  const dl=[];const dxf=(c,v)=>{dl.push(String(c));dl.push(String(v));};
  const W=sol.W,L=sol.flatLength;
  dxf(0,'SECTION');dxf(2,'HEADER');dxf(9,'$INSUNITS');dxf(70,4);dxf(9,'$EXTMIN');dxf(10,-30);dxf(20,-30);dxf(30,0);dxf(9,'$EXTMAX');dxf(10,W+30);dxf(20,(L+30).toFixed(4));dxf(30,0);dxf(0,'ENDSEC');
  dxf(0,'SECTION');dxf(2,'TABLES');
  dxf(0,'TABLE');dxf(2,'LTYPE');dxf(70,2);
  dxf(0,'LTYPE');dxf(2,'CONTINUOUS');dxf(70,0);dxf(3,'Solid line');dxf(72,65);dxf(73,0);dxf(40,0);
  dxf(0,'LTYPE');dxf(2,'DASHDOT');dxf(70,0);dxf(3,'__ . __ . __');dxf(72,65);dxf(73,4);dxf(40,20.0);dxf(49,12.0);dxf(49,-3.0);dxf(49,0.0);dxf(49,-3.0);
  dxf(0,'ENDTAB');
  const hasB=!!(sol.beads&&sol.beads.length);
  dxf(0,'TABLE');dxf(2,'LAYER');const hasP=!!(sol.blank);dxf(70,6+(hasB?1:0)+(hasP?2:0));
  const layer=(n,c,lt)=>{dxf(0,'LAYER');dxf(2,n);dxf(70,0);dxf(62,c);dxf(6,lt);};
  layer('0',7,'CONTINUOUS');layer('OUTLINE',7,'CONTINUOUS');layer('BEND',1,'DASHDOT');layer('HOLE',5,'CONTINUOUS');layer('WINDOW',6,'CONTINUOUS');layer('TEXT',3,'CONTINUOUS');if(hasB)layer('BEAD',4,'CONTINUOUS');if(hasP){layer('BLANK',2,'CONTINUOUS');layer('PFBEND',1,'DASHDOT');}
  dxf(0,'ENDTAB');dxf(0,'ENDSEC');
  dxf(0,'SECTION');dxf(2,'ENTITIES');
  const p=x=>x.toFixed(4);
  const line=(x1,y1,x2,y2,lay)=>{dxf(0,'LINE');dxf(8,lay);dxf(10,p(x1));dxf(20,p(y1));dxf(30,0);dxf(11,p(x2));dxf(21,p(y2));dxf(31,0);};
  const circle=(x,y,r,lay)=>{dxf(0,'CIRCLE');dxf(8,lay);dxf(10,p(x));dxf(20,p(y));dxf(30,0);dxf(40,p(r));};
  const text=(x,y,h,s,lay)=>{dxf(0,'TEXT');dxf(8,lay);dxf(10,p(x));dxf(20,p(y));dxf(30,0);dxf(40,h);dxf(1,s);};
  line(0,0,W,0,'OUTLINE');line(W,0,W,L,'OUTLINE');line(W,L,0,L,'OUTLINE');line(0,L,0,0,'OUTLINE');
  for(const b of sol.bends){line(0,b.sCenter,W,b.sCenter,'BEND');text(2,b.sCenter+1,3.5,(b.label||('B'+b.n))+' '+b.angle+'deg R'+b.inner+' '+(b.dir==='up'?'UP':'DOWN'),'TEXT');}
  if(hasP){
    const o=sol.blank.outline;
    for(let i=0;i<o.length;i++){const a=o[i],b=o[(i+1)%o.length];line(a[0],a[1],b[0],b[1],'BLANK');}
    for(const r of sol.pathFlanges){const e=sol.plate.edges[r.edge];
      if(e.k==='line'){const nn=[e.d[1],-e.d[0]],dd=-(r.setback-r.allowance/2);   // 曲げ線: 縁から内側へ sb − BA/2
        line(e.a[0]+nn[0]*dd,e.a[1]+nn[1]*dd,e.b[0]+nn[0]*dd,e.b[1]+nn[1]*dd,'PFBEND');}
      else{const rr=e.r-r.setback+r.allowance/2,a0=e.sweep>=0?e.a0:e.a0+e.sweep,a1=e.sweep>=0?e.a0+e.sweep:e.a0;
        dxf(0,'ARC');dxf(8,'PFBEND');dxf(10,p(e.c[0]));dxf(20,p(e.c[1]));dxf(30,0);dxf(40,p(rr));dxf(50,((a0/D2R%360)+360)%360);dxf(51,((a1/D2R%360)+360)%360);}
      text(e.a[0]+1,e.a[1]+1,3,r.id,'TEXT');
    }
  }
  if(hasB)for(const b of sol.beads){
    const hw=b.width/2,ca=Math.cos(b.angle*D2R),sa=Math.sin(b.angle*D2R);
    if(b.kind==='round'){circle(b.flatX,b.flatS,hw,'BEAD');}
    else{
      const ux=ca,uy=sa,nx=-sa,ny=ca,hl=b.length/2;   // 軸方向 (ux,uy)・幅方向 (nx,ny)
      const P=(a,w)=>[b.flatX+ux*a+nx*w,b.flatS+uy*a+ny*w];
      const rl=b.end==='round'?hl-hw:hl;                // 丸端は両端に半円（半径=幅/2）
      const A=P(-rl,hw),B=P(rl,hw),C=P(rl,-hw),D=P(-rl,-hw);
      line(A[0],A[1],B[0],B[1],'BEAD');line(C[0],C[1],D[0],D[1],'BEAD');
      if(b.end==='round'){
        const cE=P(rl,0),cS=P(-rl,0),a0=b.angle;
        const arc=(c,r,s0,s1)=>{dxf(0,'ARC');dxf(8,'BEAD');dxf(10,p(c[0]));dxf(20,p(c[1]));dxf(30,0);dxf(40,p(r));dxf(50,((s0%360)+360)%360);dxf(51,((s1%360)+360)%360);};
        arc(cE,hw,a0-90,a0+90);arc(cS,hw,a0+90,a0+270);
      }else{line(B[0],B[1],C[0],C[1],'BEAD');line(D[0],D[1],A[0],A[1],'BEAD');}
    }
    text(b.flatX+hw+1,b.flatS+1,3,String(b.id),'TEXT');
  }
  if(sol.perfHoles)for(const h of sol.perfHoles){   // 穴あけ配置: 丸=HOLE の円、それ以外=WINDOW の線と弧（既存の穴と同じ層）
    const o=perfOutline(h);
    if(o.type==='circle')circle(o.c[0],o.c[1],o.r,'HOLE');
    else if(o.type==='slot'){const q=o.p;line(q[0][0],q[0][1],q[1][0],q[1][1],'WINDOW');line(q[2][0],q[2][1],q[3][0],q[3][1],'WINDOW');
      for(const c of o.caps){dxf(0,'ARC');dxf(8,'WINDOW');dxf(10,p(c.c[0]));dxf(20,p(c.c[1]));dxf(30,0);dxf(40,p(o.r));dxf(50,((c.a0%360)+360)%360);dxf(51,((c.a1%360)+360)%360);}}
    else for(let i=0;i<o.pts.length;i++){const a=o.pts[i],b=o.pts[(i+1)%o.pts.length];line(a[0],a[1],b[0],b[1],'WINDOW');}
  }
  for(const h of sol.holes){
    if(h.shape==='rect'){const x0=h.flatX-h.w/2,x1=h.flatX+h.w/2,y0=h.flatS-h.h/2,y1=h.flatS+h.h/2;
      line(x0,y0,x1,y0,'WINDOW');line(x1,y0,x1,y1,'WINDOW');line(x1,y1,x0,y1,'WINDOW');line(x0,y1,x0,y0,'WINDOW');}
    else circle(h.flatX,h.flatS,h.dia/2,'HOLE');
    text(h.flatX+h.rx+1,h.flatS+1,3,String(h.id),'TEXT');
  }
  dxf(0,'ENDSEC');dxf(0,'EOF');
  return dl.join('\n')+'\n';
}

/* ------------------------------ パラメータ掃引 ------------------------------ */
// 値を振って作り直し、どこで壊れるか・何がどう動くかを表にする（SolidCraft の inspect.parameter_sweep 相当）。
function sweep(spec,name,values){
  const rows=[];let base=null;
  try{const s0=build(spec);base={flat:s0.flatLength,depth:s0.mouldBox.depth,height:s0.mouldBox.height};}catch(e){}
  for(const v of values){
    const row={param:name,value:v};
    try{
      const s=build(spec,{[name]:v});
      Object.assign(row,{ok:true,flatLength:+s.flatLength.toFixed(3),depth:+s.mouldBox.depth.toFixed(3),height:+s.mouldBox.height.toFixed(3),
        warnings:s.warnings.length,firstWarning:s.warnings[0]||null});
      if(base)row.dFlat=+(s.flatLength-base.flat).toFixed(3);
    }catch(e){row.ok=false;row.error=e.message;}
    rows.push(row);
  }
  return rows;
}

/* ------------------------------ サンプル（HeianController v7 の筐体） ------------------------------ */
function sampleSpec(){
  return{name:'平安京コントローラー v7 筐体',
    params:{t:2,R:2,K:0.4,W:344,lenFront:48,lenOp:150,lenInst:95,lenRear:131.4,flange:18},
    mould:['flange','lenFront','lenOp','lenInst','lenRear','flange'],
    bends:[{angle:90,dir:'down'},{angle:83,dir:'down'},{angle:23,dir:'up'},{angle:90,dir:'down'},{angle:120,dir:'down'}],
    heading0:180,
    faceNames:['前下フランジ','前面','操作面','計器盤','背面(斜め)','後下フランジ'],
    rules:{bendToHole:8,edgeKeepout:18},
    holes:[
      {"id":"JOY","face":2,"x":277.0,"y":78.0,"dia":24.0,"label":"いどう"},
      {"id":"JOY-M1","face":2,"x":234.5,"y":58.0,"dia":4.5,"label":"JOY取付"},
      {"id":"JOY-M2","face":2,"x":319.5,"y":58.0,"dia":4.5,"label":"JOY取付"},
      {"id":"JOY-M3","face":2,"x":234.5,"y":98.0,"dia":4.5,"label":"JOY取付"},
      {"id":"JOY-M4","face":2,"x":319.5,"y":98.0,"dia":4.5,"label":"JOY取付"},
      {"id":"BTN1","face":2,"x":118.0,"y":60.0,"dia":30.0,"label":"はなす"},
      {"id":"BTN2","face":2,"x":70.0,"y":60.0,"dia":30.0,"label":"とぶ"},
      {"id":"BTN3","face":2,"x":142.0,"y":108.0,"dia":30.0,"label":"おじぎ"},
      {"id":"BTN4","face":2,"x":94.0,"y":108.0,"dia":30.0,"label":"ふえ"},
      {"id":"BTN5","face":2,"x":46.0,"y":108.0,"dia":30.0,"label":"おどる"},
      {"id":"ROT","face":3,"x":314.0,"y":47.5,"dia":13.8,"label":"ロボ切替"},
      {"id":"TGL1","face":3,"x":280.0,"y":47.5,"dia":10.5,"label":"劇画調"},
      {"id":"TGL2","face":3,"x":256.0,"y":47.5,"dia":10.5,"label":"昼/夜"},
      {"id":"METER","face":3,"x":170.0,"y":47.5,"w":82.0,"h":56.0,"label":"十二辰刻（3.5インチLCD）"},
      {"id":"METER-C1","face":3,"x":226.0,"y":31.5,"dia":3.2,"label":"METER内部クランプ"},
      {"id":"METER-C2","face":3,"x":114.0,"y":31.5,"dia":3.2,"label":"METER内部クランプ"},
      {"id":"METER-C3","face":3,"x":226.0,"y":63.5,"dia":3.2,"label":"METER内部クランプ"},
      {"id":"METER-C4","face":3,"x":114.0,"y":63.5,"dia":3.2,"label":"METER内部クランプ"},
      {"id":"DEMO","face":3,"x":232.0,"y":47.5,"dia":17.0,"label":"DEMO"},
      {"id":"BTN6","face":3,"x":96.0,"y":30.5,"dia":28.0,"label":"羅城門"},
      {"id":"BTN7","face":3,"x":56.0,"y":30.5,"dia":28.0,"label":"朱雀門"},
      {"id":"BTN8","face":3,"x":96.0,"y":64.5,"dia":28.0,"label":"大極殿"},
      {"id":"BTN9","face":3,"x":56.0,"y":64.5,"dia":28.0,"label":"市"},
      {"id":"USB","face":4,"x":172.0,"yEnd":34.641,"dia":13.0,"label":"USB口(斜め背面)"},
      {"id":"M4-1","face":3,"x":9.0,"y":12.0,"dia":4.5,"label":"サブパネル取付M4下穴","edgeExempt":true},
      {"id":"M4-2","face":3,"x":9.0,"y":47.5,"dia":4.5,"label":"サブパネル取付M4下穴","edgeExempt":true},
      {"id":"M4-3","face":3,"x":9.0,"y":83.0,"dia":4.5,"label":"サブパネル取付M4下穴","edgeExempt":true},
      {"id":"M4-4","face":3,"x":335.0,"y":12.0,"dia":4.5,"label":"サブパネル取付M4下穴","edgeExempt":true},
      {"id":"M4-5","face":3,"x":335.0,"y":47.5,"dia":4.5,"label":"サブパネル取付M4下穴","edgeExempt":true},
      {"id":"M4-6","face":3,"x":335.0,"y":83.0,"dia":4.5,"label":"サブパネル取付M4下穴","edgeExempt":true}]};
}

const API={stdRule,standards,perfTable,perfShape,perfOutline,STD_MATERIALS,STD_THICKNESS,STD_DIES,evalExpr,resolveParams,resolveSpec,solve,build,bendTable,holeTable,markdown,flatSVG,flatDXF,sweep,sampleSpec,beadTable,pathFlangeTable,recognizeProfile,recognizeSolid,hemResolve,beadSection,HEM_FORMULA,version:'2026-12-15'};
if(typeof module!=='undefined'&&module.exports)module.exports=API;
root.CK_SM=API;
})(typeof window!=='undefined'?window:globalThis);
